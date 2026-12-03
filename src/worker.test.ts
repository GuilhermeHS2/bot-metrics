// Parsing and aggregation over synthetic transcripts, decision logs and sessions.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { claudeFolder, dayBreakdowns } from './worker'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
    split: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    byModel: { m: 0 }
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

test('names a workspace\'s Claude folder the way Claude Code does', () => {
  assert.equal(claudeFolder('/Users/a/.orca/bots/x'), '-Users-a--orca-bots-x')
})

test('sums breakdowns per local day and workspace', () => {
  const at = new Date(2026, 10, 30, 9).getTime()
  const run = (id: string, ws: string, usd: number): Session => ({
    id, agent: 'claude', title: id, workspaceId: ws, at, durationMs: 0, tokens: 0, costUSD: usd, lastReply: null,
    breakdown: { 'Shell output|sed': [usd, usd] }, ideas: { longTailUSD: 0, cacheRewriteUSD: usd, startupTokens: 10, compactions: 0, calls: 2 }
  })
  const days = dayBreakdowns([run('1', 'w', 1), run('2', 'w', 2), run('3', 'v', 4), { ...run('4', 'w', 8), breakdown: null }])
  const w = days.find((d) => d.workspaceId === 'w')!
  assert.equal(days.length, 2)
  assert.equal(w.day, '2026-11-30')
  assert.equal(w.runs, 2)
  assert.deepEqual(w.items['Shell output|sed'], [3, 3])
  assert.equal(w.ideas.cacheRewriteUSD, 3)
})

function claudeHome(ws: string, files: Record<string, string>): string {
  const home = mkdtempSync(join(tmpdir(), 'bst-'))
  const dir = join(home, 'projects', claudeFolder(ws))
  mkdirSync(dir, { recursive: true })
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
  process.env.CLAUDE_CONFIG_DIR = home
  return dir
}
const transcript = (calls: number) => [
  line({ type: 'user', timestamp: '2026-11-30T10:00:00Z', message: { content: 'Triage new bugs' } }),
  ...Array.from({ length: calls }, (_, i) =>
    line({ type: 'assistant', timestamp: '2026-11-30T10:00:01Z', message: { id: 'm' + i, model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Nothing to triage' }], usage: { input_tokens: 0, cache_creation_input_tokens: 10, cache_read_input_tokens: 3000 + i, output_tokens: 1 } } })),
  line({ type: 'cost-state', startTime: 1, totalCostUSD: 0.3, totalDuration: 5000 })
].join('\n')
const oneWorkspace = (path: string) => mockHost({
  results: {
    'workspace.list': () => ({ workspaces: [{ id: 'w', kind: 'folder', name: 'W', path, branch: null, hostId: 'local' }], truncated: false }),
    'agent.listSessions': () => ({ sessions: [], truncated: false })
  }
})

test('finds Claude runs Orca no longer lists, and replays one', async () => {
  claudeHome('/tmp/bst-ws', { 'run-1.jsonl': transcript(3) })
  const worker = await mountWorker(main, { host: oneWorkspace('/tmp/bst-ws') })
  const r: any = await worker.request('metrics.load')
  assert.equal(r.sessions.length, 1)
  assert.equal(r.sessions[0].title, 'Triage new bugs')
  assert.equal(r.sessions[0].costUSD, 0.3)
  assert.equal(r.sessions[0].breakdown, undefined)
  assert.equal(((await worker.request('metrics.breakdown', { ids: ['w'], from: 0, to: Date.now() })) as any[]).length, 1)
  const replay: any = await worker.request('metrics.replay', { sessionId: 'run-1' })
  assert.equal(replay.steps.length, 3)
  assert.equal(replay.capped, false)
  await worker.deactivate()
})

test('context: what a Claude run loaded, used and what is installed', async () => {
  const listing = [
    line({ type: 'attachment', attachment: { type: 'skill_listing', content: '- tdd: write tests\n- kit:api: api design' } }),
    line({ type: 'attachment', attachment: { type: 'mcp_instructions_delta', addedNames: ['tracker'], addedBlocks: ['x'.repeat(40)] } })
  ]
  const lines = transcript(2).split('\n')
  lines.splice(1, 0, ...listing, line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'tdd' } }] } }))
  const dir = claudeHome('/tmp/bst-ctx', { 'ctx-1.jsonl': lines.join('\n') })
  const home = join(dir, '..', '..')
  mkdirSync(join(home, 'skills', 'tdd'), { recursive: true })
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { tracker: { env: { TOKEN: 'secret' } } } }))
  const worker = await mountWorker(main, { host: oneWorkspace('/tmp/bst-ctx') })
  const r: any = await worker.request('metrics.context', { scope: 'everything', kind: 'week', period: null })
  assert.equal(r.claudeSessions, 1)
  assert.equal(r.sessions, 1)
  const row = (k: string) => r.rows.find((x: any) => x.kind + ':' + x.id === k)
  assert.equal(row('skill:tdd').usedIn, 1)
  assert.equal(row('skill:tdd').installed, true)
  assert.equal(row('mcp:tracker').installed, true)
  assert.equal(row('skill:kit:api').usedIn, 0)
  assert.ok(!JSON.stringify(r).includes('secret'), 'MCP values are never read out')
  const item: any = await worker.request('metrics.contextItem', { scope: 'everything', kind: 'week', period: null, key: 'skill:tdd' })
  assert.equal(item.loadedIn, 1)
  assert.deepEqual(item.chats.map((c: any) => [c.id, c.auto]), [['ctx-1', 1]])
  await worker.deactivate()
})

