// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { MetricsData } from './types'
export {}

declare module 'orca' {
  interface PluginRequests {
    /** Agent sessions (Orca history, plus Claude transcripts for exact cost) and logged decisions. */
    'metrics.load': { output: MetricsData }
  }
}
