#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { execFile } from "child_process";
import { promisify } from "util";
import { z } from "zod";

const execFileAsync = promisify(execFile);

const BASECAMP_BIN = await (async () => {
  if (process.env.BASECAMP_BIN) return process.env.BASECAMP_BIN;
  try {
    const { stdout } = await execFileAsync("which", ["basecamp"], {
      env: {
        PATH: [
          process.env.HOME + "/.local/bin",
          "/opt/homebrew/bin",
          "/usr/local/bin",
          "/usr/bin",
          "/bin",
          process.env.PATH,
        ].filter(Boolean).join(":"),
      },
    });
    return stdout.trim();
  } catch {
    return "basecamp";
  }
})();

const ENV = {
  ...process.env,
  PATH: [
    process.env.HOME + "/.local/bin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    process.env.PATH,
  ].filter(Boolean).join(":"),
};

// The CLI's exit codes, by number. 0-8 come from the shared `basecamp/cli` output module;
// 9 and 10 are local to the CLI (added in v0.9.1 when the SDK started emitting 422 validation
// and 507 account-limit errors, which previously collapsed into api_error/7).
const EXIT_CODE_NAMES = {
  1: "usage",
  2: "not_found",
  3: "auth_required",
  4: "forbidden",
  5: "rate_limit",
  6: "network",
  7: "api_error",
  8: "ambiguous",
  9: "validation",
  10: "limit_exceeded",
};

// What an agent should do about each error code, where the code alone is not actionable.
const EXIT_CODE_HINTS = {
  auth_required: "run `basecamp auth login` outside this server",
  forbidden: "the authenticated token lacks access to this resource or scope",
  ambiguous: "the name matched several records — pass an ID instead",
  validation: "the API rejected a field value (HTTP 422); check required fields and formats",
  limit_exceeded: "an account limit was reached (HTTP 507); the request cannot be retried as-is",
};

// Parses a failed CLI invocation into { code, exit, message, hint, request_id, retryable }.
// On any error the CLI prints its envelope — { ok: false, error, code, retryable, hint?, meta: { request_id } } —
// to stdout, not stderr, and exits with the code matching `code`. Process-level failures
// (missing binary, timeout) have no envelope; Node reports those in `e.code` as a string.
// `retryable` is the CLI's own classification (CLI v0.10.0+, basecamp-cli#665): true for 5xx,
// network, rate-limit and similar transient failures. false means no known reason a retry would
// help, not proof of permanence; null means no envelope or an older CLI.
function describeCliError(e) {
  const exit = typeof e?.code === "number" ? e.code : null;
  let envelope = null;
  const out = e?.stdout?.trim();
  if (out) { try { envelope = JSON.parse(out); } catch {} }

  if (envelope?.ok === false) {
    return {
      code: envelope.code ?? EXIT_CODE_NAMES[exit] ?? "unknown",
      exit,
      message: envelope.error ?? "unknown error",
      hint: envelope.hint ?? null,
      request_id: envelope.meta?.request_id ?? null,
      retryable: typeof envelope.retryable === "boolean" ? envelope.retryable : null,
    };
  }
  return {
    code: EXIT_CODE_NAMES[exit] ?? (typeof e?.code === "string" ? e.code : "unknown"),
    exit,
    message: e?.stderr?.trim() || out || e?.message || String(e),
    hint: null,
    request_id: null,
    retryable: null,
  };
}

// One-line rendering of describeCliError, for tool errors and per-project warnings.
// Only a positive retryable is shown: "not retryable" would overstate what false means.
// The CLI's own hint names the command that recovers (e.g. after a dropped assignee) and follows ours.
function formatCliError(e) {
  const { code, exit, message, hint: cliHint, request_id, retryable } = describeCliError(e);
  const hint = [EXIT_CODE_HINTS[code], cliHint].filter(Boolean).join("; ");
  const label = (exit != null ? `${code}/exit ${exit}` : code) + (retryable === true ? ", retryable" : "");
  return `[${label}]: ${message}`
    + (hint ? ` — ${hint}` : "")
    + (request_id ? ` (request_id: ${request_id})` : "");
}

// Uses execFile (not exec) — args are passed directly to the Go binary, no shell involved.
// Node.js error messages display args space-joined without quotes (e.g. "basecamp search foo bar
// --project 123"), which looks like a shell-quoting issue but is purely a display artifact.
// Multi-word arguments (queries, project names) are received intact by the CLI.
// Concurrent `basecamp` processes race reading stored OAuth credentials from the
// macOS keychain: exactly one wins and the rest exit with
// `{"code":"auth_required","error":"credentials not found"}`. Measured on CLI
// v0.9.1 with a valid, non-expiring token: 7/8 failed at 8-way fan-out, 1/2 at
// 2-way, 0/4 sequential. That broke every parallel path in this server — the
// bulk todo/card/notification ops and per-project search — and is the real cause
// of the historical `get_assignments` failure rate.
//
// Passing the token to children via BASECAMP_TOKEN skips the keychain entirely;
// the CLI documents this env var for exactly this purpose (`basecamp auth token
// --help`). Verified: 8/8 concurrent calls succeed. The token reaches child
// processes through their environment rather than the keychain, which is the
// same trust boundary — any process already running as this user could read it.
let tokenPromise = null;

function authToken() {
  // A token supplied by the caller's own environment wins; the CLI would prefer
  // it anyway, and fetching our own would just shadow a deliberate override.
  if (process.env.BASECAMP_TOKEN) return Promise.resolve(process.env.BASECAMP_TOKEN);
  // Single-flight. Without it, N concurrent tool calls would each spawn their own
  // `auth token` process and reproduce the very keychain race this avoids.
  if (!tokenPromise) {
    const p = execFileAsync(BASECAMP_BIN, ["auth", "token"], { env: ENV, timeout: 30000 })
      .then(({ stdout }) => stdout.trim())
      .catch(e => { if (tokenPromise === p) tokenPromise = null; throw e; });
    tokenPromise = p;
  }
  return tokenPromise;
}

// Reads the CLI's own classification rather than matching on message text: the
// envelope's `code` and exit status both say `auth_required` outright.
function isAuthFailure(e) {
  return describeCliError(e).code === "auth_required";
}

