// Bot Spend Tracker: cost, time and results of the Orca bots and agents you pick, per week or
// month; where the money went, what to change, and amounts in the currency you choose.
import {
  Button,
  Callout,
  Checkbox,
  Collapsible,
  EmptyState,
  env,
  Grid,
  Heading,
  Input,
  KeyValue,
  plugin,
  read,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Tab,
  Table,
  Tabs,
  Text,
  update,
  type PanelContext
} from 'orca'
import {
  DEFAULT_EMPTY_PATTERN,
  NO_WORKSPACE,
  duration,
  money,
  periodKey,
  periods,
  rowsFor,
  summarize,
  trackedIds,
  withDefaults,
  type Config,
  type PeriodKind,
  type Rate
} from './aggregate'
import { Bars, Stat } from './charts'
import { CURRENCIES, rateAt } from './currency'
import { strings, type Strings } from './i18n'
import { breakdowns, config, data, failure, filters, legacyConfig, legacyKind, legacyScope, loading, rates, withFilters } from './state'
import { Money } from './tabs/money'
import { Optimize } from './tabs/optimize'
import { Replay } from './tabs/replay'
import { previousCost } from './trends'
import type { MetricsData } from './types'
import type { View } from './view'
import './protocol'

async function load(): Promise<void> {
  set(loading, true)
  let loaded: MetricsData | null = null
  try {
    loaded = await plugin.request('metrics.load', undefined, { timeoutMs: 120000 })
    set(data, loaded)
    set(breakdowns, null)
    set(failure, null)
  } catch (e) {
    set(failure, (e as Error).message)
  } finally {
    set(loading, false)
  }
  // set() is batched: read(data) right after it can still be null, so pass what was loaded.
  await loadRates(loaded ?? read(data))
}

/** Daily rates for the chosen currency, from the oldest run to now; nothing to do for USD. */
async function loadRates(d: MetricsData | null = read(data)): Promise<void> {
  const c = withDefaults(read(config))
  if (c.currency === 'USD' || c.manualRate > 0 || !d?.sessions.length) return
  const from = Math.min(...d.sessions.map((s) => s.at))
  try {
    const r = await plugin.request('metrics.rates', { currency: c.currency, from, to: Date.now() }, { timeoutMs: 30000 })
    set(rates, { currency: c.currency, rates: r.rates, stale: r.stale })
  } catch {
    set(rates, { currency: c.currency, rates: {}, stale: true })
  }
}

let asked: string | null = null
/** Asks the worker for one selection's split; the answer is kept only if that selection is still the one shown. */
async function loadBreakdowns(key: string, ids: string[], from: number, to: number): Promise<void> {
  asked = key
  try {
    const days = await plugin.request('metrics.breakdown', { ids, from, to }, { timeoutMs: 60000 })
    if (asked === key) set(breakdowns, { key, days })
  } catch {
    if (asked === key) set(breakdowns, { key, days: [] })
  }
}

export function setup(_ctx: PanelContext): void {
  const old = read(legacyConfig)
  if (read(config) === null && old) set(config, old)
  const sc = read(legacyScope)
  const k = read(legacyKind)
  if (read(filters) === null && (sc || k)) set(filters, withFilters({ scope: sc ?? undefined, kind: k ?? undefined }))
  void load()
}

/** How USD becomes the shown currency, and a warning when it cannot. */
function conversion(c: Config, t: Strings): { rate: Rate; currency: string; warning: string | null } {
  const usd = { rate: () => 1, currency: 'USD', warning: null }
  if (c.currency === 'USD') return usd
  if (c.manualRate > 0) return { rate: () => c.manualRate, currency: c.currency, warning: null }
  const r = read(rates)
  if (!r || r.currency !== c.currency) return usd
  const days = Object.keys(r.rates).sort()
  if (!days.length) return { ...usd, warning: t.ratesMissing(c.currency) }
  const oldest = r.rates[days[0]]
  return { rate: (at) => rateAt(r.rates, at) ?? oldest, currency: c.currency, warning: r.stale ? t.ratesStale : null }
}

const validRegex = (p: string) => {
  try {
    new RegExp(p)
    return true
  } catch {
    return false
  }
}

