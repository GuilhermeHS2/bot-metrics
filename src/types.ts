// Shapes shared by the worker (src/worker.ts) and the panel (src/aggregate.ts, src/panel.tsx).
/** `project` is the Orca project a worktree belongs to, when it has one. */
export type Workspace = { id: string; name: string; path: string; project?: string | null }

/** Claude Code's token split, from its transcript. */
export type ClaudeTokens = { input: number; output: number; cacheRead: number; cacheWrite: number }
/** The same split in USD. Sums to the session's exact cost (minus web search requests). */
export type ClaudeCostSplit = ClaudeTokens

/** Money per `category|key` of a run's context, in USD: [paid when it was added, total]. */
export type Breakdown = Record<string, [number, number]>
/** Per-run money facts the savings ideas need beyond the breakdown, in USD. */
export type IdeaInputs = { longTailUSD: number; cacheRewriteUSD: number; startupTokens: number; compactions: number; calls: number }

/** One agent session from Orca's Agent Session History. */
export type Session = {
  id: string
  agent: string
  title: string
  /** Claude only: ticket keys (like PROJ-A1B2) the user typed in the chat, most mentioned first. */
  keys?: string[]
  workspaceId: string | null
  at: number
  /** Claude: active time from its transcript. Others: last update minus start. */
  durationMs: number
  tokens: number
  /** Claude Code cost from its transcript: exact, or estimated from its calls when `estimated`. */
  costUSD: number | null
  /** Claude only: the run has no cost line (it crashed), so `costUSD` is an estimate. */
  estimated?: boolean
  /** Claude only: input, output and cache tokens. Missing in sessions archived before 0.2.0. */
  claudeTokens?: ClaudeTokens | null
  claudeCostSplit?: ClaudeCostSplit | null
  /** Claude only: the start of the final reply, to spot runs with nothing to do. */
  lastReply: string | null
  /** Claude only, 0.6.0 on: where the money went and inputs for savings ideas. Kept in storage, not sent to the panel. */
  breakdown?: Breakdown | null
  ideas?: IdeaInputs | null
}

/** One line of <workspace>/.orca-metrics/decisions.jsonl, written by the bot itself. */
export type Decision = {
  workspaceId: string
  at: number
  card: string
  decision: string
  category: string
  reason: string
}

/** Money of the runs of one workspace on one local day, summed. */
export type DayBreakdown = { day: string; workspaceId: string; items: Breakdown; ideas: IdeaInputs; runs: number }

export type MetricsData = { workspaces: Workspace[]; sessions: Session[]; decisions: Decision[]; truncated: boolean; errors: string[] }
