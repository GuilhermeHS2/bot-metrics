// `orca plugin check` and `orca plugin shot --scenario` render the panel on demo data: two bots
// and a Codex workspace over two weeks. The store screenshots come from these scenarios.
import { defineCheck } from 'orca/testing'
import type { Session } from './types'

const demo = (name: string) => new URL(`../demo/${name}`, import.meta.url).pathname
const workspaces = [
  { id: 'demo:review', kind: 'folder', name: 'PR review bot', path: demo('review-bot'), branch: null, hostId: 'local' },
  { id: 'demo:triage', kind: 'folder', name: 'Bug triage bot', path: demo('triage-bot'), branch: null, hostId: 'local' },
  { id: 'demo:codex', kind: 'worktree', name: 'web-app refactor', path: demo('codex'), branch: 'refactor', hostId: 'local' }
]

// Share of each demo run's cost per part of its context: [category|key, share, share paid when added].
const PARTS: [string, number, number][] = [
  ['Startup context|context', 0.45, 0.38],
  ['Shell output|gh pr', 0.12, 0.05],
  ['Shell output|sed', 0.08, 0.03],
  ['File reads|CONTRIBUTING.md', 0.06, 0.02],
  ['Own earlier output|Thinking', 0.07, 0.01],
  ['Output|Replies', 0.1, 0.1],
  ['Harness lists|Tool list', 0.05, 0.02],
  ['Prompts|Messages', 0.02, 0.01],
  ['Search|Grep', 0.05, 0.02]
]

/** Deterministic demo sessions: a run every 4 hours per bot, a third of them with nothing to do. */
function sessions(): Session[] {
  const out: Session[] = []
  const start = Date.UTC(2026, 10, 23, 9)
  for (let i = 0; i < 78; i++) {
    const bot = i % 2 ? 'demo:triage' : 'demo:review'
    const empty = i % 3 === 0
    const at = start + i * 4 * 3600_000
    const scale = empty ? 0.35 : 1 + ((i * 37) % 10) / 10
    const split = { input: 0.002 * scale, output: 0.09 * scale, cacheRead: 0.12 * scale, cacheWrite: 0.48 * scale }
    const cost = split.input + split.output + split.cacheRead + split.cacheWrite
    out.push({
      id: `demo-${i}`,
      agent: 'claude',
      title: bot === 'demo:review' ? 'Review open pull requests' : 'Triage new bug reports',
      workspaceId: bot,
      at,
      durationMs: Math.round((empty ? 25 : 180 + ((i * 53) % 240)) * 1000),
      tokens: Math.round(900_000 * scale),
      costUSD: cost,
      claudeTokens: { input: Math.round(40 * scale), output: Math.round(4_500 * scale), cacheRead: Math.round(600_000 * scale), cacheWrite: Math.round(60_000 * scale) },
      claudeCostSplit: split,
      lastReply: empty ? 'Nothing to review right now.' : 'Reviewed 3 pull requests: 2 approved, 1 rejected.',
      breakdown: Object.fromEntries(PARTS.map(([k, share, first]) => [k, [first * cost, share * cost]])),
      ideas: { longTailUSD: 0, cacheRewriteUSD: 0.33 * cost, startupTokens: 42_000, compactions: 0, calls: empty ? 4 : 30 }
    })
  }
  for (let i = 0; i < 6; i++) {
    out.push({ id: `codex-${i}`, agent: 'codex', title: 'Split the checkout form into steps', workspaceId: 'demo:codex', at: start + (168 + i * 20 + 3) * 3600_000, durationMs: 1_200_000, tokens: 1_400_000, costUSD: null, lastReply: null })
  }
  return out
}

const storage: Record<string, Session[]> = {}
for (const s of sessions()) (storage['sessions:' + new Date(s.at).toISOString().slice(0, 10)] ??= []).push(s)

const base = {
  storage: storage as any,
  results: {
    'workspace.list': () => ({ workspaces, truncated: false }),
    'agent.listSessions': () => ({ sessions: [], truncated: false })
  },
  persisted: {
    plugin: {
      config: { tracked: null, hiddenAgents: [], prices: { codex: 1.5 }, emptyPattern: '^\\s*(nada|nenhum|nenhuma|nothing|no |none)', currency: 'USD', manualRate: 0, notes: [] }
    }
  }
}
// Both panels read the shown scope and period from storage (`filters`).
const showing = (filters: object) => ({ ...base, storage: { ...base.storage, filters } })

export default defineCheck({
  allBots: showing({ scope: 'all', kind: 'week' }),
  reviewBot: showing({ scope: 'demo:review', kind: 'week' }),
  month: showing({ scope: 'all', kind: 'month' })
})
