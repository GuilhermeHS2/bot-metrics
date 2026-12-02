# Cost Breakdown, Savings Ideas and Currency Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bot Spend Tracker 0.6.0: Claude runs read straight from transcripts, each run's exact cost split over what its context held, a run replay, savings ideas ranked by money with "Did it work?", and amounts in any currency.

**Architecture:** Pure modules (`pricing.ts`, `attrib.ts`, `run.ts`, `ideas.ts`, `currency.ts`, `aggregate.ts`) hold every rule and are unit-tested; `worker.ts` only does I/O (scan folders, storage, fetch); `panel.tsx` plus one file per new tab draws. Money is computed in USD and converted once, per row, by a `rate(at)` function the panel builds from the chosen currency.

**Tech Stack:** Orca plugin API 1 (trusted-worker, components panel), TypeScript transpiled by Orca, `orca/testing`, Frankfurter API (`https://api.frankfurter.dev/v1`).

**Spec:** `docs/superpowers/specs/2026-12-02-cost-breakdown-design.md`

## Global Constraints

- Every split of a run adds up to its exact `cost-state` total (tolerance 1e-9 USD).
- No storage key over 256 KiB; the `metrics.load` answer under 1 MiB.
- USD selected: no network request. The request sends only a currency code and dates.
- 0.5.0 archive and config keep loading; new `Session` and `Config` fields optional.
- Code adapted from `ngoclinh93qt/orca-bot-metrics` (MIT) carries `Adapted from ngoclinh93qt/orca-bot-metrics (MIT).` and the README credits it.
- Repo holds synthetic data only; nothing from the owner's bots.
- en and pt strings for every new label; README in English; no em dash in UI copy.

## Review Focus

1. A transcript with no `cost-state` line (crashed run): breakdown still built, cost estimated and marked so, never NaN. Test in Task 2.
2. A transcript still being written (partial last line): no throw, line skipped. Test in Task 2.
3. Frankfurter down with nothing stored: panel shows USD amounts with a warning, never zeros. Test in Task 4 and Task 6.
4. A run on a Saturday or today (no ECB rate yet): previous business day's rate. Test in Task 4.
5. A run over 1,500 calls asked for replay: capped at 1,500 steps and says so. Test in Task 3.

---

### Task 1: Money attribution (`src/pricing.ts`, `src/attrib.ts`)

**Files:** Create `src/pricing.ts` (move `cacheReadRatio`, `splitModelCost`, `WEB_SEARCH_USD` out of `worker.ts`; update imports in `worker.ts` and `worker.test.ts`), create `src/attrib.ts`; Test `src/attrib.test.ts`.

**Interfaces:**
- Produces: from `attrib.ts`: `CATS`, `type Cat`, `toolCat`, `toolKey`, `commandWord`, `chars`, `type Own`, `emptyOwn` (ported), and
  `type CallUsage = { ms: number; model: string; input: number; cw5: number; cw1: number; cr: number; output: number }`,
  `type Step = { t: number; ctx: number; out: number; w: number; seg?: 1; add: [number, string, number][] }`,
  `type Attribution = { items: Record<string, [number, number]>; steps: Step[]; startupTokens: number; compactions: number; calls: number; weight: number; perCall: number[]; first: CallUsage | null }`,
  `class Attributor { add(cat: Cat, key: string, size: number): void; call(u: CallUsage, own: Own): void; touchLast(u: CallUsage, own: Partial<Own>): void; finish(): Attribution }`.
  Weights are "fresh input token" units; USD = weight × (cost / total weight).

Weight rules per call (why this is not a straight port): context `ctx = input + cw5 + cw1 + cr`; write weight `input + 1.25*cw5 + 2*cw1` goes to blocks **added** since the previous call in proportion to what they added (none added: to all blocks); read weight `cacheReadRatio(model) * cr` goes to **all** blocks in the context in proportion to size; output `5 * output` to `Output|<Tool calls|Thinking|Replies>`. Context growth is shared out over added blocks exactly as theirs (own earlier output first). Compaction (ctx drops > 2000) and `MAX_STEPS = 1500` as theirs. `items[k] = [weight paid the call k was added, total weight]`.