// The plugin exists to tell the truth about spend: every figure must add up to what Claude Code billed.
test('money: every figure adds up to the billed cost, no part bigger than its whole', async () => {
  const listing = [
    line({ type: 'attachment', attachment: { type: 'skill_listing', content: '- tdd: write tests\n- kit:api: api design' } }),
    line({ type: 'attachment', attachment: { type: 'deferred_tools_delta', addedNames: ['mcp__tracker__list'] } })
  ]
  const lines = transcript(6).split('\n')
  lines.splice(1, 0, ...listing, line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'mcp__tracker__list', input: {} }] } }))
  claudeHome('/tmp/bst-money', { 'money-1.jsonl': lines.join('\n') })
  const worker = await mountWorker(main, { host: oneWorkspace('/tmp/bst-money') })
  // Parts are stored rounded to 1e-6 USD (r6), so allow a hundredth of a cent, never more.
  const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-4, `${what}: ${a} != ${b}`)
  const r: any = await worker.request('metrics.load')
  near(r.sessions[0].costUSD, 0.3, 'session cost = last cost-state line')
  const days: any[] = await worker.request('metrics.breakdown', { ids: ['w'], from: 0, to: Date.now() }) as any
  near(days.flatMap((d) => Object.values(d.items) as number[][]).reduce((t, v) => t + v[1], 0), 0.3, 'breakdown parts sum to the cost')
  const c: any = await worker.request('metrics.context', { scope: 'everything', kind: 'week', period: null })
  near(c.spent, 0.3, 'context spend = billed cost')
  const sum = (k: string) => c.rows.reduce((t: number, x: any) => t + x[k], 0)
  for (const x of c.rows) assert.ok(x.cost >= 0 && x.useCost >= 0 && Number.isFinite(x.cost + x.useCost), x.id + ' has a sane cost')
  assert.ok(c.startupCost > 0 && c.startupCost <= c.spent + 1e-4, 'start-up context is a share of the spend')
  assert.ok(sum('cost') <= c.startupCost + 1e-4, 'items loaded are a share of the start-up context')
  assert.ok(c.unusedCost <= c.startupCost + 1e-4, 'unused is a share of the start-up context')
  assert.ok(c.startupCost + sum('useCost') <= c.spent + 1e-4, 'start-up and calls never count the same money twice')
  await worker.deactivate()
})

test('caps a replay at 1,500 calls', async () => {
  claudeHome('/tmp/bst-long', { 'long.jsonl': transcript(1501) })
  const worker = await mountWorker(main, { host: oneWorkspace('/tmp/bst-long') })
  const replay: any = await worker.request('metrics.replay', { sessionId: 'long' })
  assert.equal(replay.capped, true)
  assert.equal(replay.steps.length, 1500)
  await worker.deactivate()
})

// Final review fixes.
const bd = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`File reads|some-fairly-long-file-name-number-${i}.ts`, [0.001234, 0.012345]]))
const claudeRun = (id: string, at: number, extra: Partial<Session> = {}): Session => ({
  id, agent: 'claude', title: 'Review open pull requests', workspaceId: 'w', at, durationMs: 1000, tokens: 10, costUSD: 2, lastReply: 'done',
  breakdown: { 'Shell output|sed': [1, 2] }, ideas: { longTailUSD: 0, cacheRewriteUSD: 1, startupTokens: 5, compactions: 0, calls: 2 }, ...extra
})