// lenient: return the CLI's stdout instead of throwing when the process exits nonzero but still
// produced a usable payload. It must not swallow an explicit `{ ok: false }` error envelope —
// those parse as JSON but carry no items, so returning one would turn a failed call into a
// silent empty result for the caller.
async function runBasecamp(args, { markdown = false, jq = null, lenient = false, retried = false } = {}) {
  const formatFlag = markdown ? "--md" : "--json";
  // Flags must precede a "--" end-of-flags marker (see withText), or they would be read as text.
  const end = args.indexOf("--");
  const flags = jq ? [formatFlag, "--jq", jq] : [formatFlag];
  const allArgs = end === -1 ? [...args, ...flags] : [...args.slice(0, end), ...flags, ...args.slice(end)];
  // Fetch on demand rather than at startup, so an unauthenticated CLI still lets
  // the server boot and report the problem per-call instead of failing to start.
  // A cached token outlives its expiry on a long-running server; the retry below
  // is what recovers, since `auth token` refreshes when stored creds are near expiry.
  let env = ENV;
  let usedToken = null;
  try {
    usedToken = authToken();
    env = { ...ENV, BASECAMP_TOKEN: await usedToken };
  } catch {
    // Fall through unauthenticated: the real command produces the actionable
    // error ("Run: basecamp auth login") rather than one about token fetching.
  }
  try {
    const { stdout } = await execFileAsync(BASECAMP_BIN, allArgs, {
      env,
      timeout: 30000,
      // Node's execFile default is 1 MB; real account-wide listings already reach
      // ~480 KB, and exceeding it throws ERR_CHILD_PROCESS_STDIO_MAXBUFFER, which
      // surfaces as an opaque "Basecamp error". 10 MB matches the MCP stdio
      // transport's own ReadBuffer ceiling — a larger response cannot reach the
      // client anyway.
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout.trim();
  } catch (e) {
    // A cached token that has since expired looks exactly like no credentials at
    // all. Drop it and let `auth token` refresh from stored creds, once — a second
    // auth failure is a genuine login problem, not a stale cache.
    // Compare-and-clear: when a bulk call's N children all fail on the same expired token, only
    // the first drops it, and the rest retry on that one refresh. Clearing unconditionally made
    // each start its own `auth token` — N concurrent keychain reads, the race above — and could
    // throw away a token another call had just fetched.
    if (!retried && isAuthFailure(e) && !process.env.BASECAMP_TOKEN) {
      if (tokenPromise === usedToken) tokenPromise = null;
      return runBasecamp(args, { markdown, jq, lenient, retried: true });
    }
    if (lenient) {
      const out = e.stdout?.trim();
      if (out) {
        try {
          const parsed = JSON.parse(out);
          if (parsed?.ok !== false) return out;
        } catch {}
      }
    }
    throw e;
  }
}

// Appends user text as positional arguments after "--", so text that starts with "-" — a Markdown
// list ("- item"), a "-1" — is not parsed as flags ("unknown shorthand flag"). Empty values are
// dropped, as an omitted optional positional.
function withText(args, ...texts) {
  return [...args, "--", ...texts.filter(t => t != null && t !== "")];
}

function ok(text) {
  return { content: [{ type: "text", text }] };
}

function fail(text) {
  return { content: [{ type: "text", text }], isError: true };
}

const server = new McpServer({
  name: "basecamp",
  version: "1.0.0",
});

function addTool(name, description, schema, handler) {
  server.tool(name, description, schema, async (args) => {
    try {
      return await handler(args);
    } catch (e) {
      return fail(`Basecamp error ${formatCliError(e)}`);
    }
  });
}

// ── HELPERS ───────────────────────────────────────────────────────────────────

// Resolves a card argument to { cardId, projectId }. An ID passes through; a URL goes through the
// CLI's own `url parse`, so hosts (3./app./basecampapi), case, .json and nested-item rules track the
// CLI instead of a local regex that fell behind it twice. `cards steps` needs the project, which
// only the URL supplies. Anything but a plain card link — a comment fragment, an item inside the
// card (refused by `url parse` since CLI v0.18.0, basecamp-cli#946) — gives { error }: never
// resolve it to the card.
async function resolveCard(card) {
  if (!/^https?:\/\//i.test(card)) return { cardId: card, projectId: null };
  const { data } = JSON.parse(await runBasecamp(["url", "parse", card]));
  if (data?.type !== "cards" || data.comment_id || !/^\d+$/.test(data.recording_id ?? "")) {
    return { error: `${card} is not a link to a card itself — pass the card's own URL or ID` };
  }
  return { cardId: data.recording_id, projectId: data.project_id };
}

// Wraps a CLI JSON list response with pagination metadata.
// The CLI envelope is { ok, data: [...], summary } — no native has_more field.
// has_more logic, first match wins:
//   all=true or count=0  → false (definitely done)
//   truncated(envelope) given → decides: page fields describing the cut, or null for none
//   notice "Showing X of Y" → X < Y, and page.total = Y (the CLI knows the total)
//   notice "more may exist" → true
//   limit set → count >= limit
//   otherwise → null (completeness unknown)
// The CLI's own notice is passed through as page.notice.
//
// There is no "next page" to point to: since CLI v0.18.0 nearly every list command refuses
// --page above 1 and --page with --limit (measured: only account-wide `todos list` and
// `notifications list` still page). all=true is the way to the rest.
const NEXT_ALL = "pass all=true to fetch every item (this list cannot be paged)";

function wrapPaginated(raw, { all = false, limit = null, truncated = null, next = NEXT_ALL } = {}) {
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return raw; }
  let items;
  if (Array.isArray(parsed.data)) {
    items = parsed.data;
  } else if (Array.isArray(parsed)) {
    items = parsed;
  } else if (parsed.ok === true && !("data" in parsed)) {
    // CLI omits data field when list is empty
    items = [];
  } else {
    return raw; // non-list (show commands, nested data structures)
  }
  const count = items.length;
  const notice = parsed.notice || null;
  const cut = truncated && !all && count > 0 ? truncated(parsed) : null;
  const shownOf = notice?.match(/Showing (\d+) of (\d+)/);
  let has_more;
  let total = null;
  if (all || count === 0) {
    has_more = false;
  } else if (truncated) {
    has_more = Boolean(cut);
  } else if (shownOf) {
    total = Number(shownOf[2]);
    has_more = Number(shownOf[1]) < total;
  } else if (/more may exist/i.test(notice ?? "")) {
    has_more = true;
  } else if (limit != null) {
    has_more = count >= limit;
  } else {
    has_more = null;
  }
  return JSON.stringify({
    items,
    count,
    page: {
      has_more,
      ...(total != null && { total }),
      ...(has_more === null && { note: "Completeness unknown: the CLI applied its default cap. Pass all=true to be sure you have everything." }),
      ...(has_more === true && { next_page: next }),
      ...cut,
      ...(notice && { notice }),
    },
  }, null, 2);
}

function collectResults(ids, settled) {
  const succeeded = [], failed = [];
  settled.forEach((r, i) => {
    if (r.status === "fulfilled") succeeded.push(ids[i]);
    else {
      // retryable lets an agent re-run just the transient failures; see describeCliError for its meaning.
      const { message, hint, retryable } = describeCliError(r.reason);
      failed.push({ id: ids[i], reason: message, retryable, ...(hint && { hint }) });
    }
  });
  return { succeeded, failed };
}

// Resolves a mix of project IDs and names to IDs, fetching the project list at most once
// (only if at least one entry is a name, and shared across all name lookups in the batch).
async function resolveProjectIds(namesOrIds) {
  if (namesOrIds.every(v => /^\d+$/.test(String(v)))) return namesOrIds.map(String);
  let list = [];
  try {
    const raw = await runBasecamp(["projects", "list", "--all"]);
    const parsed = JSON.parse(raw);
    list = Array.isArray(parsed.data) ? parsed.data : Array.isArray(parsed) ? parsed : [];
  } catch {}
  return namesOrIds.map(nameOrId => {
    if (/^\d+$/.test(String(nameOrId))) return String(nameOrId);
    const found = list.find(p => p.name?.toLowerCase() === String(nameOrId).toLowerCase());
    return found ? String(found.id) : String(nameOrId);
  });
}

// Flattens a response grouped into named buckets (e.g. { priorities: [...], non_priorities: [...] }
// or { over_a_week_late: [...], under_a_week_late: [...] }) into one array, tagging each item with
// the bucket it came from under `fieldName`. Pass-through if already flat.
function flattenGroupedResponse(data, fieldName = "group") {
  if (Array.isArray(data)) return data;
  const items = [];
  for (const key of Object.keys(data).filter(k => Array.isArray(data[k]))) {
    items.push(...data[key].map(item => ({ ...item, [fieldName]: key })));
  }
  return items;
}

// Shared `format` param for every tool whose CLI command takes rich text. Since CLI v0.12.0
// (basecamp-cli#832) rich text is always read as Markdown unless --format html says otherwise; it
// used to be passed through untouched when it contained HTML. An agent that reads a body as HTML
// from a show tool and writes it back can now have it rewritten: indented lines become code blocks,
// `*x*` italics, `# x` headings, `1. x` lists (verified in the sandbox on v0.13.2).
const formatParam = z.enum(["markdown", "html"]).optional().describe(
  "How rich-text content is read: 'markdown' (default) is converted to HTML; 'html' is sent exactly as written. " +
  "Use 'html' when writing back an HTML body read from a show tool, so Markdown syntax in it is not reinterpreted."
);

function pushFormat(args, format) {
  if (format) args.push("--format", format);
}

// Mentions in to-do descriptions and documents: the CLI does not resolve them there (basecamp-cli#1041
// for todos; documents the same, verified on v0.30.0 and v0.31.0). [@Name](mention:SGID), person:ID and
// @First.Last are stored as an <a> with no href, and nothing is reported. A bare <bc-attachment> tag is
// passed through in Markdown and HTML alike, and Basecamp expands it into a mention.
const MENTION_TAG_HINT = "For an @mention write the bare tag <bc-attachment sgid=\"SGID\" content-type=\"application/vnd.basecamp.mention\"></bc-attachment> " +
  "(SGID = attachable_sgid from basecamp_run [\"people\", \"show\", \"<person id or name>\"]; list_people does not return it); the CLI does not convert [@Name](mention:SGID) or @Name here and stores plain text without saying so.";

// A blank due date is refused here: `todos update --due "   "` clears an existing due date and
// reports success (verified on CLI v0.17.0, whose #937 says such values are rejected — they are not).
const dueString = z.string().refine((s) => s.trim() !== "", {
  message: "due date is blank — pass a date (YYYY-MM-DD or natural language), or omit it",
});

// ── URL PARSING ──────────────────────────────────────────────────────────────

addTool("parse_url",
  "Parse a Basecamp URL to extract account_id, project_id, recording type, recording_id, and comment_id. " +
  "ALWAYS call this first whenever you receive a Basecamp URL, before passing any IDs to other tools.",
  { url: z.string().describe("Full Basecamp URL") },
  async ({ url }) => ok(await runBasecamp(["url", "parse", url]))
);

// ── PROJECTS ─────────────────────────────────────────────────────────────────

addTool("list_projects",
  "List all accessible Basecamp projects. Returns paginated results — check page.has_more.",
  {
    all: z.boolean().optional().describe("Fetch all results; sets page.has_more=false"),
    limit: z.number().int().optional().describe("Max results"),
  },
  async ({ all, limit }) => {
    const args = ["projects", "list"];
    if (all) args.push("--all");
    else if (limit != null) args.push("--limit", String(limit));
    // CLI's own no-limit default is "fetch all" (0 = all), not a capped page.
    return ok(wrapPaginated(await runBasecamp(args), { all: all || limit == null, limit }));
  }
);

addTool("show_project", "Show details of a Basecamp project",
  { id: z.string().describe("Project ID or name") },
  async ({ id }) => ok(await runBasecamp(["projects", "show", id]))
);

addTool("update_project", "Update a project's name or description",
  {
    id: z.string().describe("Project ID or name"),
    name: z.string().optional().describe("New project name"),
    description: z.string().optional().describe("New description (shown on the project tile)"),
  },
  async ({ id, name, description }) => {
    // The CLI reads an empty --description as "no field given", so a clear would silently do nothing.
    if (description === "") return fail("A project description cannot be cleared through the CLI — pass new text instead. Nothing was changed.");
    const args = ["projects", "update", id];
    if (name) args.push("--name", name);
    if (description) args.push("--description", description);
    await runBasecamp(args);
    return ok(await runBasecamp(["projects", "show", id]));
  }
);

addTool("create_project", "Create a new Basecamp project",
  {
    name: z.string().describe("Project name"),
    description: z.string().optional().describe("Project description (shown on the project tile)"),
  },
  async ({ name, description }) => {
    const args = ["projects", "create"];
    if (description) args.push("--description", description);
    return ok(await runBasecamp(withText(args, name)));
  }
);

// ── TODOS ────────────────────────────────────────────────────────────────────

addTool("list_todos",
  "List todos in a project or todolist. Returns paginated results — check page.has_more before claiming completeness. " +
  "For cross-project work overview, prefer get_assignments (your own) or get_assigned_todos (any person). " +
  "For overdue todos across all projects, prefer get_overdue_todos.",
  {
    project: z.string().optional().describe("Project ID or name"),
    list: z.string().optional().describe("Todolist ID or name"),
    status: z.enum(["completed", "incomplete"]).optional().describe("Filter by status"),
    assignee: z.string().optional().describe("Filter by assignee name, ID, or 'me'"),
    overdue: z.boolean().optional().describe("Only show overdue todos"),
    all: z.boolean().optional().describe("Fetch all (no limit); sets page.has_more=false"),
    limit: z.number().int().optional().describe("Max results"),
    page: z.number().int().min(1).optional().describe("Page number — account-wide only (no project), and not with limit or all; the CLI refuses --page elsewhere"),
  },
  async ({ project, list, status, assignee, overdue, all, limit, page }) => {
    if (page != null && (project || limit != null || all)) {
      return fail("page works only for account-wide todos (no project), without limit or all — the CLI refuses --page otherwise. Pass all=true to get every todo.");
    }
    const args = ["todos", "list"];
    if (project) args.push("--project", project);
    if (list) args.push("--list", list);
    if (status) args.push("--status", status);
    if (assignee) args.push("--assignee", assignee);
    if (overdue) args.push("--overdue");
    if (all) args.push("--all");
    else if (limit != null) args.push("--limit", String(limit));
    if (page != null) args.push("--page", String(page));
    const raw = await runBasecamp(args);
    if (project) return ok(wrapPaginated(raw, { all, limit }));
    // Account-wide (no --project): CLI groups results by bucket — [{ bucket, todos: [...] }] — not a flat array. Flatten.
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return ok(raw); }
    const buckets = Array.isArray(parsed.data) ? parsed.data : [];
    const items = buckets.flatMap(b => Array.isArray(b.todos) ? b.todos : []);
    const count = items.length;
    // The account-wide listing caps at 100 and says so ("more may exist"); --page still works here.
    const notice = parsed.notice || null;
    const has_more = (all || count === 0) ? false
      : /more may exist/i.test(notice ?? "") ? true
      : (limit != null ? count >= limit : null);
    return ok(JSON.stringify({
      items, count,
      page: {
        has_more,
        ...(has_more === null && { note: "Completeness unknown: the CLI applied its default cap. Pass all=true to be sure you have everything." }),
        ...(has_more === true && { next_page: limit != null ? "pass all=true for every todo" : `pass page=${(page ?? 1) + 1}, or all=true for every todo` }),
        ...(notice && { notice }),
      },
    }, null, 2));
  }
);

addTool("show_todo", "Show details of a specific todo",
  { id: z.string().describe("Todo ID or Basecamp URL") },
  async ({ id }) => ok(await runBasecamp(["todos", "show", id]))
);

addTool("create_todo",
  "Create a new todo. " + MENTION_TAG_HINT.replace("For an @mention", "For an @mention in description,"),
  {
    content: z.string().describe("Todo title"),
    project: z.string().describe("Project ID or name"),
    list: z.string().optional().describe("Todolist ID or name"),
    assignee: z.string().optional().describe("Assignee name, ID, or 'me'"),
    due: dueString.optional().describe("Due date: YYYY-MM-DD or natural language like 'next friday', 'tomorrow', '+3'"),
    description: z.string().optional().describe("Extended description (Markdown; @mentions only as a bare <bc-attachment> tag, see above)"),
    format: formatParam,
  },
  async ({ content, project, list, assignee, due, description, format }) => {
    const args = ["todos", "create", "--project", project];
    if (list) args.push("--list", list);
    if (assignee) args.push("--assignee", assignee);
    if (due) args.push("--due", due);
    if (description) args.push("--description", description);
    pushFormat(args, format);
    return ok(await runBasecamp(withText(args, content)));
  }
);

addTool("complete_todos",
  "Mark one or more todos as complete in parallel. " +
  "Returns { succeeded: [id, ...], failed: [{ id, reason, retryable, hint? }, ...] }.",
  { ids: z.array(z.string()).min(1).describe("Todo ID(s) or Basecamp URL(s)") },
  async ({ ids }) => {
    const results = await Promise.allSettled(ids.map(id => runBasecamp(["todos", "complete", id])));
    return ok(JSON.stringify(collectResults(ids, results), null, 2));
  }
);

addTool("reopen_todos",
  "Uncomplete (reopen) one or more todos in parallel. " +
  "Returns { succeeded: [id, ...], failed: [{ id, reason, retryable, hint? }, ...] }.",
  { ids: z.array(z.string()).min(1).describe("Todo ID(s) or Basecamp URL(s)") },
  async ({ ids }) => {
    const results = await Promise.allSettled(ids.map(id => runBasecamp(["todos", "uncomplete", id])));
    return ok(JSON.stringify(collectResults(ids, results), null, 2));
  }
);

addTool("update_todo", "Update an existing todo (title, assignee, due date, description)",
  {
    id: z.string().describe("Todo ID or Basecamp URL"),
    title: z.string().optional().describe("New title"),
    assignee: z.string().optional().describe("Assignee name, ID, or 'me'"),
    due: dueString.optional().describe("Due date (YYYY-MM-DD, natural language, or 'none' to clear)"),
    description: z.string().optional().describe("Description (Markdown, or 'none' to clear). " + MENTION_TAG_HINT),
    format: formatParam,
  },
  async ({ id, title, assignee, due, description, format }) => {
    const args = ["todos", "update", id];
    if (title) args.push("--title", title);
    if (assignee) args.push("--assignee", assignee);
    if (due === "none") args.push("--no-due");
    else if (due) args.push("--due", due);
    if (description === "none") args.push("--no-description");
    else if (description) args.push("--description", description);
    pushFormat(args, format);
    return ok(await runBasecamp(args));
  }
);

addTool("assign_todos",
  "Assign one or more todos in parallel. Each entry specifies its own assignees (comma-separated names or IDs, or 'me') and an optional due date. " +
  "Returns { succeeded: [id, ...], failed: [{ id, reason, retryable, hint? }, ...] }.",
  {
    assignments: z.array(z.object({
      id: z.string().describe("Todo ID or Basecamp URL"),
      assignee_ids: z.array(z.string()).min(1).describe("Assignee names, IDs, or 'me'"),
      due_date: dueString.optional().describe("Due date (YYYY-MM-DD or natural language)"),
    })).min(1).describe("Assignments to perform in parallel"),
  },
  async ({ assignments }) => {
    const results = await Promise.allSettled(assignments.map(({ id, assignee_ids, due_date }) => {
      const args = ["todos", "update", id, "--assignee", assignee_ids.join(",")];
      if (due_date) args.push("--due", due_date);
      return runBasecamp(args);
    }));
    return ok(JSON.stringify(collectResults(assignments.map(a => a.id), results), null, 2));
  }
);

// ── TODOLISTS ────────────────────────────────────────────────────────────────

addTool("list_todolists",
  "List all todolists in a project. Returns paginated results — check page.has_more.",
  {
    project: z.string().describe("Project ID or name"),
    all: z.boolean().optional().describe("Fetch all results; sets page.has_more=false"),
    limit: z.number().int().optional().describe("Max results"),
  },
  async ({ project, all, limit }) => {
    const args = ["todolists", "list", "--project", project];
    if (all) args.push("--all");
    else if (limit != null) args.push("--limit", String(limit));
    // CLI's own no-limit default is "fetch all" (0 = all), not a capped page.
    return ok(wrapPaginated(await runBasecamp(args), { all: all || limit == null, limit }));
  }
);

addTool("create_todolist", "Create a new todolist in a project",
  {
    name: z.string().describe("Todolist name"),
    project: z.string().describe("Project ID or name"),
    description: z.string().optional().describe("Description"),
  },
  async ({ name, project, description }) => {
    const args = ["todolists", "create", name, "--project", project];
    if (description) args.push("--description", description);
    return ok(await runBasecamp(args));
  }
);

// ── MESSAGES ──────────────────────────────────────────────────────────────────

addTool("list_messages",
  "List posts on a project's MESSAGE BOARD (structured posts with a subject/title). NOT chat. " +
  "For Campfire real-time chat messages, use list_chat_messages. " +
  "Returns paginated results — check page.has_more before claiming completeness.",
  {
    project: z.string().describe("Project ID or name"),
    all: z.boolean().optional().describe("Fetch all messages; sets page.has_more=false"),
    limit: z.number().int().optional().describe("Max results"),
  },
  async ({ project, all, limit }) => {
    const args = ["messages", "list", "--project", project];
    if (all) args.push("--all");
    else if (limit != null) args.push("--limit", String(limit));
    return ok(wrapPaginated(await runBasecamp(args), { all, limit }));
  }
);

addTool("show_message",
  "Show a message board post (subject + body). NOT a chat message or comment. " +
  "Use markdown=true for cleaner rendering of rich-text bodies. " +
  "Replies are not included — use list_comments to fetch them separately.",
  {
    id: z.string().describe("Message ID or Basecamp URL"),
    markdown: z.boolean().optional().describe("Return Markdown-formatted output instead of JSON"),
  },
  async ({ id, markdown }) => ok(await runBasecamp(["messages", "show", id], { markdown: markdown ?? false }))
);

addTool("create_message",
  "Post a new message to a project's message board. " +
  "Body supports Markdown and @mentions. For @mentions use [@Name](mention:SGID) — requires no extra API calls.",
  {
    title: z.string().describe("Message subject"),
    body: z.string().optional().describe("Message body (Markdown and @mentions supported)"),
    project: z.string().describe("Project ID or name"),
    subscribe: z.string().optional().describe("Subscribe people (comma-separated names, emails, or IDs)"),
    no_subscribe: z.boolean().optional().describe("Post silently, without notifying anyone"),
    format: formatParam,
  },
  async ({ title, body, project, subscribe, no_subscribe, format }) => {
    const args = ["messages", "create", "--project", project];
    if (no_subscribe) args.push("--no-subscribe");
    else if (subscribe) args.push("--subscribe", subscribe);
    pushFormat(args, format);
    return ok(await runBasecamp(withText(args, title, body)));
  }
);

addTool("update_message",
  "Update an existing message's title or body. Body supports Markdown and @mentions. " +
  "Replaces the full body — not an append. Partial update (title only or body only) is supported.",
  {
    id: z.string().describe("Message ID or Basecamp URL"),
    project: z.string().optional().describe("Project ID or name"),
    title: z.string().optional().describe("New subject/title"),
    body: z.string().optional().describe("New body (Markdown and @mentions supported; replaces existing body)"),
    message_board: z.string().optional().describe("Message board ID (required if project has multiple boards)"),
    format: formatParam,
  },
  async ({ id, project, title, body, message_board, format }) => {
    const args = ["messages", "update", id];
    if (project) args.push("--project", project);
    if (title) args.push("--title", title);
    if (body) args.push("--body", body);
    if (message_board) args.push("--message-board", message_board);
    pushFormat(args, format);
    return ok(await runBasecamp(args));
  }
);

// ── CARDS (KANBAN) ────────────────────────────────────────────────────────────

addTool("list_cards", "List active cards in a project's card table. Without column, at most 100 cards per column are returned (page.truncated_columns lists any column cut short, with its id, shown and total) — pass all=true for every card. Returns paginated results — check page.has_more.",
  {
    project: z.string().describe("Project ID or name"),
    column: z.string().optional().describe("Filter by column ID"),
    card_table: z.string().optional().describe("Card table ID (required if project has multiple tables)"),
    all: z.boolean().optional().describe("Fetch all cards; sets page.has_more=false"),
    limit: z.number().int().optional().describe("Max results — only with column"),
  },
  async ({ project, column, card_table, all, limit }) => {
    // The CLI refuses --limit without --column; dropping it silently returned every card.
    if (limit != null && !column) {
      return fail("limit needs column — without it the listing covers every column, at most 100 cards each. Pass column, or all=true for every card.");
    }
    const args = ["cards", "list", "--project", project];
    if (column) args.push("--column", column);
    if (card_table) args.push("--card-table", card_table);
    // Pagination flags require --column (CLI 0.9.0+). Without it, cards are merged across
    // every column, capped at 100 per column since CLI 0.14.0 — the CLI lists the cut
    // columns in meta.truncated_columns (CLI 0.16.0+), so that, not the count, decides
    // has_more. --all lifts the cap.
    if (all) args.push("--all");
    if (column && !all && limit != null) args.push("--limit", String(limit));
    if (column) return ok(wrapPaginated(await runBasecamp(args), { all, limit }));
    return ok(wrapPaginated(await runBasecamp(args), {
      all,
      truncated: (env) => env.meta?.truncated_columns?.length
        ? { truncated_columns: env.meta.truncated_columns }
        : null,
      next: "pass all=true, or list each column in page.truncated_columns by its id with column",
    }));
  }
);

addTool("list_card_columns",
  "List the columns in a project's card table. " +
  "Returns paginated envelope with page.has_more=false (columns are a complete bounded set).",
  {
    project: z.string().describe("Project ID or name"),
    card_table: z.string().optional().describe("Card table ID (required if project has multiple tables)"),
  },
  async ({ project, card_table }) => {
    const args = ["cards", "columns", "--project", project];
    if (card_table) args.push("--card-table", card_table);
    return ok(wrapPaginated(await runBasecamp(args), { all: true }));
  }
);

addTool("show_card", "Show details of a specific card",
  { id: z.string().describe("Card ID or Basecamp URL") },
  async ({ id }) => ok(await runBasecamp(["cards", "show", id]))
);

addTool("create_card", "Create a new card in a project's card table",
  {
    title: z.string().describe("Card title"),
    project: z.string().describe("Project ID or name"),
    body: z.string().optional().describe("Card body/description"),
    column: z.string().optional().describe("Column ID (defaults to first column)"),
    format: formatParam,
  },
  async ({ title, project, body, column, format }) => {
    const args = ["cards", "create", "--project", project];
    if (column) args.push("--column", column);
    pushFormat(args, format);
    return ok(await runBasecamp(withText(args, title, body)));
  }
);

addTool("move_card", "Move a single card to a different column, or to a different PROJECT via --to-wormhole. To move multiple cards at once, use move_cards.",
  {
    id: z.string().describe("Card ID"),
    to: z.string().optional().describe("Target column ID or name"),
    position: z.number().int().optional().describe("Position in column (1-indexed)"),
    on_hold: z.boolean().optional().describe("Move to on-hold section"),
    to_wormhole: z.string().optional().describe(
      "Teleport the card to a different project through a wormhole (wormhole ID or destination-column URL). " +
      "Asynchronous: the card disappears from this project once the server files it into the destination. " +
      "Find valid wormholes with basecamp_run [\"cards\", \"wormholes\", \"list\", \"--project\", project]."
    ),
    project: z.string().optional().describe("Project ID or name (required when using column name)"),
    card_table: z.string().optional().describe("Card table ID (required if project has multiple tables and using column name)"),
  },
  async ({ id, to, position, on_hold, to_wormhole, project, card_table }) => {
    const args = ["cards", "move", id];
    if (to) args.push("--to", to);
    if (position != null) args.push("--position", String(position));
    if (on_hold) args.push("--on-hold");
    if (to_wormhole) args.push("--to-wormhole", to_wormhole);
    if (project) args.push("--project", project);
    if (card_table) args.push("--card-table", card_table);
    return ok(await runBasecamp(args));
  }
);

addTool("move_cards",
  "Move multiple cards to columns in parallel. Each move specifies a card id and target column. " +
  "Returns { succeeded: [id, ...], failed: [{ id, reason, retryable, hint? }, ...] } for partial-success visibility.",
  {
    moves: z.array(z.object({
      id: z.string().describe("Card ID"),
      to: z.string().describe("Target column ID or name"),
      position: z.number().int().optional().describe("Position in column (1-indexed)"),
      on_hold: z.boolean().optional().describe("Move to on-hold section"),
      project: z.string().optional().describe("Project ID or name"),
      card_table: z.string().optional().describe("Card table ID (required if project has multiple tables)"),
    })).min(1).describe("Array of moves to perform in parallel"),
  },
  async ({ moves }) => {
    const results = await Promise.allSettled(
      moves.map(({ id, to, position, on_hold, project, card_table }) => {
        const args = ["cards", "move", id];
        if (to) args.push("--to", to);
        if (position != null) args.push("--position", String(position));
        if (on_hold) args.push("--on-hold");
        if (project) args.push("--project", project);
        if (card_table) args.push("--card-table", card_table);
        return runBasecamp(args);
      })
    );
    return ok(JSON.stringify(collectResults(moves.map(m => m.id), results), null, 2));
  }
);

addTool("update_card", "Update an existing card (title, body, assignee, due date)",
  {
    id: z.string().describe("Card ID or Basecamp URL"),
    title: z.string().optional().describe("New title"),
    body: z.string().optional().describe("New body/description"),
    assignee: z.string().optional().describe("Assignee ID or name"),
    due: dueString.optional().describe("Due date (natural language or YYYY-MM-DD)"),
    project: z.string().optional().describe("Project ID or name"),
    card_table: z.string().optional().describe("Card table ID (required if project has multiple tables)"),
    format: formatParam,
  },
  async ({ id, title, body, assignee, due, project, card_table, format }) => {
    const args = ["cards", "update", id];
    if (title) args.push("--title", title);
    if (body) args.push("--body", body);
    if (assignee) args.push("--assignee", assignee);
    if (due) args.push("--due", due);
    if (project) args.push("--project", project);
    if (card_table) args.push("--card-table", card_table);
    pushFormat(args, format);
    return ok(await runBasecamp(args));
  }
);

// ── CARD STEPS ────────────────────────────────────────────────────────────────

addTool("list_steps", "List all steps (checklist items) on a card",
  {
    card: z.string().describe("Card ID or Basecamp URL"),
    project: z.string().optional().describe("Project ID or name"),
    card_table: z.string().optional().describe("Card table ID (required if project has multiple tables)"),
  },
  async ({ card, project, card_table }) => {
    const resolved = await resolveCard(card);
    if (resolved.error) return fail(resolved.error);
    const { cardId } = resolved;
    const resolvedProject = project ?? resolved.projectId;
    const args = ["cards", "steps", cardId];
    if (resolvedProject) args.push("--project", resolvedProject);
    if (card_table) args.push("--card-table", card_table);
    return ok(await runBasecamp(args));
  }
);

addTool("create_step", "Add a new step (checklist item) to a card",
  {
    title: z.string().describe("Step title"),
    card: z.string().describe("Card ID or Basecamp URL"),
    assignees: z.string().optional().describe("Assignee IDs or names (comma-separated)"),
    due: dueString.optional().describe("Due date (natural language or YYYY-MM-DD)"),
    project: z.string().optional().describe("Project ID or name"),
    card_table: z.string().optional().describe("Card table ID (required if project has multiple tables)"),
  },
  async ({ title, card, assignees, due, project, card_table }) => {
    const resolved = await resolveCard(card);
    if (resolved.error) return fail(resolved.error);
    const { cardId } = resolved;
    const resolvedProject = project ?? resolved.projectId;
    const args = ["cards", "step", "create", "--card", cardId];
    if (assignees) args.push("--assignees", assignees);
    if (due) args.push("--due", due);
    if (resolvedProject) args.push("--project", resolvedProject);
    if (card_table) args.push("--card-table", card_table);
    return ok(await runBasecamp(withText(args, title)));
  }
);

addTool("complete_step", "Mark a card step as completed",
  {
    id: z.string().describe("Step ID or Basecamp URL"),
    project: z.string().optional().describe("Project ID or name"),
    card_table: z.string().optional().describe("Card table ID (required if project has multiple tables)"),
  },
  async ({ id, project, card_table }) => {
    const args = ["cards", "step", "complete", id];
    if (project) args.push("--project", project);
    if (card_table) args.push("--card-table", card_table);
    return ok(await runBasecamp(args));
  }
);

addTool("uncomplete_step", "Mark a card step as not completed",
  {
    id: z.string().describe("Step ID or Basecamp URL"),
    project: z.string().optional().describe("Project ID or name"),
    card_table: z.string().optional().describe("Card table ID (required if project has multiple tables)"),
  },
  async ({ id, project, card_table }) => {
    const args = ["cards", "step", "uncomplete", id];
    if (project) args.push("--project", project);
    if (card_table) args.push("--card-table", card_table);
    return ok(await runBasecamp(args));
  }
);

addTool("update_step", "Update a card step (title, assignees, due date)",
  {
    id: z.string().describe("Step ID or Basecamp URL"),
    title: z.string().optional().describe("New title"),
    assignees: z.string().optional().describe("Assignee IDs or names (comma-separated)"),
    due: dueString.optional().describe("Due date (natural language or YYYY-MM-DD)"),
    project: z.string().optional().describe("Project ID or name"),
    card_table: z.string().optional().describe("Card table ID (required if project has multiple tables)"),
  },
  async ({ id, title, assignees, due, project, card_table }) => {
    const args = ["cards", "step", "update"];
    if (assignees) args.push("--assignees", assignees);
    if (due) args.push("--due", due);
    if (project) args.push("--project", project);
    if (card_table) args.push("--card-table", card_table);
    return ok(await runBasecamp(withText(args, id, title)));
  }
);

addTool("move_step", "Reposition a step within a card (1-based: 1 is the top)",
  {
    id: z.string().describe("Step ID or Basecamp URL"),
    card: z.string().describe("Card ID or Basecamp URL (required)"),
    // 1-based since CLI v0.12.0 (basecamp-cli#791): the CLI rejects 0, and a 0-based value lands one slot low.
    position: z.number().int().min(1).describe("Target position (1-based: 1 is the top; a position past the end means last)"),
    project: z.string().optional().describe("Project ID or name"),
    card_table: z.string().optional().describe("Card table ID (required if project has multiple tables)"),
  },
  async ({ id, card, position, project, card_table }) => {
    const resolved = await resolveCard(card);
    if (resolved.error) return fail(resolved.error);
    const { cardId } = resolved;
    const resolvedProject = project ?? resolved.projectId;
    const args = ["cards", "step", "move", id, "--card", cardId, "--position", String(position)];
    if (resolvedProject) args.push("--project", resolvedProject);
    if (card_table) args.push("--card-table", card_table);
    return ok(await runBasecamp(args));
  }
);

addTool("delete_step", "Delete a step from a card (moves it to the trash, restorable from there). Refuses any ID that is not a card step.",
  {
    id: z.string().describe("Step ID or Basecamp URL"),
    project: z.string().optional().describe("Project ID or name"),
    card_table: z.string().optional().describe("Card table ID (required if project has multiple tables)"),
  },
  async ({ id, project, card_table }) => {
    // `cards step delete` is a generic recording trash (CardSteps.Delete → TrashRecording) and
    // checks no type, so a card's, to-do's or document's ID would trash that item. Confirm first.
    const { data } = JSON.parse(await runBasecamp(["show", id]));
    if (data?.type !== "Kanban::Step") {
      return fail(`${id} is a ${data?.type ?? "recording of unknown type"}, not a card step — nothing was deleted. List a card's steps with list_steps.`);
    }
    const args = ["cards", "step", "delete", id];
    if (project) args.push("--project", project);
    if (card_table) args.push("--card-table", card_table);
    return ok(await runBasecamp(args));
  }
);

// ── COMMENTS ─────────────────────────────────────────────────────────────────

addTool("list_comments", "List comments on a Basecamp recording (todo, message, card, document, upload, etc.). Returns paginated results — check page.has_more.",
  {
    id: z.string().describe("Recording ID or Basecamp URL"),
    project: z.string().optional().describe("Project ID or name"),
    all: z.boolean().optional().describe("Fetch all comments; sets page.has_more=false"),
    limit: z.number().int().optional().describe("Max results"),
  },
  async ({ id, project, all, limit }) => {
    const args = ["comments", "list", id];
    if (project) args.push("--project", project);
    if (all) args.push("--all");
    else if (limit != null) args.push("--limit", String(limit));
    const raw = await runBasecamp(args);
    try {
      const envelope = JSON.parse(raw);
      if (envelope.ok && (envelope.data == null || (Array.isArray(envelope.data) && envelope.data.length === 0))) {
        try {
          const check = JSON.parse(await runBasecamp(["comments", "show", id]));
          if (check.ok && check.data?.type === "Comment") {
            return fail(`${id} is a comment ID, not a recording. Comments are flat — use show_comment to fetch it and find the parent recording.`);
          }
        } catch (_) { /* not a comment, genuinely empty */ }
      }
    } catch (_) { /* non-JSON response, return as-is */ }
    return ok(wrapPaginated(raw, { all, limit }));
  }
);

addTool("show_comment",
  "Show a single comment by ID. Returns the full comment object including parent recording id, type, and URL. " +
  "Use this when you have a comment ID from a timeline event, notification, or URL fragment. " +
  "If you have a comment URL, call parse_url first to extract the comment_id. " +
  "For all comments on a recording, use list_comments instead.",
  { id: z.string().describe("Comment ID") },
  async ({ id }) => ok(await runBasecamp(["comments", "show", id]))
);

addTool("add_comment",
  "Add a comment to any Basecamp item (todo, message, card, document, upload, etc.). Comments are flat — always comment on the parent recording, not on a comment ID. " +
  "Supports Markdown and @mentions. For @mentions use [@Name](mention:SGID) — requires no extra API calls.",
  {
    id: z.string().describe("Recording ID (parent item, NOT a comment ID). If you have a URL with a comment fragment, parse the URL first and use the recording_id."),
    content: z.string().describe("Comment text (Markdown and @mentions supported)"),
    project: z.string().optional().describe("Project ID or name"),
    format: formatParam,
  },
  async ({ id, content, project, format }) => {
    const args = ["comments", "create"];
    if (project) args.push("--project", project);
    pushFormat(args, format);
    return ok(await runBasecamp(withText(args, id, content)));
  }
);

// ── DOCS & FILES ──────────────────────────────────────────────────────────────

addTool("list_files",
  "List all contents of a Docs & Files folder: subfolders, documents, and uploads. " +
  "Omit folder to list the project root. Returns everything in the folder (no pagination — folders are typically small). " +
  "For large folders, use list_documents or list_uploads for filtered/paginated views.",
  {
    project: z.string().describe("Project ID or name"),
    folder: z.string().optional().describe("Folder (vault) ID — omit for project root"),
  },
  async ({ project, folder }) => {
    const args = ["files", "list", "--project", project];
    if (folder) args.push("--vault", folder);
    return ok(await runBasecamp(args));
  }
);

addTool("show_file",
  "Show a Docs & Files item by ID or Basecamp URL: folder/vault metadata, document (with full title and body content), or upload details. " +
  "Works for any item type — pass the URL or ID from list_files output. " +
  "For documents, this is the primary way to read document content. " +
  "Use markdown=true for cleaner rendering of rich document bodies.",
  {
    id: z.string().describe("Item ID or full Basecamp URL (works for vaults, documents, and uploads)"),
    project: z.string().optional().describe("Project ID or name"),
    markdown: z.boolean().optional().describe("Return Markdown-formatted output instead of JSON (recommended for documents)"),
  },
  async ({ id, project, markdown }) => {
    const args = ["files", "show", id];
    if (project) args.push("--project", project);
    return ok(await runBasecamp(args, { markdown: markdown ?? false }));
  }
);

addTool("list_documents",
  "List documents in a project's Docs & Files (documents only, not uploads or subfolders). " +
  "Omit folder for project root. Returns paginated results — check page.has_more. " +
  "Use all=true to fetch all documents at once. To see everything including folders and uploads, use list_files.",
  {
    project: z.string().describe("Project ID or name"),
    folder: z.string().optional().describe("Folder (vault) ID — omit for project root"),
    all: z.boolean().optional().describe("Fetch all documents; sets page.has_more=false"),
    limit: z.number().int().optional().describe("Max results"),
  },
  async ({ project, folder, all, limit }) => {
    const args = ["files", "documents", "list", "--project", project];
    if (folder) args.push("--vault", folder);
    if (all) args.push("--all");
    else if (limit != null) args.push("--limit", String(limit));
    // CLI's own no-limit default is "fetch all" (0 = all), not a capped page.
    return ok(wrapPaginated(await runBasecamp(args), { all: all || limit == null, limit }));
  }
);

addTool("create_document",
  "Create a new document in a project's Docs & Files. " +
  "Content supports Markdown. Omit folder to create in project root. " + MENTION_TAG_HINT,
  {
    title: z.string().describe("Document title"),
    content: z.string().optional().describe("Document body (Markdown supported)"),
    project: z.string().describe("Project ID or name"),
    folder: z.string().optional().describe("Folder (vault) ID — omit for project root"),
    draft: z.boolean().optional().describe("Create as draft (default: published)"),
    subscribe: z.string().optional().describe("Subscribe people (comma-separated names, emails, or IDs)"),
    no_subscribe: z.boolean().optional().describe("Create silently, without notifying anyone"),
    format: formatParam,
  },
  async ({ title, content, project, folder, draft, subscribe, no_subscribe, format }) => {
    const args = ["files", "documents", "create", "--project", project];
    if (folder) args.push("--vault", folder);
    if (draft) args.push("--draft");
    if (no_subscribe) args.push("--no-subscribe");
    else if (subscribe) args.push("--subscribe", subscribe);
    pushFormat(args, format);
    return ok(await runBasecamp(withText(args, title, content)));
  }
);

addTool("update_document",
  "Update an existing document's title or content. " +
  "Accepts a document ID or full Basecamp URL. " +
  "Content supports Markdown and replaces the full body — not an append. Partial update (title only or content only) is supported. " + MENTION_TAG_HINT,
  {
    id: z.string().describe("Document ID or full Basecamp URL"),
    project: z.string().optional().describe("Project ID or name (required when passing a bare ID)"),
    title: z.string().optional().describe("New title"),
    content: z.string().optional().describe("New body (Markdown supported; replaces existing content)"),
    format: formatParam,
  },
  async ({ id, project, title, content, format }) => {
    const args = ["files", "update", id];
    if (project) args.push("--project", project);
    if (title) args.push("--title", title);
    if (content) args.push("--content", content);
    pushFormat(args, format);
    return ok(await runBasecamp(args));
  }
);

addTool("list_uploads",
  "List uploaded files in a project's Docs & Files (uploads only, not documents or subfolders). " +
  "Returns file metadata including download URLs. " +
  "Omit folder for project root. Returns paginated results — check page.has_more.",
  {
    project: z.string().describe("Project ID or name"),
    folder: z.string().optional().describe("Folder (vault) ID — omit for project root"),
    all: z.boolean().optional().describe("Fetch all uploads; sets page.has_more=false"),
    limit: z.number().int().optional().describe("Max results"),
  },
  async ({ project, folder, all, limit }) => {
    const args = ["files", "uploads", "list", "--project", project];
    if (folder) args.push("--vault", folder);
    if (all) args.push("--all");
    else if (limit != null) args.push("--limit", String(limit));
    // CLI's own no-limit default is "fetch all" (0 = all), not a capped page.
    return ok(wrapPaginated(await runBasecamp(args), { all: all || limit == null, limit }));
  }
);

addTool("list_upload_versions",
  "List every version of an uploaded file. Replacing a file (see replace_upload) keeps the earlier copies " +
  "as versions of the same upload, so the upload ID stays stable while its contents change. " +
  "Each item is a version, not an upload: its id is a version ID and download_url points at that specific " +
  "version — exactly one item has current=true. Requires CLI v0.9.1+.",
  {
    id: z.string().describe("Upload ID or full Basecamp URL"),
    project: z.string().optional().describe("Project ID or name (required when passing a bare ID)"),
    all: z.boolean().optional().describe("Fetch all versions; sets page.has_more=false"),
    limit: z.number().int().optional().describe("Max results"),
  },
  async ({ id, project, all, limit }) => {
    const args = ["files", "versions", id];
    if (project) args.push("--project", project);
    if (all) args.push("--all");
    else if (limit != null) args.push("--limit", String(limit));
    // CLI's own no-limit default is "fetch all" (0 = all), not a capped page.
    return ok(wrapPaginated(await runBasecamp(args), { all: all || limit == null, limit }));
  }
);

addTool("replace_upload",
  "Replace an uploaded file with a new version from a local file path. The upload keeps its ID, URL and " +
  "comments; the previous file becomes a past version (list them with list_upload_versions). " +
  "Use this instead of a fresh upload when publishing a new build of the same file, so its published link " +
  "keeps working. Nobody is notified. The existing description carries forward unless description is given; " +
  "pass an empty string to clear it. Requires CLI v0.9.1+.",
  {
    id: z.string().describe("Upload ID or full Basecamp URL"),
    file: z.string().describe("Path to the local file to publish as the new version"),
    project: z.string().optional().describe("Project ID or name (required when passing a bare ID)"),
    base_name: z.string().optional().describe("Rename the file, without its extension — omit to keep the uploaded file's name"),
    description: z.string().optional().describe("New description (Markdown) — omit to carry the current one forward, empty string to clear it"),
    format: formatParam,
  },
  async ({ id, file, project, base_name, description, format }) => {
    const args = ["files", "replace", id, file];
    if (project) args.push("--project", project);
    if (base_name) args.push("--base-name", base_name);
    // Distinguish "not given" (carry forward) from an explicit empty string (clear).
    if (description !== undefined) args.push("--description", description);
    pushFormat(args, format);
    return ok(await runBasecamp(args));
  }
);

// ── SCHEDULE ──────────────────────────────────────────────────────────────────

addTool("list_schedule_entries",
  "List schedule entries in a project. For upcoming entries across all projects, use get_schedule instead. " +
  "Returns paginated results — check page.has_more.",
  {
    project: z.string().describe("Project ID or name"),
    all: z.boolean().optional().describe("Fetch all results; sets page.has_more=false"),
    limit: z.number().int().optional().describe("Max results"),
  },
  async ({ project, all, limit }) => {
    const args = ["schedule", "entries", "--project", project];
    if (all) args.push("--all");
    else if (limit != null) args.push("--limit", String(limit));
    // `schedule entries` fetches everything unless limited (--limit "0 = all").
    return ok(wrapPaginated(await runBasecamp(args), { all: all || limit == null, limit }));
  }
);

// ── CHAT ─────────────────────────────────────────────────────────────────────

addTool("list_chat_messages",
  "List recent messages in a project's Campfire CHAT (real-time, no subject/title). NOT message board posts. " +
  "For structured message board posts with subjects, use list_messages. " +
  "Returns the newest messages — check page.has_more. " +
  "Chat cannot be paged and has no all=true: raise limit (default 25) to reach older messages.",
  {
    project: z.string().describe("Project ID or name"),
    limit: z.number().int().optional().describe("Max results (default 25; all=true not available for chat)"),
    room: z.string().optional().describe("Campfire room ID (for projects with multiple rooms)"),
  },
  async ({ project, limit, room }) => {
    const args = ["chat", "messages", "--project", project];
    if (limit != null) args.push("--limit", String(limit));
    if (room) args.push("--room", room);
    // No --page and no --all for chat: a larger limit is the only way back. 25 is the CLI default.
    return ok(wrapPaginated(await runBasecamp(args), {
      limit: limit ?? 25,
      next: "raise limit to reach older messages (chat has no paging and no all)",
    }));
  }
);

addTool("post_chat_message",
  "Post a message to a project's Campfire chat. Sent as PLAIN TEXT — Markdown is not rendered, so write the line as you want it read. " +
  "@mentions are supported and make the CLI send the line as rich text.",
  {
    message: z.string().describe("Message text, plain (Markdown is not rendered; @mentions like [@Name](mention:SGID) are supported)"),
    project: z.string().describe("Project ID or name"),
  },
  async ({ message, project }) =>
    ok(await runBasecamp(withText(["chat", "post", "--project", project], message)))
);

// ── ASSIGNMENTS & REPORTS ─────────────────────────────────────────────────────

addTool("get_assignments",
  "Cross-project todo assignments FOR THE AUTHENTICATED USER (you). " +
  "Scope filters by time window. " +
  "Returns { items, count, page }. For scope='all' (default), each item has a `group` field: " +
  "'priorities' (starred / added to Up Next) or 'non_priorities'. Other scopes (due dates, completed) return a flat list with no `group` field. " +
  "Empty result means you have no todos in that scope — does not mean you have no todos at all. " +
  "For a different person's todos, use get_assigned_todos. " +
  "For overdue todos across all assignees, use get_overdue_todos.",
  {
    scope: z.enum(["all", "overdue", "due_today", "due_tomorrow", "due_later_this_week", "due_next_week", "due_later", "completed"])
      .optional()
      .describe("'all' (default), 'overdue', 'due_today', 'due_tomorrow', 'due_later_this_week', 'due_next_week', 'due_later', 'completed'"),
  },
  async ({ scope }) => {
    let raw;
    if (!scope || scope === "all") raw = await runBasecamp(["assignments"]);
    else if (scope === "completed") raw = await runBasecamp(["assignments", "completed"]);
    else raw = await runBasecamp(["assignments", "due", scope]);

    let parsed;
    try { parsed = JSON.parse(raw); } catch { return ok(raw); }

    const items = flattenGroupedResponse(parsed.data ?? parsed, "group");
    return ok(JSON.stringify({ items, count: items.length, page: { has_more: false } }, null, 2));
  }
);

addTool("get_assigned_todos",
  "Cross-project todos assigned to ANY person (not limited to yourself). " +
  "Pass assignee name/ID or 'me'. Returns { items, count, page } — a flat list, no priority/group field. " +
  "Use this for team-member overviews; use get_assignments for your own view (which does include a priorities/non_priorities group).",
  { assignee: z.string().optional().describe("Person name, ID, or 'me' (defaults to current user)") },
  async ({ assignee }) => {
    const args = ["reports", "assigned"];
    if (assignee) args.push(assignee);
    const raw = await runBasecamp(args);
    try {
      const parsed = JSON.parse(raw);
      const data = parsed.data ?? parsed;
      const items = Array.isArray(data) ? data : Array.isArray(data.todos) ? data.todos : [];
      return ok(JSON.stringify({ items, count: items.length, page: { has_more: false } }, null, 2));
    } catch {
      return ok(raw);
    }
  }
);

addTool("get_overdue_todos",
  "Get overdue todos across all projects and all assignees (not filtered to the current user). " +
  "For your own overdue todos only, use get_assignments with scope='overdue' instead. " +
  "Use assignee to filter by person (name, ID, or 'me'), and project to scope to one project. " +
  "Returns { items, count, page } — each item has a `lateness` field: " +
  "'under_a_week_late', 'over_a_week_late', 'over_a_month_late', or 'over_three_months_late'. " +
  "Basecamp's overdue report holds only its first page (the 15 most recently due); page.has_more and page.total say when more exist, " +
  "and project/assignee filter that page only. For every overdue todo use list_todos with overdue=true and all=true.",
  {
    project: z.string().optional().describe("Project ID or name"),
    assignee: z.string().optional().describe("Filter by assignee: person ID, full name, email, or 'me' (an ambiguous name is an error)"),
  },
  async ({ project, assignee }) => {
    // NOTE: `reports overdue` has no server-side --project filter (it's only an inherited
    // global flag the subcommand ignores) — project scoping is done client-side below, like assignee.
    const raw = await runBasecamp(["reports", "overdue"]);
    if (!assignee && !project) {
      try {
        const parsed = JSON.parse(raw);
        const items = flattenGroupedResponse(parsed.data ?? parsed, "lateness");
        return ok(JSON.stringify({ items, count: items.length, page: overduePage(parsed, false) }, null, 2));
      } catch {
        return ok(raw);
      }
    }

    // Match on a person ID only. A name is resolved by `people show`, which reports an ambiguous
    // or unknown name as an error — substring matching made "Jan" also match "Marjan".
    // Not `basecamp me` for "me": it returns { identity, accounts } — the Launchpad identity, whose
    // id is not the person id that appears in assignees. `people show me` resolves the account person.
    let matchId = null;
    if (assignee) {
      if (/^\d+$/.test(assignee)) matchId = assignee;
      else {
        const person = JSON.parse(await runBasecamp(["people", "show", assignee]));
        matchId = String((person.data || person).id);
      }
    }
    let projectId = null;
    if (project) [projectId] = await resolveProjectIds([project]);

    const envelope = JSON.parse(raw);
    const data = envelope.data || envelope;
    const filtered = {};
    for (const [key, todos] of Object.entries(data)) {
      if (!Array.isArray(todos)) { filtered[key] = todos; continue; }
      filtered[key] = todos.filter(t =>
        (!project || String(t.bucket?.id) === projectId || (t.bucket?.name || "").toLowerCase() === String(project).toLowerCase()) &&
        (!matchId || (t.assignees || []).some(a => String(a.id) === matchId))
      );
    }
    const items = flattenGroupedResponse(filtered, "lateness");
    return ok(JSON.stringify({ items, count: items.length, page: overduePage(envelope, true) }, null, 2));
  }
);

// Since basecamp/bc3#14519 Basecamp serves the overdue report a page at a time (15, 30, 50, 100),
// latest first, and `reports overdue` reads only the first (no --page; CLI v0.31.0). Until v0.31.0
// nothing said so and this tool claimed has_more: false on 15 of 93. The CLI now reports
// data.meta { truncated, total_count }. `todos list --overdue --all` returns every overdue todo,
// with a server-side --assignee, so that is where the rest is.
function overduePage(envelope, filtered) {
  const meta = envelope?.data?.meta ?? envelope?.meta;
  if (!meta?.truncated) return { has_more: false };
  return {
    has_more: true,
    ...(meta.total_count != null && { total: meta.total_count }),
    next_page: "this report has no next page; use list_todos with overdue=true and all=true (plus assignee/project) for every overdue todo",
    ...(filtered && { note: "project/assignee filtered only the report's first page, so matches beyond it are missing" }),
  };
}

addTool("get_schedule",
  "Get everything upcoming across all projects. For a single project's schedule, use list_schedule_entries. " +
  "Returns { data: { assignables, schedule_entries, recurring_schedule_entry_occurrences } } — " +
  "assignables are dated todos/cards, not calendar events, so it is not a flat entry list.",
  {},
  async () => ok(await runBasecamp(["reports", "schedule"]))
);

// ── NOTIFICATIONS ─────────────────────────────────────────────────────────────

addTool("list_notifications",
  "List your Basecamp notifications. Returns { data: { reads, unreads, bubble_ups_count, scheduled_bubble_ups_count }, page: { has_more } } — a structured inbox, not a flat list. " +
  "bubble_ups_count/scheduled_bubble_ups_count are counts only, not items — use basecamp_run [\"notifications\", \"bubbleups\"] to list them. " +
  "Paging covers READ notifications only: unreads are the same on every page, so never page to find more unreads. " +
  "The server returns at most 100 unreads; when page.unreads_capped is true there may be more unread notifications than listed. " +
  "page.has_more is null (unknown) for reads; increment page to fetch older read notifications.",
  { page: z.number().int().optional().describe("Page of READ notifications (default: 1); unreads repeat on every page") },
  async ({ page }) => {
    const args = ["notifications", "list"];
    if (page && page > 1) args.push("--page", String(page));
    const raw = await runBasecamp(args);
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return ok(raw); }
    // Since CLI v0.12.0 (basecamp-cli#799), --page pages reads only and the server caps unreads at
    // 100. `unreads_capped` is the CLI's own signal; a full list at exactly 100 is a lower bound.
    const unreadsCapped = parsed.data?.unreads_capped === true;
    parsed.page = {
      has_more: null,
      unreads_capped: unreadsCapped,
      note: "Increment page for older READ notifications; unreads are identical on every page." +
        (unreadsCapped ? " Unreads are capped at 100 by the server — more unread notifications may exist than are listed." : ""),
    };
    return ok(JSON.stringify(parsed, null, 2));
  }
);

