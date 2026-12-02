// Daily USD exchange rates from the Frankfurter API (European Central Bank reference rates).
// Only a currency code and dates leave the machine; with USD nothing is requested.
import { localDay } from './aggregate'

/** Local day `YYYY-MM-DD` -> units of the currency per 1 USD. ECB publishes on business days only. */
export type Rates = Record<string, number>

export const CURRENCIES = ['USD', 'AUD', 'BRL', 'CAD', 'CHF', 'CNY', 'CZK', 'DKK', 'EUR', 'GBP', 'HKD', 'HUF', 'IDR', 'ILS', 'INR', 'ISK', 'JPY', 'KRW', 'MXN', 'MYR', 'NOK', 'NZD', 'PHP', 'PLN', 'RON', 'SEK', 'SGD', 'THB', 'TRY', 'ZAR']

const API = 'https://api.frankfurter.dev/v1'

/** The rate for the day of `at`, else the latest earlier day (weekends, holidays, today before
 *  the ECB publishes). Null when nothing that old is stored. */
export function rateAt(rates: Rates, at: number): number | null {
  const want = localDay(at)
  let best: string | null = null
  for (const d of Object.keys(rates)) if (d <= want && (!best || d > best)) best = d
  return best ? rates[best] : null
}

const nextDay = (d: string) => {
  const [y, m, n] = d.split('-').map(Number)
  return localDay(new Date(y, m - 1, n + 1, 12).getTime())
}

/** The days to fetch so every day from `from` to `to` is covered, or null when nothing is missing. */
export function missingRange(rates: Rates, from: number, to: number): [string, string] | null {
  const days = Object.keys(rates).sort()
  const first = localDay(from)
  const last = localDay(to)
  if (!days.length || first < days[0]) return [first, last]
  const newest = days[days.length - 1]
  return newest >= last ? null : [nextDay(newest), last]
}

export async function fetchRates(currency: string, from: string, to: string, fetchFn: typeof fetch = fetch): Promise<Rates> {
  const res = await fetchFn(`${API}/${from}..${to}?from=USD&to=${encodeURIComponent(currency)}`)
  if (!res.ok) throw new Error(`exchange rates: HTTP ${res.status}`)
  const body: any = await res.json()
  const out: Rates = {}
  for (const [d, v] of Object.entries<any>(body?.rates ?? {})) {
    const n = Number(v?.[currency])
    if (n > 0) out[d] = n
  }
  return out
}
