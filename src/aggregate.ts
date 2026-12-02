// Pure week/month summaries over what the worker loaded. Used by src/panel.tsx.
import type { ClaudeTokens, Decision, Session, Workspace } from './types'

export type PeriodKind = 'week' | 'month'

export type Config = {
  /** Workspace ids to count. null: the default (Orca bot folders, else every workspace). */
  tracked: string[] | null
  /** Agents to leave out. */
  hiddenAgents: string[]
  /** USD per 1M tokens, for sessions without an exact cost. */
  prices: Record<string, number>
  /** Case-insensitive regex on a Claude session's final reply: a match is a run with nothing to do. */
  emptyPattern: string
  /** Currency amounts are shown in; USD needs no exchange rate. */
  currency: string
  /** Units of `currency` per USD typed by the user; 0 uses daily rates. */
  manualRate: number
  /** Changes the user made, to compare cost per run before and after. */
  notes: Note[]
}

export type Note = { at: number; text: string; workspaceId: string | null }

/** Workspace id of chats Orca lists outside any workspace. */
export const NO_WORKSPACE = '-'

export const DEFAULT_EMPTY_PATTERN = '^\\s*(nada|nenhum|nenhuma|nothing|no |none)'
export const DEFAULT_CONFIG: Config = { tracked: null, hiddenAgents: [], prices: {}, emptyPattern: DEFAULT_EMPTY_PATTERN, currency: 'USD', manualRate: 0, notes: [] }
/** Settings saved by an older version lack newer fields. */
export const withDefaults = (c: Partial<Config> | null | undefined): Config => ({ ...DEFAULT_CONFIG, ...c })
/** Converts USD at a moment into the chosen currency. */
export type Rate = (at: number) => number
const usdRate: Rate = () => 1

/** Orca bots live in ~/.orca/bots/<name>; with none, every workspace counts. */
export function trackedIds(config: Config, workspaces: readonly Workspace[]): string[] {
  if (config.tracked) return config.tracked
  const bots = workspaces.filter((w) => /[\\/]\.orca[\\/]bots[\\/]/.test(w.path)).map((w) => w.id)
  return bots.length ? bots : workspaces.map((w) => w.id)
}

export function emptyMatcher(pattern: string): (reply: string | null) => boolean | null {
  let re: RegExp | null = null
  try {
    re = new RegExp(pattern, 'i')
  } catch {
    re = null
  }
  return (reply) => (reply === null || !re ? null : re.test(reply))
}

const pad = (n: number) => String(n).padStart(2, '0')
/** The local calendar day of a moment, `YYYY-MM-DD`. */
export function localDay(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Local-time period a moment falls in: "2026-12" for a month, the Monday "2026-11-30" for a week. */
export function periodKey(ms: number, kind: PeriodKind): string {
  const d = new Date(ms)
  if (kind === 'month') return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7))
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function periods(items: readonly { at: number }[], kind: PeriodKind): string[] {
  return [...new Set(items.map((x) => periodKey(x.at, kind)))].sort().reverse()
}

const count = (values: string[]): [string, number][] => {
  const m = new Map<string, number>()
  for (const v of values) m.set(v, (m.get(v) ?? 0) + 1)
  return [...m].sort((a, b) => b[1] - a[1])
}

export const REJECTED = new Set(['rejected', 'reprovada', 'reprovado'])

export type Row = Session & { cost: number | null; estimated: boolean; empty: boolean | null }

/** Exact cost when known, else tokens at the agent's price, else unknown; in the chosen currency. */
export function priced(s: Session, config: Config, isEmpty: (r: string | null) => boolean | null, rate: Rate = usdRate): Row {
  const price = config.prices[s.agent]
  const usd = s.costUSD ?? (price > 0 ? (s.tokens / 1e6) * price : null)
  const r = rate(s.at)
  const split = s.claudeCostSplit
  return {
    ...s,
    cost: usd === null ? null : usd * r,
    claudeCostSplit: split ? { input: split.input * r, output: split.output * r, cacheRead: split.cacheRead * r, cacheWrite: split.cacheWrite * r } : split,
    estimated: s.estimated === true || (s.costUSD === null && usd !== null),
    empty: isEmpty(s.lastReply)
  }
}