addTool("mark_notifications_read",
  "Mark one or more notifications as read in parallel. " +
  "Returns { succeeded: [id, ...], failed: [{ id, reason, retryable, hint? }, ...] }. " +
  "Use page to match the page you listed notifications from (all IDs must be from the same page).",
  {
    ids: z.array(z.string()).min(1).describe("Notification ID(s)"),
    page: z.number().int().optional().describe("Page the notifications were listed on (default: 1)"),
  },
  async ({ ids, page }) => {
    const results = await Promise.allSettled(ids.map(id => {
      const args = ["notifications", "read", id];
      if (page) args.push("--page", String(page));
      return runBasecamp(args);
    }));
    return ok(JSON.stringify(collectResults(ids, results), null, 2));
  }
);

// ── SEARCH ───────────────────────────────────────────────────────────────────

addTool("search",
  "Full-text search across Basecamp content. " +
  "WARNING: bare search with no scopes or project_ids runs a global API call that is slow and may timeout — " +
  "always narrow with at least one of: scopes (content types), project_ids, or an explicit limit. " +
  "Prefer browse_content when the content type is known — it is exhaustive and faster. " +
  "Without scopes: returns { items, count, page } — check page.has_more. " +
  "With scopes: returns { scopes_searched, hits_by_scope, page, warnings }, one CLI search per scope, so each scope gets its own limit. " +
  "With project_ids: runs one search per project in parallel and merges results; per-project failures appear in warnings. " +
  "Each search is capped at limit (default 20); page.truncated names every search that had more, with its total.",
  {
    query: z.string().describe("Search query"),
    scopes: z.array(z.enum(["todo","message","comment","card","document","upload"]))
      .optional().describe("Content types to search, each filtered by the CLI. Returns hits grouped by type instead of a flat list."),
    project_ids: z.array(z.string()).optional().describe(
      "Limit search to these project IDs or names. Runs one search per project and merges results. " +
      "Failed projects are reported in warnings rather than aborting the whole search."
    ),
    all: z.boolean().optional().describe("Fetch all results; sets page.has_more=false"),
    limit: z.number().int().optional().describe("Max results per search (default 20)"),
    sort: z.enum(["relevance", "recency"]).optional().describe("Sort order: 'relevance' (default) or 'recency' (newest first)"),
  },
  async ({ query, scopes, project_ids, all, limit, sort }) => {
    // An empty project_ids means no project filter, not one search with a null target.
    const projects = project_ids?.length ? project_ids : null;
    const targets = projects ? await resolveProjectIds(projects) : [null];
    // The CLI caps every search at 20 unless told otherwise; its notice ("Showing 20 of 89")
    // is what tells a complete result from a cut one, so wrapPaginated reads has_more from it.
    const runs = (scopes ?? [null]).flatMap(scope => targets.map((pid, i) => ({ scope, pid, label: projects?.[i] ?? null })));
    const settled = await Promise.allSettled(runs.map(({ scope, pid }) => {
      const args = ["search"];
      if (pid) args.push("--project", pid);
      if (scope) args.push("--type", scope);
      if (all) args.push("--all");
      else if (limit != null) args.push("--limit", String(limit));
      if (sort) args.push("--sort", sort);
      return runBasecamp(withText(args, query));
    }));

    const warnings = [];
    const truncated = [];
    const results = runs.map((run, i) => {
      const r = settled[i];
      const where = [run.scope && `scope '${run.scope}'`, run.label && `project '${run.label}'`].filter(Boolean).join(" in ") || "search";
      if (r.status === "rejected") {
        warnings.push(`${where} failed: ${formatCliError(r.reason)}`);
        return { ...run, items: [] };
      }
      const wrapped = JSON.parse(wrapPaginated(r.value, { all, limit: limit ?? 20 }));
      const items = Array.isArray(wrapped.items) ? wrapped.items : [];
      if (wrapped.page?.has_more) {
        truncated.push({
          ...(run.scope && { scope: run.scope }),
          ...(run.label && { project: run.label }),
          shown: items.length,
          ...(wrapped.page.total != null && { total: wrapped.page.total }),
        });
      }
      return { ...run, items };
    });

    const page = {
      has_more: truncated.length > 0,
      ...(truncated.length && { truncated, next_page: "pass all=true, raise limit, or narrow the query" }),
      ...(!scopes && !projects && !all && limit == null && {
        note: "Unscoped search is capped at 20 results. Add scopes, project_ids, or an explicit limit to control.",
      }),
    };

    if (!scopes) {
      const items = results.flatMap(r => r.items);
      return ok(JSON.stringify({ items, count: items.length, page, ...(warnings.length && { warnings }) }, null, 2));
    }
    const hits_by_scope = Object.fromEntries(scopes.map(scope => [scope, results.filter(r => r.scope === scope).flatMap(r => r.items)]));
    return ok(JSON.stringify({
      scopes_searched: settled.some(r => r.status === "fulfilled") ? scopes : [],
      hits_by_scope,
      page,
      warnings,
    }, null, 2));
  }
);

