// One Claude Code run read from its transcript: exact cost, and where that money went.
// Reading the transcript lines adapts ngoclinh93qt/orca-bot-metrics (MIT).
import { Attributor, chars, emptyOwn, toolCat, toolKey, type Attribution, type Cat, type CallUsage, type Own, type Step } from './attrib'
import { cacheReadRatio, splitModelCost } from './pricing'
import type { Breakdown, ClaudeCostSplit, ClaudeTokens, IdeaInputs } from './types'

export type ClaudeCost = { costUSD: number; durationMs: number; lastReply: string; tokens: ClaudeTokens; split: ClaudeCostSplit }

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

export type RunDetail = {
  costUSD: number
  /** No `cost-state` line (crashed or cut short): cost estimated from the calls. */
  estimated: boolean
  durationMs: number
  lastReply: string
  firstPrompt: string
  /** Ticket keys (like PROJ-A1B2) in what the user typed, most mentioned first. */
  keys: string[]
  startedAt: number
  tokens: ClaudeTokens
  split: ClaudeCostSplit
  breakdown: Breakdown
  ideas: IdeaInputs
  steps: Step[]
  subagents: { type: string; usd: number }[]
  /** USD per weight unit. */
  scale: number
}

// Harness blocks Claude Code shows the model as attachments, and how they are labelled.
const VISIBLE: Record<string, [Cat, string]> = {
  deferred_tools_delta: ['Harness lists', 'Tool list'],
  mcp_instructions_delta: ['Harness lists', 'MCP instructions'],
  skill_listing: ['Harness lists', 'Skill list'],
  agent_listing_delta: ['Harness lists', 'Agent list'],
  instructions: ['Harness lists', 'Rules files'],
  hook_additional_context: ['Harness lists', 'Hook context'],
  queued_command: ['Prompts', 'Queued messages']
}
const KEEP_KEYS = 12
const LONG_RUN_CALLS = 60
// shortcut: runs without a cost line are priced at Opus 5.5's $4 per 1M fresh input; read each model's price if other models matter.
const ESTIMATE_USD_PER_WEIGHT = 4 / 1e6

function ownOf(content: unknown): Own {
  const o = emptyOwn()
  if (!Array.isArray(content)) return o
  for (const b of content) {
    if (b?.type === 'tool_use') o['Tool calls'] += JSON.stringify(b.input ?? {}).length
    else if (b?.type === 'thinking' || b?.type === 'redacted_thinking') o.Thinking += (typeof b.thinking === 'string' ? b.thinking.length : 0) || 300
    else if (b?.type === 'text' && typeof b.text === 'string') o.Replies += b.text.length
  }
  return o
}

function usageOf(ms: number, model: string, u: any): CallUsage {
  const cc = u.cache_creation
  const cw = Number(u.cache_creation_input_tokens) || 0
  const cw1 = cc ? Number(cc.ephemeral_1h_input_tokens) || 0 : 0
  const cw5 = cc ? Number(cc.ephemeral_5m_input_tokens) || 0 : cw
  return { ms, model, input: Number(u.input_tokens) || 0, cw5, cw1, cr: Number(u.cache_read_input_tokens) || 0, output: Number(u.output_tokens) || 0 }
}

type Calls = { at: Attribution; firstPrompt: string; keys: string[]; startedAt: number; endedAt: number; tokens: ClaudeTokens }

/** A ticket key as trackers write it: PROJ-123, PROJ-A1B2. Upper case only, so gc-api is not one;
 *  3 to 6 after the dash, so CA-01, PT-BR and DO-SISTEMA are not either (shortcut: drops PROJ-12). */
const KEY = /\b[A-Z][A-Z0-9]{1,9}-[A-Z0-9]{3,6}\b/g

/** Every model call in one transcript, each reply counted once by message id. */
function readCalls(text: string): Calls {
  const at = new Attributor()
  const tools = new Map<string, [string, any]>()
  const usage = new Map<string, CallUsage>()
  let lastId = ''
  let firstPrompt: string | null = null
  const keys = new Map<string, number>()
  let startedAt = 0
  let endedAt = 0
  for (const l of text.split('\n')) {
    if (!l) continue
    let d: any
    try {
      d = JSON.parse(l)
    } catch {
      continue
    }
    const ms = d.timestamp ? Date.parse(d.timestamp) : 0
    if (ms) {
      if (!startedAt) startedAt = ms
      endedAt = ms
    }
    const c = d.message?.content
    if (d.type === 'user') {
      if (!d.isMeta && (typeof c === 'string' || Array.isArray(c))) {
        const t = typeof c === 'string' ? c : c.map((x: any) => (x?.type === 'text' ? x.text : '')).join(' ')
        for (const k of t.match(KEY) ?? []) keys.set(k, (keys.get(k) ?? 0) + 1)
        // Slash commands and their echoes say nothing about what the chat is for.
        const said = t.replace(/<(command|local-command)-[\w-]+>[\s\S]*?<\/\1-[\w-]+>/g, '').replace(/<\/?pasted_content[^>]*>/g, '').trim()
        if (firstPrompt === null && said && !said.startsWith('Caveat:')) firstPrompt = said
      }
      if (typeof c === 'string') at.add('Prompts', 'Messages', c.length)
      else if (Array.isArray(c)) {
        for (const b of c) {
          if (b?.type === 'tool_result') {
            const [name, input] = tools.get(b.tool_use_id) ?? ['?', {}]
            at.add(toolCat(name), toolKey(name, input), chars(typeof b.content === 'string' ? b.content : b.content ?? []))
          } else if (b?.type === 'text' && typeof b.text === 'string') at.add('Prompts', 'Messages', b.text.length)
        }
      }
      continue
    }
    if (d.type === 'attachment') {
      const v = VISIBLE[d.attachment?.type]
      if (v) at.add(v[0], v[1], JSON.stringify(d.attachment).length)
      continue
    }
    if (d.type !== 'assistant') continue
    const m = d.message
    if (Array.isArray(m?.content)) for (const b of m.content) if (b?.type === 'tool_use') tools.set(b.id, [b.name, b.input ?? {}])
    if (!m?.usage || !m.model || m.model === '<synthetic>' || !ms) continue
    const id = m.id ?? d.uuid
    const u = usageOf(ms, m.model, m.usage)
    if (!usage.has(id)) {
      at.call(u, ownOf(m.content))
      lastId = id
    } else if (id === lastId) at.touchLast(u, ownOf(m.content))
    usage.set(id, u)
  }
  const tokens: ClaudeTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  for (const u of usage.values()) {
    tokens.input += u.input
    tokens.output += u.output
    tokens.cacheRead += u.cr
    tokens.cacheWrite += u.cw5 + u.cw1
  }
  return { at: at.finish(), firstPrompt: firstPrompt ?? '', keys: [...keys].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k]) => k), startedAt, endedAt, tokens }
}

