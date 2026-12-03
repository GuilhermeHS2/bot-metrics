// Lists agent sessions from Orca's history (every agent Orca supports), adds exact cost from
// Claude Code transcripts when they are on this machine, and reads the decisions bots log in
// <workspace>/.orca-metrics/decisions.jsonl. Read-only: it never writes anything.
import type { OrcaWorkerApi } from 'orca/worker'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { DayBreakdown, Decision, MetricsData, Session } from './types'
import { CATS, MAX_STEPS, type Step } from './attrib'
import { DEFAULT_EMPTY_PATTERN, localDay, NO_WORKSPACE, periodKey, periods, rowsFor, summarize, trackedIds, withDefaults, type Config, type PeriodKind, type Rate } from './aggregate'
import { didItWork, ideas, moneyBreakdown } from './ideas'
import { strings } from './i18n'
import { cleanPrompt, parseRun, promptCosts, type RunDetail, type SubagentText } from './run'
import { CURRENCIES, fetchRates, missingRange, rateAt, type Rates } from './currency'
import { byWorkspace, dailyCost, periodTrend, previousCost, rankBy, type Point, type Ranked } from './trends'
import { parseLoadout, summarizeLoads, useCostOf, type Detail, type Inventory, type Loadout, type SessionLoad, type Used } from './loadout'
import { scanInventory } from './inventory'
import './protocol'

// Read on each load so tests (and users) can point it elsewhere.
const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
/** Claude Code's project folder name for a working directory. */
export const claudeFolder = (path: string) => path.replace(/[^a-zA-Z0-9]/g, '-')
export const DECISIONS_FILE = join('.orca-metrics', 'decisions.jsonl')
// agent.listSessions answers at most 200 per call, so ask per workspace and keep every session
// seen in storage: history then grows past what Orca still lists.
const HISTORY_LIMIT = 200
// Orca storage holds at most 256 KiB per key, so the archive is one key per UTC day, split into
// `sessions:<day>#<n>` chunks on busy days.
const LEGACY_ARCHIVE = 'sessions'
const DAY_PREFIX = 'sessions:'
export const dayKey = (at: number) => DAY_PREFIX + new Date(at).toISOString().slice(0, 10)

async function readArchive(orca: OrcaWorkerApi): Promise<{ archive: Map<string, Session>; days: Map<string, string> }> {
  const archive = new Map<string, Session>()
  const days = new Map<string, string>() // key -> stored JSON, to rewrite only days that changed
  const keys = (await orca.storage.keys()).filter((k) => k === LEGACY_ARCHIVE || k.startsWith(DAY_PREFIX))
  for (const key of keys) {
    const stored = await orca.storage.get(key)
    if (key !== LEGACY_ARCHIVE) days.set(key, JSON.stringify(stored))
    if (Array.isArray(stored)) for (const s of stored as Session[]) archive.set(s.id, s)
  }
  return { archive, days }
}

const CHUNK_BYTES = 200_000

/** Writes changed days only; one failing key does not stop the others. Returns the errors. */
async function writeArchive(orca: OrcaWorkerApi, sessions: Session[], days: Map<string, string>): Promise<string[]> {
  const errors: string[] = []
  const byDay = new Map<string, Session[]>()
  for (const s of sessions) {
    const key = dayKey(s.at)
    byDay.set(key, [...(byDay.get(key) ?? []), s])
  }
  const wanted = new Map<string, Session[]>()
  for (const [day, list] of byDay) {
    let chunk: Session[] = []
    let size = 0
    let n = 0
    for (const s of list) {
      const b = JSON.stringify(s).length + 1
      if (chunk.length && size + b > CHUNK_BYTES) {
        wanted.set(n ? `${day}#${n}` : day, chunk)
        chunk = []
        size = 0
        n++
      }
      chunk.push(s)
      size += b
    }
    wanted.set(n ? `${day}#${n}` : day, chunk)
  }
  let failed = false
  for (const [key, list] of wanted) {
    if (days.get(key) === JSON.stringify(list)) continue
    try {
      await orca.storage.set(key, list)
    } catch (e) {
      failed = true
      errors.push(`archive ${key}: ${(e as Error).message}`)
    }
  }
  // Chunks a day no longer needs; and 0.1.0/0.2.0's single key once every day is written.
  for (const key of days.keys()) if (!wanted.has(key)) await orca.storage.delete(key).catch(() => undefined)
  if (!failed && (await orca.storage.keys()).includes(LEGACY_ARCHIVE)) await orca.storage.delete(LEGACY_ARCHIVE)
  return errors
}