- [ ] **Step 1: Failing tests** in `src/attrib.test.ts`:
  - `startup written then read`: call 1 `{cw1: 1000, output: 10}` model `claude-opus-5-5`; `add('Shell output','sed',500)`; call 2 `{cw1: 500, cr: 1000, output: 10}` → `items['Startup context|context'][1] ≈ 2000 + 0.05*1000`, `items['Shell output|sed'][1] ≈ 1000`, Σ item totals ≈ `weight`.
  - `compaction resets`: third call ctx 100 after 1500 → `compactions === 1`, key `Compacted summary|summary` present.
  - `commandWord('cd x && gh pr diff 7') === 'gh pr'`.
- [ ] **Step 2:** `orca plugin test . --json` → new tests FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `orca plugin test . --json` → all PASS.
- [ ] **Step 5:** Commit `feat: price each block of a Claude run's context`.

### Task 2: One run from its transcript (`src/run.ts`)

**Files:** Create `src/run.ts`; Test `src/run.test.ts`; Modify `src/types.ts`.

**Interfaces:**
- Consumes: Task 1.
- Produces:
  `type Breakdown = Record<string, [number, number]>` (USD first, USD total), 12 largest keys per category plus `'<cat>|other'`, except `Shell output` keys `sed cat head tail` and `gh <sub>`, never cut;
  `type IdeaInputs = { longTailUSD: number; cacheRewriteUSD: number; startupTokens: number; compactions: number; calls: number }`;
  `type RunDetail = { costUSD: number; estimated: boolean; durationMs: number; lastReply: string; firstPrompt: string; startedAt: number; tokens: ClaudeTokens; split: ClaudeCostSplit; breakdown: Breakdown; ideas: IdeaInputs; steps: Step[]; subagents: { type: string; usd: number }[]; scale: number }`;
  `parseRun(main: string, subagents: string[]): RunDetail | null`;
  `Session` gains optional `breakdown?: Breakdown | null; ideas?: IdeaInputs | null` (in `types.ts`, with `Breakdown`, `IdeaInputs`).

Rules: one call per `message.id` (later lines with the same id update usage); skip `<synthetic>`; subagent files priced with their own `Attributor`, booked whole as `Subagents|<agentType from the file, else 'agent'>`; `scale = costUSD / (main weight + subagent weights)`; cost from `parseClaudeTranscript`; with no `cost-state`, `costUSD = weight * 15 / 1e6`, `estimated: true` (`// shortcut: Opus 5.5 input price for runs without cost-state; read model prices if other models matter`). `longTailUSD` = scaled weight of calls after the 60th. `cacheRewriteUSD = scale * (first.cw1*(2 - r) + first.cw5*(1.25 - r))` when the first call's writes exceed half its context, else 0 (r = read ratio). Unknown or broken lines skipped.

- [ ] **Step 1: Failing tests** in `src/run.test.ts` (synthetic lines):
  - `splits add up`: cost-state $0.60, two calls, one Bash tool_result → Σ breakdown totals ≈ 0.60, `estimated === false`.
  - `subagent booked apart`: one subagent text (`agentType: 'Explore'`) → `breakdown['Subagents|Explore'][1] > 0`, Σ ≈ cost.
  - `no cost-state`: `estimated === true`, `costUSD > 0`, `!JSON.stringify(r).includes('null')`.
  - `partial last line`: same text + `'{"type":"assi'` → deepEqual to the result without it.
  - `cold start`: first call cw1 90% of ctx → `ideas.cacheRewriteUSD > 0`; warm (cr 90%) → `0`.
- [ ] **Step 2–4:** fail, implement, pass.
- [ ] **Step 5:** Commit `feat: read a Claude run into cost breakdown and idea inputs`.

### Task 3: Worker reads folders, day aggregates, replay

**Files:** Modify `src/worker.ts`, `src/protocol.ts`, `src/types.ts`; Test `src/worker.test.ts`.

