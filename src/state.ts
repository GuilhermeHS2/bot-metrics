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
export const scope = atom('scope', 'all', { persist: 'plugin' })
export const kind = atom<PeriodKind>('kind', 'week', { persist: 'plugin' })
/** null: the newest period. */
export const period = atom<string | null>(null)
/** Daily rates for the chosen currency, as the worker last answered. */
export const rates = atom<{ currency: string; rates: Rates; stale: boolean } | null>(null)
/** Per-day split of the shown scope and period, asked of the worker when the selection changes. */
export const breakdowns = atom<{ key: string; days: DayBreakdown[] } | null>(null)
