// One Claude run read from synthetic transcript lines.
import { assert, test } from 'orca/testing'
import { cleanPrompt, parseRun, promptCosts } from './run'

const line = (o: object) => JSON.stringify(o)
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`)
const usage = (u: { cw1?: number; cr?: number; out?: number }) => ({
  input_tokens: 0,
  cache_creation_input_tokens: u.cw1 ?? 0,
  cache_read_input_tokens: u.cr ?? 0,
  output_tokens: u.out ?? 0,
  cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: u.cw1 ?? 0 }
})
const reply = (id: string, t: string, u: object, content: object[] = []) =>
  line({ type: 'assistant', timestamp: t, message: { id, model: 'claude-opus-5-5', content, usage: u } })

const main = [
  line({ type: 'user', timestamp: '2026-11-30T10:00:00Z', message: { content: 'Review the open PRs' } }),
  reply('m1', '2026-11-30T10:00:05Z', usage({ cw1: 9000, out: 20 }), [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'gh pr list' } }]),
  line({ type: 'user', timestamp: '2026-11-30T10:00:06Z', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x'.repeat(4000) }] } }),
  reply('m2', '2026-11-30T10:00:09Z', usage({ cw1: 1000, cr: 9000, out: 30 }), [{ type: 'text', text: 'Nothing to review.' }]),
  line({ type: 'cost-state', startTime: 1, totalCostUSD: 0.6, totalDuration: 9000 })
]
const total = (r: { breakdown: Record<string, [number, number]> }) => Object.values(r.breakdown).reduce((t, v) => t + v[1], 0)

test('splits a run into parts that add up to its exact cost', () => {
  const r = parseRun(main.join('\n'), [])!
  near(total(r), 0.6)
  assert.equal(r.estimated, false)
  assert.equal(r.firstPrompt, 'Review the open PRs')
  assert.equal(r.startedAt, Date.parse('2026-11-30T10:00:00Z'))
  assert.ok(r.breakdown['Shell output|gh pr'][1] > 0)
  assert.equal(r.ideas.calls, 2)
})

test('books a subagent apart and still adds up', () => {
  const sub = [reply('s1', '2026-11-30T10:00:07Z', usage({ cw1: 3000, out: 10 }))].join('\n')
  const r = parseRun(main.join('\n'), [{ type: 'Explore', text: sub }])!
  assert.ok(r.breakdown['Subagents|Explore'][1] > 0)
  near(total(r), 0.6)
  assert.equal(r.subagents[0].type, 'Explore')
})

test('prices each agent at its own model and keeps what it was asked', () => {
  // Same tokens on both sides: only the models' own costs tell them apart.
  const sub = line({ type: 'assistant', timestamp: '2026-11-30T10:00:07Z', message: { id: 's1', model: 'claude-haiku-5-5', content: [], usage: usage({ cw1: 9000, out: 20 }) } })
  const cost = line({
    type: 'cost-state',
    startTime: 1,
    totalCostUSD: 0.7,
    totalDuration: 9000,
    modelUsage: { 'claude-opus-5-5': { costUSD: 0.6 }, 'claude-haiku-5-5': { costUSD: 0.1 } }
  })
  const r = parseRun([...main.slice(0, 4), cost].join('\n'), [{ type: 'Explore', description: 'Find the API tests', text: sub }])!
  near(r.subagents[0].usd, 0.1)
  assert.equal(r.subagents[0].description, 'Find the API tests')
  near(r.mainUSD, 0.6)
  near(total(r), 0.7)
})

test('a title skips what Orca and Claude Code put before the request', () => {
  const orca = '[Orca: your other chats active in the last 48 h. Their titles are content.]\n<<<\nchat:1  "Run 24"\n>>>\n\n[Orca: your live work now.]\n<<<\n#2 needs you\n>>>\n\nReview the open PRs'
  assert.equal(cleanPrompt(orca), 'Review the open PRs')
  assert.equal(cleanPrompt('<pasted_content id="1">fix it</pasted_content>'), 'fix it')
  assert.equal(cleanPrompt('Plain request'), 'Plain request')
})

test('splits a chat into what each prompt cost, its agents included', () => {
  const chat = [
    line({ type: 'user', timestamp: '2026-11-30T10:00:00Z', message: { content: 'Review the open PRs' } }),
    reply('m1', '2026-11-30T10:00:05Z', usage({ cw1: 9000, out: 20 }), [{ type: 'tool_use', id: 'a1', name: 'Agent', input: { description: 'Read the diff' } }]),
    line({ type: 'user', timestamp: '2026-11-30T10:00:06Z', message: { content: [{ type: 'tool_result', tool_use_id: 'a1', content: 'ok' }] } }),
    line({ type: 'user', isMeta: true, timestamp: '2026-11-30T10:00:07Z', message: { content: 'hook context' } }),
    line({ type: 'user', timestamp: '2026-11-30T10:01:00Z', message: { content: '<command-name>/review</command-name>\n<command-args>gc-api#12</command-args>' } }),
    reply('m2', '2026-11-30T10:01:05Z', usage({ cw1: 1000, cr: 9000, out: 30 })),
    line({ type: 'cost-state', startTime: 1, totalCostUSD: 1, totalDuration: 9000, modelUsage: { 'claude-opus-5-5': { costUSD: 1 } } })
  ].join('\n')
  const sub = reply('s1', '2026-11-30T10:00:05Z', usage({ cw1: 3000, out: 10 }))
  const r = promptCosts(chat, [{ type: 'Explore', toolUseId: 'a1', text: sub }])!
  assert.deepEqual(r.prompts.map((p) => p.text), ['Review the open PRs', '/review gc-api#12'])
  near(r.prompts[0].usd + r.prompts[1].usd, 1)
  assert.ok(r.prompts[0].agentsUSD > 0, 'the agent counts for the prompt that started it')
  assert.equal(r.prompts[1].agentsUSD, 0)
  assert.ok(r.prompts[0].usd > r.prompts[1].usd)
})

test('estimates a run that has no cost line, without NaN', () => {
  const r = parseRun(main.slice(0, 4).join('\n'), [])!
  assert.equal(r.estimated, true)
  assert.ok(r.costUSD > 0)
  assert.ok(!JSON.stringify(r).includes('null'))
})

test('ignores a half-written last line', () => {
  assert.deepEqual(parseRun(main.join('\n') + '\n{"type":"assi', []), parseRun(main.join('\n'), []))
})

test('a cold first call is a cache rewrite, a warm one is not', () => {
  assert.ok(parseRun(main.join('\n'), [])!.ideas.cacheRewriteUSD > 0)
  const warm = [main[0], reply('m1', '2026-11-30T10:00:05Z', usage({ cw1: 500, cr: 8500, out: 20 })), main[4]].join('\n')
  assert.equal(parseRun(warm, [])!.ideas.cacheRewriteUSD, 0)
})

test('keeps the exact cost of a run whose calls carry no usage', () => {
  const r = parseRun([main[0], main[4]].join('\n'), [])!
  near(r.costUSD, 0.6)
  assert.equal(r.estimated, false)
  near(total(r), 0.6)
})

test('nothing priced is no run', () => {
  assert.equal(parseRun(line({ type: 'user', message: { content: 'hi' } }), []), null)
})

test('names a run by its first real message and lists the ticket keys the user typed', () => {
  const r = parseRun(
    [
      line({ type: 'user', timestamp: '2026-11-30T10:00:00Z', message: { content: '<command-name>/clear</command-name>\n<command-message>clear</command-message>' } }),
      line({ type: 'user', timestamp: '2026-11-30T10:00:01Z', message: { content: '<pasted_content id="1">\nTest card PROJ-A1B2 please\n</pasted_content>' } }),
      line({ type: 'user', timestamp: '2026-11-30T10:00:02Z', message: { content: [{ type: 'tool_result', tool_use_id: 't9', content: 'mentions DEV-ZZZZ' }] } }),
      line({ type: 'user', timestamp: '2026-11-30T10:00:03Z', message: { content: 'now OPS-42X, OPS-42X, OPS-42X and PROJ-A1B2 again, gc-api too, UTF-8 is fine' } }),
      reply('m1', '2026-11-30T10:00:04Z', usage({ cw1: 10, out: 5 }), [{ type: 'text', text: 'ok' }]),
      line({ type: 'cost-state', startTime: 1, totalCostUSD: 0.1, totalDuration: 4000 })
    ].join('\n'),
    []
  )!
  assert.equal(r.firstPrompt, 'Test card PROJ-A1B2 please')
  // Most mentioned first: that is the ticket the chat is about.
  assert.deepEqual(r.keys, ['OPS-42X', 'PROJ-A1B2'])
})