**Interfaces:**
- Consumes: Task 2 `parseRun`.
- Produces:
  `claudeFolder(path: string): string` (non-alphanumerics to `-`);
  `type DayBreakdown = { day: string /* local YYYY-MM-DD */; workspaceId: string; items: Breakdown; ideas: IdeaInputs; runs: number }`, `dayBreakdowns(sessions: Session[]): DayBreakdown[]` (sums per local day and workspace; `ideas` fields summed);
  `MetricsData` gains `breakdowns: DayBreakdown[]`; sessions sent without `breakdown`/`ideas`;
  request `'metrics.replay': { input: { sessionId: string }; output: { steps: (Step & { usd: number })[]; subagents: { type: string; usd: number }[]; capped: boolean } | null }`.

Rules: for each Orca workspace list `<CLAUDE_DIR>/projects/<claudeFolder(path)>/*.jsonl` and `<id>/subagents/*.jsonl`; files not in Orca's list become sessions (`agent: 'claude'`, `title: firstPrompt.slice(0,120)`, `at: startedAt`, `tokens: Σ`); cache by main path keyed on max mtime of main + subagents; Orca-listed Claude sessions keep today's transcript lookup across all folders. Replay parses on demand; `capped = calls > 1500`.

- [ ] **Step 1: Failing tests:** `claudeFolder('/Users/a/.orca/bots/x') === '-Users-a--orca-bots-x'`; `dayBreakdowns` two runs same day and workspace → one entry, `runs: 2`, items summed; mountWorker with `CLAUDE_CONFIG_DIR` → temp dir holding one synthetic transcript for workspace `/tmp/ws` and empty `agent.listSessions` → one session titled by its first prompt; replay of a synthetic 1,501-call transcript → `capped: true`, `steps.length === 1500`.
- [ ] **Step 2–4:** fail, implement, pass (old tests too).
- [ ] **Step 5:** `orca plugin dev reload`; `orca plugin dev request . metrics.load --json` → ≥ 367 sessions, answer bytes `< 1048576`. Commit `feat: read Claude folders directly, day breakdowns, replay`.

### Task 4: Currency (`src/currency.ts`)

**Files:** Create `src/currency.ts`; Modify `src/worker.ts`, `src/protocol.ts`; Test `src/currency.test.ts`.

**Interfaces:**
- Produces: `type Rates = Record<string, number>`; `localDay(at: number): string`; `rateAt(rates: Rates, at: number): number | null` (that local day or latest earlier); `missingRange(rates: Rates, from: number, to: number): [string, string] | null` (from the day after the newest stored, or `from`, to `to`; null when the newest stored day ≥ yesterday and ≥ the last business day); `fetchRates(currency: string, from: string, to: string, fetchFn = fetch): Promise<Rates>`; `CURRENCIES: string[]` (USD + Frankfurter list as of 2026-12-02); request `'metrics.rates': { input: { currency: string; from: number; to: number }; output: { rates: Rates; stale: boolean; error: string | null } }`, storage key `rates:<CUR>`.

- [ ] **Step 1: Failing tests:** `rateAt` on Saturday 2026-11-28 with Friday 27 stored → Friday's; before the first day → null; `fetchRates` with a fake fetch returning `{"rates":{"2026-11-27":{"BRL":5.4984}}}` → `{ '2026-11-27': 5.4984 }`; worker `metrics.rates` with fetch throwing and nothing stored → `{ rates: {}, stale: true }`, error string set.
- [ ] **Step 2–4:** fail, implement, pass.
- [ ] **Step 5:** live `orca plugin dev request . metrics.rates` for BRL over 30 days → about 20 rates. Commit `feat: daily exchange rates`.

### Task 5: Aggregation, ideas, Did it work? (`src/ideas.ts`, `src/aggregate.ts`)

**Files:** Create `src/ideas.ts`; Modify `src/aggregate.ts`; Test `src/ideas.test.ts`.

