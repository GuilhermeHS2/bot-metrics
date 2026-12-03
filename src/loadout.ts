// What a Claude Code session loads at start (skills, agents, MCP servers, hook text) and what it
// used, read from the listing records Claude Code writes to its transcript. Pure, no Orca API.
// Idea after brodesigns/orca-skill-usage (MIT): sizes come from the transcript instead of the disk.

export type Kind = 'skill' | 'agent' | 'mcp' | 'hook' | 'plugin'
export type Loaded = { kind: Kind; id: string; chars: number }
/** Items in the order they were listed; `chars` is what each puts in the context. */
export type Loadout = { items: Loaded[] }
/** `kind:id` -> [calls made by the model, typed by the person]. */
export type Used = Record<string, [number, number]>
/** `kind:id` -> what the calls did -> count: MCP tool names, agent task descriptions, skill arguments. */
export type Detail = Record<string, Record<string, number>>

/** Rough estimate: 4 characters per token. */
export const tokensOf = (chars: number) => Math.ceil(chars / 4)
/** Server name as Claude Code writes it in tool names: `claude.ai Docs` -> `claude_ai_Docs`. */
export const mcpKey = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120)
/** The plugin an item comes from: `ecc:code-reviewer` -> ecc, MCP `plugin_ecc_browser` -> ecc, claude.ai connectors -> claude.ai. */
export function groupOf(kind: Kind, id: string): string {
  if (kind === 'mcp') return id.startsWith('plugin_') ? id.split('_')[1] ?? '' : id.startsWith('claude_ai_') ? 'claude.ai' : ''
  if (kind === 'plugin') return id
  const i = id.indexOf(':')
  return i > 0 ? id.slice(0, i) : ''
}

const SKILL_LINE = /^- (\S+?)(?:: |:?$)/

/** What the session loaded and what it used. Null when the transcript has no listing (older Claude Code). */
export function parseLoadout(main: string, subagents: string[] = []): { load: Loadout; used: Used; detail: Detail } | null {
  const items = new Map<string, Loaded>()
  const put = (kind: Kind, id: string, chars: number) => {
    if (!id || chars <= 0) return
    const k = kind + ':' + id
    const it = items.get(k)
    if (it) it.chars += chars
    else items.set(k, { kind, id: id.slice(0, 120), chars })
  }
  let listed = false
  for (const l of main.split('\n')) {
    if (!l.includes('"attachment"')) continue
    let a: any
    try {
      a = JSON.parse(l).attachment
    } catch {
      continue
    }
    const t = a?.type
    if (t === 'skill_listing' && typeof a.content === 'string') {
      listed = true
      for (const line of a.content.split('\n')) {
        const m = SKILL_LINE.exec(line)
        if (m) put('skill', m[1], line.length + 1)
      }
    } else if (t === 'agent_listing_delta' && Array.isArray(a.addedTypes)) {
      listed = true
      a.addedTypes.forEach((id: unknown, i: number) => typeof id === 'string' && put('agent', id, String(a.addedLines?.[i] ?? id).length + 1))
    } else if (t === 'mcp_instructions_delta' && Array.isArray(a.addedNames)) {
      listed = true
      a.addedNames.forEach((n: unknown, i: number) => typeof n === 'string' && put('mcp', mcpKey(n), String(a.addedBlocks?.[i] ?? '').length))
    } else if (t === 'deferred_tools_delta' && Array.isArray(a.addedNames)) {
      listed = true
      // Built-in deferred tools are part of Claude Code itself; MCP tools count for their server.
      for (const n of a.addedNames) if (typeof n === 'string' && n.startsWith('mcp__')) put('mcp', n.split('__')[1] ?? '', n.length + 1)
    } else if (t === 'hook_additional_context' && Array.isArray(a.content)) {
      put('hook', 'SessionStart', a.content.reduce((s: number, c: unknown) => s + (typeof c === 'string' ? c.length : 0), 0))
    }
  }
  if (!listed) return null
  return { load: { items: [...items.values()] }, ...usedIn([main, ...subagents]) }
}

