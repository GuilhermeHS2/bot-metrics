// Series for the Overview charts, from priced rows in the shown currency.
import { localDay, periodKey, type PeriodKind } from './aggregate'

type Priced = { at: number; cost: number | null; workspaceId: string | null }
export type Point = { key: string; value: number }

const start = (key: string) => {
  const [y, m, d] = key.split('-').map(Number)
  return new Date(y, m - 1, d || 1)
}
/** Local midnight a period starts at. */
export const periodStart = (key: string | undefined) => (key ? start(key).getTime() : 0)
/** The period right after `key`. */
export function nextPeriod(key: string, kind: PeriodKind): string {
  const d = start(key)
  if (kind === 'week') d.setDate(d.getDate() + 7)
  else d.setMonth(d.getMonth() + 1)
  return periodKey(d.getTime(), kind)
}
const sum = (rows: readonly Priced[], keyOf: (at: number) => string) => {
  const m = new Map<string, number>()
  for (const r of rows) if (r.cost !== null) m.set(keyOf(r.at), (m.get(keyOf(r.at)) ?? 0) + r.cost)
  return m
}

/** Cost per local day of the period, every day of it, zero when nothing ran. */
export function dailyCost(rows: readonly Priced[], kind: PeriodKind, period: string): Point[] {
  const totals = sum(rows, localDay)
  const d = start(period)
  const out: Point[] = []
  do {
    const key = localDay(d.getTime())
    out.push({ key, value: totals.get(key) ?? 0 })
    d.setDate(d.getDate() + 1)
  } while (periodKey(d.getTime(), kind) === period)
  return out
}

/** Cost of the `n` periods ending at `period`, oldest first. */
export function periodTrend(rows: readonly Priced[], kind: PeriodKind, period: string, n: number): Point[] {
  const totals = sum(rows, (at) => periodKey(at, kind))
  const d = start(period)
  const keys: string[] = []
  for (let i = 0; i < n; i++) {
    keys.unshift(periodKey(d.getTime(), kind))
    if (kind === 'week') d.setDate(d.getDate() - 7)
    else d.setMonth(d.getMonth() - 1)
  }
  return keys.map((key) => ({ key, value: totals.get(key) ?? 0 }))
}

/** Cost per workspace, highest first; past `top` the rest is one entry with a null id. */
export function byWorkspace(rows: readonly Priced[], top: number): [string | null, number][] {
  const m = new Map<string, number>()
  for (const r of rows) if (r.cost !== null && r.workspaceId) m.set(r.workspaceId, (m.get(r.workspaceId) ?? 0) + r.cost)
  const all = [...m].sort((a, b) => b[1] - a[1])
  if (all.length <= top) return all
  return [...all.slice(0, top), [null, all.slice(top).reduce((t, [, v]) => t + v, 0)]]
}


/** The previous period's cost; while `period` is still running at `now`, only up to the same point
 *  into it, so a half week is not set against a whole one. Null when nothing was spent. */
export function previousCost(rows: readonly Priced[], kind: PeriodKind, period: string, now: number): { previous: number | null; running: boolean } {
  const begin = periodStart(period)
  const running = now >= begin && now < periodStart(nextPeriod(period, kind))
  const prevKey = periodTrend([], kind, period, 2)[0].key
  const cut = periodStart(prevKey) + (now - begin)
  let n = 0
  for (const r of rows) if (r.cost !== null && periodKey(r.at, kind) === prevKey && (!running || r.at < cut)) n += r.cost
  return { previous: n > 0 ? n : null, running }
}

export type Ranked = { key: string | null; value: number; sessions: number; unpriced: number }
/** Cost per any key, highest first, with how many runs had no price; past `top` the rest is one entry with a null key. */
export function rankBy<R extends Priced>(rows: readonly R[], keyOf: (r: R) => string, top: number): Ranked[] {
  const m = new Map<string, Ranked>()
  for (const r of rows) {
    const k = keyOf(r)
    const g = m.get(k) ?? { key: k, value: 0, sessions: 0, unpriced: 0 }
    g.sessions++
    if (r.cost === null) g.unpriced++
    else g.value += r.cost
    m.set(k, g)
  }
  const all = [...m.values()].sort((a, b) => b.value - a.value || b.sessions - a.sessions)
  if (all.length <= top) return all
  const rest = all.slice(top).reduce((t, g) => ({ ...t, value: t.value + g.value, sessions: t.sessions + g.sessions, unpriced: t.unpriced + g.unpriced }), { key: null, value: 0, sessions: 0, unpriced: 0 } as Ranked)
  return [...all.slice(0, top), rest]
}
