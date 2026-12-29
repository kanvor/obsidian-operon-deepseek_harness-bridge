# Technical description — Obsidian × Operon bridge for DeepSeek Harness

Version 0.1.0 · December 2026 · MITNC-1.1

A DeepSeek Harness (DSH) bundle plugin. It registers tools that let a DSH agent
work with an Obsidian vault and the Operon tasks stored in its Markdown files.

- [Slovenský technický popis](TECHNICAL.sk.md)
- [README (EN)](../README.md) · [README (SK)](../README.sk.md)

## 1. Repository layout

| file | role |
|---|---|
| `index.js` | the whole plugin (~53 kB, one ESM module, no dependencies) |
| `package.json` | bundle manifest: `dsh.bundle.patch → ./cordis.patch.yml`, exports `index.js`, `locale`, `icon` |
| `cordis.patch.yml` | bundle patch — inserts the plugin rows with `config` (one row = one vault) |
| `locale/en.json`, `locale/sk.json` | plugin title and description for the DSH Plugins UI |
| `icon.svg` | plugin icon |
| `test-local.mjs` | read-only smoke test against the live vault with a mock `ctx` |
| `docs/TECHNICAL.md`, `docs/TECHNICAL.sk.md` | this description in English / Slovak |
| `README.md`, `README.sk.md` | overview, install, configuration, limitations |

The module exports:

```js
export const name = 'obsidian-operon-tools'
export const inject = ['tools']
export function apply(ctx, rawConfig) { … return { registered } }
```

`apply` creates one runtime per instance (`createRuntime(rawConfig)`), registers
the tools with `ctx.tools.register({name, description, parameters, timeoutMs,
output, execute})` and climbs `registered` (the list of registered names).

## 2. Architecture and data flow

```
                    DSH agent
                       │  tool call (JSON args)
                       ▼
        ┌──────────────────────────────┐
        │  obsidian-operon-tools       │  one instance per vault
        │  index.js (ESM, no deps)     │  + optional toolPrefix
        └───────┬───────────────┬──────┘
                │               │
      child_process.spawn  child_process.spawn
                │               │
                ▼               ▼
      Obsidian CLI        operon CLI (JSON)
      (running app)       (Operon Runtime plugin in Obsidian)
                │               │
                └──── vault ────┘
                 notes + tasks = the same Markdown files
```

- **One instance = one vault.** `vaultPath` is the vault root. A second vault is
  a second row in `cordis.patch.yml` (same module, different `id` and `config`).
- **No direct file mutation.** Notes are read with `fs.readFile`; writes to notes
  go through Obsidian CLI (`property:set`, `command`). Tasks are only changed
  through the `operon` CLI (Agent Runtime) — never by editing Markdown.
- **Stateless.** The plugin holds only per-process caches (catalog for 5 min,
  resolved vault name, daily-notes config). Nothing is persisted.
- **Processes** are started with `spawn(bin, args)`; `exec.signal` aborts them,
  a timer enforces `timeoutMsObsidian` / `timeoutMsOperon`, stdout/stderr are
  collected and clipped to `maxOutputChars`.

### CLI invocation details

- **Obsidian CLI:** the vault name is resolved from `basename(vaultPath)`
  (NFC-normalized comparison against a directory entry in its parent, so it
  works with macOS NFD names) and passed first: `vault=<name> …`.
  Examples: `obsidian vault=<vault-name> search query=Operon limit=3 format=json`,
  `obsidian vault=… backlinks path=Notes/Example.md format=json`,
  `obsidian vault=… tabs ids`, `obsidian vault=… property:set name=… value=… path=…`.
- **Operon CLI:** `operon <command> … --json --profile <operonProfile>`.
  `operon plan show|apply|recover|discard` **do not accept `--profile`** — the
  plugin omits it for those (enforced in `operon_do`, `operon_plan_recover`).
- Typed reads use a JSON request on stdin (`--input - --json`):

```json
{ "contractVersion": 1, "requestId": "q-…", "kind": "task-query",
  "consistency": "live-verified", "limit": 5,
  "filters": { "checkbox": ["open"] } }
```

`task-query` filters used by the tools: `checkbox: ["open"|"done"|"cancelled"]`,
`statusIds: [...]`, `parentOperonId`, `text`, `filePath`, `due: {from, to}`,
`cursor`. Result: `result.tasks[]`, `result.page {actualCount, returnedCount,
truncated, nextCursor}`, `result.contextRevision`.

