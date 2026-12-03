# Bot Spend Tracker

An [Orca](https://github.com/stablyai/orca) sidebar panel that shows what your bots and agents cost, how long they take and what they decide, per week or month.

- Cost, time and tokens for every session, per bot or workspace you choose, or **Everything**: every workspace plus chats opened outside one, with the most expensive chats of the period.
- Runs that found nothing to do, and what they cost.
- For Claude Code, cache reads and writes with what each one cost, and the cache hit rate: a low rate means every run pays to rebuild its context.
- Decisions your bots log (approved, rejected, bug, ...) with the reasons for rejections, and the cost per decision.
- **Where the money goes**: each Claude Code run's exact cost split over what its context held (start-up context, shell output per command, files read, subagents, ...).
- **Optimize**: savings ideas ranked by money, with steps, and **Did it work?** to compare cost per run before and after each change you note.
- **Replay** one Claude Code run call by call.
- **Context**: what Claude Code loads in every session (skills, agents, MCP servers, hook text), what it costs to open a session, which entries the sessions used or never called, and what is installed: plugins open to what they bring.
- Amounts in **any currency**, each run at its own day's exchange rate.
- English, or Portuguese when Orca runs in Portuguese.

## Start here: make your bot log its decisions

Costs work out of the box, like in any cost tracker. What this plugin adds is **what each bot decided and what that decision cost**: approvals, rejections with their reasons, and runs that found nothing to do. That part needs your bot to write one line per decision in `<bot or workspace folder>/.orca-metrics/decisions.jsonl`:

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

## Works best with Claude Code

| | Claude Code | Other agents (Codex, Grok, Cursor, ...) |
|---|---|---|
| Cost | **Exact**, read from its transcripts in `~/.claude/projects` (`CLAUDE_CONFIG_DIR` is honored) | **Estimated**: tokens × a price per 1M tokens you set in Settings, shown with `~` |
| Time | Active time the agent worked | From session start to its last update |
| Runs with nothing to do | Detected from the final reply | Not available |
| Tokens | Split into fresh input, output, cache read and cache write, each with its USD share, and the cache hit rate | Total only |
| Where the money goes, savings ideas, replay | Yes | Not available |
| History | Every transcript in the workspace's Claude folder, even runs Orca no longer lists | What Orca lists (archived by the plugin) |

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
- its own storage (your settings, the session archive and exchange rates).

Network: none with USD. With another currency, the worker asks `api.frankfurter.dev` for daily rates, sending only the currency code and a date range.

## Where the money goes

Every model call re-reads its whole context. For each Claude Code run, the plugin follows what entered the context between calls (a command's output, a file read, a prompt, a tool list, the model's own earlier output) and prices each call: what the call added pays the cache write, what it carried over pays the cache read, and output pays the output rate. The parts are then scaled to the run's exact cost, so they always add up to it. Subagents (`<run>/subagents/*.jsonl`) are priced the same way and shown as one line per subagent type. **Paid again** is what blocks cost after the call that brought them in.

## Optimize and Did it work?

Ideas such as *keep the cache warm between runs* (the first call of a run rewrites the whole start-up context when the previous run was longer ago than the cache lives), *check for work before starting the model*, *print less of each file* or *ask GitHub for less*, each with what that part costs now and a rough saving. Note each change you make; **Did it work?** compares the average cost per run in the 3 days before and after it.

## Replay

Pick a Claude Code run: one row per model call with its context size, cost and the largest blocks it added; compactions are marked.

## Context tab

What every Claude Code session loads before you type, read from the listing records Claude Code writes to its transcript: the exact size of the first call, split by skill, agent, MCP server and hook text (an estimate by text size, 4 characters per token), with its share of the start-up cost. Per entry: in how many sessions it was loaded and called, calls by the model apart from slash commands you typed. **Show** all, used or unused entries and **sort** by most or least spent, most spent on use or most called. Each entry shows what opening costs (its share of the start-up context) apart from what its calls cost (what their results brought into the context, from each chat's split). Click an entry the sessions called to see what the calls did (MCP tools, agent tasks, skill arguments) and in which chats, dearest first. Installed entries are read by name from `~/.claude`, `~/.claude.json` and the projects' `.claude` and `.mcp.json`; an entry not found there is shown without a claim, because Claude.ai, Orca and managed settings add their own. Sessions from Claude Code versions without these records show as no data, never as unused. Facts only: it changes nothing.

## Settings tab

- **What to track**: defaults to your Orca bots (`~/.orca/bots/*`); with no bots, every workspace. Check any workspace you want.
- **Agents and prices**: uncheck an agent to leave it out; set USD per 1M tokens for agents without an exact cost.
- **Currency**: USD by default. Any other currency uses the European Central Bank's daily reference rate for each run's day (weekends and holidays use the last business day), cached locally; or type a fixed rate.
- **Runs with nothing to do**: a regex matched against the start of a Claude Code session's final reply. The default catches `nothing`, `no ` and `none`, plus the Portuguese `nada` and `nenhum`. Change it to fit how your bot answers when there is no work.

Orca lists at most 200 sessions per workspace, so the plugin keeps every session it has seen in its own storage, and for Claude Code it also reads every transcript in the workspace's Claude folder. For other agents, open the panel at least every couple of weeks so busy bots do not lose history.

## Develop

```sh
orca plugin dev watch . --check
orca plugin test . --json
```

The store images in `store/` come from demo data (`demo/` and the sessions in `src/panel.check.ts`), never from real bots. The panel is an html panel, which `orca plugin shot --scenario` does not render, so feed it those sessions, hide Orca's window, shoot the three views listed in `store/build.py`, then run `python3 store/build.py` (needs Pillow).

## Credits

The context attribution, the transcript reading and the savings idea rules are adapted from [ngoclinh93qt/orca-bot-metrics](https://github.com/ngoclinh93qt/orca-bot-metrics) (MIT), which goes deeper on tokens; this plugin prices them in money and adds decisions, weekly and monthly reports and currencies. The Context tab follows the idea of [brodesigns/orca-skill-usage](https://github.com/brodesigns/orca-skill-usage) (MIT), reading sizes from the transcripts instead of the disk.

## License

MIT
