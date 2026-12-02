// Parsing and aggregation over synthetic transcripts, decision logs and sessions.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { parseDecisions } from './worker'
import { parseClaudeTranscript } from './run'
import { splitModelCost } from './pricing'
import { DEFAULT_CONFIG, periodKey, summarize, trackedIds } from './aggregate'
import type { Session } from './types'

const line = (o: object) => JSON.stringify(o)

test('sums the last cost-state of each Claude process', () => {
  const text = [
    line({ type: 'cost-state', startTime: 1, totalCostUSD: 0.2, totalDuration: 1000 }),
    line({ type: 'cost-state', startTime: 1, totalCostUSD: 0.5, totalDuration: 3000, modelUsage: { m: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 30, cacheCreationInputTokens: 4 } } }),
    'not json',
    line({ type: 'cost-state', startTime: 2, totalCostUSD: 0.25, totalDuration: 500 }),
    line({ type: 'assistant', message: { content: [{ type: 'text', text: 'Nothing to review.' }] } })
  ].join('\n')
  assert.deepEqual(parseClaudeTranscript(text), {
    costUSD: 0.75,
    durationMs: 3500,
    lastReply: 'Nothing to review.',
    tokens: { input: 1, output: 2, cacheRead: 30, cacheWrite: 4 },
    split: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  })
  assert.equal(parseClaudeTranscript(line({ type: 'user' })), null)
})

test('keeps valid decisions and skips malformed lines', () => {
  const text = [
    line({ at: '2026-01-05T10:00:00Z', card: 'X-1', decision: 'Rejected', category: 'CI', reason: 'CI failing' }),
    line({ at: 'yesterday', decision: 'bug' }),
    line({ at: '2026-01-05T11:00:00Z' }),
    '{broken'
  ].join('\n')
  assert.deepEqual(parseDecisions(text, 'w'), [
    { workspaceId: 'w', at: Date.parse('2026-01-05T10:00:00Z'), card: 'X-1', decision: 'rejected', category: 'ci', reason: 'CI failing' }
  ])
})

test('tracks Orca bot folders by default, else everything', () => {
  const bot = { id: 'b', name: 'Bot', path: '/home/u/.orca/bots/review' }
  const repo = { id: 'r', name: 'Repo', path: '/home/u/repo' }
  assert.deepEqual(trackedIds(DEFAULT_CONFIG, [bot, repo]), ['b'])
  assert.deepEqual(trackedIds(DEFAULT_CONFIG, [repo]), ['r'])
  assert.deepEqual(trackedIds({ ...DEFAULT_CONFIG, tracked: ['r'] }, [bot, repo]), ['r'])
})

test('summarizes a week: exact Claude cost, priced estimates, empty runs', () => {
  const mon = new Date(2026, 0, 5, 12).getTime()
  const sun = new Date(2026, 0, 11, 12).getTime()
  assert.equal(periodKey(sun, 'week'), '2026-01-05')
  const s = (id: string, agent: string, at: number, costUSD: number | null, lastReply: string | null, ws = 'b'): Session => ({
    id, agent, title: id, workspaceId: ws, at, durationMs: 60000, tokens: 2_000_000, costUSD, lastReply
  })
  const sessions = [
    s('1', 'claude', mon, 1, 'Reviewed 2 PRs'),
    s('2', 'claude', sun, 0.5, 'Nada para triar.'),
    s('3', 'codex', mon, null, null),
    s('4', 'claude', mon, 9, 'x', 'other'),
    s('5', 'claude', mon - 86400000, 7, 'x')
  ]
  const decisions = [{ workspaceId: 'b', at: mon, card: 'C', decision: 'reprovada', category: 'ci', reason: 'r' }]
  const noPrice = summarize(sessions, decisions, DEFAULT_CONFIG, ['b'], 'week', '2026-01-05')
  assert.equal(noPrice.rows.length, 3)
  assert.equal(noPrice.costUSD, 1.5)
  assert.equal(noPrice.unpriced, 1)
  assert.equal(noPrice.emptyRuns, 1)
  assert.equal(noPrice.emptyCostUSD, 0.5)
  assert.deepEqual(noPrice.rejectedByCategory, [['ci', 1]])
  const withPrice = summarize(sessions, decisions, { ...DEFAULT_CONFIG, prices: { codex: 2 } }, ['b'], 'week', '2026-01-05')
  assert.equal(withPrice.costUSD, 5.5)
  assert.equal(withPrice.estimated, true)
  assert.equal(noPrice.claude, null)
  const withSplit = summarize(
    [{ ...sessions[0], claudeTokens: { input: 10, output: 5, cacheRead: 80, cacheWrite: 10 } }, sessions[1]],
    [], DEFAULT_CONFIG, ['b'], 'week', '2026-01-05'
  )
  assert.deepEqual(withSplit.claude, { sessions: 1, input: 10, output: 5, cacheRead: 80, cacheWrite: 10 })
  assert.equal(withSplit.cacheHitRate, 0.8)
  const hidden = summarize(sessions, decisions, { ...DEFAULT_CONFIG, hiddenAgents: ['codex'] }, ['b'], 'week', '2026-01-05')
  assert.equal(hidden.rows.length, 2)
})

test('worker merges Orca history into its archive', async () => {
  const host = mockHost({
    storage: { sessions: [{ id: 'old', agent: 'codex', title: 'old', workspaceId: 'w', at: 1, durationMs: 0, tokens: 5, costUSD: null, lastReply: null }] },
    results: {
      'workspace.list': () => ({ workspaces: [{ id: 'w', kind: 'folder', name: 'W', path: '/nonexistent/w', branch: null, hostId: 'local' }], truncated: false }),
      'agent.listSessions': () => ({
        sessions: [{ sessionId: 'new', agent: 'codex', title: 'new', workspaceId: 'w', hostId: 'local', branch: null, createdAt: 10, updatedAt: 70, messageCount: 2, totalTokens: 9, running: false }],
        truncated: false
      })
    }
  })
  const worker = await mountWorker(main, { host })
  const r: any = await worker.request('metrics.load')
  assert.deepEqual(r.sessions.map((x: Session) => x.id), ['new', 'old'])
  // The single 0.2.0 key moved into one key per UTC day.
  assert.deepEqual(Object.keys(host.data().storage).sort(), ['sessions:1970-01-01'])
  assert.equal((host.data().storage['sessions:1970-01-01'] as unknown[]).length, 2)
  assert.equal(r.sessions[0].durationMs, 60)
  assert.deepEqual(r.workspaces.map((w: any) => w.id), ['w'])
  await worker.deactivate()
})

test('splits a real Opus 5.5 cost exactly by token kind', () => {
  // Opus 5.5: $4 input, $20 output, $0.20 cache read, $8 1-hour cache write per 1M tokens.
  const usage = { inputTokens: 10, outputTokens: 336, cacheReadInputTokens: 303637, cacheCreationInputTokens: 65679,
    cacheCreationEphemeral5mInputTokens: 0, cacheCreationEphemeral1hInputTokens: 65679, webSearchRequests: 0, costUSD: 0.5929194 }
  const split = splitModelCost('claude-opus-5-5', usage)
  const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`)
  close(split.input, 10 * 4e-6)
  close(split.output, 336 * 20e-6)
  close(split.cacheRead, 303637 * 0.2e-6)
  close(split.cacheWrite, 65679 * 8e-6)
  // Parts always add up to the charged cost, minus web searches.
  const other = splitModelCost('claude-unknown-9', { ...usage, webSearchRequests: 2, costUSD: 1 })
  close(other.input + other.output + other.cacheRead + other.cacheWrite, 0.98)
})
