// Savings ideas ranked by money, and "Did it work?": cost per run before and after each noted change.
import { atom, Button, Collapsible, Heading, Input, read, Row, set, Stack, Table, Text, update } from 'orca'
import { rowsFor, withDefaults } from '../aggregate'
import { config } from '../state'
import { didItWork, ideas } from '../ideas'
import type { View } from '../view'

const draft = atom('')

export function Optimize({ v }: { v: View }) {
  const { t, fmt, c } = v
  const list = ideas(v.breakdowns, v.rows, v.ids, v.kind, v.period, v.rate)
  const all = rowsFor(v.d.sessions, c, v.ids, v.rate)
  const notes = c.notes.filter((n) => !n.workspaceId || v.ids.includes(n.workspaceId))
  const text = read(draft)
  const addNote = () => {
    if (!text.trim()) return
    update(config, (x) => {
      const cur = withDefaults(x)
      return { ...cur, notes: [...cur.notes, { at: Date.now(), text: text.trim().slice(0, 200), workspaceId: v.scope === 'all' || v.scope === 'everything' ? null : v.scope }] }
    })
    set(draft, '')
  }
  const show = (n: number | null) => (n === null ? '-' : fmt(n))

  return (
    <Stack gap="md">
      <Table
        label={t.optimize}
        columns={[
          { key: 'idea', label: t.idea },
          { key: 'effort', label: t.effort, width: 'sm', hideBelow: 'md' },
          { key: 'now', label: t.costsNow, align: 'end', width: 'sm', hideBelow: 'sm' },
          { key: 'save', label: t.couldSave, align: 'end', width: 'sm' },
          { key: 'bots', label: t.bots, hideBelow: 'md' }
        ]}
        rows={list.map((i) => ({
          key: i.id,
          cells: { idea: t.ideaTitle(i.id, i.key), effort: t.efforts[i.effort], now: fmt(i.now), save: '~' + fmt(i.save), bots: i.workspaces.map(v.name).join(', ') }
        }))}
        emptyText={t.noIdeas}
      />
      <Text muted size="xs">
        {t.ideasHint}
      </Text>
      {list.map((i) => (
        <Collapsible title={t.ideaTitle(i.id, i.key)} description={'~' + fmt(i.save)}>
          <Text>{t.ideaSteps(i.id)}</Text>
        </Collapsible>
      ))}

      <Heading level={3}>{t.didItWork}</Heading>
      <Text muted size="xs">
        {t.notesHint}
      </Text>
      <Row gap="sm" align="end">
        <Input label={t.note} placeholder={t.notePlaceholder} value={text} onChange={(x) => set(draft, x)} onSubmit={addNote} />
        <Button size="sm" disabled={!text.trim()} onPress={addNote}>
          {t.addNote}
        </Button>
      </Row>
      <Table
        label={t.didItWork}
        columns={[
          { key: 'when', label: t.when, width: 'sm' },
          { key: 'note', label: t.note },
          { key: 'before', label: t.before, align: 'end', width: 'sm' },
          { key: 'after', label: t.after, align: 'end', width: 'sm' },
          { key: 'runs', label: t.runs, align: 'end', width: 'xs', hideBelow: 'sm' }
        ]}
        rows={notes.map((n) => {
          const r = didItWork(n, all)
          return {
            key: String(n.at),
            cells: { when: new Date(n.at).toLocaleDateString(), note: n.text, before: show(r.before), after: show(r.after), runs: `${r.runsBefore} / ${r.runsAfter}` }
          }
        })}
        emptyText={t.noNotes}
      />
      {notes.map((n) => (
        <Row gap="sm" align="center">
          <Text size="xs" muted truncate>
            {n.text}
          </Text>
          <Button size="sm" variant="ghost" onPress={() => update(config, (x) => ({ ...withDefaults(x), notes: withDefaults(x).notes.filter((y) => y.at !== n.at) }))}>
            {t.remove}
          </Button>
        </Row>
      ))}
    </Stack>
  )
}