const COMMAND = /<command-name>\/?([^<\s]{1,120})<\/command-name>/

/** Skill, agent and MCP calls the model made, plus slash commands the person typed. A resumed
 *  session copies old lines: each call counts once by its id. */
export function usedIn(texts: string[]): { used: Used; detail: Detail } {
  const used: Used = {}
  const detail: Detail = {}
  const seen = new Set<string>()
  const bump = (k: string, i: 0 | 1, what = '') => {
    ;(used[k] ??= [0, 0])[i] += 1
    const w = what.replace(/\s+/g, ' ').trim().slice(0, 80)
    const d = (detail[k] ??= {})
    if (w && (w in d || Object.keys(d).length < 30)) d[w] = (d[w] ?? 0) + 1
  }
  for (const text of texts) {
    for (const l of text.split('\n')) {
      if (!l) continue
      if (l.includes('"type":"user"') && l.includes('command-name')) {
        let d: any
        try {
          d = JSON.parse(l)
        } catch {
          continue
        }
        if (d.type !== 'user' || d.isMeta || seen.has(d.uuid)) continue
        seen.add(d.uuid)
        const c = d.message?.content
        const s = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x: any) => x?.text ?? '').join(' ') : ''
        const m = COMMAND.exec(s)
        if (m) bump('skill:' + m[1], 1, /<command-args>([\s\S]*?)<\/command-args>/.exec(s)?.[1] ?? '')
        continue
      }
      if (!l.includes('"tool_use"')) continue
      let d: any
      try {
        d = JSON.parse(l)
      } catch {
        continue
      }
      const content = d.type === 'assistant' ? d.message?.content : null
      if (!Array.isArray(content)) continue
      for (const b of content) {
        if (b?.type !== 'tool_use' || seen.has(b.id)) continue
        seen.add(b.id)
        const name = String(b.name ?? '')
        if (name === 'Skill') {
          const id = String(b.input?.skill ?? '').replace(/^\//, '').trim()
          if (id) bump('skill:' + id.slice(0, 120), 0, String(b.input?.args ?? ''))
        } else if (name === 'Agent' || name === 'Task') bump('agent:' + String(b.input?.subagent_type || 'general-purpose').slice(0, 120), 0, String(b.input?.description ?? ''))
        else if (name.startsWith('mcp__')) bump('mcp:' + (name.split('__')[1] ?? ''), 0, name.split('__').slice(2).join('__'))
      }
    }
  }
  return { used, detail }
}

/** What is on disk: `kind:id` keys, and plugins by name with whether they are enabled. */
export type Inventory = { keys: Set<string>; plugins: Map<string, boolean> }

/** One session in the period: what it loaded and used, its exact start-up size and what that cost,
 *  and what each entry's calls brought into the context cost (`kind:id` -> money). */
export type SessionLoad = { load: Loadout; used: Used; startupTokens: number; startupCost: number; useCost?: Record<string, number> }

/** What each entry's calls cost, from a run's breakdown (`MCP tools|server`, `Subagents|type`, `Skills|name`), times `rate`. */
export function useCostOf(breakdown: Record<string, [number, number]> | null | undefined, rate = 1): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(breakdown ?? {})) {
    const i = k.indexOf('|')
    const kind = ({ 'MCP tools': 'mcp', Subagents: 'agent', Skills: 'skill' } as Record<string, string>)[k.slice(0, i)]
    if (kind && k.slice(i + 1) !== 'other') out[kind + ':' + k.slice(i + 1)] = (out[kind + ':' + k.slice(i + 1)] ?? 0) + v[1] * rate
  }
  return out
}

export type ContextRow = {
  kind: Kind
  id: string
  group: string
  /** Estimated tokens per session it was loaded in; null when never loaded in the period. */
  tokens: number | null
  /** Sessions it was loaded in, and sessions that called it. */
  loaded: number
  usedIn: number
  auto: number
  direct: number
  /** Share of the sessions' start-up cost, by its size (estimate). */
  cost: number
  /** What its calls brought into the context cost (estimate from the run's split). */
  useCost: number
  /** True: found on disk (its plugin, for plugin items). Null: not found there (built-in, connector, managed or removed). */
  installed: true | null
  /** Plugins only. */
  enabled?: boolean
}