function Overview({ v }: { v: View }) {
  const { t, fmt } = v
  const s = summarize(v.d.sessions, v.d.decisions, v.c, v.ids, v.kind, v.period, v.rate)
  const pct = s.emptyRuns !== null && s.rows.length ? Math.round((s.emptyRuns / s.rows.length) * 100) : 0
  const { previous, running } = previousCost(rowsFor(v.d.sessions, v.c, v.ids, v.rate), v.kind, v.period, Date.now())
  const change = previous ? Math.round(((s.costUSD - previous) / previous) * 100) : null
  const kinds = s.claude && s.claudeCost
    ? ([
        [t.cacheRead, s.claude.cacheRead, s.claudeCost.cacheRead],
        [t.cacheWrite, s.claude.cacheWrite, s.claudeCost.cacheWrite],
        [t.outputTokens, s.claude.output, s.claudeCost.output],
        [t.inputTokens, s.claude.input, s.claudeCost.input]
      ] as const)
    : []
  const compact = (n: number) => n.toLocaleString(env.locale, { notation: 'compact', maximumFractionDigits: 1 })

  // Charts of cost per day, workspace and chat live in the Spend panel; this one explains the cost.
  return (
    <Stack gap="md">
      <Grid columns={2} gap="sm">
        <Stat
          label={s.estimated ? t.totalCostEstimated : t.totalCost}
          value={fmt(s.costUSD)}
          note={change === null ? undefined : running ? t.vsSamePoint(change, v.kind) : t.vsPrevious(change, v.kind)}
        />
        <Stat label={t.sessions} value={String(s.rows.length)} note={`${duration(s.durationMs)} · ${t.avgCost.toLowerCase()} ${fmt(s.avgCostUSD)}`} />
        <Stat
          label={t.emptyRuns}
          value={s.emptyRuns === null ? '-' : `${s.emptyRuns} (${pct}%)`}
          note={s.emptyRuns === null ? t.claudeOnly : t.wasted(fmt(s.emptyCostUSD))}
          tone={s.emptyCostUSD > s.costUSD / 3 ? 'warning' : undefined}
        />
        <Stat
          label={t.costPerDecision}
          value={s.costPerDecisionUSD === null ? '-' : fmt(s.costPerDecisionUSD)}
          note={s.costPerDecisionUSD === null ? t.noDecisions : t.decisionsN(s.decisions.length)}
        />
      </Grid>
      {s.unpriced > 0 && (
        <Callout tone="warning" title={t.unpricedTitle(s.unpriced)}>
          {t.unpricedHint}
        </Callout>
      )}

      <Heading level={3}>{t.decisions}</Heading>
      <Table
        label={t.decisionsByType}
        columns={[
          { key: 'decision', label: t.decision },
          { key: 'n', label: t.qty, align: 'end', width: 'xs' }
        ]}
        rows={s.byDecision.map(([decision, n]) => ({ key: decision, cells: { decision, n } }))}
        emptyText={t.noDecisionsHint}
      />
      {s.rejected.length > 0 && (
        <Table
          label={t.rejectedByReason}
          columns={[
            { key: 'category', label: t.reason },
            { key: 'n', label: t.qty, align: 'end', width: 'xs' }
          ]}
          rows={s.rejectedByCategory.map(([category, n]) => ({ key: category, cells: { category, n } }))}
        />
      )}
      {s.rejected.length > 0 && (
        <Collapsible title={t.rejectedList(s.rejected.length)}>
          <Table
            label={t.rejected}
            maxHeight="md"
            columns={[
              { key: 'card', label: t.item, width: 'sm' },
              { key: 'reason', label: t.reason }
            ]}
            rows={s.rejected.map((x, i) => ({ key: `${x.card}-${i}`, cells: { card: x.card, reason: x.reason } }))}
          />
        </Collapsible>
      )}

      {s.claude && <Heading level={3}>{t.claudeTokens(s.claude.sessions)}</Heading>}
      {s.claude && (
        <KeyValue
          label={t.claudeTokens(s.claude.sessions)}
          items={[
            {
              label: t.cacheHitRate,
              value: s.cacheHitRate === null ? '-' : `${Math.round(s.cacheHitRate * 100)}%`,
              tone: s.cacheHitRate !== null && s.cacheHitRate < 0.5 ? 'warning' : undefined
            }
          ]}
        />
      )}
      {kinds.length > 0 && <Bars items={kinds.map(([label, tokens, cost]) => ({ key: label, label: `${label} · ${compact(tokens)}`, value: fmt(cost), amount: cost }))} />}
      {s.claude && (
        <Text muted size="xs">
          {t.cacheHint}
        </Text>
      )}
      <Text muted size="xs">
        {t.seeCharts}
      </Text>
    </Stack>
  )
}

