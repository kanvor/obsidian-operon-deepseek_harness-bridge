/**
 * Obsidian + Operon tools for DeepSeek Harness (v0.1.0, MVP test build).
 *
 * Three layers under one plugin (one config = one vault):
 *   - obsidian_*  live Obsidian state via the official Obsidian CLI
 *   - operon_*    Operon tasks via the `operon` CLI (Agent Runtime, JSON envelope)
 *   - cross-domain: context_for_note, daily_brief, task_from_note, note_from_task
 *
 * No secrets are needed. All paths are validated to stay inside `vaultPath`.
 * Mutations: `operon_do` does preview -> apply in one call; `operon_plan_recover`
 * is the only recovery route after `outcome-unknown`.
 */
import { spawn } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve, relative, isAbsolute, basename, dirname, sep } from 'node:path'
import { homedir } from 'node:os'

export const name = 'obsidian-operon-tools'
export const inject = ['tools']

const DEFAULTS = {
  vaultPath: join(homedir(), 'ObsidianVault'),
  obsidianBin: '/usr/local/bin/obsidian',
  operonBin: '/opt/homebrew/bin/operon',
  operonProfile: 'main',
  timeoutMsObsidian: 15000,
  timeoutMsOperon: 30000,
  maxOutputChars: 14000,
  denyGlobs: [
    '.obsidian/plugins/**/data.json',
    '.env',
    '.trash/**',
    'copilot/copilot-conversations/**',
    '.opencode/**',
    '.copilot/**',
  ],
  commandAllowlist: ['operon:rebuild-index', 'operon:show-index-stats'],
  disabledTools: [],
  // Optional prefix so a second instance (another vault) can register its own
  // tool names without colliding with the first instance.
  toolPrefix: '',
}

const TEXT_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
  render: (_args, value) => [{ type: 'text', text: value?.text ?? '' }],
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function rid(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

// ─────────────────────────── process runner ───────────────────────────

function runProcess(bin, args, { input = null, timeoutMs = 15000, signal = null } = {}) {
  return new Promise((resolvePromise) => {
    let child
    try {
      child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env: process.env })
    } catch (err) {
      return resolvePromise({ code: null, spawnError: String(err?.message ?? err), stdout: '', stderr: '' })
    }
    const out = []
    const err = []
    let done = false
    let timedOut = false

    const finish = (code, sig) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolvePromise({
        code,
        signal: sig ?? null,
        timedOut,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      })
    }
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGKILL') } catch { /* ignore */ }
    }, Math.max(1000, Number(timeoutMs) || 15000))
    const onAbort = () => { try { child.kill('SIGTERM') } catch { /* ignore */ } }
    if (signal) {
      if (signal.aborted) { finish(null, 'SIGTERM'); return }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => err.push(d))
    child.on('error', (e) => { err.push(Buffer.from(String(e?.message ?? e))); finish(null, null) })
    child.on('close', (code, sig) => finish(code, sig))
    try { child.stdin.end(input == null ? '' : String(input)) } catch { /* ignore */ }
  })
}

// ─────────────────────────── globs / paths ───────────────────────────

