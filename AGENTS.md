# basecamp-cli-mcp

**basecamp-cli-mcp** is a local MCP server that wraps the [Basecamp CLI](https://github.com/basecamp/basecamp-cli) so that Claude Desktop and Cowork can interact with Basecamp via MCP tools.

**The Basecamp skill** is the official skill that ships inside the same CLI repo (`skills/`). It guides Claude Code to use the CLI directly via bash — no MCP involved. Claude Code has terminal access; Claude Desktop and Cowork do not, which is why basecamp-cli-mcp exists.

## Primary goal

Full Basecamp API coverage as well-typed MCP tools with a consistent, agent-oriented interface. All tools are thin wrappers around the `basecamp` CLI binary — no business logic, no data transformation beyond what the CLI already provides.

The Basecamp skill is a reference point — useful for checking gaps and as an upstream PR target — but not the ceiling. This server goes beyond it deliberately.

## Design goals

**Consistent interface.** Every list tool returns the same pagination shape (`{ items, count, page: { has_more } }`). Every bulk operation returns the same partial-success shape (`{ succeeded, failed }`). Agents can rely on these shapes without inspecting individual tool responses.

**Explicit errors.** Never silent failure. When an operation partially fails, the response names which items failed and why. When a tool call is wrong (wrong ID type, unsupported operation), the error says so directly. Agents should never have to guess whether something worked.

**Speed.** Bulk operations run in parallel via `Promise.allSettled`. Per-project search runs one CLI call per project concurrently. No sequential loops where parallel is safe.

This depends on one non-obvious mechanism: **concurrent `basecamp` processes cannot all read the credential store.** On macOS the keychain read races — exactly one process wins and the rest exit `auth_required` (measured on CLI v0.9.1: 7 of 8 failed at 8-way fan-out, 0 of 4 sequential). `runBasecamp` therefore fetches the token once behind a single-flight promise and hands it to every child via `BASECAMP_TOKEN`, which bypasses the keychain. Do not remove that, and do not add a CLI call path that skips `runBasecamp` — parallelism silently degrades to a ~1/N success rate, which reads as a Basecamp outage rather than a local bug.

**No CLI aliases.** Always call the canonical `group subcommand` form and the full flag name (e.g. `todos create`, `--project`), never a shortcut or alias (e.g. bare `todo`, `--in`). Aliases are more likely to be deprecated or removed between CLI versions than the group noun they alias — the v0.8.0 removal of bare shortcuts (`todo`, `message`, `card`, `comment`, `done`, `reopen`) broke six tools that used them, while the group-noun forms (`todos create`, `todos complete`, etc.) were untouched. Canonical forms are also self-documenting in a diff or log, where an alias like `--in` reads ambiguously next to `--project`.

**Enforced throughout as of 2026-08-28** ([#6](https://github.com/dyve/basecamp-cli-mcp/issues/6)). The retroactive cleanup renamed 36 `--in` to `--project` and moved 2 invocations off the `docs` command tree onto `files` (`create_document`, `update_document`). `src/index.js` now contains neither form anywhere — including inside tool descriptions, where the `basecamp_run` examples had been teaching agents the alias. A grep for `--in` or a `docs` invocation is a regression.

Note that `docs` was never an alias in the cobra sense: `basecamp files --help` reports `ALIASES: files, file`, while `basecamp docs --help` reports `ALIASES: docs, documents`. They are two separately registered trees with identical subcommands (verified by diffing their help output, and that of `update` and `documents create`). Only `files` appears in the top-level `basecamp --help`, which is what makes it the canonical one.

## Scope policy

The baseline is parity with the Basecamp skill. Any tool that goes beyond that baseline is an **explicit extension** — a deliberate decision because the CLI supports it and it is useful in agent workflows.

Do not add extensions opportunistically. If the CLI supports something the official skill does not, make a deliberate decision before adding it.

## Explicit extensions over the official Basecamp skill

These features go beyond (or improve on) what the official `skills/basecamp/SKILL.md` documents. Candidates for an upstream PR are marked **[PR candidate]**.

### 1. Pagination metadata on every `list_*` response **[PR candidate]**

Every list tool wraps its response in `{ items, count, page: { has_more, [total], [next_page], [note], [notice] } }`.

- `has_more: false` when `--all` was used, the list is empty, or the CLI's own notice says every item was shown → safe to claim completeness
- `has_more: true` when the CLI's notice reports a cut ("Showing 20 of 89" also sets `total: 89`), or count reached the limit → more exist; `next_page` says how to get them
- `has_more: null` when nothing tells → adds a `note` to pass `all=true`

**There is no next page to request.** Since CLI v0.18.0 nearly every list command refuses `--page` above 1, and `--page` together with `--limit`. Measured: only account-wide `todos list` and `notifications list` still page. So `all=true` is the way to the rest, and `page` is offered only by `list_todos` (account-wide), `list_notifications` and `mark_notifications_read`. `search` and `list_chat_messages` have no `--page` at all; chat has no `--all` either, so a larger `limit` is its only way back.

**Why:** an LLM reading a raw list with no `has_more` signal will make false completeness claims ("you have 12 open todos") on a partial page.

### 2. Docs & Files write tools

The official skill covers read operations only. Added:

- `create_document` — creates a new document; supports draft, subscribe, folder placement
- `update_document` — updates title or content; accepts ID or Basecamp URL
- `list_upload_versions` — an upload's version history (CLI v0.9.1+)
- `replace_upload` — publishes a new version of an existing upload, keeping its ID, URL and comments (CLI v0.9.1+)

Creating an upload has no dedicated tool — use `basecamp_run ["files", "uploads", "create", "<path>", "--project", "<id>"]`.

### 3. `browse_content` — reliable type-based browsing **[PR candidate]**

Wraps `recordings list --type TYPE`. Unlike `search`, it is exhaustive for a given type and project — zero results means zero items, not a search miss.

### 4. Bulk operations with partial-success shape

`move_cards`, `complete_todos`, `reopen_todos`, `assign_todos`, and `mark_notifications_read` accept arrays and run in parallel via `Promise.allSettled`. Each returns `{ succeeded: [ids], failed: [{ id, reason, retryable, hint? }] }`. `retryable` is the CLI's own classification (see **Errors** below), so an agent can re-run only the transient failures.

`assign_todos` accepts a per-item shape `{ id, assignee_ids[], due_date? }` so each todo can have independent assignees and an optional due date update in one call.

### 5. `--comments` on show tools

`--comments` / `--all-comments` / `--no-comments` flags landed on typed show commands in CLI v0.8.0 (not present in v0.7.2). With `--json`, comments are still opt-in — pass `--comments` explicitly to get a `comments` field on the show response. `list_comments` remains the way to page through more than the default 100.

### 6. Card update and card steps

`update_card` and the full step lifecycle (`list_steps`, `create_step`, `complete_step`, `uncomplete_step`, `update_step`, `move_step`, `delete_step`) are not in the official skill reference.

`cards steps <card_id>` does not auto-resolve the project the way `todos show`/`cards show` do — an explicit `--project` is required (confirmed still true on CLI v0.9.1). Our tools always pass it. There is also no `cards step show` subcommand (confirmed still absent on v0.9.1) — the only way to get a single step's details is `cards steps <card_id> --project <project>` and filtering the returned array for the matching step ID (`type: "Kanban::Step"`).

### 7. Scoped and project-filtered search

Bare `search(query)` with no constraints regularly hits the 30-second timeout. The MCP applies a default limit of 20 and adds a `page.note` warning. Callers should supply explicit constraints:

- `scopes` — limit to content types; runs as a single CLI call with client-side grouping
- `project_ids` — parallel per-project calls, more resilient to timeouts
- `limit` — explicit bound as a last resort

Prefer `browse_content` when the content type is known.

### 8. No silent truncation in `show` commands

CLI `show` commands return full body fields. Verified at ~20 KB. No `truncated` signal needed.

### 9. Disambiguated tool descriptions

The MCP tool descriptions must disambiguate sibling tools from schema alone — an agent has no way to run `--agent --help` at decision time. Key disambiguation:

- `get_assignments` vs `get_assigned_todos`: self vs. any-person scope
- `list_messages` vs `list_chat_messages`: message board vs. Campfire chat
- `list_comments` / `add_comment`: explicitly names todos, messages, cards, documents, and uploads as valid targets

---

## Architecture

```
AI agent (Claude Desktop / Cowork)
    └── MCP tools (this server)
            └── basecamp CLI binary
                    └── Basecamp REST API
```

Single file: `src/index.js`. All tools registered with `addTool(name, description, schema, handler)`.

`scripts/mcp-call.mjs` is the only other executable — a dependency-free stdio MCP client for calling one tool by hand (`node scripts/mcp-call.mjs <tool> '<json>'`, or `--list`). Use it to verify a change end to end through the server rather than by running the CLI directly, which skips every wrapper this project exists to provide. It inherits `BASECAMP_BIN`, so a stub binary emitting a chosen error envelope and exit code covers the failure paths live data will not produce on demand.

## Key behaviors for agents

**Pagination:** every `list_*` response includes `page.has_more`. Do not claim completeness unless it is `false`.

**Output format:** default is `--json`. Pass `markdown: true` for human-readable output. Pass a `jq` expression to filter inline — do not pipe to external `jq`.

**URLs:** most tools accept an ID or a Basecamp URL. Call `parse_url` first when you receive a URL — it is local-only (pure regex, no API call). For non-project resources, `basecamp show <URL>` fetches in one call without a separate `parse_url` step.

**@mentions:** use `[@Name](mention:SGID)` — deterministic, no extra API calls — in comments, messages and cards. To-do descriptions and documents do not resolve it ([basecamp-cli#1041](https://github.com/basecamp/basecamp-cli/issues/1041); documents verified the same on v0.31.0): it is stored as plain text with no warning. There, write the bare `<bc-attachment sgid="SGID" content-type="application/vnd.basecamp.mention"></bc-attachment>`, which Basecamp expands. The SGID is `attachable_sgid` from `people show`; `people list` does not return it.

**`basecamp_run`:** last resort for operations without a specific tool: gauges, lineup, check-ins, webhooks, subscriptions, templates, accounts, schedule create/update, todos position/sweep, messages pin/publish, timesheet, forwards, boost/reactions, attachments download. Do not pass `--json` or `--md` — appended automatically.

**CLI introspection:** `basecamp <cmd> --agent --help` returns structured JSON with subcommands and flags. Use via `basecamp_run` to discover flags for anything not covered by a specific tool.

**Rich text:** since CLI v0.12.0 every rich-text field is read as Markdown unless `--format html` is passed — HTML is no longer detected and passed through. The ten tools that send a body or description take an optional `format: "markdown" | "html"`. An agent writing back an HTML body it read from a show tool must pass `format: "html"`, or Markdown syntax inside it is reinterpreted (indented lines become code blocks, `# x` a heading). Chat posts are plain text and take no format. Since CLI v0.16.0 a URL alone on its own line in Markdown becomes an embed (video, chart) when Basecamp can embed it; put a URL inside a sentence to keep it a plain link. Since CLI v0.27.0 `<details>`/`<summary>` written inside Markdown are kept as a fold, so no `format: "html"` is needed for one.

**Errors:** the CLI prints its error envelope — `{ ok: false, error, code, retryable, hint?, meta: { request_id } }` — to **stdout**, not stderr, and exits with the code matching `code`. Tool errors are returned as `Basecamp error [<code>/exit <n>]: <message>`, followed by our remediation hint for the code, then the CLI's own `hint` (often the exact recovery command), and the request ID where available; bulk tools put the CLI's hint in `failed[].hint`; the label gains `, retryable` when the CLI classifies the failure as transient. `retryable: false` means no known reason a retry would help, not proof the failure is permanent — so it is never printed. (`retryable` is CLI v0.10.0+.)

| Exit | Code | Meaning |
| ---- | ---- | ------- |
| 0 | — | success |
| 1 | `usage` | invalid arguments or flags |
| 2 | `not_found` | resource not found |
| 3 | `auth_required` | not authenticated |
| 4 | `forbidden` | access denied (scope issue) |
| 5 | `rate_limit` | rate limited (429) |
| 6 | `network` | connection/DNS/timeout error |
| 7 | `api_error` | server returned an error |
| 8 | `ambiguous` | a name matched several records |
| 9 | `validation` | validation error (422) — CLI v0.9.1+ |
| 10 | `limit_exceeded` | account limit reached (507) — CLI v0.9.1+ |

Codes 9 and 10 are new in CLI v0.9.1; on earlier versions both collapsed into `api_error`/7. Because *every* failure arrives as JSON on stdout, code that tolerates a nonzero exit (the `lenient` option in `runBasecamp`) must check `ok !== false` before treating the payload as data — otherwise a failed call is indistinguishable from an empty result.
---

## Maintenance

"Maintenance" on this repo means three checks, in this order, as **separate commits**: npm dependencies, Basecamp CLI version, and this server's tools against that CLI. Never bundle a dependency bump with a CLI audit — two independent failure sources make a broken tool ambiguous to diagnose.

### 0. Check for work already in flight

```bash
gh pr list --state open
git branch -a --no-merged main
```

`git log` on `main` is not the state of this project. An audit can be finished and still be invisible there, sitting in an unmerged PR — read the open PRs before auditing anything, and rebase or close them as part of the pass rather than around it.

This step exists because skipping it cost a full duplicated audit. The v0.9.1 pass of 2026-08-16 landed as an unmerged stack (#3 → #4 → #5); the pass in #10 checked only `main`, concluded the audit had never closed, and redid it from scratch. The repeat missed a bug #3 had already found (`lenient` mode accepting `{ ok: false }` error envelopes as data), re-derived a `get_schedule` finding #5 already had, and — because a duplicate write-up reads as redundant — nearly discarded #5 wholesale, including the response-shape check in step 3 below that #10 had no equivalent of.

### 1. Dependencies

```bash
npm outdated
```

- **Minor/patch:** bump, then smoke-test (start the server, call a few tools). Read the `@modelcontextprotocol/sdk` release notes for protocol changes and deprecations — do not blind-bump it.
- **Major:** its own branch and PR, never bundled. Check the SDK's declared `zod` range (`dependencies` + `peerDependencies` in `node_modules/@modelcontextprotocol/sdk/package.json`) before touching `zod` — the SDK constrains it, and every tool schema in `src/index.js` depends on it.

### 2. Basecamp CLI version

Three values must agree; check all three, not just the first:

```bash
basecamp --version                                    # installed
gh release list --repo basecamp/basecamp-cli --limit 5 # latest published
grep -n 'v0\.' README.md                              # floor this repo declares
```

Install the latest, then continue to step 3 if the version moved. If installed already equals latest **and** equals the declared floor, maintenance is a no-op for the CLI.

### 3. Audit the tools against the CLI

This is where every real breakage has come from (v0.8.0 killed six tools, v0.9.0 broke three more). It is a mechanical sweep, not a keyword search.

**Read the full commit range, not the release notes.** GitHub release notes are generated from PR titles and undercount severely — v0.9.1's notes listed two PRs, one of which silently absorbed `basecamp-sdk` v0.13.0 → v0.14.0 (partial-update semantics on documents, card steps, schedule, todolist groups, webhooks, plus two new exit codes).

```bash
gh api repos/basecamp/basecamp-cli/compare/vOLD...vNEW --jq '.commits[].commit.message'
```

SDK-absorption commits describe their silent breaks explicitly. Read them in full.

**Sweep every invocation.** For each distinct `group subcommand` pair actually used in `src/index.js`, run `basecamp <group> <subcommand> --help` live and diff the flags and positional args against what the code sends. Do not grep the changelog for its own wording and conclude "no usage found" — that exact shortcut shipped six dead tools in the v0.8.1 audit. The removed commands (`todo`, `message`, `card`, `comment`, `done`, `reopen`) were never named in the code the way the changelog named them.

A flag does not have to disappear to break a call. It can become positional (`reports assigned --assignee` → positional `person`), or stay accepted and be silently ignored (`reports overdue --project` is an inherited global the subcommand never consumes — a bogus project ID returns the same unfiltered result as no filter).

**Live-test in the sandbox.** `--help` cannot catch behavioral or performance regressions. The `get_assignments` bug (an unbounded per-item enrichment subprocess succeeding on 4/161 calls against real account data) appeared in no changelog at all. Exercise changed tools end to end against the sandbox project, then clean up with `recordings trash`.

Prioritize **partial updates**. A field turning into a pointer inside the SDK is invisible at the CLI surface and fails destructively — a title-only update can null the body. Verify both directions: update one field, confirm the others survive.

**Verify the response shape, not just the flags and the exit code.** Shape changes are what actually break this server, because tools parse the envelope: `todos list` gaining bucket grouping, `reports assigned` regrouping, `UpcomingScheduleResponse` renaming its container to `assignables`. A tool that passes the CLI response straight through survives all of these; one that counts, filters or flattens does not — so the sweep must cover what each tool *does with* the response, not only the arguments it sends.

**Check new surface, not just breakage.** New CLI commands either get a tool or get recorded in the CHANGELOG's deferred list with a reason. See the "Not wired up as dedicated tools" entries — re-triage them each pass rather than letting them rot.

### 4. Close the loop

An audit that does not update the record is not finished. The v0.9.1 audit ran on 2026-08-16 and left `README.md` and `CHANGELOG.md` still claiming v0.9.0.

- Bump the CLI floor in `README.md`.
- Add a `CHANGELOG.md` entry naming the **exact** version verified against, including a "Verified correct, not a bug" section — negative results are the expensive part of the audit and must not be re-derived next time.

---

## Planned retirement: `basecamp mcp`

Since CLI v0.10.0 the CLI ships its own MCP server (`basecamp mcp`: 17 gateway tools over 276 actions, `--read-only`, `--domains`). It removes the reason this project exists: a gap analysis on CLI v0.13.2 (2026-10-13) found that Claude Desktop can launch it directly — verified by starting `/opt/homebrew/bin/basecamp mcp` with only `HOME`, `USER` and `PATH=/usr/bin:/bin` and making authenticated calls. **Decision: adopt it and retire this server**, once the gaps that make its writes unsafe are fixed upstream:

- [basecamp-cli#895](https://github.com/basecamp/basecamp-cli/issues/895) — `replace_todo` / `replace_document` clear every field left out; a title-only edit wiped a to-do's description, due date and assignees (verified in Sandbox). Blocker.
- [basecamp-cli#896](https://github.com/basecamp/basecamp-cli/issues/896) — rich text is stored as literal Markdown, no conversion. Blocker for agent-written content.
- [basecamp-cli#897](https://github.com/basecamp/basecamp-cli/issues/897) — `next_page` never ends and the list shape varies. Not a blocker; agents can stop on an empty page.

**Re-tested on CLI v0.22.0 (2026-10-31): all three still reproduce.** A title-only `replace_todo` cleared description, due date and assignees. A Markdown description was stored literally. `list_projects` over 132 projects gave pages of 15/30/50 as `{ results, next_page }`, the last page (37) as a bare array, and empty pages with an ever-increasing `next_page` after that. No maintainer has responded since filing. On 2026-10-31 each issue got a comment with a fix idea (no PR offered):
- **#895:** the model already marks the six affected operations with `x-basecamp-write-semantics: { clearsOmitted: true }`, so the gateway could read, merge and write for all of them, as the SDK's merge-safe update does.
- **#896:** mark rich-text fields in the model and run them through the CLI's Markdown conversion, with a `format` param.
- **#897:** always return `{ results, next_page }`, with `next_page: null` when there is no `next` link.

Re-check these issues for replies on each CLI maintenance pass, and [basecamp-cli#1041](https://github.com/basecamp/basecamp-cli/issues/1041) (mentions in to-do descriptions): once it closes, the `MENTION_TAG_HINT` workaround in `src/index.js` can go.

Until #895 and #896 close: use `basecamp mcp --read-only` for reads and this server for writes. **This server gets fixes only — no new tools.** New CLI surface (`files move`, `subtasks`, message categories) is already in the gateway; do not wire it up here. Other gaps found, accepted as the cost of adopting: IDs only (no names, URLs or `me`), no local file upload, no bulk partial-success shape, plain-text errors with no `code`/`retryable`, destructive actions (`trash_project`, deletes) sharing a tool — and so a Desktop "always allow" — with reads.

When both blockers close: re-test them in Sandbox, drop `--read-only`, remove this server from the Desktop config, and archive the repo.

## Known gaps

Open issues, so these do not live only in a chat log or a changelog entry:

- [#14](https://github.com/dyve/basecamp-cli-mcp/issues/14) — fan-out can now reach Basecamp's own concurrency limit. The keychain race #10 fixed was accidentally throttling it; the ceiling is no longer local. Unbounded in the bulk tools and `search`. Partly relieved upstream: since CLI v0.12.0 (basecamp-cli#712) the CLI queues for its own limit of 10 concurrent processes instead of failing — a 15-way parallel `search` succeeded 15/15 on v0.13.2 — but it gives up after a shared 10 s wait, so a large enough batch still fails, now as `rate_limit` with `retryable: true`.
- [#7](https://github.com/dyve/basecamp-cli-mcp/issues/7) — no tool creates an upload, so `replace_upload` has no counterpart. Deliberate under the scope policy, not an oversight.
- [#8](https://github.com/dyve/basecamp-cli-mcp/issues/8) — standing list of CLI commands reachable only via `basecamp_run`.

`delete_project` is excluded by design. Not a gap — do not add it.