// ── BROWSE BY TYPE ────────────────────────────────────────────────────────────

addTool("browse_content",
  "Browse content across all projects by type — more reliable than search for finding all items of a given type. " +
  "type is required: 'todo', 'message', 'document', 'comment', 'card', or 'upload'. " +
  "Scoped to a single project with project param. " +
  "Zero results means no content of that type was found — not a search miss. " +
  "Returns paginated results — check page.has_more. Use all=true to fetch exhaustively.",
  {
    type: z.enum(["todo", "message", "document", "comment", "card", "upload"])
      .describe("Content type to browse"),
    project: z.string().optional().describe("Project ID or name (omit for all projects)"),
    all: z.boolean().optional().describe("Fetch all results; sets page.has_more=false"),
    limit: z.number().int().optional().describe("Max results"),
    sort: z.enum(["updated_at", "created_at"]).optional().describe("Sort field (default: updated_at)"),
    status: z.enum(["active", "trashed", "archived"]).optional().describe("Status filter (default: active)"),
  },
  async ({ type, project, all, limit, sort, status }) => {
    const args = ["recordings", "list", "--type", type];
    if (project) args.push("--project", project);
    if (all) args.push("--all");
    else if (limit != null) args.push("--limit", String(limit));
    if (sort) args.push("--sort", sort);
    if (status) args.push("--status", status);
    return ok(wrapPaginated(await runBasecamp(args), { all, limit }));
  }
);

