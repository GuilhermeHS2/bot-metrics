// Lists agent sessions from Orca's history (every agent Orca supports), adds exact cost from
// Claude Code transcripts when they are on this machine, and reads the decisions bots log in
// <workspace>/.orca-metrics/decisions.jsonl. Read-only: it never writes anything.
import type { OrcaWorkerApi } from 'orca/worker'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ClaudeTokens, Decision, MetricsData, Session } from './types'
import './protocol'

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
export const DECISIONS_FILE = join('.orca-metrics', 'decisions.jsonl')
// agent.listSessions answers at most 200 per call, so ask per workspace and keep every session
// seen in storage: history then grows past what Orca still lists.
const HISTORY_LIMIT = 200
const ARCHIVE = 'sessions'

export type ClaudeCost = { costUSD: number; durationMs: number; lastReply: string; tokens: ClaudeTokens }

/** Claude Code writes `cost-state` lines, cumulative per process (`startTime`): a resumed
 *  session adds the last line of each process. */
export function parseClaudeTranscript(text: string): ClaudeCost | null {
  let lastReply = ''
  const lastByProcess = new Map<number, any>()
  for (const line of text.split('\n')) {
    if (!line) continue
    let d: any
    try {
      d = JSON.parse(line)
    } catch {
      continue
    }
    if (d.type === 'cost-state') lastByProcess.set(d.startTime ?? 0, d)
    if (d.type === 'assistant' && Array.isArray(d.message?.content)) {
      const t = d.message.content.filter((c: any) => c?.type === 'text').map((c: any) => c.text).join('\n')
      if (t.trim()) lastReply = t
    }
  }
  if (!lastByProcess.size) return null
  let costUSD = 0
  let durationMs = 0
  const tokens: ClaudeTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  for (const s of lastByProcess.values()) {
    costUSD += Number(s.totalCostUSD) || 0
    durationMs += Number(s.totalDuration) || 0
    for (const m of Object.values<any>(s.modelUsage ?? {})) {
      tokens.input += Number(m?.inputTokens) || 0
      tokens.output += Number(m?.outputTokens) || 0
      tokens.cacheRead += Number(m?.cacheReadInputTokens) || 0
      tokens.cacheWrite += Number(m?.cacheCreationInputTokens) || 0
    }
  }
  return { costUSD, durationMs, lastReply: lastReply.slice(0, 300), tokens }
}

/** Lines are written by a bot: anything malformed is skipped, every field coerced to text. */
export function parseDecisions(text: string, workspaceId: string): Decision[] {
  const out: Decision[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const d = JSON.parse(line)
      const at = Date.parse(String(d.at))
      const decision = String(d.decision ?? '').trim().toLowerCase()
      if (!at || !decision) continue
      out.push({
        workspaceId,
        at,
        card: String(d.card ?? '').slice(0, 40),
        decision,
        category: String(d.category ?? 'other').trim().toLowerCase() || 'other',
        reason: String(d.reason ?? '').slice(0, 300)
      })
    } catch {
      continue
    }
  }
  return out
}

/** sessionId -> transcript path, for every Claude Code project folder. */
async function claudeTranscripts(): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const root = join(CLAUDE_DIR, 'projects')
  for (const dir of await readdir(root).catch(() => [] as string[])) {
    for (const f of await readdir(join(root, dir)).catch(() => [] as string[])) {
      if (f.endsWith('.jsonl')) out.set(f.slice(0, -'.jsonl'.length), join(root, dir, f))
    }
  }
  return out
}

// Transcripts only grow; re-parse one only when its mtime changes.
const cache = new Map<string, { mtimeMs: number; parsed: ClaudeCost | null }>()

async function claudeCost(path: string): Promise<ClaudeCost | null> {
  const { mtimeMs } = await stat(path)
  let hit = cache.get(path)
  if (!hit || hit.mtimeMs !== mtimeMs) {
    hit = { mtimeMs, parsed: parseClaudeTranscript(await readFile(path, 'utf8')) }
    cache.set(path, hit)
  }
  return hit.parsed
}

export async function loadMetrics(orca: OrcaWorkerApi): Promise<MetricsData> {
  const errors: string[] = []
  const [ws, transcripts] = await Promise.all([orca.host.call('workspace.list', {}), claudeTranscripts()])
  const workspaces = ws.workspaces.map((w) => ({ id: w.id, name: w.name, path: w.path }))
  const pages = await Promise.all([
    orca.host.call('agent.listSessions', { limit: HISTORY_LIMIT }),
    ...workspaces.map((w) =>
      orca.host.call('agent.listSessions', { workspaceId: w.id, limit: HISTORY_LIMIT }).catch(() => ({ sessions: [], truncated: false }))
    )
  ])
  const truncated = pages.some((p) => p.truncated)

  const stored = await orca.storage.get(ARCHIVE)
  const archive = new Map<string, Session>(Array.isArray(stored) ? (stored as Session[]).map((s) => [s.id, s]) : [])
  for (const s of pages.flatMap((p) => p.sessions)) {
    const at = s.createdAt ?? s.updatedAt
    let exact: ClaudeCost | null = null
    const path = s.agent === 'claude' ? transcripts.get(s.sessionId) : undefined
    if (path) {
      try {
        exact = await claudeCost(path)
      } catch (e) {
        errors.push(`${s.sessionId}: ${(e as Error).message}`)
      }
    }
    archive.set(s.sessionId, {
      id: s.sessionId,
      agent: s.agent,
      title: s.title,
      workspaceId: s.workspaceId,
      at,
      durationMs: exact?.durationMs ?? Math.max(0, s.updatedAt - at),
      tokens: s.totalTokens,
      costUSD: exact?.costUSD ?? null,
      claudeTokens: exact?.tokens ?? null,
      lastReply: exact?.lastReply ?? null
    })
  }
  const sessions = [...archive.values()].sort((a, b) => b.at - a.at)
  await orca.storage.set(ARCHIVE, sessions)

  // Only workspaces with sessions can have a bot that logs decisions.
  const used = new Set(sessions.map((s) => s.workspaceId))
  const decisions: Decision[] = []
  for (const w of workspaces) {
    if (!used.has(w.id)) continue
    const log = await readFile(join(w.path, DECISIONS_FILE), 'utf8').catch(() => '')
    decisions.push(...parseDecisions(log, w.id))
  }

  return { workspaces: workspaces.filter((w) => used.has(w.id)), sessions, decisions, truncated, errors }
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('metrics.load', () => loadMetrics(orca))
}
