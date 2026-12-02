# Bot Spend Tracker 0.6: where the money goes, savings ideas, any currency

Date: 2026-12-02. Status: approved direction, design for review.

## Intent

Bot Spend Tracker (`~/Projects/bot-metrics`, id `bot-spend-tracker`) answers "how much do my bots
cost and what do they decide", per week or month. The other store plugin,
`ngoclinh93qt.bot-metrics` (MIT), answers "where do the tokens go and how do I spend fewer" much
more deeply. The owner wants ours to cover that too, while keeping what only ours has:

- money (exact USD for Claude Code), weekly and monthly reports;
- bot decisions, rejection reasons, cost per decision.

The owner's own bots (`~/.orca/bots/{pull-request-review,bug-investigation,qa-pre-test}`, Claude
Code only) spend 73-84% of their cost on cache writes, because the 1-hour cache expires between
runs, and about 37% on runs that find nothing to do. Success = the panel shows that in money, says
what to change, and later shows whether the change paid off.

## Goals

1. **No 200-session limit for Claude Code.** Read Claude transcripts of tracked workspaces directly.
2. **Where the money goes.** Split each Claude run's exact cost over what its context held
   (start-up context, shell output by command, file reads by file, own earlier output, etc.).
3. **Replay one run** call by call: context size, cost, what each call added.
4. **Optimize.** Savings ideas ranked by money they would save, each with steps.
5. **Did it work?** Dated notes of changes; compare cost per run before and after each note.
6. **Currency.** Show every amount in a currency the user picks.

## Non-goals

- Canvas, cost per PR, and anything built on the Orca Bot Factory run log.
- Reading Codex sessions directly (other agents stay as today: Orca history + configured price).
- Sending any data off the machine besides the currency request below.

## Anti-goals

- Totals that stop matching the exact cost Claude Code reports. Every split must add up to it.
- Losing the archive or settings users already have (0.5.0 storage must keep working).
- A panel answer over Orca's 1 MiB cap, or a storage key over 256 KiB, as history grows.

## Constraints (verified)

