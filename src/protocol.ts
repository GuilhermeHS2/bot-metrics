// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { Step } from './attrib'
import type { MetricsData } from './types'
export {}

declare module 'orca' {
  interface PluginRequests {
    /** Agent sessions (Orca history, plus Claude transcripts for exact cost) and logged decisions. */
    'metrics.load': { output: MetricsData }
    /** One Claude run call by call, parsed on demand. Null when its transcript is gone. */
    'metrics.replay': {
      input: { sessionId: string }
      output: { steps: (Step & { usd: number })[]; subagents: { type: string; usd: number }[]; capped: boolean } | null
    }
  }
}
