// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { localDay } from './aggregate'

const at = new Date(2026, 0, 5, 12).getTime()
const load = () => ({
  workspaces: [{ id: 'b', name: 'Review bot', path: '/home/u/.orca/bots/review' }],
  sessions: [
    { id: '1', agent: 'claude', title: 'Review run', workspaceId: 'b', at, durationMs: 60000, tokens: 10, costUSD: 2, lastReply: 'Reviewed 2 PRs', claudeTokens: { input: 10, output: 5, cacheRead: 70, cacheWrite: 20 }, claudeCostSplit: { input: 0.1, output: 0.4, cacheRead: 0.5, cacheWrite: 1 } },
    { id: '2', agent: 'claude', title: 'Review run', workspaceId: 'b', at, durationMs: 1000, tokens: 5, costUSD: 1, lastReply: 'Nothing to review' }
  ],
  decisions: [{ workspaceId: 'b', at, card: 'X-1', decision: 'rejected', category: 'ci', reason: 'CI failing' }],
  truncated: false,
  errors: []
})
const breakdown = () => [
    {
      day: localDay(at),
      workspaceId: 'b',
      items: { 'Shell output|sed': [0.25, 1.75], 'Startup context|context': [1, 1.25] },
      runs: 2,
      ideas: { longTailUSD: 0, cacheRewriteUSD: 1, startupTokens: 9000, compactions: 0, calls: 3 }
    }
]
const replay = () => ({ steps: [{ t: at, ctx: 12345, out: 10, w: 1, seg: 1, add: [[1, 'sed', 500]], usd: 0.2 }], subagents: [], capped: false, estimated: true })
const drawn = (view: { tree(): unknown }) => JSON.stringify(view.tree())

test('shows the summary, where the money went, ideas and a replay', async () => {
  const host = mockHost({ requests: { 'metrics.load': load, 'metrics.breakdown': breakdown, 'metrics.replay': replay } })
  const view = await mount(panel, { host })
  for (const want of ['3.00', '1 (50%)', 'Cost per decision', '1 decision logged', 'Every rejection (1)', 'CI failing', 'Cache hit rate', '70%', 'Cache read · 70', 'Spend panel']) assert.ok(drawn(view).includes(want), want)
  // Charts by day, workspace and chat live in the Spend panel only.
  for (const gone of ['Peak: ', 'Last 8 weeks', 'Most expensive chats']) assert.ok(!drawn(view).includes(gone), gone)
  await view.select({ type: 'Tabs' }, 'money')
  for (const want of ['Shell output', '1.75', '58%', '1.50']) assert.ok(drawn(view).includes(want), want)
  await view.select({ type: 'Tabs' }, 'optimize')
  for (const want of ['Keep the cache warm between runs', 'Check for work before starting the model']) assert.ok(drawn(view).includes(want), want)
  await view.select({ type: 'Tabs' }, 'replay')
  await view.select({ type: 'Select', label: 'Run' }, '1')
  for (const want of ['12,345', 'Shell output sed', '~$0.20']) assert.ok(drawn(view).includes(want), want)
  await view.select({ type: 'Tabs' }, 'settings')
  for (const want of ['Review bot (2)', 'claude: USD per 1M tokens', 'nothing', 'Currency']) assert.ok(drawn(view).includes(want), want)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('shows amounts in the chosen currency at the run\'s rate', async () => {
  const host = mockHost({
    requests: { 'metrics.load': load, 'metrics.rates': () => ({ rates: { [localDay(at)]: 5 }, stale: false, error: null }) }
  })
  const view = await mount(panel, { host, persisted: { plugin: { config: { currency: 'BRL' } } } })
  assert.ok(drawn(view).includes('R$'), 'R$')
  assert.ok(drawn(view).includes('15.00'), '15.00')
  await view.unmount()
})

test('falls back to USD with a warning when rates cannot be had', async () => {
  const host = mockHost({
    requests: { 'metrics.load': load, 'metrics.rates': () => ({ rates: {}, stale: true, error: 'offline' }) }
  })
  const view = await mount(panel, { host, persisted: { plugin: { config: { currency: 'BRL' } } } })
  assert.ok(drawn(view).includes('No BRL exchange rates'), 'warning')
  assert.ok(drawn(view).includes('$3.00'), 'USD amount')
  await view.unmount()
})

test('Everything adds every workspace and chats outside one', async () => {
  const everything = () => {
    const d = load()
    d.workspaces.push({ id: '-', name: '', path: '' })
    d.sessions.push({ id: '3', agent: 'claude', title: 'Refactor the parser', workspaceId: '-', at, durationMs: 5000, tokens: 9, costUSD: 7, lastReply: 'Done' })
    return d
  }
  const host = mockHost({ requests: { 'metrics.load': everything, 'metrics.breakdown': () => [] } })
  const view = await mount(panel, { host })
  assert.ok(!drawn(view).includes('10.00'), 'bots only by default')
  await view.select({ type: 'Select', label: 'Bot / workspace' }, 'everything')
  for (const want of ['10.00', 'Outside a workspace']) assert.ok(drawn(view).includes(want), want)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
