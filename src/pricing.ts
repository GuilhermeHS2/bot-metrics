// Claude price ratios relative to fresh input, shared by the worker and the run attribution.
import type { ClaudeCostSplit } from './types'

/** Cache read price as a share of fresh input. Output is 5x and cache writes 1.25x (5 min) or
 *  2x (1 h) on every Claude model; only the cache read share differs. */
export function cacheReadRatio(model: string): number {
  if (/fable-5-2|mythos-5-2/.test(model)) return 0.025
  if (/opus-5-5|sonnet-5-5|haiku-5-5/.test(model)) return 0.05
  return 0.1
}
export const WEB_SEARCH_USD = 0.01

/** Splits one model's exact cost across token kinds by their relative prices, so the parts
 *  always add up to what Claude Code charged even if a ratio drifts. */
export function splitModelCost(model: string, m: any): ClaudeCostSplit {
  const w5 = Number(m.cacheCreationEphemeral5mInputTokens) || 0
  const w1 = Number(m.cacheCreationEphemeral1hInputTokens) || 0
  const write = w5 + w1 ? 1.25 * w5 + 2 * w1 : 1.25 * (Number(m.cacheCreationInputTokens) || 0)
  const weights = {
    input: Number(m.inputTokens) || 0,
    output: 5 * (Number(m.outputTokens) || 0),
    cacheRead: cacheReadRatio(model) * (Number(m.cacheReadInputTokens) || 0),
    cacheWrite: write
  }
  const total = weights.input + weights.output + weights.cacheRead + weights.cacheWrite
  const cost = Math.max(0, (Number(m.costUSD) || 0) - WEB_SEARCH_USD * (Number(m.webSearchRequests) || 0))
  const share = (w: number) => (total ? (cost * w) / total : 0)
  return { input: share(weights.input), output: share(weights.output), cacheRead: share(weights.cacheRead), cacheWrite: share(weights.cacheWrite) }
}
