// Where each run's money went. Adapted from ngoclinh93qt/orca-bot-metrics (MIT).
//
// Every model call re-reads its whole context. The context's growth since the previous call is
// shared out over what was added in between (the previous call's own output first, then the new
// blocks by size); a block then stays until a compaction (the context shrinks by more than
// COMPACT_DROP) replaces everything with a summary.
//
// Unlike the original, which counts tokens, this prices each call: what the call added pays the
// cache write (and fresh input), what it carried over pays the cheap cache read, and output pays
// the output rate. Weights are in "fresh input token" units; the caller scales them to the run's
// exact cost, so the parts always add up to it.
import { cacheReadRatio } from './pricing'

export const CATS = [
  'Startup context',
  'Shell output',
  'Harness lists',
  'Own earlier output',
  'Prompts',
  'File reads',
  'Compacted summary',
  'Output',
  'Search',
  'Edits',
  'Subagents',
  'Skills',
  'Web',
  'Tool loading',
  'MCP tools',
  'Other tools',
  'Unexplained growth'
] as const
export type Cat = (typeof CATS)[number]
const CAT_INDEX = new Map<string, number>(CATS.map((c, i) => [c, i]))

const COMPACT_DROP = 2000
export const MAX_STEPS = 1500

/** A tool's category from its name (Claude Code tool names). */
export function toolCat(name: string): Cat {
  switch (name) {
    case 'Bash':
      return 'Shell output'
    case 'Read':
      return 'File reads'
    case 'Grep':
    case 'Glob':
      return 'Search'
    case 'Edit':
    case 'Write':
    case 'NotebookEdit':
      return 'Edits'
    case 'Agent':
    case 'Task':
      return 'Subagents'
    case 'Skill':
      return 'Skills'
    case 'WebFetch':
    case 'WebSearch':
      return 'Web'
    case 'ToolSearch':
      return 'Tool loading'
  }
  return name.startsWith('mcp__') ? 'MCP tools' : 'Other tools'
}

