// Money by category, savings ideas and before/after notes over synthetic days and runs.
import { assert, test } from 'orca/testing'
import { DEFAULT_CONFIG, money, rowsFor, summarize, withDefaults } from './aggregate'
import { didItWork, ideas, moneyBreakdown } from './ideas'
import type { DayBreakdown, Session } from './types'

const at = new Date(2026, 10, 30, 12).getTime()
const H = 3600_000
const run = (id: string, when: number, costUSD: number | null, agent = 'claude', reply = 'done'): Session => ({
  id, agent, title: id, workspaceId: 'w', at: when, durationMs: 0, tokens: 1_000_000, costUSD, lastReply: reply
})
const day = (d: string, ws: string, items: DayBreakdown['items'], cacheRewriteUSD = 0): DayBreakdown => ({
  day: d, workspaceId: ws, items, runs: 1, ideas: { longTailUSD: 0, cacheRewriteUSD, startupTokens: 0, compactions: 0, calls: 1 }
})
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`)

test('converts every cost, exact or estimated, at the run\'s rate', () => {
  const c = { ...DEFAULT_CONFIG, prices: { codex: 2 } }
  const s = summarize([run('1', at, 1), run('2', at, null, 'codex')], [], c, ['w'], 'week', '2026-11-30', () => 5)
  near(s.costUSD, 5 + 10)
  near(s.rows.find((r) => r.id === '2')!.cost!, 10)
})

test('sums money by category over the period and scope', () => {
  const days = [
    day('2026-11-30', 'w', { 'Shell output|sed': [1, 3], 'Startup context|context': [2, 2] }),
    day('2026-12-01', 'w', { 'Shell output|gh pr': [1, 1] }),
    day('2026-12-01', 'other', { 'Shell output|sed': [9, 9] })
  ]
  const m = moneyBreakdown(days, ['w'], 'week', '2026-11-30', () => 2)
  near(m.total, 12)
  assert.equal(m.cats[0].cat, 'Shell output')
  near(m.cats[0].total, 8)
  near(m.cats[0].again, 4)
  assert.deepEqual(m.cats[0].keys.map((k) => k[0]), ['sed', 'gh pr'])
})

test('ranks savings ideas by money', () => {
  const days = [day('2026-11-30', 'w', { 'Startup context|context': [5, 5], 'Shell output|sed': [1, 1] }, 4)]
  const list = ideas(days, [], ['w'], 'week', '2026-11-30', () => 1)
  assert.equal(list[0].id, 'cache-rewrite')
  near(list[0].save, 4)
  assert.deepEqual(list[0].workspaces, ['w'])
  assert.ok(list.some((i) => i.id === 'file-dumps'))
  assert.ok(!list.some((i) => i.id === 'gh-output'))
})

test('counts the cost of runs with nothing to do as an idea', () => {
  const s = summarize([run('1', at, 2, 'claude', 'Nothing to do')], [], DEFAULT_CONFIG, ['w'], 'week', '2026-11-30')
  const list = ideas([], s.rows, ['w'], 'week', '2026-11-30', () => 1)
  near(list.find((i) => i.id === 'empty-runs')!.save, 1.8)
})

test('compares cost per run three days before and after a note', () => {
  const rows = rowsFor([run('a', at - 30 * H, 2), run('b', at - 2 * H, 2), run('c', at + 5 * H, 1), run('old', at - 100 * H, 50)], DEFAULT_CONFIG, ['w'])
  const note = { at, text: 'cache warmer', workspaceId: 'w' }
  assert.deepEqual(didItWork(note, rows), { before: 2, after: 1, runsBefore: 2, runsAfter: 1 })
  assert.deepEqual(didItWork({ ...note, at: at + 50 * H }, rows).after, null)
})

test('fills settings saved by older versions', () => {
  assert.equal(withDefaults({ tracked: null, hiddenAgents: [], prices: {}, emptyPattern: 'x' } as any).currency, 'USD')
  assert.equal(money(1234.5, 'BRL', 'pt-BR').replace(/\s/g, ' '), 'R$ 1.234,50')
})