test('keeps the archived cost when a listed run\'s transcript is gone', async () => {
  claudeHome('/tmp/bst-gone', {})
  const at = Date.UTC(2026, 10, 30, 10)
  const host = mockHost({
    storage: { 'sessions:2026-11-30': [claudeRun('x', at)] },
    results: {
      'workspace.list': () => ({ workspaces: [{ id: 'w', kind: 'folder', name: 'W', path: '/tmp/bst-gone', branch: null, hostId: 'local' }], truncated: false }),
      'agent.listSessions': () => ({ sessions: [{ sessionId: 'x', agent: 'claude', title: 'Review open pull requests', workspaceId: 'w', hostId: 'local', branch: null, createdAt: at, updatedAt: at + 1000, messageCount: 2, totalTokens: 10, running: false }], truncated: false })
    }
  })
  const worker = await mountWorker(main, { host })
  const r: any = await worker.request('metrics.load')
  assert.equal(r.sessions[0].costUSD, 2)
  const days: any = await worker.request('metrics.breakdown', { ids: ['w'], from: at - 86400000, to: at + 86400000 })
  assert.equal(days.length, 1)
  await worker.deactivate()
})

test('sends breakdowns only for the asked workspaces and dates', async () => {
  claudeHome('/tmp/bst-scope', {})
  const at = Date.UTC(2026, 10, 30, 10)
  const host = mockHost({
    storage: { 'sessions:2026-11-30': [claudeRun('a', at), { ...claudeRun('b', at), workspaceId: 'v' }], 'sessions:2026-10-01': [claudeRun('c', Date.UTC(2026, 9, 1, 10))] },
    results: {
      'workspace.list': () => ({ workspaces: [{ id: 'w', kind: 'folder', name: 'W', path: '/tmp/bst-scope', branch: null, hostId: 'local' }], truncated: false }),
      'agent.listSessions': () => ({ sessions: [], truncated: false })
    }
  })
  const worker = await mountWorker(main, { host })
  const r: any = await worker.request('metrics.load')
  assert.equal(r.breakdowns, undefined)
  const days: any = await worker.request('metrics.breakdown', { ids: ['w'], from: at - 86400000, to: at + 86400000 })
  assert.deepEqual(days.map((d: any) => d.workspaceId), ['w'])
  await worker.deactivate()
})

test('splits a busy day over several storage keys, each under 256 KiB', async () => {
  claudeHome('/tmp/bst-busy', {})
  const at = Date.UTC(2026, 10, 30, 10)
  const many = Array.from({ length: 300 }, (_, i) => claudeRun('s' + i, at + i, { breakdown: bd(12) }))
  const host = mockHost({
    storage: { sessions: many },
    results: {
      'workspace.list': () => ({ workspaces: [{ id: 'w', kind: 'folder', name: 'W', path: '/tmp/bst-busy', branch: null, hostId: 'local' }], truncated: false }),
      'agent.listSessions': () => ({ sessions: [], truncated: false })
    }
  })
  const worker = await mountWorker(main, { host })
  const r: any = await worker.request('metrics.load')
  assert.deepEqual(r.errors, [])
  const stored = host.data().storage as Record<string, unknown[]>
  const keys = Object.keys(stored).filter((k) => k.startsWith('sessions:2026-11-30'))
  assert.ok(keys.length > 1, 'chunked')
  for (const k of keys) assert.ok(JSON.stringify(stored[k]).length < 262144, k)
  assert.equal(keys.reduce((t, k) => t + stored[k].length, 0), 300)
  await worker.deactivate()
  const again = await mountWorker(main, { host })
  assert.equal(((await again.request('metrics.load')) as any).sessions.length, 300)
  await again.deactivate()
})

test('prices a run with no cost line as an estimate, marked so', async () => {
  const text = transcript(3).split('\n').filter((l) => !l.includes('cost-state')).join('\n')
  claudeHome('/tmp/bst-crash', { 'crash.jsonl': text })
  const worker = await mountWorker(main, { host: oneWorkspace('/tmp/bst-crash') })
  const r: any = await worker.request('metrics.load')
  assert.ok(r.sessions[0].costUSD > 0)
  assert.equal(r.sessions[0].estimated, true)
  const replay: any = await worker.request('metrics.replay', { sessionId: 'crash' })
  assert.equal(replay.estimated, true)
  await worker.deactivate()
})

test('books chats outside any workspace under one pseudo workspace', async () => {
  const host = mockHost({
    results: {
      'workspace.list': () => ({ workspaces: [], truncated: false }),
      'agent.listSessions': () => ({
        sessions: [{ sessionId: 'loose', agent: 'codex', title: 'Ad hoc chat', workspaceId: null, hostId: 'local', branch: null, createdAt: 10, updatedAt: 70, messageCount: 2, totalTokens: 9, running: false }],
        truncated: false
      })
    }
  })
  const worker = await mountWorker(main, { host })
  const r: any = await worker.request('metrics.load')
  assert.equal(r.sessions[0].workspaceId, '-')
  assert.deepEqual(r.workspaces.map((w: any) => w.id), ['-'])
  await worker.deactivate()
})

