// Quick local smoke test of the plugin tools without DSH (mock ctx).
// Usage: node test-local.mjs [tool ...names]   (read-only tools only; no writes are invoked)
//
// Point it at your own vault and data with env vars:
//   TEST_VAULT=/path/to/vault TEST_PROFILE=main \
//   TEST_TASK_ID=<operon id> TEST_NOTE=<vault-relative note.md> TEST_SEARCH=<term> \
//   node test-local.mjs
import { apply } from './index.js'

const tools = {}
const ctx = { tools: { register(t) { tools[t.name] = t } } }
const cfg = {}
if (process.env.TEST_VAULT) cfg.vaultPath = process.env.TEST_VAULT
if (process.env.TEST_PROFILE) cfg.operonProfile = process.env.TEST_PROFILE
apply(ctx, cfg)

const exec = { signal: new AbortController().signal }
const show = async (name, args = {}) => {
  const t = tools[name]
  if (!t) { console.log(`\n### ${name}: NOT REGISTERED`); return }
  const t0 = Date.now()
  const r = await t.execute(args, exec)
  const txt = r?.text ?? JSON.stringify(r)
  console.log(`\n### ${name} ${JSON.stringify(args)} (${Date.now() - t0} ms, ${txt.length} chars)`)
  console.log(txt.split('\n').slice(0, 14).join('\n'))
}

const taskId = process.env.TEST_TASK_ID || 'abc1234'
const notePath = process.env.TEST_NOTE || 'Notes/Example.md'
const searchTerm = process.env.TEST_SEARCH || 'example'

const args = {
  operon_health: {},
  operon_catalog: {},
  operon_query: { checkbox: 'open', limit: 3 },
  operon_get: { id: taskId },
  operon_find: { text: searchTerm, limit: 3 },
  obsidian_active: {},
  obsidian_tabs: {},
  obsidian_search: { query: 'Operon', limit: 3 },
  obsidian_backlinks: { path: notePath },
  obsidian_unresolved: { limit: 3 },
  vault_search: { query: searchTerm, limit: 3 },
  context_for_note: { path: notePath },
  daily_brief: {},
  note_from_task: { id: taskId, contextLines: 3 },
}

const want = process.argv.slice(2)
for (const name of Object.keys(args)) {
  if (want.length && !want.includes(name)) continue
  await show(name, args[name])
}
