// Bot metrics: cost, time and results of the Orca bots and agents you pick, per week or month.
import {
  atom,
  Button,
  Callout,
  Checkbox,
  EmptyState,
  env,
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
  DEFAULT_CONFIG,
  DEFAULT_EMPTY_PATTERN,
  duration,
  periods,
  summarize,
  trackedIds,
  usd,
  type Config,
  type PeriodKind
} from './aggregate'
import { strings, type Strings } from './i18n'
import type { MetricsData } from './types'
import './protocol'

const data = atom<MetricsData | null>(null)
const failure = atom<string | null>(null)
const loading = atom(false)
const config = atom<Config>('config', DEFAULT_CONFIG, { persist: 'plugin' })
const scope = atom('scope', 'all', { persist: 'plugin' })
const kind = atom<PeriodKind>('kind', 'week', { persist: 'plugin' })
/** null: the newest period. */
const period = atom<string | null>(null)

async function load(): Promise<void> {
  set(loading, true)
  try {
    set(data, await plugin.request('metrics.load', undefined, { timeoutMs: 120000 }))
    set(failure, null)
  } catch (e) {
    set(failure, (e as Error).message)
  } finally {
    set(loading, false)
  }
}

export function setup(_ctx: PanelContext): void {
  void load()
}

const validRegex = (p: string) => {
  try {
    new RegExp(p)
    return true
  } catch {
    return false
  }
}

function Overview({ d, t }: { d: MetricsData; t: Strings }) {
  const c = read(config)
  const tracked = trackedIds(c, d.workspaces)
  const name = (id: string | null) => d.workspaces.find((w) => w.id === id)?.name ?? id ?? '-'
  const sc = read(scope)
  const ids = sc !== 'all' && tracked.includes(sc) ? [sc] : tracked
  const k = read(kind)
  const inScope = [...d.sessions, ...d.decisions].filter((x) => x.workspaceId && ids.includes(x.workspaceId))
  const list = periods(inScope, k)
  if (!list.length) return <EmptyState icon="bot" title={t.noSessions} description={t.noSessionsHint} />
  const p = read(period) ?? list[0]
  const s = summarize(d.sessions, d.decisions, c, ids, k, p)
  const withCost = (tokens: number, cost: number | undefined) =>
    tokens.toLocaleString(env.locale) + (cost === undefined ? '' : ` · ${usd(cost)}`)
  const pct = s.emptyRuns !== null && s.rows.length ? Math.round((s.emptyRuns / s.rows.length) * 100) : 0

  return (
    <Stack gap="md">
      <Row gap="sm" wrap>
        <Select
          label={t.scope}
          value={ids.length === 1 && sc !== 'all' ? sc : 'all'}
          options={[{ value: 'all', label: t.allTracked }, ...tracked.map((id) => ({ value: id, label: name(id) }))]}
          onChange={(v) => set(scope, v)}
        />
        <Select
          label={t.period}
          value={k}
          options={[
            { value: 'week', label: t.week },
            { value: 'month', label: t.month }
          ]}
          onChange={(v) => {
            set(kind, v as PeriodKind)
            set(period, null)
          }}
        />
        <Select
          label={t.which}
          value={p}
          options={list.map((x) => ({ value: x, label: t.periodLabel(x, k) }))}
          onChange={(v) => set(period, v)}
        />
      </Row>

      <KeyValue
        label={t.summary}
        items={[
          { label: s.estimated ? t.totalCostEstimated : t.totalCost, value: usd(s.costUSD) },
          { label: t.sessions, value: s.rows.length },
          { label: t.avgCost, value: usd(s.avgCostUSD) },
          {
            label: t.emptyRuns,
            value: s.emptyRuns === null ? t.claudeOnly : `${s.emptyRuns} (${pct}%) · ${usd(s.emptyCostUSD)}`,
            tone: s.emptyCostUSD > s.costUSD / 3 ? 'warning' : undefined
          },
          { label: t.time, value: duration(s.durationMs) },
          { label: t.tokens, value: s.tokens.toLocaleString(env.locale) },
          { label: t.decisions, value: s.decisions.length },
          { label: t.costPerDecision, value: s.costPerDecisionUSD === null ? t.noDecisions : usd(s.costPerDecisionUSD) }
        ]}
      />
      {s.claude && <Heading level={3}>{t.claudeTokens(s.claude.sessions)}</Heading>}
      {s.claude && (
        <KeyValue
          label={t.claudeTokens(s.claude.sessions)}
          items={[
            { label: t.inputTokens, value: withCost(s.claude.input, s.claudeCost?.input) },
            { label: t.outputTokens, value: withCost(s.claude.output, s.claudeCost?.output) },
            { label: t.cacheRead, value: withCost(s.claude.cacheRead, s.claudeCost?.cacheRead) },
            { label: t.cacheWrite, value: withCost(s.claude.cacheWrite, s.claudeCost?.cacheWrite) },
            {
              label: t.cacheHitRate,
              value: s.cacheHitRate === null ? '-' : `${Math.round(s.cacheHitRate * 100)}%`,
              tone: s.cacheHitRate !== null && s.cacheHitRate < 0.5 ? 'warning' : undefined
            }
          ]}
        />
      )}
      {s.claude && (
        <Text muted size="xs">
          {t.cacheHint}
        </Text>
      )}
      {s.unpriced > 0 && (
        <Callout tone="warning" title={t.unpricedTitle(s.unpriced)}>
          {t.unpricedHint}
        </Callout>
      )}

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
        <Table
          label={t.rejected}
          maxHeight="md"
          columns={[
            { key: 'card', label: t.item, width: 'sm' },
            { key: 'reason', label: t.reason }
          ]}
          rows={s.rejected.map((x, i) => ({ key: `${x.card}-${i}`, cells: { card: x.card, reason: x.reason } }))}
        />
      )}

      <Table
        label={t.sessions}
        maxHeight="lg"
        columns={[
          { key: 'at', label: t.when, width: 'sm' },
          { key: 'title', label: t.session },
          { key: 'where', label: t.workspace, hideBelow: 'md' },
          { key: 'cost', label: t.cost, align: 'end', width: 'sm' },
          { key: 'time', label: t.time, align: 'end', width: 'xs', hideBelow: 'sm' },
          { key: 'agent', label: t.agent, hideBelow: 'md' }
        ]}
        rows={s.rows.map((r) => ({
          key: r.id,
          cells: {
            at: new Date(r.at).toLocaleString(env.locale, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }),
            title: (r.empty ? `(${t.empty}) ` : '') + r.title,
            where: name(r.workspaceId),
            cost: r.cost === null ? '-' : (r.estimated ? '~' : '') + usd(r.cost),
            time: duration(r.durationMs),
            agent: r.agent
          }
        }))}
        emptyText={t.noSessions}
      />
      <Text muted size="xs">
        {t.footnote}
      </Text>
    </Stack>
  )
}

