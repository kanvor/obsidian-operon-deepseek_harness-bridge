# Obsidian × Operon bridge for DeepSeek Harness

A **DeepSeek Harness** (DSH) bundle plugin that gives a DSH agent access to an
Obsidian vault and the **Operon** tasks living in the same Markdown files.

It is a thin, local bridge: every read and write goes through the official
**Obsidian CLI** and the **Operon CLI** (Agent Runtime, JSON envelopes). The
plugin never edits Markdown by hand and keeps no state of its own — the vault
stays the source of truth.

- **20 tools per instance** — 7 Obsidian, 8 Operon, 4 cross-domain, 1 vault search
- **One instance = one vault** — several vaults run side by side with a tool prefix
- **Zero dependencies** — one ESM file using Node.js built-ins only
- **Read-only tools vs. write tools**, `preview → apply` mutations, plan recovery
- **All local** — no secrets, no network calls of its own

[Slovenská verzia](README.sk.md) · [Technical description (EN)](docs/TECHNICAL.md) · [Technický popis (SK)](docs/TECHNICAL.sk.md)

## What the agent can do

| Area | Tools |
|---|---|
| **Obsidian — live state** | `obsidian_active`, `obsidian_tabs`, `obsidian_search`, `obsidian_backlinks`, `obsidian_unresolved`, `obsidian_property_set` (write), `obsidian_command` (write, allowlisted) |
| **Operon — tasks** | `operon_health`, `operon_catalog`, `operon_query`, `operon_get`, `operon_find`, `operon_do` (write), `operon_adopt` (write), `operon_plan_recover` (write) |
| **Cross-domain** | `context_for_note` — note context + the Operon tasks inside it · `daily_brief` — today's daily note + overdue tasks + timer · `task_from_note` (write) — create a task quoting a note line · `note_from_task` — a task with a window of its source note |
| **Vault search** | `vault_search` — disk full-text search that skips denied paths |

Full parameter list and behaviour: [docs/TECHNICAL.md](docs/TECHNICAL.md).

## Requirements

- **DeepSeek Harness** with bundle support (`0.3.0-rc.4` tested)
- **Obsidian** running, official Obsidian CLI available (`obsidianBin`)
- **Operon** plugin in the vault + `operon` CLI (`@stratejya/operon-cli` 1.3.2 tested)
- Node.js 24 (DSH embeds a compatible runtime); no npm dependencies

## Install

1. Put this directory anywhere on disk (or clone the repo).
2. In DSH install the bundle and enable it:

   - **Plugins → Add plugin** and pick this directory, or
   - from an agent: `plugin_manager` → `install_bundle` with the absolute path.

3. Set `vaultPath` and `operonProfile` in `cordis.patch.yml` (see below).
4. Approve the bundle in **Settings → Plugins** when DSH asks.

> DSH requires the user's approval after the bundle's files change
> (consent-required). That is expected.

## Configuration — `cordis.patch.yml`

One instance is one vault. The shipped file is an example with two instances
(a journal vault and a work vault); replace the paths and profile names.

```yaml
- insert:
    - id: obsidian-operon-tools-work
      name: '@local/obsidian-operon-tools'
      config:
        vaultPath: /path/to/your/vault
        operonProfile: work
        obsidianBin: /usr/local/bin/obsidian
        operonBin: /opt/homebrew/bin/operon
```

| key | default | meaning |
|---|---|---|
| `vaultPath` | `~/ObsidianVault` | vault root; every path argument is resolved inside it |
| `operonProfile` | `main` | profile of the `operon` CLI (`operon profile list`) |
| `obsidianBin` / `operonBin` | `/usr/local/bin/obsidian`, `/opt/homebrew/bin/operon` | CLI binaries |
| `timeoutMsObsidian` / `timeoutMsOperon` | 15000 / 30000 | subprocess timeouts (the tool's `exec.signal` aborts them too) |
| `maxOutputChars` | 14000 | output is clipped to this many characters |
| `denyGlobs` | `.obsidian/plugins/**/data.json`, `.env`, `.trash/**`, `copilot/copilot-conversations/**`, `.opencode/**`, `.copilot/**` | paths never read or returned |
| `commandAllowlist` | `operon:rebuild-index`, `operon:show-index-stats` | the only ids `obsidian_command` accepts |
| `disabledTools` | `[]` | hide selected tools of this instance |
| `toolPrefix` | `''` | prepended to every tool name of the instance |

### Two vaults at once — `toolPrefix`

DSH resolves tools by name inside one scope: two definitions with the same name
fail as `INVALID_TOOL_COMPOSITION`. Give each extra instance a unique prefix
(e.g. `journal_operon_query`, `work_operon_query`) and keep the preferred
vault unprefixed.

The example config uses:

- `obsidian-operon-tools-journal` (first vault) → `toolPrefix: journal_`
- `obsidian-operon-tools-work` (second vault) → no prefix (default)

## Safety model

- **Read tools never write.** Writes go through `operon_do`, `task_from_note`,
  `operon_plan_recover`, `obsidian_property_set`, `obsidian_command`.
- **Operon mutations** use the Operon CLI's own plan/receipt flow (preview →
  apply). A plan that needs review is returned as `planRef` and is **not**
  applied. After `outcome-unknown` the only retry is `operon_plan_recover`.
- **No manual task Markdown editing.** The CLI talks to the Operon Runtime, so
  indexes, dates, roll-ups and reminders stay consistent.
- **`obsidian_command`** accepts only ids from `commandAllowlist`.
- **`denyGlobs`** keeps plugin data, `.env`, trash and AI chat archives out of
  reads and full-text search.
- No secrets are read or needed.

## Known limitations (v0.1.0)

- **Fixed:** `context_for_note` on a large note failed with
  `live-settling: Runtime state changed during both coherent-read attempts`
  (Operon 4.11.1/4.11.2, issue #393 — duplicate hashtags). **Operon 4.11.3**
  fixes it; re-verified on 24 Dec 2026 in both vaults.
  See [docs/TECHNICAL.md](docs/TECHNICAL.md#9-known-issues).
- **`obsidian_search` does not apply `denyGlobs` to its results** (it returned
  `copilot/copilot-conversations/…` paths in testing). `vault_search` does.
- `insideVault()` is a lexical check — no `realpath` containment yet.
- Errors are returned to the model as text (`ERROR: …`), not thrown, so DSH
  sees them as a successful tool result.
- Tool registrations are not wrapped in `ctx.effect`; the returned disposer is
  not kept.
- `obsidian_active` reads `.obsidian/workspace.json`, not live UI state.

## Development

No build step. `index.js` is the whole plugin.

```bash
node test-local.mjs                           # all read-only smoke tests
node test-local.mjs operon_health operon_query
```

`test-local.mjs` calls the tools against the live vault with a mock `ctx`
(read-only tools only; no writes are involved). Point it at your data with env
variables, e.g.:

```bash
TEST_VAULT=/path/to/vault TEST_PROFILE=main \
TEST_TASK_ID=abc1234 TEST_NOTE=Notes/Example.md TEST_SEARCH=example \
node test-local.mjs
```

## License

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

MIT + No Capture License 1.1 (MITNC-1.1) — see [LICENSE](LICENSE).