// ── TIMELINE ─────────────────────────────────────────────────────────────────

addTool("get_timeline",
  "Get recent activity. Omit project for account-wide timeline. " +
  "Default returns up to 100 events; use all=true to fetch everything (slow on large accounts). " +
  "Use since=<ISO timestamp> to fetch events from a specific point in time. " +
  "With since: limit is respected (has_more=true when more exist); use all=true to fetch exhaustively.",
  {
    project: z.string().optional().describe("Project ID or name (omit for account-wide)"),
    person: z.string().optional().describe("Person ID (filter to their activity)"),
    me: z.boolean().optional().describe("Show only your own activity"),
    limit: z.number().int().optional().describe("Max results (default: 100)"),
    all: z.boolean().optional().describe("Fetch all events (may be slow on large accounts)"),
    since: z.string().optional().describe(
      "ISO 8601 timestamp — return only events at or after this time. " +
      "Respects limit (default: all matching events). Use all=true to force exhaustive fetch."
    ),
  },
  async ({ project, person, me, limit, all, since }) => {
    const baseArgs = me ? ["timeline", "me"] : ["timeline"];
    if (project) baseArgs.push("--project", project);
    if (person) baseArgs.push("--person", person);

    if (!since) {
      if (all) baseArgs.push("--all");
      else if (limit != null) baseArgs.push("--limit", String(limit));
      return ok(wrapPaginated(await runBasecamp(baseArgs), { all, limit }));
    }

    // since mode. The CLI has no since filter for timeline and refuses --page above 1 (CLI v0.18.0),
    // so widen the window instead: fetch the newest 100, 500, 2500, then everything, until the
    // oldest event fetched predates since or the timeline runs out. Events are newest-first.
    const sinceDate = new Date(since);
    if (Number.isNaN(sinceDate.getTime())) {
      return fail(`since "${since}" is not a timestamp — pass ISO 8601, e.g. 2026-10-01 or 2026-10-01T09:00:00Z`);
    }
    const collected = [];
    const warnings = [];
    let hitLimit = false;
    let truncated = false;

    for (const window of [100, 500, 2500, "all"]) {
      const windowArgs = window === "all" ? [...baseArgs, "--all"] : [...baseArgs, "--limit", String(window)];
      let parsed;
      try {
        parsed = JSON.parse(await runBasecamp(windowArgs));
      } catch (e) {
        // A failed fetch stops with whatever the previous window held. Say so rather than
        // returning a short list that looks complete.
        warnings.push(`timeline fetch of ${window} events failed: ${e instanceof SyntaxError ? "unparseable output" : formatCliError(e)}`);
        truncated = true;
        break;
      }
      const items = Array.isArray(parsed.data) ? parsed.data : Array.isArray(parsed) ? parsed : [];
      collected.length = 0;
      for (const item of items) {
        if (new Date(item.created_at) < sinceDate) continue;
        collected.push(item);
        if (!all && limit != null && collected.length >= limit) { hitLimit = true; break; }
      }
      const reachedSince = items.length && new Date(items[items.length - 1].created_at) < sinceDate;
      const exhausted = window === "all" || items.length < window;
      if (hitLimit || reachedSince || exhausted) break;
    }

    return ok(JSON.stringify({
      items: collected,
      count: collected.length,
      page: { has_more: hitLimit || truncated, since_applied: since },
      ...(warnings.length && { warnings }),
    }, null, 2));
  }
);