/** The short key of a tool call inside its category. */
export function toolKey(name: string, input: any): string {
  if (name === 'Bash') return commandWord(String(input?.command ?? ''))
  if (name === 'Read') return baseName(String(input?.file_path ?? '')) || 'Read'
  if (name.startsWith('mcp__')) return name.split('__')[1] || name
  // Per skill and per agent type, so the Context tab can price what each one's calls brought in.
  if (name === 'Skill') return String(input?.skill || 'Skill').replace(/^\//, '').slice(0, 60)
  if (name === 'Agent' || name === 'Task') return String(input?.subagent_type || 'general-purpose').slice(0, 60)
  return name.slice(0, 40)
}

/** The command of a shell line: `cd x && sed -n …` → `sed`, `gh pr diff 7` → `gh pr`; anything odd → `script`. */
export function commandWord(cmd: string): string {
  let s = cmd.trim()
  for (let guard = 0; guard < 5; guard++) {
    s = s.replace(/^(\w+=\S*\s+)+/, '')
    if (!/^cd(\s|$)/.test(s)) break
    const m = /&&|;|\n/.exec(s)
    if (!m) return 'cd'
    s = s.slice(m.index + m[0].length).trim()
  }
  const words = s.split(/[\s;&|<>()]+/)
  const w = (words[0] ?? '').split('/').pop() ?? ''
  if (!/^[a-z][\w.-]*$/.test(w)) return 'script'
  if (SUBCOMMANDS.has(w)) {
    let i = 1
    while (words[i] && words[i].startsWith('-')) i += words[i] === '-C' || words[i] === '-R' ? 2 : 1
    const sub = words[i] ?? ''
    if (/^[a-z][\w-]*$/.test(sub)) return (w + ' ' + sub).slice(0, 24)
  }
  return w.slice(0, 24)
}
const SUBCOMMANDS = new Set(['gh', 'git', 'npm', 'npx', 'cargo', 'orca', 'docker', 'bun', 'pnpm', 'yarn', 'wrangler'])

export function baseName(p: string): string {
  return (p.split('/').pop() ?? '').slice(0, 60)
}

/** Characters of a message content (string or blocks); an image counts as 6000. */
export function chars(c: unknown): number {
  if (typeof c === 'string') return c.length
  if (!Array.isArray(c)) return 0
  let n = 0
  for (const x of c) {
    if (!x || typeof x !== 'object') continue
    const b = x as any
    if (typeof b.text === 'string') n += b.text.length
    if (typeof b.content === 'string') n += b.content.length
    if (b.type === 'image') n += 6000
  }
  return n
}

export type Own = { 'Tool calls': number; Thinking: number; Replies: number }
export const emptyOwn = (): Own => ({ 'Tool calls': 0, Thinking: 0, Replies: 0 })
const OWN_KEYS = ['Tool calls', 'Thinking', 'Replies'] as const

export type CallUsage = { ms: number; model: string; input: number; cw5: number; cw1: number; cr: number; output: number }
/** One model call: context size, output, its weight and the blocks it added ([category index, key, tokens]). */
export type Step = { t: number; ctx: number; out: number; w: number; seg?: 1; add: [number, string, number][] }
export type Attribution = {
  /** `cat|key` → [weight paid by the call that added it, total weight]. */
  items: Record<string, [number, number]>
  steps: Step[]
  startupTokens: number
  compactions: number
  calls: number
  weight: number
  perCall: number[]
  first: CallUsage | null
}

type Item = { cat: Cat; key: string; size: number }
type Call = { u: CallUsage; own: Own; add: Item[] }

const ctxOf = (u: CallUsage) => u.input + u.cw5 + u.cw1 + u.cr

export class Attributor {
  private pending: Item[] = []
  private calls: Call[] = []

  /** Something entered the context after the last call (a tool output, a prompt, a list). */
  add(cat: Cat, key: string, size: number): void {
    if (size > 0) this.pending.push({ cat, key, size })
  }
  call(u: CallUsage, own: Own): void {
    this.calls.push({ u, own, add: this.pending })
    this.pending = []
  }
  /** The last call's reply arrived in several lines: keep the final usage and add the new output. */
  touchLast(u: CallUsage, own: Partial<Own>): void {
    const c = this.calls[this.calls.length - 1]
    if (!c) return
    c.u = { ...u, output: Math.max(c.u.output, u.output) }
    for (const k of OWN_KEYS) c.own[k] += own[k] ?? 0
  }
  get size(): number {
    return this.calls.length
  }

  finish(): Attribution {
    const items: Record<string, [number, number]> = {}
    const put = (k: string, first: number, total: number) => {
      const v = (items[k] ??= [0, 0])
      v[0] += first
      v[1] += total
    }
    const steps: Step[] = []
    const perCall: number[] = []
    let comp = new Map<string, number>()
    let compactions = 0
    let weight = 0
    const calls = this.calls
    for (let i = 0; i < calls.length; i++) {
      const { u, own: o, add } = calls[i]
      const ctx = ctxOf(u)
      const added = new Map<string, number>()
      let seg = false
      if (i === 0 || ctx < ctxOf(calls[i - 1].u) - COMPACT_DROP) {
        seg = true
        if (i > 0) compactions++
        comp = new Map()
        added.set(i === 0 ? 'Startup context|context' : 'Compacted summary|summary', ctx)
      } else {
        const p = calls[i - 1]
        const delta = Math.max(ctx - ctxOf(p.u), 0)
        const ownTok = Math.min(p.u.output, delta)
        const ps = p.own['Tool calls'] + p.own.Thinking + p.own.Replies
        if (ownTok > 0) {
          if (ps) for (const k of OWN_KEYS) p.own[k] && bump(added, 'Own earlier output|' + k, (ownTok * p.own[k]) / ps)
          else bump(added, 'Own earlier output|Replies', ownTok)
        }
        const room = delta - ownTok
        const tot = add.reduce((a, x) => a + x.size, 0)
        if (room > 0) {
          if (tot) for (const x of add) bump(added, x.cat + '|' + x.key, (room * x.size) / tot)
          else bump(added, 'Unexplained growth|-', room)
        }
      }
      // The cache read covers what was already there; the write and fresh input cover what is new.
      const writeW = u.input + 1.25 * u.cw5 + 2 * u.cw1
      const readW = cacheReadRatio(u.model) * u.cr
      const carried = comp.size ? comp : added
      spread(carried, readW, (k, w) => put(k, 0, w))
      spread(added.size ? added : comp, writeW, (k, w) => put(k, w, w))
      for (const [k, v] of added) bump(comp, k, v)
      const os = o['Tool calls'] + o.Thinking + o.Replies
      const outW = 5 * u.output
      if (outW > 0) {
        if (os) for (const k of OWN_KEYS) o[k] && put('Output|' + k, (outW * o[k]) / os, (outW * o[k]) / os)
        else put('Output|Replies', outW, outW)
      }
      const w = writeW + readW + outW
      weight += w
      perCall.push(w)
      if (steps.length < MAX_STEPS) {
        const a: [number, string, number][] = []
        for (const [k, v] of added) {
          const at = k.indexOf('|')
          if (Math.round(v) > 0) a.push([CAT_INDEX.get(k.slice(0, at)) ?? 15, k.slice(at + 1), Math.round(v)])
        }
        a.sort((x, y) => y[2] - x[2])
        const s: Step = { t: u.ms, ctx, out: u.output, w, add: a.slice(0, 8) }
        if (seg) s.seg = 1
        steps.push(s)
      }
    }
    return { items, steps, startupTokens: calls[0] ? ctxOf(calls[0].u) : 0, compactions, calls: calls.length, weight, perCall, first: calls[0]?.u ?? null }
  }
}

/** Shares `w` over the keys of `m` by their sizes. */
function spread(m: Map<string, number>, w: number, to: (k: string, w: number) => void): void {
  if (!w) return
  let sum = 0
  for (const v of m.values()) sum += v
  if (sum > 0) for (const [k, v] of m) to(k, (w * v) / sum)
  else to('Unexplained growth|-', w)
}

function bump(m: Map<string, number>, k: string, v: number): void {
  m.set(k, (m.get(k) ?? 0) + v)
}
