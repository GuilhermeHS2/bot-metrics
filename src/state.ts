// Panel state shared by src/panel.tsx and the tabs in src/tabs/.
import { atom } from 'orca'
import { DEFAULT_CONFIG, type Config, type PeriodKind } from './aggregate'
import type { Rates } from './currency'
import type { DayBreakdown, MetricsData } from './types'

export const data = atom<MetricsData | null>(null)
export const failure = atom<string | null>(null)
export const loading = atom(false)
/** Saved by older versions without the newer fields: read it through `withDefaults`. */
export const config = atom<Config>('config', DEFAULT_CONFIG, { persist: 'plugin' })
export const scope = atom('scope', 'all', { persist: 'plugin' })
export const kind = atom<PeriodKind>('kind', 'week', { persist: 'plugin' })
/** null: the newest period. */
export const period = atom<string | null>(null)
/** Daily rates for the chosen currency, as the worker last answered. */
export const rates = atom<{ currency: string; rates: Rates; stale: boolean } | null>(null)
/** Per-day split of the shown scope and period, asked of the worker when the selection changes. */
export const breakdowns = atom<{ key: string; days: DayBreakdown[] } | null>(null)
