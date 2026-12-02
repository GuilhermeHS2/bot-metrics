// What every tab of the panel draws from, computed once per render in src/panel.tsx.
import type { Config, PeriodKind, Rate, Row } from './aggregate'
import type { Strings } from './i18n'
import type { DayBreakdown, MetricsData } from './types'

export type View = {
  d: MetricsData
  t: Strings
  c: Config
  /** Workspace ids in scope. */
  ids: string[]
  /** The scope picked: 'all' or one workspace id. */
  scope: string
  kind: PeriodKind
  period: string
  /** USD at a moment -> the shown currency. */
  rate: Rate
  fmt: (n: number) => string
  name: (id: string | null) => string
  /** The period's priced runs, in the shown currency. */
  rows: Row[]
  /** The period's per-day split for the scope; empty until the worker answers. */
  breakdowns: DayBreakdown[]
}