// ── PEOPLE ───────────────────────────────────────────────────────────────────

addTool("list_people",
  "List people in the account or on a specific project. Returns paginated results — check page.has_more.",
  {
    project: z.string().optional().describe("Project ID or name (omit for all account members)"),
    all: z.boolean().optional().describe("Fetch all results; sets page.has_more=false"),
    limit: z.number().int().optional().describe("Max results"),
  },
  async ({ project, all, limit }) => {
    const args = ["people", "list"];
    if (project) args.push("--project", project);
    if (all) args.push("--all");
    else if (limit != null) args.push("--limit", String(limit));
    // CLI's own no-limit default is "fetch all" (0 = all), not a capped page.
    return ok(wrapPaginated(await runBasecamp(args), { all: all || limit == null, limit }));
  }
);

addTool("get_me", "Get current authenticated user details",
  {},
  async () => ok(await runBasecamp(["me"]))
);

// ── AUTH ─────────────────────────────────────────────────────────────────────

addTool("auth_status", "Check Basecamp authentication status and active account",
  {},
  async () => ok(await runBasecamp(["auth", "status"]))
);

// ── PROJECT OVERVIEW ──────────────────────────────────────────────────────────

addTool("get_project_overview",
  "Get a full overview of a project: open todos, recent messages, and cards — all in one call.",
  {
    project: z.string().describe("Project ID or name"),
    todo_status: z.enum(["completed", "incomplete"]).optional().describe("Filter todos by status (default: incomplete)"),
  },
  async ({ project, todo_status }) => {
    const todoArgs = ["todos", "list", "--project", project, "--all", "--status", todo_status ?? "incomplete"];

    const [todos, messages, cards] = await Promise.allSettled([
      runBasecamp(todoArgs, { markdown: true }),
      runBasecamp(["messages", "list", "--project", project], { markdown: true }),
      runBasecamp(["cards", "list", "--project", project], { markdown: true }),
    ]);

    const section = (title, result) => result.status === "fulfilled"
      ? `## ${title}\n\n${result.value}`
      : `## ${title}\n\n_Error: ${result.reason?.stderr?.trim() || result.reason?.stdout?.trim() || result.reason?.message}_`;

    return ok([
      section(todo_status === "completed" ? "Completed Todos" : "Open Todos", todos),
      section("Messages", messages),
      section("Cards", cards),
    ].join("\n\n---\n\n"));
  }
);

