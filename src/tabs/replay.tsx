// One Claude run call by call: context size, cost and what each call added.
import { atom, Callout, EmptyState, env, plugin, read, Select, set, Spinner, Stack, Table, Text } from 'orca'
import { CATS } from '../attrib'
import type { View } from '../view'
import '../protocol'

type Replay = NonNullable<Awaited<ReturnType<typeof fetchReplay>>>
const chosen = atom<string | null>(null)
const result = atom<{ id: string; replay: Replay | null } | 'loading' | null>(null)

const fetchReplay = (sessionId: string) => plugin.request('metrics.replay', { sessionId }, { timeoutMs: 60000 })

async function pick(id: string): Promise<void> {
  set(chosen, id)
  set(result, 'loading')
  try {
    set(result, { id, replay: await fetchReplay(id) })
  } catch {
    set(result, { id, replay: null })
  }
}

export function Replay({ v }: { v: View }) {
  const { t, fmt } = v
  const runs = v.rows.filter((r) => r.agent === 'claude').sort((a, b) => b.at - a.at)
  if (!runs.length) return <EmptyState icon="bot" title={t.noClaudeRuns} />
  const id = read(chosen)
  const r = read(result)
  const when = (at: number) => new Date(at).toLocaleString(env.locale, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
  return (
    <Stack gap="md">
      <Select
        label={t.pickRun}
        value={id ?? undefined}
        placeholder={t.pickRun}
        options={runs.map((x) => ({ value: x.id, label: `${when(x.at)} · ${x.title}` }))}
        onChange={(x) => void pick(x)}
      />
      {r === 'loading' && <Spinner label={t.loading} />}
      {r && r !== 'loading' && r.id === id && !r.replay && <Callout tone="warning">{t.replayGone}</Callout>}
      {r && r !== 'loading' && r.id === id && r.replay && (
        <Stack gap="sm">
          {r.replay.capped && <Text muted size="xs">{t.capped}</Text>}
          <Table
            label={t.replay}
            maxHeight="lg"
            columns={[
              { key: 'n', label: t.call, width: 'xs' },
              { key: 'time', label: t.time, width: 'sm', hideBelow: 'sm' },
              { key: 'ctx', label: t.context, align: 'end', width: 'sm' },
              { key: 'cost', label: t.cost, align: 'end', width: 'sm' },
              { key: 'added', label: t.added }
            ]}
            rows={r.replay.steps.map((s, i) => ({
              key: String(i),
              cells: {
                n: String(i + 1) + (s.seg && i > 0 ? ` ⟲ ${t.compacted}` : ''),
                time: new Date(s.t).toLocaleTimeString(env.locale),
                ctx: s.ctx.toLocaleString(env.locale),
                cost: (r.replay!.estimated ? '~' : '') + fmt(s.usd * v.rate(s.t)),
                added: s.add.slice(0, 3).map(([c, k, n]) => `${CATS[c] ?? ''} ${k} (${n.toLocaleString(env.locale)})`).join(', ')
              }
            }))}
          />
          {r.replay.subagents.length > 0 && (
            <Table
              label={t.subagents}
              columns={[
                { key: 'type', label: t.subagents },
                { key: 'cost', label: t.cost, align: 'end', width: 'sm' }
              ]}
              rows={r.replay.subagents.map((s, i) => ({ key: String(i), cells: { type: s.description ? `${s.type}: ${s.description}` : s.type, cost: fmt(s.usd * v.rate(r.replay!.steps[0]?.t ?? 0)) } }))}
            />
          )}
        </Stack>
      )}
    </Stack>
  )
}
