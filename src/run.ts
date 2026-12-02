// One Claude Code run read from its transcript: exact cost, and where that money went.
// Reading the transcript lines adapts ngoclinh93qt/orca-bot-metrics (MIT).
import { Attributor, chars, emptyOwn, toolCat, toolKey, type Attribution, type Cat, type CallUsage, type Own, type Step } from './attrib'
import { cacheReadRatio, splitModelCost } from './pricing'
import type { Breakdown, ClaudeCostSplit, ClaudeTokens, IdeaInputs } from './types'

export type ClaudeCost = { costUSD: number; durationMs: number; lastReply: string; tokens: ClaudeTokens; split: ClaudeCostSplit; byModel: Record<string, number> }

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
  const byModel: Record<string, number> = {}
  for (const s of lastByProcess.values()) {
    costUSD += Number(s.totalCostUSD) || 0
    durationMs += Number(s.totalDuration) || 0
    for (const [model, m] of Object.entries<any>(s.modelUsage ?? {})) {
      byModel[model] = (byModel[model] ?? 0) + (Number(m?.costUSD) || 0)
      const part = splitModelCost(model, m)
      for (const k of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) split[k] += part[k]
      tokens.input += Number(m?.inputTokens) || 0
      tokens.output += Number(m?.outputTokens) || 0
      tokens.cacheRead += Number(m?.cacheReadInputTokens) || 0
      tokens.cacheWrite += Number(m?.cacheCreationInputTokens) || 0
    }
  }
  return { costUSD, durationMs, lastReply: lastReply.slice(0, 120), tokens, split, byModel }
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
  /** One per subagent the run started, with what it was asked to do. */
  subagents: { type: string; description: string; usd: number; toolUseId?: string }[]
  /** What the run itself cost, without its subagents. */
  mainUSD: number
  /** USD per weight unit of each model the run used, from its exact cost when known. */
  perWeight: Record<string, number>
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

type Calls = { at: Attribution; firstPrompt: string; keys: string[]; startedAt: number; endedAt: number; tokens: ClaudeTokens; byModel: Record<string, number> }

/** A ticket key as trackers write it: PROJ-123, PROJ-A1B2. Upper case only, so gc-api is not one;
 *  3 to 6 after the dash, so CA-01, PT-BR and DO-SISTEMA are not either (shortcut: drops PROJ-12). */
const KEY = /\b[A-Z][A-Z0-9]{1,9}-[A-Z0-9]{3,6}\b/g

/** What the person asked, without what was put before it: slash-command echoes, pasted-content
 *  wrappers and Orca's `[Orca: ...] <<< ... >>>` context blocks. */
export const cleanPrompt = (t: string) =>
  t
    .replace(/<(command|local-command)-[\w-]+>[\s\S]*?<\/\1-[\w-]+>/g, '')
    .replace(/<\/?pasted_content[^>]*>/g, '')
    .replace(/\[Orca:[^\]]*\]\s*(?:<<<[\s\S]*?>>>)?/g, '')
    .trim()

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
        const said = cleanPrompt(t)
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
  // Weight per model, as the attribution counts it: fresh input units of that model's own price.
  const byModel: Record<string, number> = {}
  for (const u of usage.values()) {
    byModel[u.model] = (byModel[u.model] ?? 0) + u.input + 1.25 * u.cw5 + 2 * u.cw1 + cacheReadRatio(u.model) * u.cr + 5 * u.output
    tokens.input += u.input
    tokens.output += u.output
    tokens.cacheRead += u.cr
    tokens.cacheWrite += u.cw5 + u.cw1
  }
  return { at: at.finish(), firstPrompt: firstPrompt ?? '', keys: [...keys].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k]) => k), startedAt, endedAt, tokens, byModel }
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
export type SubagentText = { type: string; description?: string; toolUseId?: string; text: string }

