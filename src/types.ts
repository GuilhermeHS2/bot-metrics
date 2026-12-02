// Shapes shared by the worker (src/worker.ts) and the panel (src/aggregate.ts, src/panel.tsx).
export type Workspace = { id: string; name: string; path: string }

/** Claude Code's token split, from its transcript. */
export type ClaudeTokens = { input: number; output: number; cacheRead: number; cacheWrite: number }
/** The same split in USD. Sums to the session's exact cost (minus web search requests). */
export type ClaudeCostSplit = ClaudeTokens

/** One agent session from Orca's Agent Session History. */
export type Session = {
  id: string
  agent: string
  title: string
  workspaceId: string | null
  at: number
  /** Claude: active time from its transcript. Others: last update minus start. */
  durationMs: number
  tokens: number
  /** Exact cost, only for Claude Code sessions whose transcript is on this machine. */
  costUSD: number | null
  /** Claude only: input, output and cache tokens. Missing in sessions archived before 0.2.0. */
  claudeTokens?: ClaudeTokens | null
  claudeCostSplit?: ClaudeCostSplit | null
  /** Claude only: the start of the final reply, to spot runs with nothing to do. */
  lastReply: string | null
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

export type MetricsData = { workspaces: Workspace[]; sessions: Session[]; decisions: Decision[]; truncated: boolean; errors: string[] }