function globToRegExp(glob) {
  let g = String(glob).replace(/\\/g, '/')
  let re = ''
  for (let i = 0; i < g.length; i++) {
    const c = g[i]
    if (c === '*') {
      if (g[i + 1] === '*') {
        // '**'
        if (g[i + 2] === '/') { re += '(?:.*/)?'; i += 2 } else { re += '.*'; i += 1 }
      } else re += '[^/]*'
    } else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}

function makeDenyMatcher(globs) {
  const rules = (globs || []).map((g) => globToRegExp(String(g).replace(/^\/+/, '')))
  return (relPath) => {
    const p = String(relPath).replace(/\\/g, '/').replace(/^\/+/, '')
    return rules.some((r) => r.test(p))
  }
}

function toPosix(p) {
  return String(p).replace(/\\/g, '/').replace(/^\/+/, '')
}

// ───────────────────────────── runtime ─────────────────────────────

function createRuntime(rawConfig) {
  const cfg = { ...DEFAULTS, ...(rawConfig || {}) }
  if (!Array.isArray(cfg.denyGlobs)) cfg.denyGlobs = DEFAULTS.denyGlobs
  if (!Array.isArray(cfg.commandAllowlist)) cfg.commandAllowlist = DEFAULTS.commandAllowlist
  if (!Array.isArray(cfg.disabledTools)) cfg.disabledTools = []
  const cache = { catalog: null, catalogAt: 0, vaultName: null, daily: null }
  const isDenied = makeDenyMatcher(cfg.denyGlobs)
  return { cfg, cache, isDenied }
}

async function vaultName(rt) {
  if (rt.cache.vaultName) return rt.cache.vaultName
  const parent = dirname(rt.cfg.vaultPath)
  const wanted = basename(rt.cfg.vaultPath).normalize('NFC')
  let found = null
  try {
    for (const entry of await readdir(parent)) {
      if (entry.normalize('NFC') === wanted) { found = entry; break }
    }
  } catch { /* ignore */ }
  rt.cache.vaultName = found || basename(rt.cfg.vaultPath)
  return rt.cache.vaultName
}

/** Convert a vault-relative (or absolute inside vault) path to a resolved absolute path inside the vault. */
function insideVault(rt, p) {
  const root = resolve(rt.cfg.vaultPath)
  if (!p || typeof p !== 'string') throw new Error('path is required')
  const raw = p.trim()
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(root, raw)
  if (abs !== root && !abs.startsWith(root + sep)) throw new Error(`path is outside the vault: ${p}`)
  return abs
}

function vaultRel(rt, abs) {
  return toPosix(relative(resolve(rt.cfg.vaultPath), abs))
}

// ──────────────────────── Obsidian CLI layer ────────────────────────

async function obsidian(rt, args, opts = {}) {
  const vn = await vaultName(rt)
  const full = [`vault=${vn}`, ...args]
  const r = await runProcess(rt.cfg.obsidianBin, full, {
    timeoutMs: rt.cfg.timeoutMsObsidian,
    signal: opts.signal ?? null,
  })
  const text = (r.stdout || '').trim()
  const errText = (r.stderr || '').trim()
  const all = `${text}\n${errText}`
  if (r.spawnError) throw new Error(`Obsidian CLI not executable (${rt.cfg.obsidianBin}): ${r.spawnError}`)
  if (r.timedOut) throw new Error(`Obsidian CLI timed out after ${rt.cfg.timeoutMsObsidian} ms`)
  if (/unable to find obsidian/i.test(all)) {
    throw new Error('Obsidian is not running (Obsidian CLI: "The CLI is unable to find Obsidian."). Open Obsidian and retry.')
  }
  if (r.code !== 0) throw new Error(`Obsidian CLI failed (${args[0]}): ${(errText || text).slice(0, 500)}`)
  return text
}

// ───────────────────────── Operon CLI layer ─────────────────────────

const NO_PROFILE_COMMANDS = new Set(['plan', 'version', 'setup', 'profile', 'completion', 'help'])

async function operon(rt, args, opts = {}) {
  const base = [...args]
  const cmd = base[0] || ''
  let withProfile = base
  if (rt.cfg.operonProfile && !NO_PROFILE_COMMANDS.has(cmd) && !base.includes('--profile') && !base.includes('--vault')) {
    withProfile = [...base, '--profile', String(rt.cfg.operonProfile)]
  }
  const doRun = (a) => runProcess(rt.cfg.operonBin, a, {
    input: opts.input ?? null,
    timeoutMs: opts.timeoutMs ?? rt.cfg.timeoutMsOperon,
    signal: opts.signal ?? null,
  })
  let r = await doRun(withProfile)
  const looksUnknownFlag = /unknown option|unknown flag|UNKNOWN_FLAG|unexpected argument/i.test(`${r.stdout}\n${r.stderr}`)
  if (looksUnknownFlag && withProfile !== base) r = await doRun(base)
  if (r.spawnError) throw new Error(`operon CLI not executable (${rt.cfg.operonBin}): ${r.spawnError}`)
  if (r.timedOut) throw new Error(`operon CLI timed out after ${opts.timeoutMs ?? rt.cfg.timeoutMsOperon} ms`)

  const raw = (r.stdout || '').trim()
  let doc = null
  try { doc = JSON.parse(raw) } catch { /* not JSON */ }
  if (!doc) {
    // The CLI prints human lines on usage errors. Try to surface something readable.
    const msg = (r.stderr || raw || '').trim().slice(0, 500)
    throw new Error(`operon ${cmd} did not return JSON (exit ${r.code}): ${msg}`)
  }
  return doc
}

function failureText(doc) {
  const e = doc?.failure?.error || doc?.error || {}
  const code = e.code || 'error'
  const reason = e.reason || ''
  let out = `${code}: ${reason}`.trim()
  if (e.action) out += ` [action: ${e.action}${e.retryable ? ', retryable' : ''}]`
  const pr = doc?.recovery?.planRef
  if (pr) out += ` — call operon_plan_recover with planRef=${pr}`
  return out
}

async function catalog(rt, { force = false, signal = null } = {}) {
  const fresh = rt.cache.catalog && Date.now() - rt.cache.catalogAt < 5 * 60 * 1000
  if (!force && fresh) return rt.cache.catalog
  const doc = await operon(rt, ['catalog', '--json'], { signal })
  if (!doc.ok) throw new Error(`operon catalog: ${failureText(doc)}`)
  const tax = doc.result?.taxonomy || {}
  const statusToId = new Map()
  const idToStatus = new Map()
  const pipelineIds = new Map()
  const pipelineNames = new Map()
  const pipelines = []
  for (const p of tax.pipelines || []) {
    pipelineIds.set(p.name, p.id)
    pipelineNames.set(p.id, p.name)
    const statuses = []
    for (const s of p.statuses || []) {
      statusToId.set(`${p.name}.${s.label}`, s.id)
      idToStatus.set(s.id, `${p.name}.${s.label}`)
      statuses.push({ id: s.id, label: s.label })
    }
    pipelines.push({ id: p.id, name: p.name, statuses })
  }
  const prioByLabel = new Map()
  const prioById = new Map()
  for (const pr of tax.priorities || []) {
    prioByLabel.set(pr.label, pr.id)
    prioById.set(pr.id, pr.label)
  }
  rt.cache.catalog = { statusToId, idToStatus, pipelineIds, pipelineNames, pipelines, prioByLabel, prioById }
  rt.cache.catalogAt = Date.now()
  return rt.cache.catalog
}

function fmtTaskLine(t) {
  const id = t?.identity?.operonId ?? '?'
  const wf = t?.workflow || {}
  const ps = `${wf.pipeline?.label ?? '?'}.${wf.status?.label ?? '?'}`
  const prio = t?.priority?.label ?? '-'
  const due = t?.dates?.due ?? t?.dates?.scheduled ?? ''
  const parent = t?.relationships?.parentOperonId ?? ''
  const loc = t?.locator || {}
  const file = `${loc.filePath ?? '-'}${loc.lineNumber != null ? `:${loc.lineNumber}` : ''}`
  const desc = String(t?.description ?? '').replace(/[\t\r\n]+/g, ' ')
  return [id, ps, prio, due || '-', parent || '-', file, desc].join('\t')
}

const TASK_HEADER = 'id\tstatus\tpriority\tdue\tparent\tfile:line\tdescription'

function clip(text, max, rt) {
  const limit = max ?? rt.cfg.maxOutputChars ?? 14000
  const s = String(text ?? '')
  return s.length <= limit ? s : `${s.slice(0, limit)}\n… [truncated ${s.length - limit} chars]`
}

// ──────────────────────── frontmatter / markdown ────────────────────────

function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!m) return { data: {}, body: text }
  const data = {}
  let currentKey = null
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue
    const item = /^\s*-\s+(.*)$/.exec(line)
    if (item && currentKey) {
      if (!Array.isArray(data[currentKey])) data[currentKey] = []
      data[currentKey].push(item[1].trim().replace(/^["']|["']$/g, ''))
      continue
    }
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (kv) {
      currentKey = kv[1]
      const v = kv[2].trim()
      data[currentKey] = v === '' ? [] : v.replace(/^["']|["']$/g, '')
    }
  }
  return { data, body: m[0].length < text.length ? text.slice(m[0].length) : '' }
}

function todayLocal() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

async function dailyNoteConfig(rt) {
  if (rt.cache.daily) return rt.cache.daily
  let folder = ''
  let format = 'YYYY-MM-DD'
  try {
    const raw = await readFile(join(rt.cfg.vaultPath, '.obsidian', 'daily-notes.json'), 'utf8')
    const j = JSON.parse(raw)
    folder = String(j.folder ?? '').replace(/^\/+|\/+$/g, '')
    if (j.format) format = String(j.format)
  } catch { /* no daily notes config */ }
  rt.cache.daily = { folder, format }
  return rt.cache.daily
}

async function listVaultMarkdown(rt, { subPath = '', limit = 5000, signal = null } = {}) {
  const root = resolve(rt.cfg.vaultPath)
  const start = subPath ? insideVault(rt, subPath) : root
  const out = []
  const skipDirs = new Set(['.git', '.obsidian', '.trash', '.opencode', '.copilot', 'node_modules'])
  async function walk(dir) {
    if (signal?.aborted || out.length >= limit) return
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (signal?.aborted || out.length >= limit) return
      if (e.isDirectory()) {
        if (skipDirs.has(e.name)) continue
        await walk(join(dir, e.name))
      } else if (e.isFile() && e.name.endsWith('.md')) {
        const abs = join(dir, e.name)
        const rel = vaultRel(rt, abs)
        if (rt.isDenied(rel)) continue
        out.push(rel)
      }
    }
  }
  await walk(start)
  return out
}

async function vaultSearch(rt, { query, subPath = '', glob = '', regex = false, limit = 40, signal = null }) {
  if (!query || String(query).length < 2) throw new Error('query must be at least 2 characters')
  const files = await listVaultMarkdown(rt, { subPath, limit: 5000, signal })
  let re = null
  if (regex) { try { re = new RegExp(String(query), 'i') } catch (e) { throw new Error(`invalid regex: ${e.message}`) } }
  else re = new RegExp(String(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
  const globRe = glob ? globToRegExp(glob) : null
  const hits = []
  for (const rel of files) {
    if (signal?.aborted) break
    if (globRe && !globRe.test(rel)) continue
    let text
    try { text = await readFile(join(rt.cfg.vaultPath, rel), 'utf8') } catch { continue }
    if (!re.test(text)) continue
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`)
        if (hits.length >= limit) return hits
      }
    }
  }
  return hits
}

// ──────────────────────── Operon read helpers ────────────────────────

async function queryTasks(rt, request, { signal = null } = {}) {
  // retry only on live-settling (retryable); stale-cursor is returned to the caller.
  for (let attempt = 0; attempt < 3; attempt++) {
    const doc = await operon(rt, ['query', '--input', '-', '--json'], {
      input: JSON.stringify(request),
      signal,
    })
    if (doc.ok) return doc
    const code = doc?.failure?.error?.code
    if (code === 'live-settling' && attempt < 2) { await sleep(2500 * (attempt + 1)); continue }
    return doc
  }
  return null
}

async function queryAll(rt, filters, { max = 250, signal = null } = {}) {
  const tasks = []
  let cursor = null
  let actual = null
  for (let page = 0; page < 8; page++) {
    const req = {
      contractVersion: 1,
      requestId: rid('q'),
      kind: 'task-query',
      consistency: 'live-verified',
      limit: Math.min(250, max - tasks.length),
      filters: filters || {},
    }
    if (cursor) req.cursor = cursor
    let doc = await queryTasks(rt, req, { signal })
    if (!doc.ok) {
      const code = doc?.failure?.error?.code
      if (code === 'stale-cursor' && page > 0) { cursor = null; continue } // restart pagination once
      throw new Error(`operon query: ${failureText(doc)}`)
    }
    const res = doc.result || {}
    const items = res.tasks || []
    tasks.push(...items)
    actual = res.page?.actualCount ?? actual
    cursor = res.page?.nextCursor ?? null
    if (!cursor || tasks.length >= (actual ?? 0) || tasks.length >= max) break
  }
  return { tasks, actual }
}

async function taskById(rt, id, { signal = null } = {}) {
  const doc = await operon(rt, ['task', 'get', '--id', String(id), '--json'], { signal })
  if (!doc.ok) throw new Error(`operon task get ${id}: ${failureText(doc)}`)
  return doc.result?.task
}

async function taskByIdWithFields(rt, id, { signal = null } = {}) {
  const req = {
    contractVersion: 1,
    requestId: rid('tg'),
    kind: 'task-get',
    consistency: 'live-verified',
    selector: { kind: 'operon-id', operonId: String(id) },
    include: ['writable-fields', 'reminder-items'],
  }
  const doc = await operon(rt, ['task', 'get', '--input', '-', '--json'], {
    input: JSON.stringify(req),
    signal,
  })
  if (!doc.ok) throw new Error(`operon task get ${id}: ${failureText(doc)}`)
  return doc.result?.task
}

// ──────────────────────── mutation helper ────────────────────────

function planNeedsReview(previewDoc) {
  const plan = previewDoc?.result?.plan || {}
  const warnings = [...(previewDoc?.warnings || []), ...(plan.warnings || [])]
  const blocking = warnings.filter((w) => {
    const code = typeof w === 'string' ? w : w?.code
    return code !== 'apply-time-values-projected'
  })
  const confirm = Boolean(plan.requiresConfirmation || (plan.requiredAcknowledgements || []).length)
  return {
    risky: plan.riskLevel === 'destructive' || confirm || blocking.length > 0,
    riskLevel: plan.riskLevel || 'unknown',
    blocking: blocking.length,
  }
}

/**
 * Given a preview-style envelope that contains a sealed plan (client.planRef + result.plan),
 * apply it if it is routine; otherwise report a review-needed text.
 */
async function triageAndApply(rt, previewDoc, { signal = null } = {}) {
  const planRef = previewDoc?.client?.planRef || previewDoc?.result?.planRef || ''
  if (!planRef) return null
  const rv = planNeedsReview(previewDoc)
  if (rv.risky) {
    return {
      applied: false,
      needsReview: true,
      planRef,
      text: `Plan needs review (risk=${rv.riskLevel}, blockingWarnings=${rv.blocking}). Not applied. planRef=${planRef} (expires ~5 min). Apply it from Obsidian or re-run with explicit confirmation.`,
    }
  }
  const applyDoc = await operon(rt, ['plan', 'apply', planRef, '--json'], { signal })
  if (!applyDoc.ok) {
    const e = applyDoc?.failure?.error || applyDoc?.error || {}
    if (e.code === 'outcome-unknown' || applyDoc?.recovery?.required) {
      return {
        applied: false,
        uncertain: true,
        planRef,
        text: `Apply outcome uncertain (outcome-unknown). Do NOT retry. Call operon_plan_recover with planRef=${applyDoc?.recovery?.planRef || planRef}.`,
      }
    }
    return { applied: false, needsReview: false, planRef, text: `Apply failed: ${failureText(applyDoc)}` }
  }
  const status = applyDoc.result?.status || '?'
  const postflight = applyDoc.result?.postflight?.status || ''
  if (status !== 'applied' && status !== 'already-applied') {
    if (applyDoc.result?.mutationMayHaveApplied && applyDoc.result?.retryAllowed === false) {
      return {
        applied: false,
        uncertain: true,
        planRef,
        text: `Apply status=${status} (possibly applied). Do NOT retry. Call operon_plan_recover with planRef=${planRef}.`,
      }
    }
    return { applied: false, planRef, text: `Apply status=${status}` }
  }
  return { applied: true, planRef, status, postflight, doc: applyDoc }
}

function compactTokens(fields) {
  const out = []
  for (const [k, v] of Object.entries(fields || {})) {
    if (v === undefined || v === null) continue
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(k)) throw new Error(`invalid field name: ${k}`)
    let s
    if (Array.isArray(v)) s = v.map(String).join('; ')
    else s = String(v)
    if (k === 'note') s = s.replace(/[\r\n]+/g, ' ') // note is one line
    s = s.replace(/[\u0000-\u001f\r\n]+/g, ' ')
    // argv values are taken literally by the Operon CLI (quotes are shell syntax,
    // not part of the value): pass the plain string, already one argv item.
    out.push(`${k}::${s}`)
  }
  return out
}

function summarizeEnvelope(doc, extra = '') {
  const lines = []
  if (!doc || typeof doc !== 'object') return `${extra}\n(no result)`.trim()
  if (!doc.ok) return `${extra}\nERROR: ${failureText(doc)}`.trim()
  const r = doc.result || {}
  if (r.status) lines.push(`status: ${r.status}`)
  if (r.kind) lines.push(`kind: ${r.kind}`)
  if (r.operonId) lines.push(`operonId: ${r.operonId}`)
  if (r.postflight?.status) lines.push(`postflight: ${r.postflight.status}`)
  if (r.createEffects?.length) {
    for (const c of r.createEffects) lines.push(`created: ${c.operonId} ${c.locator?.filePath ?? ''}${c.locator?.lineNumber != null ? ':' + c.locator.lineNumber : ''}`)
  }
  if (r.page) lines.push(`page: actualCount=${r.page.actualCount} returnedCount=${r.page.returnedCount} truncated=${r.page.truncated}${r.page.nextCursor ? ' (use cursor)' : ''}`)
  const rest = { ...r }
  delete rest.plan // plan objects are big; only on explicit preview tool
  delete rest.createEffects
  const restJson = JSON.stringify(rest)
  if (restJson && restJson !== '{}' && restJson.length <= 1500) lines.push(`result: ${restJson}`)
  else if (restJson && restJson !== '{}') lines.push(`result: ${restJson.slice(0, 1500)}…`)
  return `${extra}\n${lines.join('\n')}`.trim()
}

// ───────────────────────────── tools ─────────────────────────────

export function apply(ctx, rawConfig) {
  const rt = createRuntime(rawConfig)
  const disabled = new Set(rt.cfg.disabledTools || [])
  const registered = []
  const prefix = String(rt.cfg.toolPrefix || '')

  const register = (def) => {
    if (disabled.has(def.name)) return
    const toolName = `${prefix}${def.name}`
    ctx.tools.register({
      name: toolName,
      description: def.description,
      parameters: def.parameters,
      timeoutMs: def.timeoutMs,
      output: TEXT_OUTPUT,
      async execute(args, exec) {
        try {
          const text = await def.execute(args || {}, exec || {})
          return { text: clip(text, undefined, rt) }
        } catch (err) {
          return { text: `ERROR: ${err?.message ?? err}` }
        }
      },
    })
    registered.push(toolName)
  }

  const sig = (exec) => exec?.signal ?? null
  const objSchema = (properties, required = []) => ({
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length ? { required } : {}),
  })

  // ── obsidian_* ────────────────────────────────────────────────

  register({
    name: 'obsidian_active',
    description: 'Show the active Obsidian note (from .obsidian/workspace.json): vault-relative path, mode, view type. Read-only.',
    parameters: objSchema({}),
    async execute(_a, exec) {
      const wf = join(rt.cfg.vaultPath, '.obsidian', 'workspace.json')
      const j = JSON.parse(await readFile(wf, 'utf8'))
      const activeId = j.active
      let found = null
      const walk = (o) => {
        if (!o || typeof o !== 'object' || found) return
        if (o.id === activeId && o.state) { found = o; return }
        for (const v of Object.values(o)) if (v && typeof v === 'object') walk(v)
      }
      walk(j)
      if (!found) return 'No active leaf in workspace.json'
      const st = found.state?.state || {}
      return JSON.stringify({
        type: found.state?.type ?? null,
        file: st.file ?? null,
        mode: st.mode ?? null,
        title: found.state?.title ?? null,
      }, null, 1)
    },
  })

  register({
    name: 'obsidian_tabs',
    description: 'List open Obsidian tabs (workspace leaves) with their type, title and id.',
    parameters: objSchema({}),
    async execute(_a, exec) {
      const out = await obsidian(rt, ['tabs', 'ids'], { signal: sig(exec) })
      return out || '(no tabs)'
    },
  })

  register({
    name: 'obsidian_search',
    description: 'Search the vault through Obsidian\'s own index (live). Returns matching file paths. Params: query (required), path (folder), limit.',
    parameters: objSchema({
      query: { type: 'string', description: 'Text to search for.' },
      path: { type: 'string', description: 'Limit to a folder (vault-relative).' },
      limit: { type: 'integer', description: 'Max files (1-100, default 20).' },
    }, ['query']),
    async execute(args, exec) {
      const q = String(args.query ?? '').trim()
      if (!q) throw new Error('query is required')
      const lim = Math.max(1, Math.min(100, Number(args.limit ?? 20) || 20))
      const cmd = ['search', `query=${q}`, `limit=${lim}`, 'format=json']
      if (args.path) cmd.push(`path=${args.path}`)
      const out = await obsidian(rt, cmd, { signal: sig(exec) })
      let files
      try { files = JSON.parse(out) } catch { return out }
      if (!Array.isArray(files) || files.length === 0) return 'No matches.'
      return [`${files.length} file(s):`, ...files.map((f) => `- ${f}`)].join('\n')
    },
  })

  register({
    name: 'obsidian_backlinks',
    description: 'List notes that link to the given note (live Obsidian backlinks). Param: path (vault-relative, required).',
    parameters: objSchema({
      path: { type: 'string', description: 'Vault-relative path of the target note.' },
    }, ['path']),
    async execute(args, exec) {
      const p = toPosix(String(args.path ?? ''))
      if (!p) throw new Error('path is required')
      insideVault(rt, p)
      const out = await obsidian(rt, ['backlinks', `path=${p}`, 'format=json'], { signal: sig(exec) })
      let list
      try { list = JSON.parse(out) } catch { return out || 'No backlinks.' }
      if (!Array.isArray(list) || !list.length) return 'No backlinks.'
      return [`${list.length} backlink(s):`, ...list.map((x) => `- ${x.file ?? x.path ?? JSON.stringify(x)}`)].join('\n')
    },
  })

  register({
    name: 'obsidian_unresolved',
    description: 'List unresolved wikilinks in the vault (links with no target file).',
    parameters: objSchema({
      limit: { type: 'integer', description: 'Max rows (default 50).' },
    }),
    async execute(args, exec) {
      const out = await obsidian(rt, ['unresolved', 'format=json'], { signal: sig(exec) })
      let list
      try { list = JSON.parse(out) } catch { return out }
      if (!Array.isArray(list) || !list.length) return 'No unresolved links.'
      const lim = Math.max(1, Math.min(500, Number(args.limit ?? 50) || 50))
      const slice = list.slice(0, lim)
      return [`${list.length} unresolved link(s)${list.length > lim ? `, showing ${lim}` : ''}:`,
        ...slice.map((x) => `- ${x.link ?? x.path ?? JSON.stringify(x)}`)].join('\n')
    },
  })

  register({
    name: 'obsidian_property_set',
    description: 'WRITE: set a typed Obsidian property (frontmatter) on a note via the official Obsidian CLI (property:set). Params: path, name, value, type (text|list|number|checkbox|date|datetime).',
    parameters: objSchema({
      path: { type: 'string' },
      name: { type: 'string' },
      value: { type: 'string' },
      type: { type: 'string', enum: ['text', 'list', 'number', 'checkbox', 'date', 'datetime'] },
    }, ['path', 'name', 'value']),
    async execute(args, exec) {
      const p = toPosix(String(args.path ?? ''))
      if (!p) throw new Error('path is required')
      const abs = insideVault(rt, p)
      if (!existsSync(abs)) throw new Error(`file not found: ${p}`)
      if (rt.isDenied(p)) throw new Error(`path is denied: ${p}`)
      const cmd = ['property:set', `name=${String(args.name ?? '')}`, `value=${String(args.value ?? '')}`, `path=${p}`]
      if (args.type) cmd.push(`type=${args.type}`)
      return await obsidian(rt, cmd, { signal: sig(exec) })
    },
  })

  register({
    name: 'obsidian_command',
    description: 'WRITE: execute an allowed Obsidian command id (allowlist in config; default: operon:rebuild-index, operon:show-index-stats). Never reload/restart/dev commands.',
    parameters: objSchema({
      id: { type: 'string', description: 'Obsidian command id from the allowlist.' },
    }, ['id']),
    async execute(args, exec) {
      const id = String(args.id ?? '')
      const allow = rt.cfg.commandAllowlist || []
      if (!allow.includes(id)) throw new Error(`command not in allowlist: ${id}. Allowed: ${allow.join(', ')}`)
      return await obsidian(rt, ['command', `id=${id}`], { signal: sig(exec) })
    },
  })

  // ── operon_* ──────────────────────────────────────────────────

  register({
    name: 'operon_health',
    description: 'Operon Agent Runtime health: lifecycle phase, admission (reads/writes), capability count, plugin version.',
    parameters: objSchema({}),
    async execute(_a, exec) {
      const doc = await operon(rt, ['health', '--json'], { signal: sig(exec) })
      if (!doc.ok) return `operon health: ${failureText(doc)}`
      const r = doc.result || {}
      const caps = (r.capabilities || []).filter((c) => c.availability === 'available').length
      return [
        `plugin: ${doc.runtime?.plugin?.version ?? '?'} (apiVersion ${r.apiVersion ?? '?'})`,
        `lifecyclePhase: ${r.lifecyclePhase ?? '?'}`,
        `admission: reads=${r.admission?.reads} writes=${r.admission?.writes}`,
        `freshness: coherence=${r.freshness?.coherence} settled=${r.freshness?.settled}`,
        `capabilities: ${caps}/${(r.capabilities || []).length} available`,
        `warnings: ${(r.warnings || []).length}`,
      ].join('\n')
    },
  })

  register({
    name: 'operon_catalog',
    description: 'Operon catalog: exact Pipeline.Status values (e.g. Project.Prebieha), priorities (label -> id) and field count. Read-only; use before any status/priority parameter.',
    parameters: objSchema({}),
    async execute(_a, exec) {
      const cat = await catalog(rt, { force: false, signal: sig(exec) })
      const lines = ['PIPELINES / STATUSES (exact Pipeline.Status):']
      for (const p of cat.pipelines) lines.push(`  ${p.name}: ${p.statuses.map((s) => `${p.name}.${s.label} (${s.id})`).join(', ')}`)
      lines.push('PRIORITIES (label -> id):')
      for (const [label, id] of cat.prioByLabel.entries()) lines.push(`  ${label} -> ${id}`)
      return lines.join('\n')
    },
  })

  register({
    name: 'operon_query',
    description: 'Query Operon tasks (read-only). Filters: checkbox (open|done|cancelled), status (exact Pipeline.Status), parentId, text, filePath (source note), dueFrom/dueTo (YYYY-MM-DD), limit (1-250), cursor. Returns TSV: id, status, priority, due, parent, file:line, description.',
    parameters: objSchema({
      checkbox: { type: 'string', enum: ['open', 'done', 'cancelled'] },
      status: { type: 'string', description: 'Exact Pipeline.Status from operon_catalog (e.g. Project.Prebieha).' },
      parentId: { type: 'string' },
      text: { type: 'string' },
      filePath: { type: 'string', description: 'Vault-relative path of the source note.' },
      dueFrom: { type: 'string' },
      dueTo: { type: 'string' },
      limit: { type: 'integer', description: '1-250 (validated in code)' },
      cursor: { type: 'string' },
    }),
    async execute(args, exec) {
      const cat = await catalog(rt, { signal: sig(exec) })
      const filters = {}
      if (args.checkbox) filters.checkbox = [String(args.checkbox)]
      if (args.status) {
        const sid = cat.statusToId.get(String(args.status))
        if (!sid) throw new Error(`unknown status "${args.status}". Use examples: ${[...cat.statusToId.keys()].slice(0, 6).join(', ')} …`)
        filters.statusIds = [sid]
      }
      if (args.parentId) filters.parentOperonId = String(args.parentId)
      if (args.text) filters.text = String(args.text)
      if (args.filePath) filters.filePath = toPosix(String(args.filePath))
      if (args.dueFrom || args.dueTo) {
        filters.due = {}
        if (args.dueFrom) filters.due.from = String(args.dueFrom)
        if (args.dueTo) filters.due.to = String(args.dueTo)
      }
      let limit = Number(args.limit ?? 25)
      if (!Number.isFinite(limit)) limit = 25
      limit = Math.max(1, Math.min(250, Math.trunc(limit)))
      const req = {
        contractVersion: 1,
        requestId: rid('q'),
        kind: 'task-query',
        consistency: 'live-verified',
        limit,
        filters,
      }
      if (args.cursor) req.cursor = String(args.cursor)
      const doc = await queryTasks(rt, req, { signal: sig(exec) })
      if (!doc.ok) {
        const code = doc?.failure?.error?.code
        if (code === 'stale-cursor') return `stale-cursor: ${failureText(doc)}\nThe index changed between pages. Re-run the query from page 1 (drop cursor).`
        return `ERROR: ${failureText(doc)}`
      }
      const res = doc.result || {}
      const tasks = res.tasks || []
      const pg = res.page || {}
      const head = `# ${tasks.length} of ${pg.actualCount ?? '?'} matching task(s)` +
        (pg.truncated ? `; next page: call operon_query with the same filters + cursor=${pg.nextCursor}` : '')
      return [head, TASK_HEADER, ...tasks.map(fmtTaskLine)].join('\n')
    },
  })

  register({
    name: 'operon_get',
    description: 'Get one Operon task by operonId. With includeFields=true returns hydrated writable fields (note, tags, assignees, estimate, priority id, …).',
    parameters: objSchema({
      id: { type: 'string' },
      includeFields: { type: 'boolean' },
    }, ['id']),
    async execute(args, exec) {
      const id = String(args.id ?? '').trim()
      if (!id) throw new Error('id is required')
      if (args.includeFields) {
        const t = await taskByIdWithFields(rt, id, { signal: sig(exec) })
        return JSON.stringify(t, null, 1)
      }
      const t = await taskById(rt, id, { signal: sig(exec) })
      return JSON.stringify(t, null, 1)
    },
  })

  register({
    name: 'operon_find',
    description: 'Find Operon tasks by text (Task Finder). Read-only. Returns TSV: id, status, priority, due, parent, file:line, description.',
    parameters: objSchema({
      text: { type: 'string', description: 'Search text (min 2 chars).' },
      checkbox: { type: 'string', enum: ['open', 'done', 'cancelled'] },
      limit: { type: 'integer', description: '1-50 (default 10)' },
    }),
    async execute(args, exec) {
      const cat = await catalog(rt, { signal: sig(exec) })
      const req = {
        contractVersion: 1,
        requestId: rid('find'),
        kind: 'task-finder',
        consistency: 'live-verified',
        limit: Math.max(1, Math.min(50, Number(args.limit ?? 10) || 10)),
      }
      if (args.text) {
        if (String(args.text).length < 2) throw new Error('text needs at least 2 characters')
        req.text = String(args.text)
      }
      const filters = {}
      if (args.checkbox) filters.checkbox = [String(args.checkbox)]
      if (filters.checkbox) req.filters = filters
      let doc = await operon(rt, ['finder', '--input', '-', '--json'], { input: JSON.stringify(req), signal: sig(exec) })
      if (!doc.ok && doc?.failure?.error?.code === 'live-settling') {
        await sleep(2500)
        doc = await operon(rt, ['finder', '--input', '-', '--json'], { input: JSON.stringify(req), signal: sig(exec) })
      }
      if (!doc.ok) return `ERROR: ${failureText(doc)}`
      const rows = (doc.result?.rows || doc.result?.tasks || []).map((row) => row.task ?? row)
      if (!rows.length) return 'No matching tasks.'
      return [`# ${rows.length} candidate(s)`, TASK_HEADER, ...rows.map(fmtTaskLine)].join('\n')
    },
  })

  register({
    name: 'operon_do',
    description: 'WRITE: one Operon mutation. action=create (description + fields, e.g. {"parentTask":"…","status":"Project.Brainstorming","priority":"NORMAL","note":"…"}), update (id + fields), complete (id), transition (id + to=exact Pipeline.Status), reminder (id + fields {"reminderRules":"dateDue.30m"}). Does preview→apply in one call; on outcome-unknown returns planRef for operon_plan_recover.',
    parameters: objSchema({
      action: { type: 'string', enum: ['create', 'update', 'complete', 'transition', 'reminder'] },
      id: { type: 'string' },
      description: { type: 'string' },
      fields: { type: 'object', description: 'Operon compact fields, e.g. {"parentTask":"abc1234","status":"Project.Brainstorming","priority":"NORMAL","note":"text"}' },
      to: { type: 'string', description: 'Transition target: exact Pipeline.Status (e.g. Project.Ukončené).' },
    }, ['action']),
    async execute(args, exec) {
      const signal = sig(exec)
      const action = String(args.action ?? '')
      const fields = args.fields && typeof args.fields === 'object' ? args.fields : {}
      if (action === 'create') {
        const desc = String(args.description ?? '').trim()
        if (!desc) throw new Error('description is required for create')
        const cmd = ['task', 'create', 'inline', desc, ...compactTokens(fields), '--json']
        const doc = await operon(rt, cmd, { signal })
        if (!doc.ok) {
          const code = doc?.failure?.error?.code
          const reason = doc?.failure?.error?.reason || ''
          if (/explicit path/i.test(reason)) {
            return `ERROR: ${failureText(doc)}\nHint: creating without a parent needs an explicit target in agent mode. Pass fields.parentTask (e.g. a project node operonId) to place the task.`
          }
          return `ERROR: ${failureText(doc)}`
        }
        return summarizeEnvelope(doc, 'create:')
      }
      if (action === 'update') {
        const id = String(args.id ?? '').trim()
        if (!id) throw new Error('id is required for update')
        if (!Object.keys(fields).length) throw new Error('fields is required for update')
        const doc = await operon(rt, ['task', 'update', '--id', id, ...compactTokens(fields), '--json'], { signal })
        if (!doc.ok) return `ERROR: ${failureText(doc)}`
        return summarizeEnvelope(doc, `update ${id}:`)
      }
      if (action === 'complete') {
        const id = String(args.id ?? '').trim()
        if (!id) throw new Error('id is required for complete')
        const doc = await operon(rt, ['task', 'complete', '--id', id, '--json'], { signal })
        if (!doc.ok) return `ERROR: ${failureText(doc)}`
        return summarizeEnvelope(doc, `complete ${id}:`)
      }
      if (action === 'transition') {
        const id = String(args.id ?? '').trim()
        const to = String(args.to ?? '').trim()
        if (!id || !to) throw new Error('id and to are required for transition')
        const cat = await catalog(rt, { signal })
        const targetStatusId = cat.statusToId.get(to)
        if (!targetStatusId) throw new Error(`unknown status "${to}". Valid e.g.: ${[...cat.statusToId.keys()].slice(0, 8).join(', ')} …`)
        const t = await taskById(rt, id, { signal })
        const loc = t.locator || {}
        const locator = { representation: loc.representation, filePath: loc.filePath }
        if (loc.representation === 'inline') {
          if (loc.lineNumber == null) throw new Error('inline task has no lineNumber locator')
          locator.lineNumber = loc.lineNumber
        }
        const currentStatusId = t?.workflow?.status?.id
        const spec = { operation: 'transition', targetStatusId }
        if (currentStatusId) spec.expectedStatusId = currentStatusId
        const intent = {
          contractVersion: 1,
          kind: 'mutation-intent',
          requestId: rid('tr'),
          target: { operonId: id, locator },
          spec,
        }
        const preview = await operon(rt, ['task', 'transition', '--input', '-', '--json'], {
          input: JSON.stringify(intent),
          signal,
        })
        if (!preview.ok) return `ERROR: ${failureText(preview)}`
        // compact-style auto-apply result (no plan) or a sealed plan to triage
        if (preview.result?.status === 'applied' || preview.result?.status === 'no-change') {
          return summarizeEnvelope(preview, `transition ${id} → ${to}:`)
        }
        const res = await triageAndApply(rt, preview, { signal })
        if (!res) return summarizeEnvelope(preview, `transition ${id} → ${to}:`)
        return res.applied ? `transition ${id} → ${to}: applied (postflight ${res.postflight || '?'})` : res.text
      }
      if (action === 'reminder') {
        const id = String(args.id ?? '').trim()
        if (!id) throw new Error('id is required for reminder')
        const rules = fields.reminderRules ?? args.fields?.reminderRules
        const dts = fields.reminderDatetimes
        if (!rules && !dts) throw new Error('fields.reminderRules or fields.reminderDatetimes is required')
        const cmd = ['reminder', 'add', '--id', id]
        if (rules) cmd.push(...compactTokens({ reminderRules: rules }))
        if (dts) cmd.push(...compactTokens({ reminderDatetimes: dts }))
        cmd.push('--json')
        const doc = await operon(rt, cmd, { signal })
        if (!doc.ok) return `ERROR: ${failureText(doc)}`
        if (doc.result?.status === 'applied' || doc.result?.status === 'no-change') return summarizeEnvelope(doc, `reminder ${id}:`)
        const res = await triageAndApply(rt, doc, { signal })
        if (!res) return summarizeEnvelope(doc, `reminder ${id}:`)
        return res.applied ? `reminder ${id}: applied (postflight ${res.postflight || '?'})` : res.text
      }
      throw new Error(`unknown action: ${action}`)
    },
  })

  register({
    name: 'operon_adopt',
    description: 'WRITE: adopt one existing Markdown checkbox as an Operon inline task. Params: path (vault-relative note), line (1-based line number of the checkbox), status? (exact Pipeline.Status for the new task), reopen? (adopt a terminal checkbox by reopening it). Does preview -> apply and returns the new operonId. To put the task under a project or set priority, call operon_do update after.',
    parameters: objSchema({
      path: { type: 'string', description: 'Vault-relative path of the note.' },
      line: { type: 'integer', description: '1-based line number of the Markdown checkbox.' },
      status: { type: 'string', description: 'Optional target Pipeline.Status (e.g. Project.Planned).' },
      reopen: { type: 'boolean', description: 'Reopen a completed checkbox while adopting it.' },
    }, ['path', 'line']),
    async execute(args, exec) {
      const signal = sig(exec)
      const p = toPosix(String(args.path ?? ''))
      if (!p) throw new Error('path is required')
      insideVault(rt, p)
      if (rt.isDenied(p)) throw new Error(`path is denied: ${p}`)
      const line = Number(args.line)
      if (!Number.isInteger(line) || line < 1) throw new Error('line must be a 1-based integer')
      const cmd = ['task', 'adopt', '--file', p, '--line', String(line), '--preview-only', '--json']
      if (args.status) {
        const cat = await catalog(rt, { signal })
        const statusId = cat.statusToId.get(String(args.status))
        if (!statusId) throw new Error(`unknown status "${args.status}". Valid e.g.: ${[...cat.statusToId.keys()].slice(0, 8).join(', ')} …`)
        cmd.push('--status-id', statusId)
      }
      if (args.reopen) cmd.push('--reopen')
      const preview = await operon(rt, cmd, { signal })
      if (!preview.ok) return `ERROR: ${failureText(preview)}`
      const newId = preview.result?.plan?.targets?.[0]?.operonId || ''
      const res = await triageAndApply(rt, preview, { signal })
      if (!res) return summarizeEnvelope(preview, `adopt ${p}:${line}:`)
      if (!res.applied) return res.text
      return `adopt ${p}:${line}${newId ? ` → ${newId}` : ''}: applied (postflight ${res.postflight || '?'})${newId ? '' : ' (new operonId not reported)'}`
    },
  })

  register({
    name: 'operon_plan_recover',
    description: 'WRITE: recover the same stored Operon plan after an outcome-unknown apply. Use ONLY with the planRef returned by operon_do. Runs `operon plan recover <planRef>` (no profile flag).',
    parameters: objSchema({
      planRef: { type: 'string' },
    }, ['planRef']),
    async execute(args, exec) {
      const ref = String(args.planRef ?? '').trim()
      if (!ref || ref.startsWith('-') || /\s/.test(ref)) throw new Error('invalid planRef')
      const doc = await operon(rt, ['plan', 'recover', ref, '--json'], { signal: sig(exec) })
      return summarizeEnvelope(doc, `recover ${ref}:`)
    },
  })

  // ── vault (optional, read-only) ────────────────────────────────

  register({
    name: 'vault_search',
    description: 'Read-only full-text search in the vault Markdown files (disk). Skips denied paths (.trash, copilot conversations, plugin data.json …). Params: query, path (folder), glob, regex, limit.',
    parameters: objSchema({
      query: { type: 'string' },
      path: { type: 'string' },
      glob: { type: 'string', description: 'e.g. **/*.md' },
      regex: { type: 'boolean' },
      limit: { type: 'integer', description: '1-200 (default 40)' },
    }, ['query']),
    async execute(args, exec) {
      const lim = Math.max(1, Math.min(200, Number(args.limit ?? 40) || 40))
      const hits = await vaultSearch(rt, {
        query: args.query,
        subPath: args.path || '',
        glob: args.glob || '',
        regex: Boolean(args.regex),
        limit: lim,
        signal: sig(exec),
      })
      return hits.length ? hits.join('\n') : 'No matches.'
    },
  })

  // ── cross-domain ───────────────────────────────────────────────

  register({
    name: 'context_for_note',
    description: 'One call for a note\'s full context: frontmatter, headings, backlinks (Obsidian), and the Operon tasks that live in that note (by filePath).',
    parameters: objSchema({
      path: { type: 'string', description: 'Vault-relative path of the note.' },
    }, ['path']),
    async execute(args, exec) {
      const signal = sig(exec)
      const p = toPosix(String(args.path ?? ''))
      if (!p) throw new Error('path is required')
      const abs = insideVault(rt, p)
      if (rt.isDenied(p)) throw new Error(`path is denied: ${p}`)
      const text = await readFile(abs, 'utf8')
      const { data, body } = parseFrontmatter(text)
      const heads = []
      for (const line of body.split(/\r?\n/)) {
        const m = /^(#{1,6})\s+(.*)$/.exec(line)
        if (m) heads.push(`${m[1]} ${m[2]}`)
        if (heads.length >= 25) break
      }
      const out = [`# context_for_note: ${p}`]
      out.push('## frontmatter')
      out.push(Object.keys(data).length ? JSON.stringify(data, null, 1) : '(none)')
      out.push('## headings')
      out.push(heads.length ? heads.join('\n') : '(none)')
      out.push('## backlinks')
      try {
        const bl = await obsidian(rt, ['backlinks', `path=${p}`, 'format=json'], { signal })
        try {
          const arr = JSON.parse(bl)
          out.push(Array.isArray(arr) && arr.length ? arr.map((x) => `- ${x.file}`).join('\n') : '(none)')
        } catch { out.push(bl || '(none)') }
      } catch (e) { out.push(`(obsidian backlinks unavailable: ${e.message})`) }
      out.push('## Operon tasks in this note')
      try {
        const doc = await queryTasks(rt, {
          contractVersion: 1,
          requestId: rid('ctx'),
          kind: 'task-query',
          consistency: 'live-verified',
          limit: 250,
          filters: { filePath: p },
        }, { signal })
        if (!doc.ok) out.push(`(query failed: ${failureText(doc)})`)
        else {
          const tasks = doc.result?.tasks || []
          out.push(tasks.length ? [TASK_HEADER, ...tasks.map(fmtTaskLine)].join('\n') : '(no tasks in this note)')
          if (doc.result?.page?.truncated) out.push(`(truncated: ${doc.result.page.truncated}; use operon_query with filePath=${p} to page)`)
        }
      } catch (e) { out.push(`(operon query failed: ${e.message})`) }
      return out.join('\n')
    },
  })

  register({
    name: 'daily_brief',
    description: 'Daily brief: today\'s daily note (if it exists) + Operon tasks that are overdue or due today + active timer state.',
    parameters: objSchema({}),
    async execute(_a, exec) {
      const signal = sig(exec)
      const today = todayLocal()
      const dc = await dailyNoteConfig(rt)
      const dailyRel = dc.folder ? `${dc.folder}/${today}.md` : `${today}.md`
      const out = [`# daily_brief ${today}`]
      out.push('## daily note')
      const dailyAbs = insideVault(rt, dailyRel)
      if (existsSync(dailyAbs)) {
        const text = await readFile(dailyAbs, 'utf8')
        const lines = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 25)
        out.push(`${dailyRel} (${lines.length} non-empty lines, first 25):`)
        out.push(lines.join('\n'))
      } else {
        out.push(`${dailyRel} does not exist yet (daily-notes.json folder="${dc.folder}")`)
      }
      out.push('## Operon: open tasks due today or overdue')
      try {
        const doc = await queryTasks(rt, {
          contractVersion: 1,
          requestId: rid('brief'),
          kind: 'task-query',
          consistency: 'live-verified',
          limit: 100,
          filters: { checkbox: ['open'], due: { to: today } },
        }, { signal })
        if (!doc.ok) out.push(`(query failed: ${failureText(doc)})`)
        else {
          const tasks = doc.result?.tasks || []
          const pg = doc.result?.page || {}
          out.push(`# ${tasks.length} of ${pg.actualCount ?? '?'} open task(s) with due <= ${today}`)
          if (tasks.length) out.push([TASK_HEADER, ...tasks.slice(0, 40).map(fmtTaskLine)].join('\n'))
        }
      } catch (e) { out.push(`(operon query failed: ${e.message})`) }
      out.push('## Operon timer')
      try {
        const timerDoc = await operon(rt, ['timer', 'state', '--json'], { signal })
        if (timerDoc.ok) out.push(JSON.stringify(timerDoc.result?.state ?? timerDoc.result ?? {}).slice(0, 500))
        else out.push(failureText(timerDoc))
      } catch (e) { out.push(`(timer state unavailable: ${e.message})`) }
      return out.join('\n')
    },
  })

  register({
    name: 'task_from_note',
    description: 'Create an Operon task from a note (optionally from a line): description = given text or line text; note/link back to the note. Params: path, line (1-based), description?, parentId?, fields?.',
    parameters: objSchema({
      path: { type: 'string' },
      line: { type: 'integer', description: '1-based line number in the note to quote.' },
      description: { type: 'string', description: 'Task description (default: the quoted line text).' },
      parentId: { type: 'string', description: 'Operon parent task id (needed by Operon when no explicit target exists).' },
      fields: { type: 'object' },
    }, ['path']),
    async execute(args, exec) {
      const signal = sig(exec)
      const p = toPosix(String(args.path ?? ''))
      const abs = insideVault(rt, p)
      if (rt.isDenied(p)) throw new Error(`path is denied: ${p}`)
      const text = await readFile(abs, 'utf8')
      const lines = text.split(/\r?\n/)
      let quote = ''
      let desc = String(args.description ?? '').trim()
      if (args.line != null) {
        const ln = Number(args.line)
        if (!Number.isInteger(ln) || ln < 1 || ln > lines.length) throw new Error(`line ${args.line} out of range (1-${lines.length})`)
        quote = lines[ln - 1].trim().slice(0, 300)
        if (!desc) desc = quote.replace(/^[-*+]\s+\[[ xX]\]\s*/, '').trim()
      }
      if (!desc) throw new Error('description is required (or give a line with text)')
      const fields = { ...(args.fields || {}) }
      if (args.parentId && !fields.parentTask) fields.parentTask = String(args.parentId)
      if (!fields.note) fields.note = `zo poznámky: ${p}${args.line != null ? ` #L${args.line}` : ''}${quote ? ` — "${quote.slice(0, 200)}"` : ''}`.slice(0, 4000)
      const doc = await operon(rt, ['task', 'create', 'inline', desc, ...compactTokens(fields), '--json'], { signal })
      if (!doc.ok) {
        const reason = doc?.failure?.error?.reason || ''
        if (/explicit path/i.test(reason)) return `ERROR: ${failureText(doc)}\nHint: pass parentId (Operon parent task id); creating without a target needs one in agent mode.`
        return `ERROR: ${failureText(doc)}`
      }
      return summarizeEnvelope(doc, `task_from_note ${p}${args.line != null ? ':' + args.line : ''}:`)
    },
  })

  register({
    name: 'note_from_task',
    description: 'From an Operon task id, return the task plus a context window from the note where it lives (path:line ± N lines). Params: id, contextLines (default 8).',
    parameters: objSchema({
      id: { type: 'string' },
      contextLines: { type: 'integer', description: 'Lines of context around the task line (0-40, default 8).' },
    }, ['id']),
    async execute(args, exec) {
      const signal = sig(exec)
      const id = String(args.id ?? '').trim()
      if (!id) throw new Error('id is required')
      const t = await taskById(rt, id, { signal })
      const loc = t.locator || {}
      const out = [`# task ${id}`, fmtTaskLine(t), '', '## description', String(t.description ?? '')]
      if (loc.filePath) {
        const abs = insideVault(rt, toPosix(loc.filePath))
        try {
          const text = await readFile(abs, 'utf8')
          const lines = text.split(/\r?\n/)
          const center = loc.lineNumber != null ? loc.lineNumber : 0
          const n = Math.max(0, Math.min(40, Number(args.contextLines ?? 8) || 8))
          const from = Math.max(0, center - n)
          const to = Math.min(lines.length, center + n + 1)
          out.push('', `## note ${loc.filePath}:${center + 1} (lines ${from + 1}-${to})`)
          for (let i = from; i < to; i++) out.push(`${i + 1 === center + 1 ? '>' : ' '} ${String(i + 1).padStart(4)} ${lines[i]}`)
        } catch (e) { out.push(`(note unreadable: ${e.message})`) }
      } else {
        out.push('(no source note locator)')
      }
      return out.join('\n')
    },
  })

  return { registered }
}
