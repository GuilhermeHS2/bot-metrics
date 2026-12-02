# Bot Spend Tracker

An [Orca](https://github.com/stablyai/orca) sidebar panel that shows what your bots and agents cost, how long they take and what they decide, per week or month.

- Cost, time and tokens for every session, per bot or workspace you choose.
- Runs that found nothing to do, and what they cost.
- For Claude Code, cache reads and writes with what each one cost, and the cache hit rate: a low rate means every run pays to rebuild its context.
- Decisions your bots log (approved, rejected, bug, ...) with the reasons for rejections, and the cost per decision.
- English, or Portuguese when Orca runs in Portuguese.

## Works best with Claude Code

| | Claude Code | Other agents (Codex, Grok, Cursor, ...) |
|---|---|---|
| Cost | **Exact**, read from its transcripts in `~/.claude/projects` (`CLAUDE_CONFIG_DIR` is honored) | **Estimated**: tokens × a price per 1M tokens you set in Settings, shown with `~` |
| Time | Active time the agent worked | From session start to its last update |
| Runs with nothing to do | Detected from the final reply | Not available |
| Tokens | Split into fresh input, output, cache read and cache write, each with its USD share, and the cache hit rate | Total only |

How the Claude split is priced: Claude Code records one exact cost per model. The plugin splits it by each kind's price relative to fresh input (output 5x, cache write 1.25x for the 5-minute cache or 2x for the 1-hour cache, cache read 2.5% to 10% depending on the model), so the parts always add up to the exact cost. Web search requests ($10 per 1,000) are left out of the split.

Why: Orca's session history (`agent.listSessions`) gives every agent's total tokens, but not the model, the cache split or the conversation. Only Claude Code leaves a transcript with its own cost on disk. The Claude cost is the API list price Claude Code computes, not your subscription bill.

## Install

```sh
orca plugin install GuilhermeHS2/bot-metrics
```

Or find **Bot Spend Tracker** in Settings → Plugins (community marketplace). It asks for:

- running its own worker on your machine (it reads Claude Code transcripts and decision logs; it never writes outside its own storage),
- reading your agent session history,
- reading your workspaces (names and paths),
- its own storage (your settings and the session archive).

## Settings tab

- **What to track**: defaults to your Orca bots (`~/.orca/bots/*`); with no bots, every workspace. Check any workspace you want.
- **Agents and prices**: uncheck an agent to leave it out; set USD per 1M tokens for agents without an exact cost.
- **Runs with nothing to do**: a regex matched against the start of a Claude Code session's final reply. The default catches `nothing`, `no ` and `none`, plus the Portuguese `nada` and `nenhum`. Change it to fit how your bot answers when there is no work.

Orca lists at most 200 sessions per workspace, so the plugin keeps every session it has seen in its own storage. Open the panel at least every couple of weeks so busy bots do not lose history.

## Make your bot log its decisions

Costs work out of the box. Decisions and rejection reasons need one line per decision in `<bot or workspace folder>/.orca-metrics/decisions.jsonl`:

```json
{"at":"2026-01-05T10:00:00Z","card":"TASK-123","decision":"rejected","category":"ci","reason":"CI failing on the API tests"}
```

| Field | Meaning |
|---|---|
| `at` | ISO 8601 date |
| `card` | the item decided: task, PR, ticket |
| `decision` | your own words: `approved`, `rejected`, `bug`, `not-a-bug`, ... `rejected` (or the Portuguese `reprovada`) feeds the rejections table |
| `category` | short tag to group reasons: `ci`, `security`, `tests`, ... |
| `reason` | one line |

Add this to your bot's instructions (for an Orca bot, its `SOUL.md`), replacing the path and the lists:

````md
## Metrics

After deciding each item, log one line with this exact command:

```
mkdir -p "$HOME/.orca/bots/<my-bot>/.orca-metrics" && jq -nc --arg card "<item id>" --arg decision "<approved|rejected|...>" --arg category "<ci|security|tests|...|other>" --arg reason "<one-line reason>" '{at:(now|todate),card:$card,decision:$decision,category:$category,reason:$reason}' >> "$HOME/.orca/bots/<my-bot>/.orca-metrics/decisions.jsonl"
```

- A run with nothing to decide logs nothing.
- Never edit or delete old lines.
````

`jq` builds the JSON, so quotes in the reason are escaped safely. Use an absolute path: bots often `cd` into repositories.

## Develop

```sh
orca plugin dev watch . --check
orca plugin test . --json
```

The store images in `store/` come from demo data (`demo/` and `src/panel.check.ts`), never from real bots. To rebuild them, hide Orca's window, shoot each scenario (`allBots`, `reviewBot`, `month`) with `orca plugin shot . --scenario <name> --theme <dark|light> --width 560 --height 1000 --out .orca/store/<name>-<theme>.png`, then run `python3 store/build.py` (needs Pillow).

## License

MIT
