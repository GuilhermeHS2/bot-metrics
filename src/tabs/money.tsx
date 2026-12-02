// Where the money went: each Claude run's exact cost split over what its context held.
import { Collapsible, EmptyState, Stack, Table, Text } from 'orca'
import { moneyBreakdown } from '../ideas'
import { Bars } from '../charts'
import type { View } from '../view'

const KEYS_SHOWN = 10
// Rows that would read 0.00 in any currency are noise.
const SHOWN_FROM = 0.005

export function Money({ v }: { v: View }) {
  const { t, fmt } = v
  const all = moneyBreakdown(v.breakdowns, v.ids, v.kind, v.period, v.rate)
  const m = { ...all, cats: all.cats.filter((c) => c.total >= SHOWN_FROM) }
  if (!m.cats.length) return <EmptyState icon="bar-chart-3" title={t.noBreakdown} />
  const pct = (n: number) => `${Math.round((n / m.total) * 100)}%`
  return (
    <Stack gap="md">
      <Bars items={m.cats.slice(0, 8).map((c) => ({ key: c.cat, label: c.cat, value: `${fmt(c.total)} · ${pct(c.total)}`, amount: c.total }))} />
      <Table
        label={t.money}
        columns={[
          { key: 'cat', label: t.category },
          { key: 'amount', label: t.amount, align: 'end', width: 'sm' },
          { key: 'share', label: t.share, align: 'end', width: 'xs' },
          { key: 'again', label: t.paidAgain, align: 'end', width: 'sm', hideBelow: 'sm' }
        ]}
        rows={m.cats.map((c) => ({ key: c.cat, cells: { cat: c.cat, amount: fmt(c.total), share: pct(c.total), again: fmt(c.again) } }))}
      />
      <Text muted size="xs">
        {t.moneyHint}
      </Text>
      {m.cats
        .filter((c) => c.keys.length > 1)
        .map((c) => (
          <Collapsible title={t.topKeys(c.cat)} description={fmt(c.total)}>
            <Table
              label={t.topKeys(c.cat)}
              columns={[
                { key: 'item', label: t.item },
                { key: 'amount', label: t.amount, align: 'end', width: 'sm' },
                { key: 'share', label: t.share, align: 'end', width: 'xs' }
              ]}
              rows={c.keys.slice(0, KEYS_SHOWN).map(([k, n]) => ({ key: k, cells: { item: k, amount: fmt(n), share: pct(n) } }))}
            />
          </Collapsible>
        ))}
    </Stack>
  )
}
