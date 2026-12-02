// Daily exchange rates: lookup, what is missing, fetching and the worker's fallback.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { fetchRates, missingRange, rateAt } from './currency'

const day = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12).getTime()

test('uses the rate of the run\'s day, or the last business day before it', () => {
  const rates = { '2026-11-27': 5.5, '2026-11-30': 5.6 }
  assert.equal(rateAt(rates, day(2026, 11, 27)), 5.5)
  assert.equal(rateAt(rates, day(2026, 11, 28)), 5.5)
  assert.equal(rateAt(rates, day(2026, 12, 2)), 5.6)
  assert.equal(rateAt(rates, day(2026, 11, 20)), null)
})

test('asks only for the days not stored yet', () => {
  assert.deepEqual(missingRange({}, day(2026, 11, 20), day(2026, 11, 30)), ['2026-11-20', '2026-11-30'])
  assert.deepEqual(missingRange({ '2026-11-20': 1, '2026-11-27': 1 }, day(2026, 11, 20), day(2026, 12, 2)), ['2026-11-28', '2026-12-02'])
  assert.equal(missingRange({ '2026-11-20': 1, '2026-12-02': 1 }, day(2026, 11, 20), day(2026, 12, 2)), null)
})

test('reads Frankfurter\'s answer', async () => {
  let url = ''
  const fake = (async (u: string) => {
    url = u
    return new Response(JSON.stringify({ amount: 1, base: 'USD', rates: { '2026-11-27': { BRL: 5.4984 } } }))
  }) as typeof fetch
  assert.deepEqual(await fetchRates('BRL', '2026-11-27', '2026-12-02', fake), { '2026-11-27': 5.4984 })
  assert.equal(url, 'https://api.frankfurter.dev/v1/2026-11-27..2026-12-02?from=USD&to=BRL')
})

test('worker keeps working offline and says the rates are stale', async () => {
  const real = globalThis.fetch
  globalThis.fetch = (async () => {
    throw new Error('offline')
  }) as typeof fetch
  try {
    const worker = await mountWorker(main, { host: mockHost({}) })
    const r: any = await worker.request('metrics.rates', { currency: 'BRL', from: day(2026, 11, 20), to: day(2026, 11, 30) })
    assert.deepEqual(r.rates, {})
    assert.equal(r.stale, true)
    assert.ok(String(r.error).includes('offline'))
    await worker.deactivate()
  } finally {
    globalThis.fetch = real
  }
})