- Panel has no network and no bundler; the worker is a Node process with the user's access.
- Panel components only (no chart component): Table, KeyValue, Progress, Box, Tabs, Select, etc.
- `orca.storage`: 256 KiB per key. Plugin request answers: 1 MiB.
- Transcript lines: assistant messages carry `message.id`, `model` and `usage` with
  `input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, `output_tokens`,
  `cache_creation.ephemeral_{5m,1h}_input_tokens`; one reply spans several lines with the same
  `message.id`. `cost-state` lines carry the exact cumulative cost per process (already parsed).
  Subagent work is not in the main file: it sits in `<session>/subagents/agent-*.jsonl`
  (20 such files across the owner's bot folders, no `isSidechain` lines), yet the session's
  `cost-state` total includes it.
- Claude project folder for a workspace = its path with every non-alphanumeric char replaced by `-`.

## Approaches considered

**Source of truth for Claude runs**
- A. Keep Orca's list as the index and only enrich (today). Keeps the 200 limit. Rejected.
- B. **Chosen:** scan the Claude project folders of tracked workspaces; Orca's list still supplies
  titles and non-Claude agents. Removes the limit, no new permission.

**Splitting cost**
- A. Port their token attribution as-is, then multiply by an average price. Wrong for us: a block
  that is written to cache costs 12-40x more than the same block read back.
- B. **Chosen:** port their `Attributor` (MIT, credited in README and file header) and price per
  call: the tokens a call *added* are charged at that call's cache-write/fresh rate, the tokens it
  *carried* at its cache-read rate, output at output rate; then scale so the run's parts equal its
  exact `cost-state` total (same normalization as `splitModelCost` today). No price table needed
  beyond the existing ratios.

**Currency** (picked by the owner)
- **Chosen:** worker fetches daily rates from the Frankfurter API (ECB rates, free, no key), each
  run converted at its own day's rate, cached in storage, fetched only for missing days.
- Rejected: asking the user's AI for the rate (costs tokens, slow, can invent numbers); one
  manual rate only (goes stale); today's rate for all history (old months change value).

## Design

### Data the worker produces

Per Claude run (persisted with the session in the day-sharded archive, compact):
- `breakdown`: money per `category|key` (top 12 keys, rest folded into `category|other`), plus
  the share paid the first time vs again (the "paid ×" idea).
- `startupTokens`, `compactions`, `calls`.
- Replay is **not** archived: the panel asks `metrics.replay {sessionId}` and the worker parses that
  one transcript on demand (at most 1,500 calls, as theirs).

New requests in `src/protocol.ts`: `metrics.replay`, and rates either inside `metrics.load` or as
`metrics.rates` (builder's call). Notes for "Did it work?" live in panel-persisted config (they are
the user's input), each `{at, text, workspaceId|null}`.

### Panel

Tabs: **Overview** (today's content, amounts in the chosen currency), **Where money goes**
(categories table with amount, share as Progress, top keys per category, "paid again" share;
scope/period selectors shared with Overview), **Optimize** (ideas table: title, effort, now,
saving, bots; expand for steps; "Did it work?" with notes: add note, before/after cost per run over
3 days each side), **Replay** (pick a run from the period; table of calls with context, cost and
top added blocks; compactions marked), **Settings** (today's + currency select + optional manual
rate).

### Optimize ideas

Port their idea rules (start-up context, tool lists, file dumps, `gh` output, big file,
thinking, long runs, compactions, runs with no work) but rank by money. Add ours:
- **Cache expires between runs**: runs whose first call writes most of the start-up context to
  cache because the previous run of that bot was more than the cache TTL ago; saving = write cost
  minus read cost of that context. Steps: run closer together than the TTL, or less often.
- **Runs with nothing to do**: uses our existing empty-run detection and its exact cost.
Savings stay rough estimates and are labelled so.

### Currency

- Settings: currency select (USD default plus the Frankfurter list), optional manual rate.
- USD: no network call at all.
- Other: worker requests `https://api.frankfurter.app/<from>..<to>?from=USD&to=<CUR>` for days not
  in storage (key `rates:<CUR>`), weekends/holidays use the previous business day. Offline or
  error: last stored rate, and the panel says so. Manual rate overrides everything.
- README states the request, what it sends (currency codes and dates only) and that USD never calls.

### Compatibility

- 0.5.0 archive and config load unchanged; new fields optional. Sessions archived before 0.6.0
  get their breakdown when their transcript is still on disk, else show "no breakdown".

## Calls made after the builder check (owner can override)

- **Subagents:** the worker reads each run's `subagents/agent-*.jsonl`, prices its calls the same
  way and books them under one `Subagents` category keyed by agent type. Replay shows them as one
  row per subagent. Only then is the remainder scaled to the exact total, so subagent dollars never
  land on main-thread blocks.
- **Idea inputs are saved per run**, not recomputed from transcripts: a few money fields per run
  (calls after the 60th above start-up, `sed/cat/head/tail` output, `gh` output, thinking,
  compactions, cache rewrite of start-up context), kept outside the top-12 cut. Ideas then work
  over all saved history.
- **Scan scope:** the worker scans the Claude folders of every Orca workspace it already lists; the
  panel's tracked filter decides what counts, as today. No request contract change.
- **Runs found only on disk:** title = first user prompt, first 120 chars (what Orca shows);
  `workspaceId` from the folder; empty-run detection applies to them like any other Claude run.

## Left to the builder

- Exact storage layout for breakdowns, as long as no key passes 256 KiB and the load answer stays
  under 1 MiB (aggregate per day in the worker if needed).
- Category names and translations (en/pt), idea thresholds and saving percentages.
- Whether rates travel inside `metrics.load` or a separate request.
- Test fixtures (synthetic transcripts only; nothing from real bots in the repo).