export type ContextSummary = {
  sessions: number
  /** Mean exact start-up context per session, and the sum of what it cost. */
  startupTokens: number
  startupCost: number
  /** Mean estimated tokens per session per kind. */
  parts: Record<'skill' | 'agent' | 'mcp' | 'hook', number>
  /** Mean tokens per session of items loaded but never called in the period. */
  unusedTokens: number
  unusedCost: number
  rows: ContextRow[]
}

const MAX_ROWS = 1500

export function summarizeLoads(list: SessionLoad[], inv: Inventory | null): ContextSummary {
  const rows = new Map<string, ContextRow & { sum: number }>()
  const parts = { skill: 0, agent: 0, mcp: 0, hook: 0 }
  let startupTokens = 0
  let startupCost = 0
  const installed = (kind: Kind, id: string, group: string): true | null => {
    if (!inv || kind === 'hook') return null
    // Not found is no proof it is gone: Claude.ai, Orca and managed settings add skills of their own.
    return (group ? inv.plugins.has(group) : inv.keys.has(kind + ':' + id)) || null
  }
  const row = (kind: Kind, id: string) => {
    const k = kind + ':' + id
    let r = rows.get(k)
    if (!r) {
      const group = groupOf(kind, id)
      rows.set(k, (r = { kind, id, group, tokens: null, loaded: 0, usedIn: 0, auto: 0, direct: 0, cost: 0, useCost: 0, installed: installed(kind, id, group), sum: 0 }))
    }
    return r
  }
  for (const s of list) {
    startupTokens += s.startupTokens
    startupCost += s.startupCost
    const perToken = s.startupTokens ? s.startupCost / s.startupTokens : 0
    for (const it of s.load.items) {
      const t = tokensOf(it.chars)
      const r = row(it.kind, it.id)
      r.loaded++
      r.sum += t
      r.cost += t * perToken
      if (it.kind !== 'plugin') parts[it.kind] += t
    }
    for (const [k, [a, d]] of Object.entries(s.used)) {
      const i = k.indexOf(':')
      const kind = k.slice(0, i) as Kind
      // Typed commands that are no skill (/model, /clear) only count when the session listed them.
      if (d && !a && !rows.has(k) && !s.load.items.some((x) => x.kind === kind && x.id === k.slice(i + 1))) continue
      const r = row(kind, k.slice(i + 1))
      r.auto += a
      r.direct += d
      r.usedIn++
    }
    for (const [k, v] of Object.entries(s.useCost ?? {})) {
      const r = rows.get(k)
      if (r) r.useCost += v
    }
  }
  if (inv) {
    for (const k of inv.keys) {
      const i = k.indexOf(':')
      row(k.slice(0, i) as Kind, k.slice(i + 1))
    }
    for (const [name, on] of inv.plugins) Object.assign(row('plugin', name), { enabled: on, installed: true })
  }
  const n = list.length || 1
  let unusedTokens = 0
  let unusedCost = 0
  for (const r of rows.values()) {
    if (r.loaded) r.tokens = Math.round(r.sum / r.loaded)
    if (r.loaded && !r.usedIn && r.kind !== 'hook') {
      unusedTokens += r.sum
      unusedCost += r.cost
    }
  }
  const out = [...rows.values()]
    .sort((a, b) => b.cost + b.useCost - a.cost - a.useCost || b.loaded - a.loaded || b.usedIn - a.usedIn || a.id.localeCompare(b.id))
    .slice(0, MAX_ROWS)
    .map(({ sum: _s, ...r }) => r)
  return {
    sessions: list.length,
    startupTokens: Math.round(startupTokens / n),
    startupCost,
    parts: { skill: Math.round(parts.skill / n), agent: Math.round(parts.agent / n), mcp: Math.round(parts.mcp / n), hook: Math.round(parts.hook / n) },
    unusedTokens: Math.round(unusedTokens / n),
    unusedCost,
    rows: out
  }
}