/** Lines are written by a bot: anything malformed is skipped, every field coerced to text. */
export function parseDecisions(text: string, workspaceId: string): Decision[] {
  const out: Decision[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const d = JSON.parse(line)
      const at = Date.parse(String(d.at))
      const decision = String(d.decision ?? '').trim().toLowerCase()
      if (!at || !decision) continue
      out.push({
        workspaceId,
        at,
        card: String(d.card ?? '').slice(0, 40),
        decision,
        category: String(d.category ?? 'other').trim().toLowerCase() || 'other',
        reason: String(d.reason ?? '').slice(0, 300)
      })
    } catch {
      continue
    }
  }
  return out
}

/** sessionId -> transcript path, for every Claude Code project folder. */
async function claudeTranscripts(): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const root = join(claudeDir(), 'projects')
  for (const dir of await readdir(root).catch(() => [] as string[])) {
    for (const f of await readdir(join(root, dir)).catch(() => [] as string[])) {
      if (f.endsWith('.jsonl')) out.set(f.slice(0, -'.jsonl'.length), join(root, dir, f))
    }
  }
  return out
}

/** A run's subagent transcripts (`<id>/subagents/agent-*.jsonl`) with their type and task from the `.meta.json` beside each. */
async function subagentsOf(path: string): Promise<(SubagentText & { mtimeMs: number })[]> {
  const dir = join(path.slice(0, -'.jsonl'.length), 'subagents')
  const out: (SubagentText & { mtimeMs: number })[] = []
  for (const f of await readdir(dir).catch(() => [] as string[])) {
    if (!f.endsWith('.jsonl')) continue
    const file = join(dir, f)
    const meta = await readFile(file.slice(0, -'.jsonl'.length) + '.meta.json', 'utf8').then(JSON.parse).catch(() => ({}))
    out.push({ type: String(meta?.agentType ?? 'agent'), description: String(meta?.description ?? '').slice(0, 120), toolUseId: meta?.toolUseId ? String(meta.toolUseId) : undefined, text: await readFile(file, 'utf8'), mtimeMs: (await stat(file)).mtimeMs })
  }
  return out
}

async function readRun(path: string): Promise<{ run: RunDetail | null; load: { load: Loadout; used: Used; detail: Detail } | null }> {
  const subs = await subagentsOf(path)
  const main = await readFile(path, 'utf8')
  return { run: parseRun(main, subs), load: parseLoadout(main, subs.map((s) => s.text)) }
}

// Sessions list the same skills over and over: keep one copy of each distinct list in memory.
const lists = new Map<string, Loadout>()
const intern = (l: Loadout) => {
  const k = l.items.map((i) => i.kind + i.id + ':' + i.chars).join('|')
  let v = lists.get(k)
  if (!v) lists.set(k, (v = l))
  return v
}
/** sessionId -> what it loaded and used, for the runs read since the worker started. */
const loads = new Map<string, { load: Loadout; used: Used; detail: Detail }>()

// Transcripts only grow; re-parse a run only when its file or a subagent's changes. Replay steps
// are dropped here: they are rebuilt on demand.
const cache = new Map<string, { key: number; run: RunDetail | null }>()

async function runOf(path: string): Promise<RunDetail | null> {
  let key = (await stat(path)).mtimeMs
  const dir = join(path.slice(0, -'.jsonl'.length), 'subagents')
  for (const f of await readdir(dir).catch(() => [] as string[])) key = Math.max(key, (await stat(join(dir, f))).mtimeMs)
  let hit = cache.get(path)
  if (!hit || hit.key !== key) {
    const { run, load } = await readRun(path)
    hit = { key, run: run && { ...run, steps: [] } }
    cache.set(path, hit)
    const id = basename(path, '.jsonl')
    if (load) loads.set(id, { ...load, load: intern(load.load) })
    else loads.delete(id)
  }
  return hit.run
}

