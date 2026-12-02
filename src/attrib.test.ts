// Money attribution over synthetic model calls.
import { assert, test } from 'orca/testing'
import { Attributor, commandWord, emptyOwn, type CallUsage } from './attrib'

const call = (u: Partial<CallUsage>): CallUsage => ({ ms: 1, model: 'claude-opus-5-5', input: 0, cw5: 0, cw1: 0, cr: 0, output: 0, ...u })
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`)

test('charges the write to what a call added and the read to everything held', () => {
  const at = new Attributor()
  at.call(call({ cw1: 1000 }), emptyOwn())
  at.add('Shell output', 'sed', 500)
  at.call(call({ ms: 2, cw1: 500, cr: 1000, output: 10 }), emptyOwn())
  const r = at.finish()
  near(r.items['Startup context|context'][1], 2000 + 0.05 * 1000)
  near(r.items['Shell output|sed'][1], 1000)
  near(r.items['Shell output|sed'][0], 1000)
  near(Object.values(r.items).reduce((t, v) => t + v[1], 0), r.weight)
  near(r.items['Output|Replies'][1], 50)
  assert.equal(r.calls, 2)
})

test('a shrinking context is a compaction', () => {
  const at = new Attributor()
  at.call(call({ cw1: 10000 }), emptyOwn())
  at.add('File reads', 'a.ts', 5000)
  at.call(call({ cr: 10000, cw1: 5000 }), emptyOwn())
  at.call(call({ cw1: 100 }), emptyOwn())
  const r = at.finish()
  assert.equal(r.compactions, 1)
  assert.ok(r.items['Compacted summary|summary'])
  assert.equal(r.steps[2].seg, 1)
})

test('names shell commands by their first word', () => {
  assert.equal(commandWord('cd x && gh pr diff 7'), 'gh pr')
  assert.equal(commandWord('FOO=1 sed -n 1,9p a'), 'sed')
})