export function parseRun(main: string, subagents: SubagentText[]): RunDetail | null {
  const run = readCalls(main)
  const exact = parseClaudeTranscript(main)
  if (!run.at.calls && !exact) return null
  const subs = subagents.map((s) => ({ type: s.type || 'agent', description: s.description ?? '', toolUseId: s.toolUseId, calls: readCalls(s.text) }))
  const weight = run.at.weight + subs.reduce((t, s) => t + s.calls.at.weight, 0)
  const costUSD = exact?.costUSD ?? weight * ESTIMATE_USD_PER_WEIGHT
  const flat = weight ? costUSD / weight : 0
  // A weight unit is one fresh input token of its own model, and models differ in price: each model's
  // weight pays that model's exact cost; a model the cost line lacks pays the run's average.
  const modelW: Record<string, number> = {}
  for (const c of [run, ...subs.map((s) => s.calls)]) for (const [m, w] of Object.entries(c.byModel)) modelW[m] = (modelW[m] ?? 0) + w
  const perW = (m: string) => (exact?.byModel[m] && modelW[m] ? exact.byModel[m] / modelW[m] : flat)
  const agents = subs.map((s) => ({ type: s.type, description: s.description, ...(s.toolUseId ? { toolUseId: s.toolUseId } : {}), usd: Object.entries(s.calls.byModel).reduce((t, [m, w]) => t + w * perW(m), 0) }))
  // The run itself pays the rest, so its parts and its subagents still add up to the exact cost.
  const mainUSD = Math.max(0, costUSD - agents.reduce((t, a) => t + a.usd, 0))
  const scale = run.at.weight ? mainUSD / run.at.weight : 0
  const items: Record<string, [number, number]> = {}
  for (const [k, v] of Object.entries(run.at.items)) items[k] = [v[0] * scale, v[1] * scale]
  const byType = new Map<string, number>()
  for (const a of agents) byType.set(a.type, (byType.get(a.type) ?? 0) + a.usd)
  for (const [type, usd] of byType) items['Subagents|' + type] = [usd, usd]
  // A cost line with no call to split it over (e.g. only a title was generated): keep it whole.
  if (!run.at.weight && mainUSD > 0) items['Unexplained growth|-'] = [mainUSD, mainUSD]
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
    subagents: agents,
    mainUSD,
    perWeight: Object.fromEntries(Object.keys(modelW).map((m) => [m, perW(m)])),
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

export type PromptCost = { at: number; text: string; usd: number; agentsUSD: number; calls: number }

/** What the person typed, or null for lines that are not a prompt (tool results, hook context,
 *  compaction summaries, interruptions). A slash command reads as `/name args`. */
function promptText(d: any): string | null {
  if (d.type !== 'user' || d.isMeta || d.isCompactSummary) return null
  const c = d.message?.content
  const t = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x: any) => (x?.type === 'text' ? x.text : '')).join(' ') : ''
  const cmd = /<command-name>([^<]*)<\/command-name>/.exec(t)
  if (cmd) return `${cmd[1].trim()} ${/<command-args>([\s\S]*?)<\/command-args>/.exec(t)?.[1]?.trim() ?? ''}`.trim()
  const said = cleanPrompt(t)
  return !said || said.startsWith('Caveat:') || said.startsWith('[Request interrupted') ? null : said
}

/** A chat split by prompt: every model call and every agent it started counts for the prompt it
 *  answered, so a prompt costs what it took to answer it, a context grown by earlier ones included.
 *  The parts are scaled to the chat's exact cost. Null when the run has no priced call. */
export function promptCosts(main: string, subagents: SubagentText[]): { prompts: PromptCost[]; costUSD: number; estimated: boolean } | null {
  const run = parseRun(main, subagents)
  if (!run) return null
  const prompts: PromptCost[] = []
  const turnOfCall = new Map<string, number>()
  const usage = new Map<string, CallUsage>()
  const turnOfTool = new Map<string, number>()
  for (const l of main.split('\n')) {
    if (!l) continue
    let d: any
    try {
      d = JSON.parse(l)
    } catch {
      continue
    }
    const text = promptText(d)
    if (text !== null) {
      prompts.push({ at: d.timestamp ? Date.parse(d.timestamp) : 0, text: text.slice(0, 200), usd: 0, agentsUSD: 0, calls: 0 })
      continue
    }
    const m = d.type === 'assistant' ? d.message : null
    if (!m) continue
    // Calls before the first prompt (start-up) count for the first one.
    const turn = Math.max(0, prompts.length - 1)
    if (Array.isArray(m.content)) for (const b of m.content) if (b?.type === 'tool_use') turnOfTool.set(b.id, turn)
    if (!m.usage || !m.model || m.model === '<synthetic>') continue
    const id = m.id ?? d.uuid
    if (!turnOfCall.has(id)) turnOfCall.set(id, turn)
    usage.set(id, usageOf(0, m.model, m.usage))
  }
  if (!prompts.length) prompts.push({ at: run.startedAt, text: run.firstPrompt || '-', usd: 0, agentsUSD: 0, calls: 0 })
  const flat = run.scale
  for (const [id, u] of usage) {
    const p = prompts[turnOfCall.get(id)!]
    p.usd += (u.input + 1.25 * u.cw5 + 2 * u.cw1 + cacheReadRatio(u.model) * u.cr + 5 * u.output) * (run.perWeight[u.model] ?? flat)
    p.calls++
  }
  for (const a of run.subagents) {
    const p = prompts[(a.toolUseId && turnOfTool.get(a.toolUseId)) ?? prompts.length - 1] ?? prompts[prompts.length - 1]
    p.usd += a.usd
    p.agentsUSD += a.usd
  }
  // Costs no call explains (titles, summaries Claude Code made in the background) spread pro rata.
  const sum = prompts.reduce((t, p) => t + p.usd, 0)
  const k = sum > 0 ? run.costUSD / sum : 0
  for (const p of prompts) {
    p.usd *= k
    p.agentsUSD *= k
  }
  return { prompts, costUSD: run.costUSD, estimated: run.estimated }
}