**Interfaces:**
- Consumes: `DayBreakdown`, `Row`, `periodKey`.
- Produces:
  `Config` gains `currency: string` (`'USD'`), `manualRate: number` (0 = off), `notes: Note[]`, `type Note = { at: number; text: string; workspaceId: string | null }`;
  `summarize(..., rate: (at: number) => number = () => 1)` converts every cost (exact, estimated, split);
  `money(n: number, currency: string, locale: string): string` (Intl currency; replaces `usd`; update test strings to its output);
  `moneyBreakdown(days, scope, kind, key, rate): { cats: { cat: string; total: number; again: number; keys: [string, number][] }[]; total: number }`;
  `type Idea = { id: IdeaId; now: number; save: number; effort: 'quick' | 'medium' | 'bigger'; workspaces: string[] }`, `ideas(days, rows, scope, kind, key, rate): Idea[]` sorted by `save` desc, `save < 0.01` dropped;
  `didItWork(note: Note, rows: Row[]): { before: number | null; after: number | null; runsBefore: number; runsAfter: number }` (average cost per run, 3 days each side, rows filtered by note's workspace when set).

Idea ids and rules: `empty-runs` (empty runs' cost, 90%, quick), `cache-rewrite` (Σ cacheRewriteUSD, 100%, quick), `startup` (`Startup context`, 20%, medium), `tool-lists` (`Harness lists`, 50%, quick), `file-dumps` (`Shell output|sed/cat/head/tail`, 50%, quick), `gh-output` (`Shell output|gh *`, 40%, quick), `big-file` (top `File reads` key if > 0.5% of total, 50%, medium), `thinking` (`Own earlier output|Thinking`, 30%, quick), `long-runs` (Σ longTailUSD, 50%, bigger), `compactions` (`Compacted summary` if > 2% of total, 50%, bigger).

- [ ] **Step 1: Failing tests:** rate 5 → summary cost ×5 for exact and estimated rows; `moneyBreakdown` sums two days and drops out-of-scope workspaces; `ideas` puts `cache-rewrite` first when largest; `didItWork` $2 runs before, $1 after → `{ before: 2, after: 1 }`, none after → `after: null`.
- [ ] **Step 2–4:** fail, implement, pass. **Step 5:** Commit `feat: money breakdown, savings ideas, before and after`.

### Task 6: Panel

**Files:** Create `src/tabs/money.tsx`, `src/tabs/optimize.tsx`, `src/tabs/replay.tsx`; Modify `src/panel.tsx`, `src/i18n.ts`, `src/panel.check.ts`; Test `src/panel.test.tsx`.

**Interfaces:** Consumes Tasks 3–5. Tabs `overview | money | optimize | replay | settings`; scope and period selectors shared (move them above the Tabs). `rates` atom filled by `metrics.rates` when `currency !== 'USD'`; `rate(at) = manualRate || rateAt(rates, at) || 1`; warning Callout when any row fell back to 1 or the answer was stale (amounts then labelled USD).

- Money: Table (category, amount, share %, paid again), Collapsible per category listing top keys; note that splits are exact, ideas are estimates.
- Optimize: Table (idea, effort, now, could save, bots) with a Collapsible of steps per idea; "Did it work?": Input + Button adds a note (now, current scope), Table of notes (date, text, before, after, runs) with remove Button.
- Replay: Select of the period's Claude runs (newest first, date + title), Table of calls (#, time, context, cost, top added blocks), `⟲` on compactions, subagent rows, capped notice.
- Settings: currency Select from `CURRENCIES`, manual rate Input (0 clears), line saying USD never calls the network.

- [ ] **Step 1: Failing tests:** money tab shows `Shell output` and its amount; optimize tab shows the `cache-rewrite` title; replay tab after choosing a run shows `#1`; currency BRL with rates `{<day>: 5}` → overview shows `R$` and 5× the amount; `metrics.rates` failing → overview still shows USD amounts and the warning.
- [ ] **Step 2–4:** fail, implement, pass; `orca plugin check . --json` ok.
- [ ] **Step 5:** demo sessions in `panel.check.ts` get breakdowns so shots show the new tabs. Commit `feat: money, optimize and replay tabs, currency setting`.

### Task 7: Docs and release

**Files:** Modify `README.md`, `orca-plugin.json` (`0.6.0`, description mentions savings ideas and currency).

- [ ] **Step 1:** README sections: Where the money goes, Optimize and Did it work?, Replay, Currency (request, what it sends, USD never calls), credit for ngoclinh93qt/orca-bot-metrics (MIT).
- [ ] **Step 2:** `orca plugin test`, `check`, `validate` all ok; dev reload; on the owner's data the weekly total equals 0.5.0's for the same week.
- [ ] **Step 3:** Commit, push, tag `v0.6.0`, push tag.
