// What a session loads and uses, from synthetic transcript lines.
import { assert, test } from 'orca/testing'
import { groupOf, mcpKey, parseLoadout, summarizeLoads, useCostOf } from './loadout'

const att = (a: object) => JSON.stringify({ type: 'attachment', attachment: a })
const call = (id: string, name: string, input: object) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } })
const typed = (uuid: string, cmd: string) => JSON.stringify({ type: 'user', uuid, message: { content: `<command-name>/${cmd}</command-name>` } })

const main = [
  att({ type: 'skill_listing', content: '- test-runner: runs tests\n- kit:tdd: write tests first\n- kit:api: api design\n- kit:aside' }),
  att({ type: 'agent_listing_delta', addedTypes: ['kit:reviewer', 'general-purpose'], addedLines: ['- kit:reviewer: reviews code', '- general-purpose: anything'] }),
  att({ type: 'mcp_instructions_delta', addedNames: ['claude.ai Docs'], addedBlocks: ['## claude.ai Docs\nuse it well'] }),
  att({ type: 'deferred_tools_delta', addedNames: ['WebSearch', 'mcp__tracker__list', 'mcp__tracker__get', 'mcp__plugin_kit_browser__click'] }),
  att({ type: 'hook_additional_context', content: ['x'.repeat(400)] }),
  call('t1', 'Skill', { skill: 'kit:tdd' }),
  call('t1', 'Skill', { skill: 'kit:tdd' }), // a resumed session copies the line: once
  call('t2', 'mcp__tracker__list', {}),
  call('t3', 'Agent', { subagent_type: 'kit:reviewer' }),
  typed('u1', 'test-runner'),
  typed('u2', 'model')
].join('\n')

test('lists what was loaded, by kind, with its size', () => {
  const r = parseLoadout(main)!
  const by = Object.fromEntries(r.load.items.map((i) => [i.kind + ':' + i.id, i.chars]))
  assert.deepEqual(Object.keys(by).sort(), ['agent:general-purpose', 'agent:kit:reviewer', 'hook:SessionStart', 'mcp:claude_ai_Docs', 'mcp:plugin_kit_browser', 'mcp:tracker', 'skill:kit:api', 'skill:kit:aside', 'skill:kit:tdd', 'skill:test-runner'])
  assert.equal(by['mcp:tracker'], 'mcp__tracker__list'.length + 1 + 'mcp__tracker__get'.length + 1)
  assert.equal(by['hook:SessionStart'], 400)
})

test('counts each call once, typed commands apart', () => {
  const r = parseLoadout(main, [call('s1', 'mcp__tracker__get', {})])!
  assert.deepEqual(r.used, { 'skill:kit:tdd': [1, 0], 'mcp:tracker': [2, 0], 'agent:kit:reviewer': [1, 0], 'skill:test-runner': [0, 1], 'skill:model': [0, 1] })
})

test('no listing records: no data, not "unused"', () => {
  assert.equal(parseLoadout(call('t1', 'Skill', { skill: 'x' })), null)
})

test('groups by plugin', () => {
  assert.equal(groupOf('skill', 'kit:tdd'), 'kit')
  assert.equal(groupOf('mcp', 'plugin_kit_browser'), 'kit')
  assert.equal(groupOf('mcp', mcpKey('claude.ai Docs')), 'claude.ai')
  assert.equal(groupOf('skill', 'test-runner'), '')
})

test('sums sessions: start-up cost shared by size, unused apart, typed built-ins dropped', () => {
  const r = parseLoadout(main)!
  const s = summarizeLoads(
    [{ ...r, startupTokens: 10_000, startupCost: 1 }, { ...r, used: {}, startupTokens: 10_000, startupCost: 1 }],
    { keys: new Set(['skill:test-runner', 'skill:never-loaded']), plugins: new Map([['kit', true], ['old', false]]) }
  )
  assert.equal(s.sessions, 2)
  assert.equal(s.startupCost, 2)
  const row = (k: string) => s.rows.find((x) => x.kind + ':' + x.id === k)!
  assert.equal(row('skill:kit:tdd').loaded, 2)
  assert.equal(row('skill:kit:tdd').usedIn, 1)
  assert.equal(row('skill:kit:tdd').installed, true)
  assert.equal(row('skill:test-runner').direct, 1)
  assert.equal(row('skill:never-loaded').loaded, 0)
  assert.equal(row('skill:never-loaded').tokens, null)
  assert.equal(row('plugin:old').enabled, false)
  assert.equal(row('mcp:claude_ai_Docs').installed, null)
  assert.equal(s.rows.find((x) => x.id === 'model'), undefined)
  // kit:api and general-purpose were never called: their tokens count as unused.
  const api = row('skill:kit:api').tokens! + row('skill:kit:aside').tokens! + row('agent:general-purpose').tokens! + row('mcp:claude_ai_Docs').tokens! + row('mcp:plugin_kit_browser').tokens!
  assert.equal(s.unusedTokens, api)
  assert.ok(s.rows.reduce((t, x) => t + x.cost, 0) <= s.startupCost, 'items are a share of the start-up cost, never more')
  assert.ok(Math.abs(row('skill:kit:tdd').cost - 2 * row('skill:kit:tdd').tokens! * (1 / 10_000)) < 1e-12)
})

test('keeps what the calls did, and prices calls per entry from the run split', () => {
  const r = parseLoadout(main, [call('s1', 'mcp__tracker__get', {}), call('s2', 'Agent', { subagent_type: 'kit:reviewer', description: 'Review   the PR' })])!
  assert.deepEqual(r.detail['mcp:tracker'], { list: 1, get: 1 })
  assert.deepEqual(r.detail['agent:kit:reviewer'], { 'Review the PR': 1 })
  assert.deepEqual(useCostOf({ 'MCP tools|tracker': [0.1, 0.4], 'Subagents|kit:reviewer': [1, 1], 'Skills|tdd': [0, 0.2], 'Skills|other': [0, 9], 'Shell output|sed': [1, 1] }, 2), { 'mcp:tracker': 0.8, 'agent:kit:reviewer': 2, 'skill:tdd': 0.4 })
  const s = summarizeLoads([{ ...r, startupTokens: 1000, startupCost: 0, useCost: { 'mcp:tracker': 0.5, 'mcp:nope': 9 } }], null)
  assert.equal(s.rows.find((x) => x.id === 'tracker')!.useCost, 0.5)
  assert.equal(s.rows[0].id, 'tracker', 'dearest first, use included')
})