/** Money per local day and workspace, summed over the runs that have a breakdown. */
export function dayBreakdowns(sessions: readonly Session[]): DayBreakdown[] {
  const out = new Map<string, DayBreakdown>()
  for (const s of sessions) {
    if (!s.breakdown || !s.ideas || !s.workspaceId) continue
    const day = localDay(s.at)
    const k = day + '|' + s.workspaceId
    let d = out.get(k)
    if (!d) out.set(k, (d = { day, workspaceId: s.workspaceId, items: {}, runs: 0, ideas: { longTailUSD: 0, cacheRewriteUSD: 0, startupTokens: 0, compactions: 0, calls: 0 } }))
    d.runs++
    for (const [key, v] of Object.entries(s.breakdown)) {
      const t = (d.items[key] ??= [0, 0])
      t[0] += v[0]
      t[1] += v[1]
    }
    for (const key of Object.keys(d.ideas) as (keyof typeof d.ideas)[]) d.ideas[key] += s.ideas[key]
  }
  return [...out.values()].map((d) => ({ ...d, items: round(d.items), ideas: round(d.ideas) }))
}

/** Millionths of a dollar are far below what the panel shows; full floats would double storage. */
const r6 = (n: number) => Math.round(n * 1e6) / 1e6
const round = <T extends Record<string, any>>(o: T): T => {
  const out: any = {}
  for (const [k, v] of Object.entries(o)) out[k] = Array.isArray(v) ? v.map(r6) : typeof v === 'number' ? r6(v) : v
  return out
}

/** Session fields from a parsed run. A run without a cost line (crashed) is priced from its
 *  calls and marked estimated. No run (transcript gone or unreadable): keep what was archived. */
function fromRun(run: RunDetail | null, old?: Session): Partial<Session> {
  if (!run) {
    if (!old) return { costUSD: null, claudeTokens: null, claudeCostSplit: null, lastReply: null, breakdown: null, ideas: null }
    const { costUSD, estimated, claudeTokens, claudeCostSplit, lastReply, keys, breakdown, ideas } = old
    return defined({ costUSD, estimated, claudeTokens, claudeCostSplit, lastReply, keys, breakdown, ideas })
  }
  return defined({
    costUSD: run.costUSD,
    estimated: run.estimated || undefined,
    claudeTokens: run.tokens,
    claudeCostSplit: run.estimated ? null : round(run.split),
    lastReply: run.lastReply,
    keys: run.keys.length ? run.keys : undefined,
    breakdown: round(run.breakdown),
    ideas: round(run.ideas)
  })
}
/** Storage keeps JSON only: drop fields left undefined. */
const defined = <T extends Record<string, unknown>>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T