function Settings({ d, t, c }: { d: MetricsData; t: Strings; c: Config }) {
  const tracked = trackedIds(c, d.workspaces)
  const counts = new Map<string, number>()
  for (const s of d.sessions) if (s.workspaceId) counts.set(s.workspaceId, (counts.get(s.workspaceId) ?? 0) + 1)
  const agents = [...new Set(d.sessions.map((s) => s.agent))].sort()
  const change = (f: (x: Config) => Partial<Config>) => update(config, (x) => ({ ...withDefaults(x), ...f(withDefaults(x)) }))
  const toggle = (id: string, on: boolean) => change(() => ({ tracked: on ? [...new Set([...tracked, id])] : tracked.filter((y) => y !== id) }))

  return (
    <Stack gap="md">
      <Heading level={3}>{t.trackWhat}</Heading>
      <Text muted size="xs">
        {t.trackHint}
      </Text>
      <Stack gap="xs">
        {d.workspaces.map((w) => (
          <Checkbox label={`${w.name} (${counts.get(w.id) ?? 0})`} description={w.path} checked={tracked.includes(w.id)} onChange={(on) => toggle(w.id, on)} />
        ))}
      </Stack>
      <Heading level={3}>{t.currency}</Heading>
      <Row gap="sm" align="end" wrap>
        <Select
          label={t.currency}
          value={c.currency}
          options={CURRENCIES.map((x) => ({ value: x, label: x }))}
          onChange={(x) => {
            change(() => ({ currency: x, manualRate: 0 }))
            void loadRates()
          }}
        />
        {c.currency !== 'USD' && (
          <Input
            label={t.manualRate(c.currency)}
            value={c.manualRate ? String(c.manualRate) : ''}
            onChange={(x) => {
              const n = Number(x.replace(',', '.'))
              change(() => ({ manualRate: Number.isFinite(n) && n > 0 ? n : 0 }))
              if (!(n > 0)) void loadRates()
            }}
          />
        )}
      </Row>
      <Text muted size="xs">
        {t.currencyHint}
      </Text>
      <Heading level={3}>{t.agentsAndPrices}</Heading>
      <Text muted size="xs">
        {t.pricesHint}
      </Text>
      {agents.map((a) => (
        <Row gap="sm" align="end">
          <Checkbox
            label={a}
            checked={!c.hiddenAgents.includes(a)}
            onChange={(on) => change((x) => ({ hiddenAgents: on ? x.hiddenAgents.filter((y) => y !== a) : [...x.hiddenAgents, a] }))}
          />
          <Input
            label={t.pricePerMillion(a)}
            placeholder={a === 'claude' ? t.exactFromTranscript : '0'}
            value={c.prices[a] ? String(c.prices[a]) : ''}
            onChange={(v) => {
              const n = Number(v.replace(',', '.'))
              change((x) => ({ prices: { ...x.prices, [a]: Number.isFinite(n) && n > 0 ? n : 0 } }))
            }}
          />
        </Row>
      ))}
      <Heading level={3}>{t.emptyRuns}</Heading>
      <Input label={t.emptyPattern} value={c.emptyPattern} invalid={!validRegex(c.emptyPattern)} onChange={(v) => change(() => ({ emptyPattern: v }))} />
      <Text muted size="xs">
        {t.emptyPatternHint}
      </Text>
      <Row gap="sm" wrap>
        <Button size="sm" variant="ghost" onPress={() => change(() => ({ emptyPattern: DEFAULT_EMPTY_PATTERN }))}>
          {t.resetPattern}
        </Button>
        <Button size="sm" variant="ghost" onPress={() => change(() => ({ tracked: null }))}>
          {t.resetTracked}
        </Button>
      </Row>
    </Stack>
  )
}