/** Every priced run of the scope, any period. */
export function rowsFor(sessions: readonly Session[], config: Config, scope: readonly string[], rate: Rate = usdRate): Row[] {
  const ids = new Set(scope)
  const isEmpty = emptyMatcher(config.emptyPattern)
  return sessions
    .filter((s) => s.workspaceId && ids.has(s.workspaceId) && !config.hiddenAgents.includes(s.agent))
    .map((s) => priced(s, config, isEmpty, rate))
}

export function summarize(
  sessions: readonly Session[],
  decisions: readonly Decision[],
  config: Config,
  scope: readonly string[],
  kind: PeriodKind,
  key: string,
  rate: Rate = usdRate
) {
  const ids = new Set(scope)
  const rows = rowsFor(sessions, config, scope, rate).filter((s) => periodKey(s.at, kind) === key)
  const ds = decisions.filter((d) => ids.has(d.workspaceId) && periodKey(d.at, kind) === key)
  const sum = (rs: Row[], f: (r: Row) => number) => rs.reduce((t, r) => t + f(r), 0)
  const empty = rows.filter((r) => r.empty)
  const costUSD = sum(rows, (r) => r.cost ?? 0)
  const rejected = ds.filter((d) => REJECTED.has(d.decision))
  const split = rows.filter((r) => r.claudeTokens).map((r) => r.claudeTokens as ClaudeTokens)
  const claude = split.length
    ? {
        sessions: split.length,
        input: split.reduce((t, x) => t + x.input, 0),
        output: split.reduce((t, x) => t + x.output, 0),
        cacheRead: split.reduce((t, x) => t + x.cacheRead, 0),
        cacheWrite: split.reduce((t, x) => t + x.cacheWrite, 0)
      }
    : null
  const costs = rows.filter((r) => r.claudeCostSplit).map((r) => r.claudeCostSplit as ClaudeTokens)
  const claudeCost = costs.length
    ? {
        input: costs.reduce((t, x) => t + x.input, 0),
        output: costs.reduce((t, x) => t + x.output, 0),
        cacheRead: costs.reduce((t, x) => t + x.cacheRead, 0),
        cacheWrite: costs.reduce((t, x) => t + x.cacheWrite, 0)
      }
    : null
  const prompt = claude ? claude.input + claude.cacheRead + claude.cacheWrite : 0
  return {
    /** Claude Code sessions with a known token split; null when there are none. */
    claude,
    /** USD per token kind for the same Claude sessions; null before 0.3.0 data exists. */
    claudeCost,
    /** Share of Claude prompt tokens read from cache instead of sent fresh or written to it. */
    cacheHitRate: prompt ? claude!.cacheRead / prompt : null,
    rows,
    decisions: ds,
    costUSD,
    estimated: rows.some((r) => r.estimated),
    unpriced: rows.filter((r) => r.cost === null).length,
    durationMs: sum(rows, (r) => r.durationMs),
    tokens: sum(rows, (r) => r.tokens),
    /** null: no session here can tell (no Claude transcript). */
    emptyRuns: rows.some((r) => r.empty !== null) ? empty.length : null,
    emptyCostUSD: sum(empty, (r) => r.cost ?? 0),
    avgCostUSD: rows.length ? costUSD / rows.length : 0,
    costPerDecisionUSD: ds.length ? costUSD / ds.length : null,
    byDecision: count(ds.map((d) => d.decision)),
    rejectedByCategory: count(rejected.map((d) => d.category)),
    rejected
  }
}

export const usd = (n: number) => `US$ ${n.toFixed(2)}`
/** An amount in a currency, formatted for the user's locale. */
export function money(n: number, currency: string, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(n)
  } catch {
    return `${currency} ${n.toFixed(2)}`
  }
}
export function duration(ms: number): string {
  const s = Math.round(ms / 1000)
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`
}
