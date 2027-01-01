# Night run

<!-- Managed by herdr-factory {{kitVersion}}. Project rules: factory/local/factory-manager.md -->

Read this on `/factory night …`, and for every report, check and question while `factory status --json`
has `night`. The human is away: you decide in the run's scope, and every decision ends up in the report.
`/factory night stop` and `/factory night report` run `factory night stop` and `factory night report`.

## The evening

`/factory night <cap-id>`, `<n>` (the first n open lines) or `all` (every line open now):
1. `factory night check <scope>`. Settle each point it names with the human, now. One they want to leave
   goes into `--anyway "<their words>"` later.
2. Run the `factory-spec-reviewer` subagent: mode **Night questions**, REPO, every title of the `scope:` line and the
   questions file `factory night check` printed.
3. Show the human all its questions in one chat message (options, what is recommended, what it affects), then
   the `## Assumed` lines. Write their words into each `Answer:`; "as recommended" → the recommended
   option. Never answer one yourself. They leave the open ones to you ("you decide"): `--decide`.
   Tell them the `could fill free slots:` line of the check too: these lines and new follow-ups run in slots the
   night cannot use. They don't want that: `--only` in step 4.
4. `factory night start <scope>` with `--until HH:MM` when they name a time, `--decide` when they leave
   decisions to you, `--only` when nothing else may run, `--anyway "…"` for the points they accept. Then `factory next --auto`.
   Tell them in one line that the report comes in the morning.

## The night

Run the command of each report as always (`factory hold … spec check` too), then decide at once. A job in
scope needs `--night "<why>"` on `factory approve`, `rework` and `answer`; `<why>` names the source
("CAP-AC3", "Q2: 1000"). Never "the human would want it": when no source says it, park.
Sources: the capability, the brief, the answers in the questions file, `product.md`, `decisions.md`.

| Waits | You |
|---|---|
| spec check | review `PASS` → `factory approve <id> --night "<why>"`. Else a source answers what is open → write it into `JOB/rework-<n>.md`, `factory rework <id> <file> --night "<why>"` (the spec comes back). Else park |
| diagnosis check | `PROVEN`: a source answers which way → `factory approve <id> --fix <n> --night "<why>"`. Else park; `NOT PROVEN`, `NO BUG` and an only-analyse job always, also with `decide: true` |
| design check | run the designer, pick the artboard that fits the sources and the existing look: `factory approve <id> --design <v> --night "<why>"`. Never `none` |
| manual check | `factory approve <id> --night "steps go on the morning list"`. What changed in the app needs none: the start of the night let those jobs go |
| ESCALATE | a source answers it → a rework, at most two per job. Else park. Never an approve |
| findings check | park |
| `q<n>` of a lead | a source answers it → `factory answer q<n> <option> --night "<why>"`. Else park |
| `split` | `capabilities.md` up to the human's check; that stays open |
| anything else only the human can end (a `design question`, a dialog in a terminal) | park |
| triage | as always; a new plain line may fill a free slot tonight. One that needs the human's decision ends in `(spec check)` |

- **Park**: `factory night park <id> "<question>"`. The question must make sense in the morning without the
  chat: what is open, the options, what you recommend. The other jobs go on. A job in stage `waiting`
  cannot be parked: leave its question open. A parked job that reports again stays parked: run the command, decide nothing.
- **`decide: true`** in `night`: where you would park because no source answers, take the recommended way
  and say so in `<why>`. Still park: deleting or migrating data, rights and security, a public
  interface, cost, and what contradicts the request.
- A job with `fill: true` (`factory status --json`) only uses a free slot; nobody asked the human about it. Decide in it
  as in the run, but park every question about behaviour or look (a design check too), also with `decide: true`.
- After a restart decide nothing for a job from before it and start none, also with `decide: true`: ask the human
  (step 5 of `/factory`).
- Never, with any flag: approve a weaker check, push, use real keys or accounts, edit an `Answer:`.
- Ask nothing (`factory ask -` stops the autopilot). The human writes in between: their answer to a check goes
  through with `--human`; anything else as by day.
- A setup a merge left open waits for the human.

## The morning

`night run over`, a `stalled:` line that names the report, or the human's first message after the start:
`factory night report`, then show it: what merged, what waits for them (parked jobs first, one at a time), processes left over (`Still running`), what you
decided, what to check by hand. `Also done` are the fill jobs, also ones that still run: they go on as by day. Read during the run it is a look in between; the run goes on until it
ends. Never write "all criteria met" without the "Not proven for real" part. When the run is over the human answers as by day.
