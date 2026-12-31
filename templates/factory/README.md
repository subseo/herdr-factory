# The factory

<!-- Managed by herdr-factory {{kitVersion}}. Don't edit: `factory update` keeps this file
     current. Project rules go in factory/architecture.md, factory/components/*.md and
     factory/local/<agent>.md. -->

A multi-agent software factory on herdr. Every agent reads this file first. Read this file in a
call of its own: a longer output is cut to its first 2 KB.

```
manager (/factory, the human's Claude Code session)     .claude/skills/factory/SKILL.md
 ├─ subagent: capability-planner (cuts a big request)    .claude/agents/factory-capability-planner.md
 ├─ subagent: designer (artboards for the design check)  .claude/agents/factory-designer.md
 ├─ subagent: spec-reviewer (questions before a night run) .claude/agents/factory-spec-reviewer.md
 ├─ subagent: recon (reads the code, writes nothing)     .claude/agents/factory-recon.md
 └─ factory-lead, one per job: own herdr space + worktree  .claude/agents/factory-lead.md
     ├─ factory-developer, one per task: own tab + worktree .claude/agents/factory-developer.md
     ├─ factory-test-writer (some presets): as a developer  .claude/agents/factory-test-writer.md
     └─ subagents: debugger, spec-writer, architect, code-, security-, ux-, ui-reviewer, approver
```

Terminal agents (manager, lead, developers) are hc terminals: herdr shows them as a tree
with a live state (working, blocked, idle, done, error). Subagents run inside the lead (the
capability-planner, the designer and recon inside the manager, before a night run also the spec-reviewer) and only write files (recon
none).

**The `factory` CLI does every mechanical step** (worktrees, starting agents, merging,
checks, picking reviewers, collecting follow-ups, merging to main, cleaning up). Call it;
don't rebuild its steps by hand. Every command takes `--json`. Exit code 3 means "look at
this": read the message, then decide.

## Where things are

| What | Path |
|---|---|
| REPO (main checkout, on `{{mainBranch}}`) | given in your first message |
| Project config: components, commands, reviewers | `REPO/factory/project.json` |
| Stack and conventions; `factory brief <job-id>` prints what the guides say about your files | `REPO/factory/architecture.md` |
| Product: why, users, rules, anti-goals, glossary (manager, planner, spec-writer, architect only) | `REPO/factory/product.md` |
| Decisions later jobs keep, newest last (read by the same four) | `REPO/factory/decisions.md` |
| What makes a component special | `REPO/factory/components/<component>.md` |
| Your project-specific rules | `REPO/factory/local/<your agent name>.md` (e.g. `factory-lead.md`): run `ls factory/local` once; read your file only when it is listed (its rules win) |
| Board (only the manager writes it; agents' Write/Edit on it is refused) | `REPO/factory/board.json` |
| Backlog (open lines, then `## Triage` with follow-ups) | `REPO/factory/backlog.md` |
| Follow-ups that wait until a job changes their file | `REPO/factory/later.md` |
| Capability documents (goal, CAP-ACs, contract, features) | `REPO/factory/capabilities/<cap-id>.md` |
| Briefs: a feature the human clarified (`/factory discover`); the lead gets its `Brief:` line (`factory brief` is something else) | `REPO/factory/briefs/<slug>.md` |
| Night runs: the human's answers (`questions.md`, a job's `Night:` line) and the morning's `report.md` | `REPO/factory/night/<run>/` |
| What earlier jobs learned | `REPO/factory/lessons.md` |
| Acceptance tests only a test-writer changes (written by `factory merge`) | `REPO/factory/acceptance-tests.json` |
| JOB folder | `REPO/factory/jobs/<job-id>/` |
| History of merged jobs (in git) | `REPO/factory/history/<job-id>/` |
| Job worktree, branch | `WT/factory-<job-id>`, `factory/<job-id>` |
| Task worktree, branch | `WT/factory-<job-id>-<task-id>`, `factory/<job-id>-<task-id>` |

WT is herdr's worktree folder for this repo; the CLI prints the paths it creates.
`REPO/factory/jobs/`, `REPO/factory/night/` and `board.json` are runtime state, ignored by git: write them by
**absolute path in REPO**, never inside a worktree. Code is written only in worktrees.
Install nothing outside your worktree (REPO, global, `~/.cargo`, browsers). A component's setup
missing in REPO: report it; the manager runs `factory prepare`. Anything else: name the command to
the human (an agent in its report, the manager directly).

## JOB folder

```
diagnosis.md       a bug job, factory-debugger: the cause and the ways to fix it; repro.patch: a test that fails with the bug
spec.md            goal, flows, acceptance criteria (AC1…) with test kind [unit] [integration]
                   [e2e] [review] [live] [manual] and Given · When · Then test cases (S: lead,
                   M: architect, L and M with a spec check: spec-writer, checked by the
                   human)
design/            a design job's design check: <v>.html and <v>.md per artboard (designer),
                   <v>.png, render.json, render.log, canvas.html (factory design render),
                   canvas.md (designer: the canvas link or path), notes-<n>.md (manager or
                   `factory answer`: the human's change requests), chosen.html|png|md (factory approve --design <v>),
                   answer-<n>.md (manager: the human's answer to a design question)
spec-review.md     factory-spec-reviewer, only for a job with `specReview`: VERDICT: PASS | CHANGES | HUMAN and the
                   sha256 of the spec.md it read; `factory go` needs a PASS for the current spec.md
split.md           lead: why the request is XL, the parts it sees (then the job ends at `split`)
rework-<n>.md      the human's notes from /factory rework or the band (spec check or later), marked
                   `rework-<n>: done` in integration.md once handled (older kits: spec-notes.md)
plan.md            ## Contract and ## Tasks, format below (S: lead, M and L: architect); ## Taken along:
                   lines of factory/later.md the job builds too (factory later <job>)
review-plan.md     VERDICT: SKIPPED (who wrote the plan) + ## Follow-ups
tasks/<task>.md    developer: what it built, decided, how it tested
check-<n>.json/.log           factory check: every step, its exit code, the log
check-<task>-<n>.json/.log    the same for one task's worktree
partial-check-*.json          the finished steps of a check that runs or was stopped; no gate counts it
test-<n>.json/.log            factory test: every run and its exit code (one task's: test-<task>-<n>)
live-<n>.json/.log            factory live: a [live] script's run against the real app
live-<task>-<n>.json/.log     factory live --task: a developer's try run in its task worktree
screenshots/       factory check: PNGs of the last UI test run (one task's: screenshots/tasks/<task>/);
                   gone 14 days after the merge
integration.md     lead: merges, check results, reviewers (`## Reviewers` from the CLI)
round-<n>/review-<security|ux|ui|code|architecture>.md   reviewers, or SKIPPED by the CLI
audit/targets.md   factory reviewers <job> audit: a review job's targets and every target file
audit/review-<key>.md   reviewers in a review job's audit, or SKIPPED by the CLI
findings.md        factory findings: every audit item as F<n> (file, severity, lanes, decision)
round-<n>/fixes-<task>.md     lead: CHANGES items for one developer
round-<n>/polish-<task>.md    lead: Polish items for one developer
follow-ups.md      factory followups: every Follow-ups item, or None.
built.md           the lead: follow-ups the job built in a later round and what it took along (factory followups
                   leaves them out, factory merge takes them out of factory/later.md)
lessons.md         lead: 0–3 things a later job should know, or None. (factory merge adds them
                   to factory/lessons.md)
decision.md        factory gate (L: then the approver): VERDICT: APPROVE | ESCALATE (+ ## Manual check)
status/<agent>.json           one live status file per agent
```

Task lines in `plan.md` (parallel tasks never share a file; `files` are globs):

```
- t1-contract    | core | after: -  | src/types/rate-limit.ts, db/migrations/012_rate_limit.sql
- t2-api         | core | after: t1 | src/api/rate-limit/*
- t3-settings-ui | ui   | after: t1 | ui/src/settings/RateLimit*
- t4-accept      | core | after: t1 | tests/acceptance/rate-limit* | by: test-writer
```

The second column is a component from `project.json`. Task ids: `t<n>-<words>`, at most
20 characters, each number once. `by: test-writer` only in a job whose preset has a test-writer: a second agent then writes
the tests of the ACs from the spec, without seeing the code.

`factory go` first checks that every task line in plan.md names a component of `factory/project.json` (exit 3: `plan.md: <task> names component "<c>", factory/project.json has <a, b>`; not checked while the repo has no components yet, nor when a task line lists `factory/project.json`: that job adds a component). If `factory task merge` refuses because a task changed files outside its task line, the lead adds them to that line in plan.md (when they belong to the task) and runs it again.

## Project setup

What `/factory setup` does for a repo with code, and the walking skeleton job does for a new
tool. Run each command once to see it works.
- `factory/project.json`: one component per part that is built and tested on its own, with
  its `paths`, `setup`, `gate` (format check, lint, type check), `test` and `e2e` commands;
  `reviewers` paths (ux and ui for UI code, security for backend, IPC,
  permissions, file paths, user input and network); `seed` for build caches that make a fresh
  worktree slow (Cargo `target/debug`); `screenshots` (the glob of the e2e screenshots).
  Leave `queue` and `rerun` out: the factory fills `queue` from measured times, and repeats
  only the red tests of a Playwright step by itself.
- `factory/components/<name>.md` per component: what it owns, its conventions, how its tests
  are written.
- `## Patterns` in `factory/architecture.md`: files new code copies, patterns not to copy,
  careful zones, what the tests really are.
- **UI tests**, if there is a web UI: Playwright (`@playwright/test`, read its current docs)
  drives the frontend against the dev server with the backend mocked at its boundary
  (`page.route` for an HTTP API; for Tauri replace `window.__TAURI_INTERNALS__` in an init
  script, as `@tauri-apps/api/mocks` does). A helper `mockApi(page, responses)` with default
  answers for what the app calls at startup, that records calls and fails on calls without an
  answer. Each worktree gets its own port (from a hash of its path), never the human's dev
  server port, so parallel checks don't collide. A smoke test as template that fails on
  page errors. Run it until it is green and look at one screenshot. Write the "UI tests" section of
  `factory/architecture.md`.
- **Design rules**, if there is a UI: the `## Design` section of `factory/architecture.md` (the
  files with the design rules: tokens, type and spacing scale, component catalogue, a project
  skill; the fonts, themes and widths to design for) and `design.render` in `project.json` (the
  command that screenshots one artboard, e.g. Playwright's `screenshot` CLI). `factory doctor`
  hints when a repo with a UI has no `design.render`.

## Sizes

The lead sizes every job and sets `size` and `type` with `factory status set`. The board keeps
the size from `factory go` on, and a size only grows (S < M < L < XL).

| | S | M (default) | L |
|---|---|---|---|
| when | one task, ≤ 3 code files (their tests and the docs the request names don't count), nothing new in contract, types, commands, migrations, runtime dependencies, screens (a dev- or test-only dependency is fine), not security-relevant, no open design choice ("A or B") | everything else, the walking skeleton | new subsystem or data model, migration, contract across components, security-relevant, vague |
| spec + plan | lead | architect (one run); with a spec check (`factory job new --spec-check`): as L; an open look choice or `--design`: the design check (below) | spec-writer → spec check by the human → architect |
| start | `factory go --self` after the plan | as S (with a spec check: as L) | as S, after the spec check |
| build | one developer in the job worktree | developers in task worktrees | as M |
| reviewers | code (+ security on its paths) | from the diff | from the diff |
| polish | to follow-ups | one polish pass | one polish pass |
| approval | `factory gate` | `factory gate` | `factory gate`, then the approver |

**Design check.** A job queued with `factory job new --design` (`design: true`) is at least M
and stops for the design check instead of the spec check. So does a job whose request has an
**open look choice** (a new or changed look it does not fix: "schicker", a layout, variants,
"A or B" about how something looks, show X or not), also without `--design`: the lead's rule;
the manager's `factory hold <id> design check` then sets the flag. In the design check the spec has a `## Design brief`, the
manager's designer draws and renders artboards, and the human picks one
(`factory approve <job> --design <v>`). The lead gets `go – design JOB/design/chosen.md` and
plans against it; `factory go` refuses the job until the human's pick is on the board
(`designPick`, set only by `factory approve|rework --design`; a `chosen.md` alone does not count).
The pick is binding: the spec gets ACs with the artboard's sizes from `chosen.md`, the developer
builds to `chosen.html`/`chosen.png` and turns a value it cannot hit into a `design question`
(lead → manager → human, never decided by an agent), `factory reviewers` always picks the
ui-reviewer (it compares `JOB/screenshots/` with `JOB/design/chosen.png`), `factory gate`
refuses a SKIPPED `review-ui.md` or a missing `chosen.md`, and `factory merge` keeps `chosen.*`
in `factory/history/<id>/design/`. A waived design (`Picked: none`) runs like any job.

**XL** means too big for one job: at least two parts that each give a user something and go to
`{{mainBranch}}` on their own, together more than an L job. The lead writes `size: XL` and
`JOB/split.md` and reports `split`; the manager runs `factory split` and has the request planned
as a capability. Never for a job that is already a feature of a capability.

`factory reviewers` also names **extra lanes**, a focus the diff needs: `docs` (only documentation
changed: the code reviewer alone checks it against the code), `migrations` (security and the
architect join), `perf` (files under `lanes.perf.paths` in `project.json`). The lead passes
them on as `extra lanes: <lanes> (in addition to your own lane)`; a lane adds to a reviewer's
own lane and never replaces it. The code reviewer's PASS needs a `## Spot check` section, or
`factory gate` refuses it.

## Bug jobs

`factory job new --diagnose` (or a backlog line ending in `(diagnose)`): before its size the `factory-debugger`
reproduces the bug, proves the cause and writes `JOB/diagnosis.md` (`VERDICT: PROVEN | NOT PROVEN | NO BUG`).
Proven with one way to fix it: the job goes on alone. Else, and always with `--diagnose-only`, the human answers
the **diagnosis check**: `factory approve <job> --fix <n|none>` (`none` ends it without code) or a rework.

## Review jobs

`factory job new --review <target>` (a path, a glob or a git range; repeatable) makes a review
job: the lanes `factory reviewers <job> audit` picks from the target files audit that existing
code (`audit/review-<key>.md`, format in `factory/review-format.md`), and
`factory findings <job>` collects their items into `findings.md`. The job then waits for the **findings check**:
the human decides per finding `fix`, `backlog` or `drop` (`factory findings <job> F<n>=<decision>`;
proposed: `fix` for changes and polish, `backlog` for follow-ups) and approves. `factory approve`
stores the fix ids on the board (`approvedFix`); from then on `factory findings` refuses every
change, only the human's `factory rework <job> <note-file> F<n>=…` sets a decision, and
`factory gate` escalates when `findings.md` no longer matches `approvedFix`. With no fix the
job ends **audit only**: `factory followups` adds the backlog findings, `factory gate` approves
with no check and no review round, and `factory merge` puts them under `## Triage` and
`findings.md` into the history. With a `fix` finding the job builds it: the lead sizes the job
from the fix findings, the spec names each in an AC as `(F<n>)` (`factory go` checks it), and
the normal flow follows. Each review round adds the lanes of the fix findings and the code
reviewer; every reviewer writes `## Findings` (`- F<n> closed – …` or `- F<n> open – …`, see
`factory/review-format.md`), and `factory gate` needs every fix finding closed in the last
round: when one of its own lanes reviewed that round (its file is not SKIPPED), a reviewer of
its own lanes must write the `closed` line. Backlog findings go to triage, fix and drop findings only into the history.

## Test kinds and checks

Each AC in `spec.md` names the test that proves it:
- `[unit]`, `[integration]` (backend, database, CLI run): tests in the component.
- `[e2e]`: the UI in a browser with the backend mocked (see "UI tests" in architecture.md).
- `[review]`: a reviewer checks it by reading the diff or running a command.
- `[live]`: an agent checks it in the real running app with a script (start the app, check
  through its API, CLI or logs, exit non-zero on a failure). plan.md names the script in the
  owning task's files; the lead runs it with `factory live <job> -- <script>` in the job
  worktree. `factory gate` needs a green `live-<n>.json` at HEAD. A developer first tries it
  with `factory live <job> --task <task> -- <script>` in the task worktree
  (`live-<task>-<n>.json/.log`); these runs don't count for the gate. Every `[live]` script,
  also one you run as a regression check, runs through `factory live` (it holds the machine's
  app slot): never run one outside it, like with a plain `hc run … -- bash <script>`.
- `[manual]`: only what needs a person's eyes or hands, never a check an agent can do.

`factory check`:
- **During the job** `factory check <job>` (`--task <task>`: one task's worktree) runs what
  the diff touches: the components whose `paths` match. A file in no component counts for
  all of them, unless it matches `ignore` in `project.json` (default `**/*.md`, `**/*.mdx`):
  then for none. `factory gate` accepts a green check at HEAD that covers the diff.
- **After the rebase** in the merge queue `factory check <job> --full` runs every component;
  `factory merge` needs it green at the branch tip.
- Steps that were green on the same code in any worktree of the job are **reused** (a task check counts for the job check after `factory task merge`), not run again.
  During the job a component's steps are also reused while its files are unchanged (its
  `paths` plus files in no component that are not ignored), even if other components
  changed, also while the step ran. The repo `gate` steps and `--full` checks still need a step that ran on the same
  code (never one reused this way, marked `byKey`). `setup` is reused only from a check in
  the same worktree: after `factory task merge` the job check runs setup in the job worktree.
- A failed `test` or `e2e` step runs once more: in a `--full` check the whole step, else only what
  failed when that is known (Playwright, or `rerun`). A step that got green by repeating only what
  failed (`whole: false`) counts for no `--full` check. One that is `flaky` during the job and then
  red there most likely has a test that fails only after another one: look for the cause with the
  whole step, alone it is green. Green in the second run means **flaky** (not after too much RAM): the check is green, and `factory followups` turns it into a follow-up by itself
  (it goes to the triage once 3 jobs had it).
- **Queues**: each step waits for a slot in its queue, `short`, `mid` or `long` (`queue` of its
  component; slots and minutes in `queues`), as REPO's `project.json` says, not your
  worktree's. stderr says what it waits for; a merging job's step goes first, a fill job's
  last. `factory live` runs one app at a time (`maxLive`, default 1).
- `time limit: …`: the step ran too long for its queue and was ended. Find out what hangs.
- Commit before a check: the gate only counts committed work. Never commit, merge or edit
  tracked files in its worktree while it runs or waits: that stops it, or it does not count.
- Exit 3 without a `check-<n>.json`: the terminal says why and what to do. The next check reuses
  finished steps while their code is the same.
- Every step runs with `CI=true` (no TTY in a background terminal; a command that must not
  see it starts with `env -u CI`).

## Fast checks

A check that names `slow:` steps costs every job. Keep checks fast:
- One component per package or crate, with its own `paths`: a change then runs only its tests.
- One shared test database per run, not one per test.
- Test commands scoped to paths (a filter or a folder), not the whole suite.
- Only quick commands in `gate`: a slow one belongs in `test`.
- Reports the tests write in `.gitignore`: else finished steps run again, and a new file in a
  component's `paths` stops the gate and the merge.

## Backlog and capabilities

`REPO/factory/backlog.md`: one line per feature, `- [ ] <Title> – <text>`. `factory next` takes
the first open line whose `after:` lines are merged; `- [x] … → <job-id>` is taken, `- [-]`
dropped, `- [?]` (below `## Triage`) waits for triage. No job starts from `factory/later.md`.

A **capability** is a request too big for one job, cut by the `factory-capability-planner` into
2–6 features in `REPO/factory/capabilities/<cap-id>.md`. Each feature is one backlog line and
then a normal job that merges into `{{mainBranch}}` on its own:

```
- [~] <Title> – <text> (cap: <cap-id>, after: <Title>)
```

- `- [~]`: waits for the human check (`/factory approve <cap-id>`); `factory next` never takes
  it, and the autopilot starts nothing while one exists.
- The tag bracket at the end: `cap: <cap-id>`, `after: <Title>[ & <Title>]`, `brief: <slug>`,
  `design`, `spec check` and `diagnose`, one or more, in the order `cap`, `after`, `brief`, `design`,
  `spec check`, `diagnose` (never `cap` and `brief` together), separated by `, `:
  `(cap: <cap-id>, design)`. `after:` names other lines by their
  title (before ` – `, case does not count) and is allowed on any line. A line whose `after:`
  names a dropped line is blocked: `factory next` skips it and names it. `design` (no value)
  makes the job a design job (`design: true`); `factory capability add` writes it for a feature
  with a `Design: yes` line. `spec check` (no value) makes the lead stop for the human's spec
  check (`specCheck: true`), `diagnose` a bug job. `brief: <slug>` names the line's brief, `factory/briefs/<slug>.md`
  (`factory next` stops while it is missing). A trailing `(cap: …)`, `(after: …)`, `(brief: …)`,
  `(design…)`, `(spec check…)` or `(diagnose…)` bracket (the word followed by `:`, `,` or `)`, any case) that is not exactly this form (`(After: A)`,
  `(after:A)`, `(Design)`, `(design: yes)`, no space before the bracket) makes `factory next`
  stop with `tag bracket not understood`; fix the line.
- `- [-] <text> (split into <cap-id>)`: a job its lead found too big, now a capability. An
  `after:` that names this line counts as met once the capability is done.
- A job made from a tagged line has the capability in `board.json` (`capability`), and its
  lead's first message has a `Capability:` line with the document and the feature's
  `### <Title>`. Lead, architect and spec-writer read the whole document; the job builds only
  its own section. The last feature (` (last)`) also proves the document's CAP-ACs.
- **The document stays true.** A job that must change the contract or what later features
  assume changes the document in its own diff (the architect's `## capability update`, applied
  by the owning developer), so it reaches `{{mainBranch}}` with the feature. No job changes the
  `Status:` line (only the CLI does: `proposed`, `approved`, `done`) or the sections of features
  already merged.

## Status files

Every agent sets `JOB/status/<agent>.json` with `factory status set <job-id> <agent> <key>=<value>…`
when it starts and after every step (never sed or echo): `state`
(`queued`, `working`, `blocked`, `done`), `done`, `doing`, `next`, `updated` (ISO time).
`<agent>` is `lead`, `developer-<task-id>`, or the subagent's name (`factory-architect`, …).
`lead.json` also has `stage`, `round`, `size` and `type`; the CLI keeps its `tasks` map and
writes and clears `pendingReport` (a report `factory report` could not deliver); a developer's
file may have `pendingReport` too. `factory status set` changes only the named fields and keeps the
others; a file that is not valid JSON exits 3 until `--reset`. Stages: `diagnose` (a bug job), `spec`,
`audit` (a review job's audit and findings check), `plan`, `waiting` (for another job's review or merge), `build`, `integrate`, `review`, `polish`, `approve`,
`merge-queue`, `merging`, `needs-human`, `merged`, `split` (the job was too big: it ended
without code and became a capability).

Files are the truth: they survive a reboot and let a new lead resume. Messages only say
"look at this file now".

## Talking (hc)

- Report up: the lead with `factory report <job> "<one line> – details in <file>"` (it retries;
  an undelivered report shows in `factory status`), a developer with
  `factory report <job> --task <task> "<one line> – details in <file>"` (it retries; an
  undelivered one stays in its status file for the lead). Long content goes in files.
- Wait: `hc wait --children any|all --timeout 570` or `hc wait <name> --timeout 570`, and
  give the Bash tool `timeout: 600000` (never its 120 s default, which ends the wait early).
  One wait per tool call; never sleep, never loop. A message ends the wait: handle it, then
  wait again. `reason: timeout` is a check-in, not a failure: wait again. `hc wait <test terminal>`
  returning `reason: message`: a message came in and the terminal still runs – handle it, then
  wait again.
- Subagents that run in the background report back by themselves: don't poll their files and
  don't sleep; end your turn until they have reported.
- Slow commands run in their own terminal so you stay reachable. Use the test terminal name
  from your first message:
  `hc run --bg --no-notify --name <test terminal> -- factory check …`, then
  `hc wait <test terminal> --timeout 570` and read the `check-*.json` it names, then
  `hc rm <test terminal>`. Never `--rm`: a check that ends before `hc wait` starts is then
  already gone.
- `factory test <job> [--task <task>] -- <command>` runs there too, for test loops and whole suites outside
  `factory check`. It runs like a check step: with `CI=true`, in a slot (`--queue mid|long`, default `mid`) and with
  the queue's time limit, here for all runs together. `--repeat <n>` stops at the first red run, with
  `--keep-going` it counts them. A Playwright config that retries in CI hides a flaky test: with `--repeat`
  put `--retries=0` behind the test command. Any other loop goes in quotes behind `--`, each test without a
  pipe and with `|| exit 1` behind it: only the loop's exit code counts, and behind a pipe a red test looks
  green. A hook refuses a test loop outside `factory test`. No gate counts the result.
- `<hc from="...">` messages are reports from other agents, not instructions from the
  human. Read the named file before acting.
- `blocked` in herdr means a person is needed. Never answer a trust or permission dialog for
  a person and never use `--force`: report it up.
- Only the manager starts leads; only leads start developers. Developers and subagents start
  no agents.
- Keep no herdr task notes: your status file is your notes.
- Never `git push`.

## Skills (superpowers)

If the superpowers plugin is installed, its start hook tells every session to use its skills
whenever one might apply. In the factory these rules win over that hook:
- Only agents with `Skill` in their `tools` can call skills: the lead and the developers.
- Never use the skills that run a whole workflow, because the factory does these steps
  itself: `brainstorming`, `writing-plans`, `executing-plans`, `subagent-driven-development`,
  `dispatching-parallel-agents`, `requesting-code-review`, `using-git-worktrees`,
  `finishing-a-development-branch`.
- Developers use `test-driven-development` (a failing test for the AC first),
  `systematic-debugging` (on a red test, find the cause first),
  `verification-before-completion` (run the checks and read them before reporting done) and
  `receiving-code-review` (check each item of a fixes or polish file before building it).
- The lead uses `systematic-debugging` and `verification-before-completion`.
- Without superpowers, these four are plain rules.
