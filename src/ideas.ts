// Where the money went in a period, what could be saved, and whether a change paid off.
// The idea rules adapt ngoclinh93qt/orca-bot-metrics (MIT), ranked by money instead of tokens,
// plus two of ours: cache rewritten between runs, and runs with nothing to do.
import { periodKey, type Note, type PeriodKind, type Rate, type Row } from './aggregate'
import type { DayBreakdown } from './types'

const noon = (day: string) => {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(y, m - 1, d, 12).getTime()
}
const inPeriod = (days: readonly DayBreakdown[], scope: readonly string[], kind: PeriodKind, key: string) => {
  const ids = new Set(scope)
  return days.filter((d) => ids.has(d.workspaceId) && periodKey(noon(d.day), kind) === key)
}
const split = (k: string) => [k.slice(0, k.indexOf('|')), k.slice(k.indexOf('|') + 1)] as const

export type CategoryMoney = { cat: string; total: number; again: number; keys: [string, number][] }

/** Money per category (and its keys) in the chosen currency; `again` is what blocks cost after
 *  the call that brought them in. */
export function moneyBreakdown(days: readonly DayBreakdown[], scope: readonly string[], kind: PeriodKind, key: string, rate: Rate): { cats: CategoryMoney[]; total: number } {
  const cats = new Map<string, { total: number; first: number; keys: Map<string, number> }>()
  let total = 0
  for (const d of inPeriod(days, scope, kind, key)) {
    const r = rate(noon(d.day))
    for (const [k, [first, all]] of Object.entries(d.items)) {
      const [cat, sub] = split(k)
      let c = cats.get(cat)
      if (!c) cats.set(cat, (c = { total: 0, first: 0, keys: new Map() }))
      c.total += all * r
      c.first += first * r
      c.keys.set(sub, (c.keys.get(sub) ?? 0) + all * r)
      total += all * r
    }
  }
  const out = [...cats].map(([cat, c]) => ({ cat, total: c.total, again: Math.max(0, c.total - c.first), keys: [...c.keys].sort((a, b) => b[1] - a[1]) }))
  return { cats: out.sort((a, b) => b.total - a.total), total }
}

export type IdeaId = 'empty-runs' | 'cache-rewrite' | 'startup' | 'tool-lists' | 'file-dumps' | 'gh-output' | 'big-file' | 'thinking' | 'long-runs' | 'compactions'
export type Idea = { id: IdeaId; now: number; save: number; effort: 'quick' | 'medium' | 'bigger'; workspaces: string[]; key?: string }

type Rule = { id: IdeaId; share: number; effort: Idea['effort']; item?: (cat: string, key: string) => boolean }
const RULES: Rule[] = [
  { id: 'empty-runs', share: 0.9, effort: 'quick' },
  { id: 'cache-rewrite', share: 1, effort: 'quick' },
  { id: 'startup', share: 0.2, effort: 'medium', item: (c) => c === 'Startup context' },
  { id: 'tool-lists', share: 0.5, effort: 'quick', item: (c) => c === 'Harness lists' },
  { id: 'file-dumps', share: 0.5, effort: 'quick', item: (c, k) => c === 'Shell output' && /^(sed|cat|head|tail)$/.test(k) },
  { id: 'gh-output', share: 0.4, effort: 'quick', item: (c, k) => c === 'Shell output' && k.startsWith('gh ') },
  { id: 'big-file', share: 0.5, effort: 'medium' },
  { id: 'thinking', share: 0.3, effort: 'quick', item: (c, k) => c === 'Own earlier output' && k === 'Thinking' },
  { id: 'long-runs', share: 0.5, effort: 'bigger' },
  { id: 'compactions', share: 0.5, effort: 'bigger', item: (c) => c === 'Compacted summary' }
]
const BIG_FILE_SHARE = 0.005
const COMPACTIONS_SHARE = 0.02
const MIN_SAVE = 0.01

/** Savings ideas for the period, largest saving first. Savings are rough estimates. */
export function ideas(days: readonly DayBreakdown[], rows: readonly Row[], scope: readonly string[], kind: PeriodKind, key: string, rate: Rate): Idea[] {
  const ds = inPeriod(days, scope, kind, key)
  const per = new Map<IdeaId, Map<string, number>>()
  const add = (id: IdeaId, ws: string, v: number) => {
    if (!(v > 0)) return
    const m = per.get(id) ?? new Map<string, number>()
    m.set(ws, (m.get(ws) ?? 0) + v)
    per.set(id, m)
  }
  let total = 0
  const files = new Map<string, Map<string, number>>()
  for (const d of ds) {
    const r = rate(noon(d.day))
    add('cache-rewrite', d.workspaceId, d.ideas.cacheRewriteUSD * r)
    add('long-runs', d.workspaceId, d.ideas.longTailUSD * r)
    for (const [k, [, all]] of Object.entries(d.items)) {
      const [cat, sub] = split(k)
      total += all * r
      for (const rule of RULES) if (rule.item?.(cat, sub)) add(rule.id, d.workspaceId, all * r)
      if (cat === 'File reads' && sub !== 'other') {
        const f = files.get(sub) ?? new Map<string, number>()
        f.set(d.workspaceId, (f.get(d.workspaceId) ?? 0) + all * r)
        files.set(sub, f)
      }
    }
  }
  const ids = new Set(scope)
  for (const row of rows) if (row.empty && row.workspaceId && ids.has(row.workspaceId)) add('empty-runs', row.workspaceId, row.cost ?? 0)
  const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0)
  let bigFile: string | undefined
  const top = [...files].sort((a, b) => sum(b[1]) - sum(a[1]))[0]
  if (top && sum(top[1]) > total * BIG_FILE_SHARE) {
    bigFile = top[0]
    per.set('big-file', top[1])
  }
  const compact = per.get('compactions')
  if (compact && sum(compact) <= total * COMPACTIONS_SHARE) per.delete('compactions')

  const out: Idea[] = []
  for (const rule of RULES) {
    const m = per.get(rule.id)
    if (!m) continue
    const now = sum(m)
    const save = now * rule.share
    if (save < MIN_SAVE) continue
    const idea: Idea = { id: rule.id, now, save, effort: rule.effort, workspaces: [...m].sort((a, b) => b[1] - a[1]).map(([w]) => w) }
    if (rule.id === 'big-file') idea.key = bigFile
    out.push(idea)
  }
  return out.sort((a, b) => b.save - a.save)
}

const WINDOW_MS = 3 * 24 * 3600_000

/** Average cost per run in the 3 days before a note and the 3 days after it; null with no runs. */
export function didItWork(note: Note, rows: readonly Row[]): { before: number | null; after: number | null; runsBefore: number; runsAfter: number } {
  const mine = rows.filter((r) => r.cost !== null && (!note.workspaceId || r.workspaceId === note.workspaceId))
  const before = mine.filter((r) => r.at >= note.at - WINDOW_MS && r.at < note.at)
  const after = mine.filter((r) => r.at > note.at && r.at <= note.at + WINDOW_MS)
  const avg = (rs: Row[]) => (rs.length ? rs.reduce((t, r) => t + (r.cost ?? 0), 0) / rs.length : null)
  return { before: avg(before), after: avg(after), runsBefore: before.length, runsAfter: after.length }
}