export default function Panel() {
  const t = strings(env.locale)
  const d = read(data)
  const err = read(failure)
  if (!d) {
    return err ? (
      <Callout tone="danger" title={t.loadFailed}>
        {err}
      </Callout>
    ) : (
      <Spinner label={t.loading} />
    )
  }
  const c = withDefaults(read(config))
  const tracked = trackedIds(c, d.workspaces)
  const name = (id: string | null) => (id === NO_WORKSPACE ? t.noWorkspace : (d.workspaces.find((w) => w.id === id)?.name ?? id ?? '-'))
  const f = withFilters(read(filters))
  const change = (x: Partial<typeof f>) => update(filters, (old) => ({ ...withFilters(old), ...x }))
  const sc = f.scope
  const all = d.workspaces.map((w) => w.id)
  // 'all': the tracked bots; 'everything': every workspace plus chats outside one; else one workspace.
  const ids = sc === 'everything' ? all : all.includes(sc) ? [sc] : tracked
  const shownScope = sc === 'everything' || all.includes(sc) ? sc : 'all'
  const k = f.kind
  const inScope = [...d.sessions, ...d.decisions].filter((x) => x.workspaceId && ids.includes(x.workspaceId))
  const list = periods(inScope, k)
  // A period saved by the other panel may not exist in this scope: show the newest then.
  const p = f.period && list.includes(f.period) ? f.period : list[0]
  const conv = conversion(c, t)
  const fmt = (n: number) => money(n, conv.currency, env.locale)
  // The split only covers the period's runs, so ask for the days they span.
  const ats = d.sessions.filter((s) => s.workspaceId && ids.includes(s.workspaceId) && periodKey(s.at, k) === p).map((s) => s.at)
  const key = JSON.stringify([ids, k, p, d.sessions.length])
  const got = read(breakdowns)
  if (p && ats.length && got?.key !== key && asked !== key) {
    const from = new Date(Math.min(...ats)).setHours(0, 0, 0, 0)
    // set() inside render is batched away; ask on the next tick.
    setTimeout(() => loadBreakdowns(key, ids, from, Math.max(...ats) + 1), 0)
  }
  const v: View | null = p
    ? {
        d, t, c, ids, scope: shownScope, kind: k, period: p, rate: conv.rate, fmt, name,
        rows: summarize(d.sessions, d.decisions, c, ids, k, p, conv.rate).rows,
        breakdowns: got?.key === key ? got.days : []
      }
    : null

  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>{t.title}</Heading>
        <Button size="sm" variant="ghost" icon="refresh" disabled={read(loading)} onPress={load}>
          {t.refresh}
        </Button>
      </Row>
      {d.errors.length > 0 && (
        <Callout tone="warning" title={t.warnings}>
          {d.errors.slice(0, 5).join('\n')}
        </Callout>
      )}
      {conv.warning && <Callout tone="warning">{conv.warning}</Callout>}
      {v && (
        <Row gap="sm" wrap>
          <Select
            label={t.scope}
            value={v.scope}
            options={[
              { value: 'all', label: t.allTracked },
              { value: 'everything', label: t.everything },
              ...[...tracked, ...all.filter((id) => !tracked.includes(id))].map((id) => ({ value: id, label: name(id) }))
            ]}
            onChange={(x) => change({ scope: x, period: null })}
          />
          <Select
            label={t.period}
            value={k}
            options={[
              { value: 'week', label: t.week },
              { value: 'month', label: t.month }
            ]}
            onChange={(x) => change({ kind: x as PeriodKind, period: null })}
          />
          <Select label={t.which} value={p} options={list.map((x) => ({ value: x, label: t.periodLabel(x, k) }))} onChange={(x) => change({ period: x })} />
        </Row>
      )}
      <Tabs label={t.title} defaultValue="overview">
        <Tab value="overview" label={t.overview} icon="gauge">
          {v ? <Overview v={v} /> : <EmptyState icon="bot" title={t.noSessions} description={t.noSessionsHint} />}
        </Tab>
        <Tab value="money" label={t.money} icon="layers">
          {v ? <Money v={v} /> : <EmptyState icon="bot" title={t.noSessions} />}
        </Tab>
        <Tab value="optimize" label={t.optimize} icon="lightbulb">
          {v ? <Optimize v={v} /> : <EmptyState icon="bot" title={t.noSessions} />}
        </Tab>
        <Tab value="replay" label={t.replay} icon="play">
          {v ? <Replay v={v} /> : <EmptyState icon="bot" title={t.noSessions} />}
        </Tab>
        <Tab value="settings" label={t.settings} icon="settings">
          <Settings d={d} t={t} c={c} />
        </Tab>
      </Tabs>
    </Stack>
  )
}