export async function loadMetrics(orca: OrcaWorkerApi): Promise<MetricsData> {
  const errors: string[] = []
  const [ws, transcripts] = await Promise.all([orca.host.call('workspace.list', {}), claudeTranscripts()])
  const workspaces = ws.workspaces.map((w) => ({ id: w.id, name: w.name, path: w.path, project: w.project ?? null }))
  const pages = await Promise.all([
    orca.host.call('agent.listSessions', { limit: HISTORY_LIMIT }),
    ...workspaces.map((w) =>
      orca.host.call('agent.listSessions', { workspaceId: w.id, limit: HISTORY_LIMIT }).catch(() => ({ sessions: [], truncated: false }))
    )
  ])
  const truncated = pages.some((p) => p.truncated)

  const { archive, days } = await readArchive(orca)
  for (const s of pages.flatMap((p) => p.sessions)) {
    const at = s.createdAt ?? s.updatedAt
    let run: RunDetail | null = null
    const path = s.agent === 'claude' ? transcripts.get(s.sessionId) : undefined
    if (path) {
      try {
        run = await runOf(path)
      } catch (e) {
        errors.push(`${s.sessionId}: ${(e as Error).message}`)
      }
    }
    const old = archive.get(s.sessionId)
    archive.set(s.sessionId, {
      id: s.sessionId,
      agent: s.agent,
      title: (run?.firstPrompt || s.title).slice(0, 120),
      workspaceId: s.workspaceId,
      at,
      durationMs: run?.durationMs ?? old?.durationMs ?? Math.max(0, s.updatedAt - at),
      tokens: s.totalTokens,
      costUSD: null,
      lastReply: null,
      ...fromRun(run, old)
    })
  }
  // Claude runs Orca no longer lists: every transcript in each workspace's Claude folder.
  const listed = new Set(pages.flatMap((p) => p.sessions.map((s) => s.sessionId)))
  for (const w of workspaces) {
    const dir = join(claudeDir(), 'projects', claudeFolder(w.path))
    for (const f of await readdir(dir).catch(() => [] as string[])) {
      const id = f.slice(0, -'.jsonl'.length)
      if (!f.endsWith('.jsonl') || listed.has(id)) continue
      try {
        const run = await runOf(join(dir, f))
        if (!run) continue
        const old = archive.get(id)
        archive.set(id, {
          id,
          agent: 'claude',
          title: (run.firstPrompt || old?.title || '').slice(0, 120),
          workspaceId: w.id,
          at: run.startedAt,
          durationMs: run.durationMs,
          tokens: run.tokens.input + run.tokens.output + run.tokens.cacheRead + run.tokens.cacheWrite,
          costUSD: null,
          lastReply: null,
          ...fromRun(run)
        })
      } catch (e) {
        errors.push(`${id}: ${(e as Error).message}`)
      }
    }
  }
  // Older archives kept these as null; one id lets every per-workspace view include them.
  // Titles Orca or older versions kept may start with Orca's context blocks: show the request.
  const titled = (s: Session) => ({ ...s, title: cleanPrompt(s.title).slice(0, 120) || s.title })
  const sessions = [...archive.values()].map((s) => titled(s.workspaceId ? s : { ...s, workspaceId: NO_WORKSPACE })).sort((a, b) => b.at - a.at)
  try {
    errors.push(...(await writeArchive(orca, sessions, days)))
  } catch (e) {
    errors.push(`archive: ${(e as Error).message}`)
  }
  lastSessions = sessions
  lastErrors = errors

  // Only workspaces with sessions can have a bot that logs decisions.
  const used = new Set(sessions.map((s) => s.workspaceId))
  const decisions: Decision[] = []
  for (const w of workspaces) {
    if (!used.has(w.id)) continue
    const log = await readFile(join(w.path, DECISIONS_FILE), 'utf8').catch(() => '')
    decisions.push(...parseDecisions(log, w.id))
  }

  // shortcut: every session goes to the panel in one answer (Orca caps answers at 1 MiB, about 600 bytes a session, so roughly 1,500 sessions); page by period if bots grow past that. Breakdowns go per period through metrics.breakdown.
  const slim = sessions.map(({ breakdown: _b, ideas: _i, ...rest }) => rest)
  lastDecisions = decisions
  lastWorkspaces = [...workspaces, { id: NO_WORKSPACE, name: '', path: '' }].filter((w) => used.has(w.id))
  return { workspaces: lastWorkspaces, sessions: slim, decisions, truncated, errors }
}

// The archive as of the last load, so a breakdown request does not re-read storage.
let lastSessions: Session[] | null = null
let lastWorkspaces: MetricsData['workspaces'] | null = null
let lastDecisions: Decision[] = []
let lastErrors: string[] = []

/** Day breakdowns of some workspaces between two moments (the panel's scope and period). */
export async function loadBreakdowns(orca: OrcaWorkerApi, ids: string[], from: number, to: number): Promise<DayBreakdown[]> {
  const sessions = lastSessions ?? [...(await readArchive(orca)).archive.values()]
  const want = new Set(ids)
  return dayBreakdowns(sessions.filter((s) => s.workspaceId && want.has(s.workspaceId) && s.at >= from && s.at < to))
}

/** `fresh`: read the sessions again (panel opened or Refresh pressed) instead of answering from the last load. */
export type ChartsQuery = { scope: string; kind: PeriodKind; period: string | null; n: number; fresh?: boolean }
export type Charts = {
  currency: string
  currencies: readonly string[]
  /** True when the chosen currency had no rates and amounts fell back to USD. */
  noRates: boolean
  /** `bot`: an Orca bot folder (~/.orca/bots/*); `project`: its Orca project, or '' when none. */
  workspaces: { id: string; name: string; tracked: boolean; bot: boolean; project: string }[]
  /** The period's cost per Claude token kind, plus what has no split (other agents, crashed runs). */
  tokenCost: { input: number; output: number; cacheRead: number; cacheWrite: number; other: number }
  tokenCount: { input: number; output: number; cacheRead: number; cacheWrite: number }
  periods: string[]
  period: string | null
  total: number
  previous: number | null
  running: boolean
  daily: Point[]
  trend: Point[]
  byWorkspace: { id: string | null; name: string; value: number }[]
  /** Per agent (claude, codex, ...); `unpriced` runs had no price set. */
  byAgent: Ranked[]
  /** Per Orca project; a workspace outside any project counts under its own name, chats outside a workspace under ''. */
  byProject: Ranked[]
  /** Every chat of the period, dearest first; `cost` null when it has no price. */
  chats: { id: string; title: string; workspace: string; workspaceId: string | null; agent: string; at: number; durationMs: number; tokens: number; cost: number | null; estimated: boolean; keys: string[] }[]
}