function Settings({ d, t }: { d: MetricsData; t: Strings }) {
  const c = read(config)
  const tracked = trackedIds(c, d.workspaces)
  const counts = new Map<string, number>()
  for (const s of d.sessions) if (s.workspaceId) counts.set(s.workspaceId, (counts.get(s.workspaceId) ?? 0) + 1)
  const agents = [...new Set(d.sessions.map((s) => s.agent))].sort()
  const toggle = (id: string, on: boolean) =>
    update(config, (x) => ({ ...x, tracked: on ? [...new Set([...tracked, id])] : tracked.filter((y) => y !== id) }))

  return (
    <Stack gap="md">
      <Heading level={3}>{t.trackWhat}</Heading>
      <Text muted size="xs">
        {t.trackHint}
      </Text>
      <Stack gap="xs">
        {d.workspaces.map((w) => (
          <Checkbox
            label={`${w.name} (${counts.get(w.id) ?? 0})`}
            description={w.path}
            checked={tracked.includes(w.id)}
            onChange={(on) => toggle(w.id, on)}
          />
        ))}
      </Stack>
      <Heading level={3}>{t.agentsAndPrices}</Heading>
      <Text muted size="xs">
        {t.pricesHint}
      </Text>
      {agents.map((a) => (
        <Row gap="sm" align="end">
          <Checkbox
            label={a}
            checked={!c.hiddenAgents.includes(a)}
            onChange={(on) =>
              update(config, (x) => ({ ...x, hiddenAgents: on ? x.hiddenAgents.filter((y) => y !== a) : [...x.hiddenAgents, a] }))
            }
          />
          <Input
            label={t.pricePerMillion(a)}
            placeholder={a === 'claude' ? t.exactFromTranscript : '0'}
            value={c.prices[a] ? String(c.prices[a]) : ''}
            onChange={(v) => {
              const n = Number(v.replace(',', '.'))
              update(config, (x) => ({ ...x, prices: { ...x.prices, [a]: Number.isFinite(n) && n > 0 ? n : 0 } }))
            }}
          />
        </Row>
      ))}
      <Heading level={3}>{t.emptyRuns}</Heading>
      <Input
        label={t.emptyPattern}
        value={c.emptyPattern}
        invalid={!validRegex(c.emptyPattern)}
        onChange={(v) => update(config, (x) => ({ ...x, emptyPattern: v }))}
      />
      <Text muted size="xs">
        {t.emptyPatternHint}
      </Text>
      <Row gap="sm" wrap>
        <Button size="sm" variant="ghost" onPress={() => update(config, (x) => ({ ...x, emptyPattern: DEFAULT_EMPTY_PATTERN }))}>
          {t.resetPattern}
        </Button>
        <Button size="sm" variant="ghost" onPress={() => update(config, (x) => ({ ...x, tracked: null }))}>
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
      <Tabs label={t.title} defaultValue="overview">
        <Tab value="overview" label={t.overview} icon="bar-chart-3">
          <Overview d={d} t={t} />
        </Tab>
        <Tab value="settings" label={t.settings} icon="settings">
          <Settings d={d} t={t} />
        </Tab>
      </Tabs>
    </Stack>
  )
}