test('charts: the chosen scope and period, priced with the shared settings', async () => {
  const day = (d: number) => new Date(2026, 10, d, 12).getTime()
  const s = (id: string, at: number, tokens: number) => ({ sessionId: id, agent: 'codex', title: id, workspaceId: 'w', hostId: 'local', branch: null, createdAt: at, updatedAt: at, messageCount: 1, totalTokens: tokens, running: false })
  const host = mockHost({
    storage: { settings: { prices: { codex: 1e6 } } },
    results: {
      'workspace.list': () => ({ workspaces: [{ id: 'w', kind: 'worktree', name: 'Review bot', project: 'bots', path: '/home/u/.orca/bots/review', branch: null, hostId: 'local' }], truncated: false }),
      'agent.listSessions': () => ({ sessions: [s('a', day(30), 3), s('b', day(24), 4), { ...s('c', day(30), 9), agent: 'grok' }], truncated: false })
    }
  })
  const worker = await mountWorker(main, { host })
  const r: any = await worker.request('metrics.charts', { scope: 'all', kind: 'week', period: '2026-11-30', n: 2 })
  assert.equal(r.currency, 'USD')
  assert.equal(r.total, 3)
  assert.deepEqual(r.daily.map((p: any) => p.value), [3, 0, 0, 0, 0, 0, 0])
  assert.deepEqual(r.trend, [{ key: '2026-11-23', value: 4 }, { key: '2026-11-30', value: 3 }])
  assert.deepEqual(r.byWorkspace, [{ id: 'w', name: 'Review bot', value: 3 }])
  assert.deepEqual(r.periods, ['2026-11-30', '2026-11-23'])
  assert.deepEqual(r.byAgent, [{ key: 'codex', value: 3, sessions: 1, unpriced: 0 }, { key: 'grok', value: 0, sessions: 1, unpriced: 1 }])
  assert.deepEqual(r.byProject, [{ key: 'bots', value: 3, sessions: 2, unpriced: 1 }])
  // Every chat of the period, dearest first, for the panel to search and open.
  assert.deepEqual(r.chats.map((c) => [c.id, c.title, c.workspace, c.cost, c.keys]), [['a', 'a', 'Review bot', 3, []], ['c', 'c', 'Review bot', null, []]])
  await worker.deactivate()
})

test('diagnostics: runs, notes and settings lists of the chosen scope, in the saved currency', async () => {
  const day = (d: number) => new Date(2026, 10, d, 12).getTime()
  const s = (id: string, at: number, tokens: number) => ({ sessionId: id, agent: 'codex', title: id, workspaceId: 'w', hostId: 'local', branch: null, createdAt: at, updatedAt: at, messageCount: 1, totalTokens: tokens, running: false })
  const host = mockHost({
    storage: { settings: { prices: { codex: 1e6 }, currency: 'BRL', manualRate: 5, notes: [{ at: day(27), text: 'shorter prompt', workspaceId: null }] } },
    results: {
      'workspace.list': () => ({ workspaces: [{ id: 'w', kind: 'worktree', name: 'Review bot', project: 'bots', path: '/home/u/.orca/bots/review', branch: null, hostId: 'local' }], truncated: false }),
      'agent.listSessions': () => ({ sessions: [s('a', day(30), 3), s('b', day(24), 4), { ...s('c', day(30), 9), agent: 'grok' }], truncated: false })
    }
  })
  const worker = await mountWorker(main, { host })
  const r: any = await worker.request('metrics.diagnostics', { scope: 'nope', kind: 'week', period: null, locale: 'pt-BR' })
  assert.equal(r.scope, 'all', 'an unknown scope falls back to the tracked bots')
  assert.equal(r.currency, 'BRL')
  assert.equal(r.period, '2026-11-30')
  assert.deepEqual(r.scopes, [{ id: 'w', name: 'Review bot' }])
  assert.deepEqual(r.workspaces, [{ id: 'w', name: 'Review bot', path: '/home/u/.orca/bots/review', runs: 3, tracked: true }])
  assert.deepEqual(r.agents, ['codex', 'grok'])
  assert.equal(r.overview.cost, 15)
  assert.equal(r.overview.runs, 2)
  assert.equal(r.overview.unpriced, 1)
  assert.equal(r.overview.previous, 20)
  // Cost per run before and after the note: 4 tokens before (x5), 3 after.
  assert.deepEqual(r.notes.map((n: any) => [n.text, n.before, n.after]), [['shorter prompt', 20, 15]])
  assert.deepEqual(r.ideas, [])
  await worker.deactivate()
})