/** USD -> the saved currency: a manual rate, else the day's ECB rate; USD when there are no rates. */
async function shownCurrency(orca: OrcaWorkerApi, c: Config, sessions: readonly Session[]): Promise<{ currency: string; rate: Rate; noRates: boolean; stale: boolean }> {
  const same = { currency: c.currency, rate: () => 1, noRates: false, stale: false }
  if (c.currency === 'USD' || !sessions.length) return same
  if (c.manualRate > 0) return { ...same, rate: () => c.manualRate }
  const { rates, stale } = await loadRates(orca, c.currency, Math.min(...sessions.map((s) => s.at)), Date.now())
  const oldest = rates[Object.keys(rates).sort()[0]]
  if (oldest === undefined) return { ...same, currency: 'USD', noRates: true }
  return { ...same, rate: (at) => rateAt(rates, at) ?? oldest, stale }
}

/** What the charts panel draws, priced with the settings the main panel saved (storage key `settings`). */
export async function loadCharts(orca: OrcaWorkerApi, q: ChartsQuery): Promise<Charts> {
  if (q.fresh || !lastSessions || !lastWorkspaces) await loadMetrics(orca)
  const sessions = lastSessions!
  const ws = lastWorkspaces!
  const c = withDefaults((await orca.storage.get('settings').catch(() => null)) as any)
  const tracked = trackedIds(c, ws)
  const all = ws.map((w) => w.id)
  const ids = q.scope === 'everything' ? all : all.includes(q.scope) ? [q.scope] : tracked
  const { currency, rate, noRates } = await shownCurrency(orca, c, sessions)
  const rows = rowsFor(sessions, c, ids, rate)
  const list = periods(rows, q.kind)
  const period = q.period && list.includes(q.period) ? q.period : (list[0] ?? null)
  const name = (id: string | null) => (id === null ? '' : (ws.find((w) => w.id === id)?.name ?? id))
  const project = (id: string | null) => { const w = ws.find((x) => x.id === id); return w?.project || w?.name || '' }
  const base = { currency, currencies: CURRENCIES, noRates, workspaces: ws.map((w) => ({ id: w.id, name: w.name, tracked: tracked.includes(w.id), bot: /[\\/]\.orca[\\/]bots[\\/]/.test(w.path), project: w.project || '' })), periods: list, period }
  const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  if (!period) return { ...base, total: 0, previous: null, running: false, daily: [], trend: [], byWorkspace: [], byAgent: [], byProject: [], chats: [], tokenCost: { ...none, other: 0 }, tokenCount: none }
  const inPeriod = rows.filter((r) => periodKey(r.at, q.kind) === period)
  const tokenCost = { ...none, other: 0 }
  const tokenCount = { ...none }
  for (const r of inPeriod) {
    const split = r.estimated ? null : r.claudeCostSplit
    if (split) for (const k of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) tokenCost[k] += split[k]
    else tokenCost.other += r.cost ?? 0
    if (r.claudeTokens) for (const k of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) tokenCount[k] += r.claudeTokens[k]
  }
  // Web searches are left out of the split: what is left of a run's cost goes to `other`.
  for (const r of inPeriod) if (!r.estimated && r.claudeCostSplit) tokenCost.other += Math.max(0, (r.cost ?? 0) - Object.values(r.claudeCostSplit).reduce((t, v) => t + v, 0))
  return {
    ...base,
    tokenCost,
    tokenCount,
    total: inPeriod.reduce((n, r) => n + (r.cost ?? 0), 0),
    ...previousCost(rows, q.kind, period, Date.now()),
    daily: dailyCost(inPeriod, q.kind, period),
    trend: periodTrend(rows, q.kind, period, Math.min(Math.max(q.n, 2), 52)),
    byWorkspace: byWorkspace(inPeriod, 6).map(([id, value]) => ({ id, name: name(id), value })),
    byAgent: rankBy(inPeriod, (r) => r.agent, 6),
    byProject: rankBy(inPeriod, (r) => project(r.workspaceId), 6),
    chats: [...inPeriod]
      .sort((a, b) => (b.cost ?? -1) - (a.cost ?? -1) || b.at - a.at)
      .map((r) => ({ id: r.id, title: r.title, workspace: name(r.workspaceId), workspaceId: r.workspaceId, agent: r.agent, at: r.at, durationMs: r.durationMs, tokens: r.tokens, cost: r.cost, estimated: r.estimated, keys: r.keys ?? [] }))
  }
}

