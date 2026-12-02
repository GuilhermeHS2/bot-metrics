// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { Step } from './attrib'
import type { Rates } from './currency'
import type { DayBreakdown, MetricsData } from './types'
import type { Charts, ChartsQuery } from './worker'
export {}

declare module 'orca' {
  interface PluginRequests {
    /** Agent sessions (Orca history, plus Claude transcripts for exact cost) and logged decisions. */
    'metrics.load': { output: MetricsData }
    /** Money per day and workspace for some workspaces between two moments, in USD. */
    'metrics.breakdown': { input: { ids: string[]; from: number; to: number }; output: DayBreakdown[] }
    /** The charts panel's series for one scope and period, in the saved currency. */
    'metrics.charts': { input: ChartsQuery; output: Charts }
    /** Daily USD rates for a currency (Frankfurter), cached; stale when the network failed. */
    'metrics.rates': { input: { currency: string; from: number; to: number }; output: { rates: Rates; stale: boolean; error: string | null } }
    /** One Claude run call by call, parsed on demand. Null when its transcript is gone. */
    'metrics.replay': {
      input: { sessionId: string }
      output: { steps: (Step & { usd: number })[]; subagents: { type: string; usd: number }[]; capped: boolean; estimated: boolean } | null
    }
  }
}
