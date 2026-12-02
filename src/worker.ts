// Lists agent sessions from Orca's history (every agent Orca supports), adds exact cost from
// Claude Code transcripts when they are on this machine, and reads the decisions bots log in
// <workspace>/.orca-metrics/decisions.jsonl. Read-only: it never writes anything.
import type { OrcaWorkerApi } from 'orca/worker'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ClaudeCostSplit, ClaudeTokens, Decision, MetricsData, Session } from './types'
import './protocol'

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
export const DECISIONS_FILE = join('.orca-metrics', 'decisions.jsonl')
// agent.listSessions answers at most 200 per call, so ask per workspace and keep every session
// seen in storage: history then grows past what Orca still lists.
const HISTORY_LIMIT = 200
// Orca storage holds at most 256 KiB per key, so the archive is one key per UTC day.
const LEGACY_ARCHIVE = 'sessions'
const DAY_PREFIX = 'sessions:'
export const dayKey = (at: number) => DAY_PREFIX + new Date(at).toISOString().slice(0, 10)

async function readArchive(orca: OrcaWorkerApi): Promise<{ archive: Map<string, Session>; days: Map<string, string> }> {
  const archive = new Map<string, Session>()
  const days = new Map<string, string>() // key -> stored JSON, to rewrite only days that changed
  const keys = (await orca.storage.keys()).filter((k) => k === LEGACY_ARCHIVE || k.startsWith(DAY_PREFIX))
  for (const key of keys) {
    const stored = await orca.storage.get(key)
    if (key !== LEGACY_ARCHIVE) days.set(key, JSON.stringify(stored))
    if (Array.isArray(stored)) for (const s of stored as Session[]) archive.set(s.id, s)
  }
  return { archive, days }
}

async function writeArchive(orca: OrcaWorkerApi, sessions: Session[], days: Map<string, string>): Promise<void> {
  const byDay = new Map<string, Session[]>()
  for (const s of sessions) {
    const key = dayKey(s.at)
    byDay.set(key, [...(byDay.get(key) ?? []), s])
  }
  for (const [key, list] of byDay) if (days.get(key) !== JSON.stringify(list)) await orca.storage.set(key, list)
  // 0.1.0 and 0.2.0 kept one key; drop it once its sessions live in day keys.
  if ((await orca.storage.keys()).includes(LEGACY_ARCHIVE)) await orca.storage.delete(LEGACY_ARCHIVE)
}

export type ClaudeCost = { costUSD: number; durationMs: number; lastReply: string; tokens: ClaudeTokens; split: ClaudeCostSplit }

/** Cache read price as a share of fresh input. Output is 5x and cache writes 1.25x (5 min) or
 *  2x (1 h) on every Claude model; only the cache read share differs. */
export function cacheReadRatio(model: string): number {
  if (/fable-5-2|mythos-5-2/.test(model)) return 0.025
  if (/opus-5-5|sonnet-5-5|haiku-5-5/.test(model)) return 0.05
  return 0.1
}
const WEB_SEARCH_USD = 0.01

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
  const split: ClaudeCostSplit = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  for (const s of lastByProcess.values()) {
    costUSD += Number(s.totalCostUSD) || 0
    durationMs += Number(s.totalDuration) || 0
    for (const [model, m] of Object.entries<any>(s.modelUsage ?? {})) {
      const part = splitModelCost(model, m)
      for (const k of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) split[k] += part[k]
      tokens.input += Number(m?.inputTokens) || 0
      tokens.output += Number(m?.outputTokens) || 0
      tokens.cacheRead += Number(m?.cacheReadInputTokens) || 0
      tokens.cacheWrite += Number(m?.cacheCreationInputTokens) || 0
    }
  }
  return { costUSD, durationMs, lastReply: lastReply.slice(0, 120), tokens, split }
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

  const { archive, days } = await readArchive(orca)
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
      title: s.title.slice(0, 120),
      workspaceId: s.workspaceId,
      at,
      durationMs: exact?.durationMs ?? Math.max(0, s.updatedAt - at),
      tokens: s.totalTokens,
      costUSD: exact?.costUSD ?? null,
      claudeTokens: exact?.tokens ?? null,
      claudeCostSplit: exact?.split ?? null,
      lastReply: exact?.lastReply ?? null
    })
  }
  const sessions = [...archive.values()].sort((a, b) => b.at - a.at)
  try {
    await writeArchive(orca, sessions, days)
  } catch (e) {
    errors.push(`archive: ${(e as Error).message}`)
  }

  // Only workspaces with sessions can have a bot that logs decisions.
  const used = new Set(sessions.map((s) => s.workspaceId))
  const decisions: Decision[] = []
  for (const w of workspaces) {
    if (!used.has(w.id)) continue
    const log = await readFile(join(w.path, DECISIONS_FILE), 'utf8').catch(() => '')
    decisions.push(...parseDecisions(log, w.id))
  }

  // shortcut: every session goes to the panel in one answer (Orca caps answers at 1 MiB, about 4,000 sessions); page by period if bots grow past that.
  return { workspaces: workspaces.filter((w) => used.has(w.id)), sessions, decisions, truncated, errors }
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('metrics.load', () => loadMetrics(orca))
}