/** Keeps the 12 largest keys of each category and folds the rest into `<cat>|other`; the shell
 *  keys the savings ideas look for are never folded. */
function cut(items: Record<string, [number, number]>): Breakdown {
  const byCat = new Map<string, [string, [number, number]][]>()
  for (const [k, v] of Object.entries(items)) {
    const cat = k.slice(0, k.indexOf('|'))
    byCat.set(cat, [...(byCat.get(cat) ?? []), [k, v]])
  }
  const out: Breakdown = {}
  for (const [cat, list] of byCat) {
    list.sort((a, b) => b[1][1] - a[1][1])
    let kept = 0
    for (const [k, v] of list) {
      if (kept < KEEP_KEYS || isIdeaKey(k)) {
        out[k] = [v[0], v[1]]
        kept++
        continue
      }
      const o = (out[cat + '|other'] ??= [0, 0])
      o[0] += v[0]
      o[1] += v[1]
    }
  }
  return out
}
export const isIdeaKey = (k: string) => /^Shell output\|(sed|cat|head|tail|gh .*)$/.test(k)

/** A run from its main transcript and its subagents' transcripts. Null when no call was priced. */
export function parseRun(main: string, subagents: { type: string; text: string }[]): RunDetail | null {
  const run = readCalls(main)
  const exact = parseClaudeTranscript(main)
  if (!run.at.calls && !exact) return null
  const subs = subagents.map((s) => ({ type: s.type || 'agent', w: readCalls(s.text).at.weight }))
  const weight = run.at.weight + subs.reduce((t, s) => t + s.w, 0)
  const costUSD = exact?.costUSD ?? weight * ESTIMATE_USD_PER_WEIGHT
  const scale = weight ? costUSD / weight : 0
  const items: Record<string, [number, number]> = {}
  for (const [k, v] of Object.entries(run.at.items)) items[k] = [v[0] * scale, v[1] * scale]
  const subagentsUSD = new Map<string, number>()
  for (const s of subs) subagentsUSD.set(s.type, (subagentsUSD.get(s.type) ?? 0) + s.w * scale)
  for (const [type, usd] of subagentsUSD) items['Subagents|' + type] = [usd, usd]
  // A cost line with no call to split it over (e.g. only a title was generated): keep it whole.
  if (!weight && costUSD > 0) items['Unexplained growth|-'] = [costUSD, costUSD]
  const f = run.at.first
  let cacheRewriteUSD = 0
  if (f && f.cw5 + f.cw1 > (f.input + f.cw5 + f.cw1 + f.cr) / 2) {
    const r = cacheReadRatio(f.model)
    cacheRewriteUSD = scale * (f.cw1 * (2 - r) + f.cw5 * (1.25 - r))
  }
  const lastReply = exact?.lastReply ?? lastText(main)
  return {
    costUSD,
    estimated: !exact,
    durationMs: exact?.durationMs ?? Math.max(0, run.endedAt - run.startedAt),
    lastReply,
    firstPrompt: run.firstPrompt.slice(0, 200),
    keys: run.keys,
    startedAt: run.startedAt,
    tokens: exact?.tokens ?? run.tokens,
    split: exact?.split ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    breakdown: cut(items),
    ideas: {
      longTailUSD: run.at.perCall.slice(LONG_RUN_CALLS).reduce((t, w) => t + w, 0) * scale,
      cacheRewriteUSD,
      startupTokens: run.at.startupTokens,
      compactions: run.at.compactions,
      calls: run.at.calls
    },
    steps: run.at.steps,
    subagents: [...subagentsUSD].map(([type, usd]) => ({ type, usd })),
    scale
  }
}

function lastText(text: string): string {
  let last = ''
  for (const l of text.split('\n')) {
    if (!l.includes('"assistant"')) continue
    try {
      const d = JSON.parse(l)
      const t = (d.message?.content ?? []).filter((c: any) => c?.type === 'text').map((c: any) => c.text).join('\n')
      if (t.trim()) last = t
    } catch {
      continue
    }
  }
  return last.slice(0, 120)
}