/** `scope`: 'all' (the tracked bots), 'everything', or one workspace id. `locale` picks the language of the ideas. */
export type DiagnosticsQuery = { scope: string; kind: PeriodKind; period: string | null; locale: string; fresh?: boolean }

/** Why a scope and period cost what they did, in the saved currency: runs, decisions, where the
 *  money went, ideas to save, the notes' before/after, and what the settings tab lists. */
export async function loadDiagnostics(orca: OrcaWorkerApi, q: DiagnosticsQuery) {
  if (q.fresh || !lastSessions || !lastWorkspaces) await loadMetrics(orca)
  const sessions = lastSessions!
  const ws = lastWorkspaces!
  const t = strings(q.locale)
  const settings = withDefaults((await orca.storage.get('settings').catch(() => null)) as any)
  const tracked = trackedIds(settings, ws)
  const all = ws.map((w) => w.id)
  const scope = q.scope === 'everything' || all.includes(q.scope) ? q.scope : 'all'
  const ids = scope === 'everything' ? all : scope === 'all' ? tracked : [scope]
  const name = (id: string | null) => (id === NO_WORKSPACE ? t.noWorkspace : (ws.find((w) => w.id === id)?.name ?? id ?? '-'))
  const { currency, rate, noRates, stale } = await shownCurrency(orca, settings, sessions)
  const list = periods([...sessions, ...lastDecisions].filter((x) => x.workspaceId && ids.includes(x.workspaceId)), q.kind)
  const period = q.period && list.includes(q.period) ? q.period : (list[0] ?? null)
  const runs = new Map<string, number>()
  for (const s of sessions) if (s.workspaceId) runs.set(s.workspaceId, (runs.get(s.workspaceId) ?? 0) + 1)
  const base = {
    currency, currencies: CURRENCIES, noRates, stale, errors: lastErrors.slice(0, 5), settings, defaultEmptyPattern: DEFAULT_EMPTY_PATTERN, scope, periods: list, period,
    scopes: [...tracked, ...all.filter((id) => !tracked.includes(id))].map((id) => ({ id, name: name(id) })),
    workspaces: ws.filter((w) => w.id !== NO_WORKSPACE).map((w) => ({ id: w.id, name: w.name, path: w.path, runs: runs.get(w.id) ?? 0, tracked: tracked.includes(w.id) })),
    agents: [...new Set(sessions.map((s) => s.agent))].sort()
  }
  if (!period) return { ...base, overview: null, money: null, ideas: [], notes: [] }
  const s = summarize(sessions, lastDecisions, settings, ids, q.kind, period, rate)
  const allRows = rowsFor(sessions, settings, ids, rate)
  const ats = s.rows.map((r) => r.at)
  const days = ats.length ? await loadBreakdowns(orca, ids, new Date(Math.min(...ats)).setHours(0, 0, 0, 0), Math.max(...ats) + 1) : []
  const m = moneyBreakdown(days, ids, q.kind, period, rate)
  return {
    ...base,
    overview: {
      cost: s.costUSD, estimated: s.estimated, ...previousCost(allRows, q.kind, period, Date.now()),
      runs: s.rows.length, durationMs: s.durationMs, avgCost: s.avgCostUSD,
      emptyRuns: s.emptyRuns, emptyCost: s.emptyCostUSD, costPerDecision: s.costPerDecisionUSD, decisions: s.decisions.length, unpriced: s.unpriced,
      byDecision: s.byDecision, rejectedByCategory: s.rejectedByCategory, rejected: s.rejected.map((d) => ({ card: d.card, reason: d.reason })),
      cacheHitRate: s.cacheHitRate
    },
    // Rows that would read 0.00 in any currency are noise.
    money: { total: m.total, cats: m.cats.filter((c) => c.total >= 0.005).map((c) => ({ ...c, keys: c.keys.slice(0, 10) })) },
    ideas: ideas(days, s.rows, ids, q.kind, period, rate).map((i) => ({
      id: i.id, title: t.ideaTitle(i.id, i.key), steps: t.ideaSteps(i.id), effort: t.efforts[i.effort], now: i.now, save: i.save, bots: i.workspaces.map(name)
    })),
    notes: settings.notes.filter((n) => !n.workspaceId || ids.includes(n.workspaceId)).map((n) => ({ ...n, ...didItWork(n, allRows) }))
  }
}
export type Diagnostics = Awaited<ReturnType<typeof loadDiagnostics>>

