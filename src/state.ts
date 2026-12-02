// Panel state shared by src/panel.tsx and the tabs in src/tabs/.
import { atom } from 'orca'
import type { Config, PeriodKind } from './aggregate'
import type { Rates } from './currency'
import type { DayBreakdown, MetricsData } from './types'

export const data = atom<MetricsData | null>(null)
export const failure = atom<string | null>(null)
export const loading = atom(false)
/** Up to 0.7.0 the settings were kept by this panel alone; `setup` copies them once into `config`. */
export const legacyConfig = atom<Partial<Config> | null>('config', null, { persist: 'plugin' })
/** Shared with the worker and the charts panel (storage key `settings`); read it through `withDefaults`. */
export const config = atom<Partial<Config> | null>('settings', null, { persist: 'storage' })
/** Up to 0.7.0 this panel kept its own scope and kind; `setup` copies them once into `filters`. */
export const legacyScope = atom<string | null>('scope', null, { persist: 'plugin' })
export const legacyKind = atom<PeriodKind | null>('kind', null, { persist: 'plugin' })
/** What both panels show (storage key `filters`, also read by panel/charts.html): a scope ('all',
 *  'everything' or a workspace id), week or month, the period (null: the newest) and how many
 *  periods the charts trend covers. Read it through `withFilters`. */
export type Filters = { scope: string; kind: PeriodKind; period: string | null; n: number }
export const DEFAULT_FILTERS: Filters = { scope: 'all', kind: 'week', period: null, n: 8 }
export const filters = atom<Partial<Filters> | null>('filters', null, { persist: 'storage' })
export const withFilters = (f: Partial<Filters> | null | undefined): Filters => ({ ...DEFAULT_FILTERS, ...f })
/** Daily rates for the chosen currency, as the worker last answered. */
export const rates = atom<{ currency: string; rates: Rates; stale: boolean } | null>(null)
/** Per-day split of the shown scope and period, asked of the worker when the selection changes. */
export const breakdowns = atom<{ key: string; days: DayBreakdown[] } | null>(null)
