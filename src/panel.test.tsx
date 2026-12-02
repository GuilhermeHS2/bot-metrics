// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

const at = new Date(2026, 0, 5, 12).getTime()

test('shows the period summary for Orca bots', async () => {
  const host = mockHost({
    requests: {
      'metrics.load': () => ({
        workspaces: [{ id: 'b', name: 'Review bot', path: '/home/u/.orca/bots/review' }],
        sessions: [
          { id: '1', agent: 'claude', title: 'Review run', workspaceId: 'b', at, durationMs: 60000, tokens: 10, costUSD: 2, lastReply: 'Reviewed 2 PRs', claudeTokens: { input: 10, output: 5, cacheRead: 70, cacheWrite: 20 }, claudeCostSplit: { input: 0.1, output: 0.4, cacheRead: 0.5, cacheWrite: 1 } },
          { id: '2', agent: 'claude', title: 'Review run', workspaceId: 'b', at, durationMs: 1000, tokens: 5, costUSD: 1, lastReply: 'Nothing to review' }
        ],
        decisions: [{ workspaceId: 'b', at, card: 'X-1', decision: 'rejected', category: 'ci', reason: 'CI failing' }],
        truncated: false,
        errors: []
      })
    }
  })
  const view = await mount(panel, { host })
  // KeyValue and Table carry their values as props, not text nodes.
  const drawn = JSON.stringify(view.tree())
  for (const want of ['US$ 3.00', '1 (50%) · US$ 1.00', 'CI failing', '(empty) Review run', 'Cache hit rate', '70%', '70 · US$ 0.50', '20 · US$ 1.00']) assert.ok(drawn.includes(want), want)
  await view.select({ type: 'Tabs' }, 'settings')
  const settings = JSON.stringify(view.tree())
  for (const want of ['Review bot (2)', 'claude: USD per 1M tokens', 'nothing']) assert.ok(settings.includes(want), want)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