// ── ESCAPE HATCH ─────────────────────────────────────────────────────────────

addTool("basecamp_run",
  "LAST RESORT: run any basecamp CLI command not covered by a specific tool. " +
  "Always prefer the specific tools above. Only use this for: gauges, lineup, check-ins, " +
  "webhooks, subscriptions, templates, " +
  "accounts, schedule create/update, todos position/sweep, messages pin/publish, " +
  "timesheet, forwards, boost/reactions, tools (project dock), attachments download. " +
  "Do NOT pass --json or --md yourself — they are appended automatically. " +
  "Pass args as an array, e.g. [\"gauges\", \"list\"] or [\"checkins\", \"questions\", \"--project\", \"MyProject\"].",
  {
    args: z.array(z.string()).describe(
      "CLI arguments after 'basecamp'. Examples: " +
      "[\"gauges\", \"list\"], " +
      "[\"lineup\", \"list\"], " +
      "[\"checkins\", \"questions\", \"--project\", \"MyProject\"], " +
      "[\"templates\", \"list\"], " +
      "[\"webhooks\", \"list\", \"--project\", \"MyProject\"], " +
      "[\"timesheet\", \"report\"], " +
      "[\"forwards\", \"list\", \"--project\", \"MyProject\"]"
    ),
    markdown: z.boolean().optional().describe("Use --md (Markdown) output instead of --json"),
    jq: z.string().optional().describe("JQ expression to filter the JSON output, e.g. '.[].title'"),
  },
  async ({ args, markdown, jq }) =>
    ok(await runBasecamp(args, { markdown: markdown ?? false, jq: jq ?? null }))
);

// ── START ────────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