`operon_get` with `includeFields: true` uses a typed `task-get` request with
`selector: {kind: "operon-id", operonId}` and
`include: ["writable-fields", "reminder-items"]`.

The envelope is the CLI's usual one: `ok`, `result`, `failure.error {code,
reason, action, retryable}`, `warnings[]`, `timing`, `client.planRef`,
`recovery.planRef`.

## 3. Requirements and tested environment

| component | tested |
|---|---|
| macOS | 27.2.1, arm64 (no macOS-only API used; Linux expected to work) |
| DeepSeek Harness | 0.3.0-rc.4 (Electron 44.11.5, Node 24.22.3) |
| Obsidian | 1.15.1 with the official Obsidian CLI |
| Operon plugin | 4.11.1 → 4.11.3 (API 1, 59 capabilities) |
| operon CLI | `@stratejya/operon-cli` 1.3.2 |
| Node.js | 24 (built-ins only: `node:child_process`, `node:fs/promises`, `node:fs`, `node:path`, `node:os`) |

The plugin declares `inject: ['tools']` and needs the DSH tools service. It
requires `obsidian` and `operon` binaries on the host and Obsidian running.

## 4. Configuration reference

`config` in `cordis.patch.yml` row (all keys optional except `vaultPath` in
practice):

| key | default | description |
|---|---|---|
| `vaultPath` | `~/ObsidianVault` | vault root; all path arguments are resolved inside it |
| `obsidianBin` | `/usr/local/bin/obsidian` | official Obsidian CLI |
| `operonBin` | `/opt/homebrew/bin/operon` | Operon CLI |
| `operonProfile` | `main` | `operon profile list` alias |
| `timeoutMsObsidian` | 15000 | subprocess timeout |
| `timeoutMsOperon` | 30000 | subprocess timeout |
| `maxOutputChars` | 14000 | output clip length |
| `denyGlobs` | see below | globs of paths that are never read or returned |
| `commandAllowlist` | `["operon:rebuild-index", "operon:show-index-stats"]` | the only ids `obsidian_command` accepts |
| `disabledTools` | `[]` | hide named tools of this instance |
| `toolPrefix` | `''` | prefix put in front of every registered tool name |

Default denyGlobs: `.obsidian/plugins/**/data.json`, `.env`, `.trash/**`,
`copilot/copilot-conversations/**`, `.opencode/**`, `.copilot/**`.

### Multiple vaults / `toolPrefix`

DSH resolves a tool by name inside one scope. Two definitions with the same name
fail as `INVALID_TOOL_COMPOSITION`, so the second instance must register
different names — `toolPrefix` is prepended in `register()`:

```js
const toolName = `${prefix}${def.name}`
ctx.tools.register({ name: toolName, … })
```

The shipped example has two instances:

```yaml
- insert:
    - id: obsidian-operon-tools-journal       # first vault
      name: '@local/obsidian-operon-tools'
      config:
        vaultPath: /path/to/your/first-vault
        operonProfile: main
        toolPrefix: journal_
        # …
    - id: obsidian-operon-tools-work          # second vault
      name: '@local/obsidian-operon-tools'
      config:
        vaultPath: '/path/to/your/second-vault'
        operonProfile: work
        # no prefix → default tools
```

Result: `operon_query` … → second vault, `journal_operon_query` … → first vault.
Replace paths/profiles for your own setup.

## 5. Tools — reference (20 per instance)

### 5.1 Obsidian — live state (7)

| tool | args | notes |
|---|---|---|
| `obsidian_active` | — | JSON `{type, file, mode, title}` from `.obsidian/workspace.json`; `file` may be `null` for a view |
| `obsidian_tabs` | — | text lines from `obsidian tabs ids` |
| `obsidian_search` | `query` (req.), `path?`, `limit?` (1–100, default 20) | file paths from Obsidian's own index; **does not apply `denyGlobs`** (see Known issues) |
| `obsidian_backlinks` | `path` (req.) | Obsidian backlinks, bullet list |
| `obsidian_unresolved` | `limit?` | unresolved wikilinks, first N |
| `obsidian_property_set` ✍ | `path`, `name`, `value`, `type?` | **write**: `obsidian property:set`; path must be inside vault and not denied |
| `obsidian_command` ✍ | `id` | **write**: only `commandAllowlist` ids are accepted (`operon:rebuild-index`, `operon:show-index-stats` by default) |

### 5.2 Operon — read (5)

| tool | args | notes |
|---|---|---|
| `operon_health` | — | plugin version, lifecycle phase, admission, freshness, capabilities n/n, warnings |
| `operon_catalog` | — | exact `Pipeline.Status` values (`Project.Brainstorming`, …) with ids, priorities label → id; resolves `status` and `priority` inputs |
| `operon_query` | `checkbox?` (`open|done|cancelled`), `status?` (exact label like `Project.Prebieha`), `parentId?`, `text?`, `filePath?`, `dueFrom?`, `dueTo?`, `limit?` (1–250, default 25), `cursor?` | TSV: `id status priority due parent file:line description`; first line `# N of M matching task(s)` + cursor; retries `live-settling` up to 3 attempts |
| `operon_get` | `id`, `includeFields?` | JSON task; with `includeFields` adds `writableFields` and `reminderItems` (typed `task-get`) |
| `operon_find` | `text?`, `checkbox?`, `limit?` (1–50, default 10) | Task Finder → TSV candidates |

### 5.3 Operon — write (3)

| tool | args | notes |
|---|---|---|
| `operon_do` ✍ | `action`: `create|update|complete|transition|reminder`; `id?`, `description?`, `fields?`, `to?` | the single mutation tool. preview → apply in one call; if the plan needs review (destructive / confirmation / blocking warnings) it returns `planRef` and does **not** apply; `outcome-unknown` returns the `planRef` to recover |
| `operon_adopt` ✍ | `path`, `line`, `status?`, `reopen?` | **write**: adopts one existing Markdown checkbox as an Operon inline task (`operon task adopt --preview-only` → `plan apply`). `line` is 1-based; `status` is an exact `Pipeline.Status` (resolved via the catalog); `reopen` allows a terminal checkbox. Returns the new `operonId`. |
| `operon_plan_recover` ✍ | `planRef` | the only recovery route after `outcome-unknown`; runs `operon plan recover <planRef>` **without `--profile`** |

Details of `operon_do` actions:

- `create` — `operon task create inline "<description>" key::value … --json`.
  `fields` uses Operon **compact field names** (`parentTask`, `status`,
  `priority`, `note`, `dateDue`, `tags`, `assignees`, …). In agent mode an
  explicit target is required; the tool returns a hint to pass
  `fields.parentTask` when Operon asks for a path.
- `update` — `operon task update --id <id> key::value … --json`.
- `complete` — `operon task complete --id <id> --json`.
- `transition` — typed `mutation-intent` (`operation: transition`,
  `targetStatusId`, `expectedStatusId`) through `operon task transition
  --input - --json`; a returned sealed plan goes through `triageAndApply`.
- `reminder` — `operon reminder add --id <id> reminderRules::… --json`;
  a plan goes through the same triage.

`operon_adopt` adopts the checkbox **in place** (no duplicate): Operon adds
`{{operonId:: …}}` and the related fields to the existing line. To attach the
new task to a project or set priority, call `operon_do` update afterwards
(`fields.parentTask`, `fields.priority`) and/or `transition`.

`compactTokens()` converts `fields` to `key::value` argv pairs. **Values are
passed without JSON quoting** — the Operon argv parser takes everything after
`::` literally (quotes in the docs are shell quoting). Earlier builds used
`JSON.stringify`, which stored quotes inside text values and made enum values
(`status`, `priority`, `parentTask`) invalid; fixed 21 Dec 2026.

### 5.4 Cross-domain (4)

| tool | args | what it does |
|---|---|---|
| `context_for_note` | `path` | one call for a note: frontmatter (parsed to JSON object), up to 25 headings, Obsidian backlinks, and the **Operon tasks that live in that note** (`tasks.query` with `filePath`, `limit: 250`, TSV) |
| `daily_brief` | — | today's daily note path from `.obsidian/daily-notes.json` (first 25 non-empty lines, or "does not exist"), open tasks with `due <= today` (query limit 100; first 40 rows printed), timer state |
| `task_from_note` ✍ | `path`, `line?`, `description?`, `parentId?`, `fields?` | creates an Operon task (inline) quoting a note line: description is the given text or the line text; default note is `zo poznámky: <path> #L<n> — "<quote>"`; needs `parentId` unless a target exists |
| `note_from_task` | `id`, `contextLines?` (0–40, default 8) | task + a window of its source note around the locator line, the task line marked with `>` |

### 5.5 Optional vault search (1)

| tool | args | what it does |
|---|---|---|
| `vault_search` | `query`, `path?`, `glob?`, `regex?`, `limit?` (1–200, default 40) | plain disk full-text search (Markdown), `path:line: text` hits, skips `denyGlobs`; no index needed |

## 6. Error handling, retries, recovery

- **No exceptions to the model.** `register()` wraps `execute` in try/catch and
  returns `{ text: "ERROR: …" }`; output is always the declared
  `{ text: string }` object (DSH `output.schema`). Consequence: DSH records
  such a call as a normal tool result (`isError: false`).
- **Error text** = `failureText(doc)`: `code: reason [action: …]`, plus
  `— call operon_plan_recover with planRef=…` if the envelope offers one.
- **`live-settling`** in `queryTasks` → up to 3 attempts (2500 ms then 5000 ms
  sleep). Note: this retry cannot fix the filePath case (each attempt drifts
  again).
- **`stale-cursor`** → tool answers with an instruction to restart from page 1
  (drop the cursor).
- **`outcome-unknown`** → never retried; the text says to call
  `operon_plan_recover` with the returned `planRef`.
- **`planNeedsReview`** — `riskLevel: destructive`, `requiresConfirmation`,
  `requiredAcknowledgements`, or any warning other than
  `apply-time-values-projected` blocks automatic apply; the planRef is returned.
- Input limits are validated in `execute` (`limit`, path characters) because DSH's
  JSON Schema subset has no `minimum`/`maximum`.

## 7. Safety model and path handling

- **Path containment** — `insideVault(rt, p)` resolves the requested path
  against `vaultPath`, and rejects absolute paths outside and `..` escapes
  (`relative()` must not start with `..`). **It is lexical only**: a symlink
  inside the vault pointing outside is not detected (`realpath` missing).
- **`denyGlobs`** — glob → RegExp matcher. Applied before reading in
  `vault_search`, `context_for_note`, `task_from_note`, `obsidian_property_set`.
  **Not applied** to results of `obsidian_search`, `obsidian_backlinks`,
  `obsidian_unresolved`, `obsidian_tabs` (paths are Obsidian's).
- **Command allowlist** — `obsidian_command` only accepts ids in
  `commandAllowlist` (default `operon:rebuild-index`, `operon:show-index-stats`).
- **Operon plans** — all mutations go through Operon's sealed plan/receipt
  flow; destructive/uncertain plans need an explicit `operon_plan_recover`.
- **No secrets** — the plugin reads no env vars or credential files.

## 8. Verification performed (21–23 Dec 2026, updated 24 Dec 2026)

Environment: DSH 0.3.0-rc.4, Obsidian 1.15.1, Operon 4.11.1 (later 4.11.2, 4.11.3),
operon CLI 1.3.2; vaults first (profile `main`) and second (profile `work`).
Placeholders are used below: task ids and note names from the real test vault are
replaced by anonymous examples.

Read-only checklist (first vault; 20 tools → 13 read-only + write):

| call | result |
|---|---|
| `operon_health` | ✅ 4.11.1, ready, reads+writes, 59/59, 0 warnings |
| `operon_catalog` | ✅ 9 pipelines statuses, 7 priorities |
| `operon_query {checkbox:"open", limit:5}` | ✅ `5 of 525`, TSV + cursor |
| `operon_get {id:"abc1234"}` | ✅ task JSON, inline `Notes/Example.md` line 25 |
| `operon_find {text:"example"}` | ✅ 10 candidates incl. `xyz9876` |
| `obsidian_active` | ✅ from workspace.json |
| `obsidian_search {query:"Operon", limit:3}` | ✅ 3 paths |
| `obsidian_backlinks {path:"Notes/Example.md"}` | ✅ 2 |
| `obsidian_unresolved {limit:3}` | ✅ 560 unresolved |
| `context_for_note {path:"Notes/Example.md"}` | ❌ (first vault) `live-settling` before 4.11.3; ✅ in second vault; ✅ in first vault after 4.11.3 |
| `daily_brief` | ✅ `100 of 135` + timer |
| `note_from_task {id:"abc1234"}` | ✅ task + 17-line window around line 26 |
| `vault_search {query:"example", limit:3}` | ✅ 3 hits |
| `operon_do update` no-op | ✅ after fix: `no-change` (before: applied and quoted value — bug fixed) |
| `task_from_note` (parentId `parent1`) | ✅ created `newtask` (Brainstorming, NORMAL); then `operon_do complete` → applied, checkbox done |
| `obsidian_property_set`, `obsidian_command` | not exercised in the test (no need to change a note) |

Second vault (2 tasks): `operon_health` ✅, query ✅,
`context_for_note` on `Notes/Tasks.md` and `2026-01-01.md` ✅,
`operon_query {filePath, limit:250}` ✅ (1 of 1), `daily_brief` ✅,
`obsidian_search` / `vault_search` ✅.

`operon query` timing from CLI JSON (`handlerMs`): small queries ~20–50 ms;
`due` limit 100 ~86 ms; `statusIds` limit 30 ~865 ms.

On 24 Dec 2026 both vaults were on Operon 4.11.3 and the issue-393 repros passed:
`tasks.query` with `filters.filePath` on `Notes/Example.md` limits 28, 29, 30, 40 and 250 → `ok:true`
(250 returned all 42 tasks); the second note limits 30, 60, 100 and 250 → `ok:true` (89 tasks);
`operon task get` on the tasks with duplicate hashtags → `ok:true`; and `context_for_note`
on `Notes/Example.md` works without `live-settling` / `runtime-revision-drift`.

## 9. Known issues

1. **FIXED in Operon 4.11.3:** `filePath` query drift (`live-settling`) with
   repeated hashtags. With Operon 4.11.1/4.11.2 a `tasks.query` with
   `filters.filePath` on `Notes/Example.md` (40 tasks) failed for limits above
   ~28 with `live-settling` + warning `runtime-revision-drift` — source
   verification compared the raw hashtag sequence with the deduplicated index
   tags, so an inline task whose description repeats a hashtag triggered a
   reindex. Reported upstream:
   https://github.com/hasanyilmaz/operon/issues/393.
   Re-tested on 4.11.3 (24 Dec 2026): limits 28–250 and `operon task get` on
   the affected tasks all return `ok:true`; `context_for_note` works on large
   notes. Details in §8.

2. **`obsidian_search` ignores `denyGlobs`** — `obsidian_search "Operon"` in
   the second vault returned `copilot/copilot-conversations/agent__….md` paths.
   `vault_search` filters correctly. Fix: filter the result list (`isDenied`)
   in `obsidian_search` (and probably `obsidian_backlinks` /
   `obsidian_unresolved`).

3. **`insideVault()` is lexical only** — no `realpath` containment; a symlink
   inside the vault could point outside. (Reported during the review; not yet
   fixed.)

4. **Errors are success** — `execute` catches everything and returns text
   `ERROR: …`; DSH records `isError: false`. Throwing would let pipelines see
   the failure.

5. **`ctx.tools.register` is not tied to `ctx.effect`** and the returned disposer
   is ignored; after a reload the registrations rely on DSH's own cleanup.

6. `obsidian_active` reads `.obsidian/workspace.json`, an approximation of the
   live active note (it may lag the UI).

7. `README` used to say "18 tools"; the real number is **20** per instance.

## 10. Development

```bash
node test-local.mjs                 # all read-only smoke tests
node test-local.mjs operon_health operon_query   # selected tools
node --check index.js               # syntax
```

`test-local.mjs` builds a mock context:
`const ctx = { tools: { register(t) { tools[t.name] = t } } }`, calls
`apply(ctx, {})`, then runs each read-only tool against the live vault and
prints duration and the first 14 lines. No writes are invoked.

- There is no build step — edit `index.js`.
- A bundle installed from a local directory is a link; after editing its files
  DSH reports `consent-required` in **Settings → Plugins** until the user
  approves (this is the host's safety gate, not a bug).
- After approval the bundle recomposes; the prefix/config changes then apply.
- Avoid writing to `copilot/` (an excluded folder) — chat archives may contain
  secrets; the Operon index also does not cover it.

## 11. Version history

- **26 Dec 2026** — added `operon_adopt` (adopt an existing Markdown checkbox in place); 20 tools.
- **0.1.0** (21 Dec 2026) — initial MVP: 19 tools, one-vault instance,
  preview→apply `operon_do`, recovery, cross-domain tools.
- **2026-12-21 fixes** — `compactTokens` no longer quotes values; optional
  `toolPrefix`; second instance for a second vault; default instance switched
  to that vault (`journal_` prefix for the first one).

## 12. License

MITNC-1.1 — see [../LICENSE](../LICENSE).
