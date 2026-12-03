// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { Step } from './attrib'
import type { PromptCost } from './run'
import type { Rates } from './currency'
import type { DayBreakdown, MetricsData } from './types'
import type { Charts, ChartsQuery, Context, ContextItem, ContextQuery, Diagnostics, DiagnosticsQuery } from './worker'
export {}

declare module 'orca' {
  interface PluginRequests {
    /** Agent sessions (Orca history, plus Claude transcripts for exact cost) and logged decisions. */
    'metrics.load': { output: MetricsData }
    /** Money per day and workspace for some workspaces between two moments, in USD. */
    'metrics.breakdown': { input: { ids: string[]; from: number; to: number }; output: DayBreakdown[] }
    /** The charts panel's series for one scope and period, in the saved currency. */
    'metrics.charts': { input: ChartsQuery; output: Charts }
    /** Why a scope and period cost what they did, in the saved currency, plus what the settings list. */
    'metrics.diagnostics': { input: DiagnosticsQuery; output: Diagnostics }
    /** What Claude Code sessions loaded at start and used, next to what is installed, for one scope and period. */
    'metrics.context': { input: ContextQuery; output: Context }
    /** One Context entry (`kind:id`): the chats that called it, what its calls cost there and what they did. */
    'metrics.contextItem': { input: ContextQuery & { key: string }; output: ContextItem }
    /** Daily USD rates for a currency (Frankfurter), cached; stale when the network failed. */
    'metrics.rates': { input: { currency: string; from: number; to: number }; output: { rates: Rates; stale: boolean; error: string | null } }
    /** One Claude chat split by prompt, each with what answering it cost in USD. Null when its transcript is gone. */
    'metrics.prompts': { input: { sessionId: string }; output: { prompts: PromptCost[]; costUSD: number; estimated: boolean } | null }
    /** One Claude run call by call, parsed on demand. Null when its transcript is gone. */
    'metrics.replay': {
      input: { sessionId: string }
      output: { steps: (Step & { usd: number })[]; subagents: { type: string; description: string; usd: number }[]; mainUSD: number; capped: boolean; estimated: boolean; cats: readonly string[] } | null
    }
  }
}