export type ContextQuery = { scope: string; kind: PeriodKind; period: string | null; fresh?: boolean }

/** What Claude Code sessions loaded at start and what they used, for a scope and period, in the saved
 *  currency, next to what is installed. Only sessions whose transcript has the listing records count. */
/** The Claude runs of a scope and period, priced in the saved currency, as the Context tab picks them. */
async function contextRuns(orca: OrcaWorkerApi, q: ContextQuery) {
  if (q.fresh || !lastSessions || !lastWorkspaces) await loadMetrics(orca)
  const sessions = lastSessions!
  const ws = lastWorkspaces!
  const settings = withDefaults((await orca.storage.get('settings').catch(() => null)) as any)
  const tracked = trackedIds(settings, ws)
  const all = ws.map((w) => w.id)
  const scope = q.scope === 'everything' || all.includes(q.scope) ? q.scope : 'all'
  const ids = scope === 'everything' ? all : scope === 'all' ? tracked : [scope]
  const { currency, rate, noRates } = await shownCurrency(orca, settings, sessions)
  const rows = rowsFor(sessions, settings, ids, rate).filter((r) => r.agent === 'claude')
  const list = periods(rows, q.kind)
  const period = q.period && list.includes(q.period) ? q.period : (list[0] ?? null)
  const inPeriod = period ? rows.filter((r) => periodKey(r.at, q.kind) === period) : []
  const name = (id: string | null) => (id === NO_WORKSPACE || !id ? '' : (ws.find((w) => w.id === id)?.name ?? id))
  return { ws, tracked, all, scope, currency, rate, noRates, list, period, inPeriod, name }
}

export async function loadContext(orca: OrcaWorkerApi, q: ContextQuery) {
  const { tracked, all, scope, currency, rate, noRates, list, period, inPeriod, name } = await contextRuns(orca, q)
  const withData: SessionLoad[] = []
  let spent = 0
  for (const r of inPeriod) {
    const l = loads.get(r.id)
    if (!l) continue
    spent += (r.costUSD ?? 0) * rate(r.at)
    withData.push({ ...l, startupTokens: r.ideas?.startupTokens ?? 0, startupCost: (r.breakdown?.['Startup context|context']?.[1] ?? 0) * rate(r.at), useCost: useCostOf(r.breakdown, rate(r.at)) })
  }
  const dir = claudeDir()
  const inv: Inventory | null = await scanInventory(dir, process.env.CLAUDE_CONFIG_DIR ? join(dir, '.claude.json') : join(homedir(), '.claude.json')).catch(() => null)
  return {
    currency, noRates, scope, periods: list, period,
    scopes: [...tracked, ...all.filter((id) => !tracked.includes(id))].map((id) => ({ id, name: name(id) })),
    claudeSessions: inPeriod.length,
    /** Total spend of the sessions summed below: the start-up context is a share of it, never more. */
    spent,
    ...summarizeLoads(withData, inv)
  }
}
export type Context = Awaited<ReturnType<typeof loadContext>>

/** One entry of the Context tab (`key` = `kind:id`): the chats of the scope and period that called it,
 *  dearest first, with what its calls cost there and what they did (MCP tools, agent tasks, skill arguments). */
