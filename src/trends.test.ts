// Series the Overview charts draw.
import { assert, test } from 'orca/testing'
import { byWorkspace, dailyCost, nextPeriod, periodTrend, previousCost, rankBy } from './trends'

const at = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12).getTime()
const row = (ms: number, cost: number | null, workspaceId = 'a') => ({ at: ms, cost, workspaceId })

test('a week has seven days, empty ones at zero', () => {
  const days = dailyCost([row(at(2026, 11, 30), 2), row(at(2026, 11, 30), 1), row(at(2026, 12, 2), 4), row(at(2026, 12, 2), null)], 'week', '2026-11-30')
  assert.equal(days.length, 7)
  assert.deepEqual(days.map((d) => d.value), [3, 0, 4, 0, 0, 0, 0])
  assert.equal(days[0].key, '2026-11-30')
})

test('a month has all its days', () => {
  assert.equal(dailyCost([], 'month', '2026-02').length, 28)
  assert.equal(dailyCost([], 'month', '2026-12').length, 31)
})

test('the trend ends at the chosen period and steps back across a year', () => {
  const t = periodTrend([row(at(2026, 1, 10), 5), row(at(2025, 12, 1), 2), row(at(2025, 11, 1), 9)], 'month', '2026-01', 3)
  assert.deepEqual(t.map((p) => p.key), ['2025-11', '2025-12', '2026-01'])
  assert.deepEqual(t.map((p) => p.value), [9, 2, 5])
  assert.deepEqual(periodTrend([], 'week', '2026-01-05', 2).map((p) => p.key), ['2025-12-29', '2026-01-05'])
})

test('workspaces ranked by cost, the rest folded into one', () => {
  const rows = [row(1, 5, 'a'), row(1, 1, 'b'), row(1, 3, 'c'), row(1, 2, 'd'), row(1, null, 'e')]
  assert.deepEqual(byWorkspace(rows, 2), [['a', 5], ['c', 3], [null, 3]])
  assert.deepEqual(byWorkspace(rows, 9), [['a', 5], ['c', 3], ['d', 2], ['b', 1]])
})

test('the next period crosses month and year ends', () => {
  assert.equal(nextPeriod('2026-12-28', 'week'), '2027-01-04')
  assert.equal(nextPeriod('2026-12', 'month'), '2027-01')
})


test('a running period is compared with the previous one up to the same point', () => {
  const rows = [row(at(2026, 11, 23), 2), row(at(2026, 11, 26), 10), row(at(2026, 11, 30), 3)]
  // Tuesday Dec 1 at noon: the previous week counts only up to its Tuesday noon.
  assert.deepEqual(previousCost(rows, 'week', '2026-11-30', at(2026, 12, 1)), { previous: 2, running: true })
  assert.deepEqual(previousCost(rows, 'week', '2026-11-30', at(2026, 12, 9)), { previous: 12, running: false })
  assert.deepEqual(previousCost(rows, 'week', '2026-11-23', at(2026, 12, 9)), { previous: null, running: false })
})

test('ranks any grouping by cost and counts what has no price', () => {
  const rows = [
    { at: 1, cost: 5, workspaceId: 'a', agent: 'claude' },
    { at: 1, cost: 2, workspaceId: 'b', agent: 'claude' },
    { at: 1, cost: null, workspaceId: 'a', agent: 'codex' },
    { at: 1, cost: 1, workspaceId: 'a', agent: 'codex' }
  ]
  assert.deepEqual(rankBy(rows, (r) => r.agent, 5), [
    { key: 'claude', value: 7, sessions: 2, unpriced: 0 },
    { key: 'codex', value: 1, sessions: 2, unpriced: 1 }
  ])
  assert.deepEqual(rankBy(rows, (r) => r.workspaceId, 1).map((g) => [g.key, g.value]), [['a', 6], [null, 2]])
})