export async function loadContextItem(orca: OrcaWorkerApi, q: ContextQuery & { key: string }) {
  const { inPeriod, rate, currency, name } = await contextRuns(orca, { ...q, fresh: false })
  const chats: { id: string; title: string; workspace: string; at: number; auto: number; direct: number; cost: number; what: [string, number][] }[] = []
  const what = new Map<string, number>()
  let loadedIn = 0
  for (const r of inPeriod) {
    const l = loads.get(r.id)
    if (!l) continue
    const i = q.key.indexOf(':')
    if (l.load.items.some((x) => x.kind === q.key.slice(0, i) && x.id === q.key.slice(i + 1))) loadedIn++
    const u = l.used[q.key]
    if (!u) continue
    const d = l.detail[q.key] ?? {}
    for (const [w, n] of Object.entries(d)) what.set(w, (what.get(w) ?? 0) + n)
    chats.push({ id: r.id, title: r.title, workspace: name(r.workspaceId), at: r.at, auto: u[0], direct: u[1], cost: useCostOf(r.breakdown, rate(r.at))[q.key] ?? 0, what: Object.entries(d).sort((a, b) => b[1] - a[1]).slice(0, 5) })
  }
  chats.sort((a, b) => b.cost - a.cost || b.auto + b.direct - a.auto - a.direct)
  return { currency, key: q.key, loadedIn, chats: chats.slice(0, 50), more: Math.max(0, chats.length - 50), what: [...what].sort((a, b) => b[1] - a[1]).slice(0, 12) }
}
export type ContextItem = Awaited<ReturnType<typeof loadContextItem>>

// The ECB has no rate for weekends or for today before it publishes: after a fetch, wait this
// long before asking again for the newest days.
const REFETCH_MS = 6 * 3600_000

/** Daily rates for a currency, cached in storage; on a network error the stored ones, marked stale. */
export async function loadRates(orca: OrcaWorkerApi, currency: string, from: number, to: number): Promise<{ rates: Rates; stale: boolean; error: string | null }> {
  const key = 'rates:' + currency
  const stored: any = (await orca.storage.get(key).catch(() => null)) ?? {}
  const rates: Rates = stored.rates ?? {}
  const missing = missingRange(rates, from, to)
  const oldest = Object.keys(rates).sort()[0]
  const justAsked = stored.fetchedAt && Date.now() - stored.fetchedAt < REFETCH_MS && oldest && missing && missing[0] > oldest
  if (!missing || justAsked) return { rates, stale: false, error: null }
  try {
    const fresh = { ...rates, ...(await fetchRates(currency, missing[0], missing[1])) }
    await orca.storage.set(key, { rates: fresh, fetchedAt: Date.now() })
    return { rates: fresh, stale: false, error: null }
  } catch (e) {
    return { rates, stale: true, error: (e as Error).message }
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  // A new activation may be another Orca host: never answer from the previous one's load.
  lastSessions = null
  lastWorkspaces = null
  orca.panels.handle('metrics.load', () => loadMetrics(orca))
  orca.panels.handle('metrics.breakdown', ({ ids, from, to }) => loadBreakdowns(orca, ids, from, to))
  orca.panels.handle('metrics.charts', (q) => loadCharts(orca, q))
  orca.panels.handle('metrics.diagnostics', (q) => loadDiagnostics(orca, q))
  orca.panels.handle('metrics.context', (q) => loadContext(orca, q))
  orca.panels.handle('metrics.contextItem', (q) => loadContextItem(orca, q))
  orca.panels.handle('metrics.rates', ({ currency, from, to }) => loadRates(orca, currency, from, to))
  orca.panels.handle('metrics.prompts', async ({ sessionId }) => {
    const path = (await claudeTranscripts()).get(sessionId)
    return path ? promptCosts(await readFile(path, 'utf8'), await subagentsOf(path)) : null
  })
  orca.panels.handle('metrics.replay', async ({ sessionId }) => {
    const path = (await claudeTranscripts()).get(sessionId)
    const run = path ? (await readRun(path)).run : null
    if (!run) return null
    return {
      steps: run.steps.map((s: Step) => ({ ...s, usd: s.w * run.scale })),
      subagents: run.subagents,
      mainUSD: run.mainUSD,
      capped: run.ideas.calls > MAX_STEPS,
      cats: CATS,
      estimated: run.estimated
    }
  })
}
