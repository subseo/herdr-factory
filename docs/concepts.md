# Concepts

The ideas behind the factory, why they are built this way, and where to find them in the code. You can use most of them without
the rest. The details are in the [manual](manual.md), what led to them is in the [lessons](lessons-learned.md).

## Mechanics belong in a CLI

An agent can create a worktree, start a test run and merge a branch. It costs tokens every time, and it does it slightly
differently every time. In the first version, in one project, about 90 % of the tokens went into coordination and checking.

Now `factory` does them, and a prompt names the command instead of describing the steps:

- One line in a prompt replaces a paragraph of instructions.
- The step has tests. A prompt has none.
- The command can refuse. Exit code 3 means "look at this": the message says what is wrong and the agent decides.
- Every project gets the same factory by `factory update`, not a copy that drifts.

The line between both: if two careful people would always do the same, it is a command. If they could disagree, it is an
agent's work.

*Code: `src/commands/`, one file per command. `src/ctx.js` holds everything that touches the outside world, so tests can replace it.*

## Files are the truth

Agents send each other one line: `004 APPROVE – details in JOB/decision.md`. The content is always in a file, and every agent
writes a status file after every step.

- A message can get lost. A file is still there.
- An agent can die, fill its context or lose its session in a reboot. A new one reads the files and goes on.
- You can read what happened, also weeks later.

The state of all jobs is one JSON file, `factory/board.json`. It is changed under a lock and only by the CLI. A broken board is never read as
an empty one. A database would be possible; so far the file was enough.

*Code: `src/board.js`, `src/lock.js`, `src/status-file.js`.*

## One writer per thing

| Thing | Who changes it |
|---|---|
| `main` | the manager |
| the board | only the CLI, and your decisions only from the manager's terminal |
| the job's branch | its lead |
| a task's worktree | its developer, only the files its task names (a small job has one developer, in the job's worktree) |

So two agents never edit the same place, and you always know whom to ask. The lead writes no code, not even in a small job: an agent that
builds and coordinates does both badly.

## The size decides the process

The lead sizes each job first. The process follows from it:

| | S | M | L |
|---|---|---|---|
| Spec and plan | the lead | an architect | a spec writer, then **you**, then an architect |
| Build | one developer | developers in parallel | developers in parallel |
| Review | code, security where it matters | by what the diff touches | by what the diff touches |
| Decision | the gate | the gate | the gate and an approver |

Between two sizes the larger one wins, and a size only grows. A request that is too big even for L becomes a *capability*: 2 to 6 features that
each merge alone.

*Prompt: `templates/claude/agents/factory-lead.md`. Table in full: [manual](manual.md#sizes-s-m-l).*

## Reviewers follow the diff

A project says once which paths matter to which reviewer. `factory reviewers` then picks from the diff: no UI change, no UI
review. Round 2 runs the code reviewer, and the others only when they asked for changes or their files changed since.

Three rules keep reviews useful:

- **A fixed first line**, `VERDICT: PASS` or `VERDICT: CHANGES`. In 2,355 reviews none was unreadable.
- **Three kinds of findings**: must fix, small polish, later. Without the third kind everything becomes a must.
- **Two rounds, then it goes to the human.** A reviewer that looks for attacks finds a new one every round.

*Code: `src/affected.js`, `src/review-files.js`. Format: `templates/factory/review-format.md`.*

## A gate that computes

Who says that a job is done? Not the agent that wants to be done. `factory gate` recomputes it from the current commit: a green
check that covers what the diff touches, and a passing review from every reviewer the diff needs. So nobody can quietly leave a reviewer out.

The hard part was where the facts come from. At first the gate read a file that the lead writes, so an agent could have marked
the security review as skipped. The [example job](example-job.md) is one step of that repair. The rule that came out of it:

> A step that no agent may skip rests on a field of the board, which only the CLI is meant to write, never on a file in the job's folder.

This has limits. The verdicts and check results themselves are still files in the job's folder, and the hook in front of the board stops the edit tools, not a shell
command. It keeps an agent from cutting a corner. An agent that forges files on purpose gets through.

*Code: `src/commands/gate.js`, `src/commands/reviewers.js`.*

## The merge queue tests what lands

Two jobs that are each green can be broken together. So jobs merge one at a time: bring `main` into the branch, a full check of the
result, then the merge of exactly the commit that was checked. That costs a test run per job, and it is the last line before `main`.

*Code: `src/merge-queue.js`, `src/commands/merge.js`.*

## Tests are the scarce resource

With several jobs the machine runs out before the models do. What helped:

- **Three queues by measured time** (short, mid, long). A formatter never waits behind a ten-minute test suite.
- **Reuse.** A step that was green for exactly this code does not run again.
- **A task's check runs only the UI tests it can concern.** Which source files each test uses is measured in the browser, not guessed
  from names. That can miss something, so a later check runs every test: the job's own and the one before its merge, or with a staging branch the check of that branch. In doubt the task's check does too, as far as its budget allows.
- **A budget for a task's check.** It has five minutes for tests. A longer step runs once in the job's own check instead of once per task, and a red one there
  comes with the names of the tasks that changed its files. The price: some faults show only after the tasks are merged.
- **Repeat only what failed** (by itself for Playwright, elsewhere with a command you name), but never before the merge: there the whole step runs.
- **A time limit on every check step**, and a watch that says when a job stands still.
- **Order by importance.** The job that merges goes first.
- **A microVM per test step**, if you want it. A test then finds a clean machine with fixed cores, a warm build and nothing of the test before it, and leaves nothing. It is made from a copy-on-write disk
  in about a second. Times become comparable, because each step always has the same cores.
- **Expensive tests in the background.** A program, not an agent, runs what the tasks' checks left out, on cores nobody needs, and speaks up only when something is red.
- **Temp files of tests in RAM** (without VMs), only while a test step runs. Tests that make many small files wait for a busy disk, not for the
  processor. RAM is scarcer than disk, so there are limits: a step gets it only when enough is free, a step that takes too much is ended
  and runs again on disk, and the CLI remembers which step that was. When in doubt it is the disk, never a failed check.

*Code: `src/task-budget.js`, `src/queues.js`, `src/slots.js`, `src/check-reuse.js`, `src/rerun.js`, `src/pick-tests.js`, `src/ram-temp.js`, `src/vm-check.js`, `src/vm-pool.js`, `src/runner.js`. All kinds of tests in one table:
[manual](manual.md#checks).*

## Follow-ups wait

Reviewers always find something outside the job. Turned into jobs, their findings kept the factory busy with itself: 113 of 122
jobs came from earlier jobs. Nobody had decided that this work was more important than new features.

Now a follow-up becomes its own job only when it is a proven bug or a security problem. Everything else waits in
a file until a job touches that place anyway. This is new (2026-12-28) and not yet measured in real runs.

*Code: `src/later.js`. Rules: [manual](manual.md#what-becomes-of-follow-ups).*

## Humans decide few things, at once

You are the slowest part, so each stop has to be worth it. The factory asks for:

- the spec of a large job, and the cut of a request that is too big for one,
- a design choice, by picking one of the drafts,
- a bug whose cause is not proven or that can be fixed in several ways,
- a check that only a person can do,
- a change that weakens the checks, or a new setup command,
- a job whose second review still asks for changes, and what to do with the findings of an audit,
- a question no document answers.

A job that waits for you gives its slot free, so the others go on. Before a night run all open questions are collected and
asked in one go.

## Guards in layers

A sentence in a prompt is a request, not a guard. For `git push` there are three layers:

1. The prompt says that agents never push.
2. A hook denies the command. It reads the command text, so it is best effort: each review found a new way to write it.
3. Git itself refuses. In every worktree of the factory the push URL is replaced by one that cannot work.

The third one holds for every push to a named remote, whatever the command looks like. A push to a typed URL, or one that changes the config, gets past it. All three stop
mistakes, not intent. If you need more, you need a sandbox around the agents. This project brings none for Claude Code.

*Code: `templates/claude/hooks/factory-no-push.mjs`, `src/push-guard.js`.*

## Agents get only the rules for their files

A project guide grows. At 90 KB, tools showed agents only its first lines, and hardly any agent read on. `factory brief` puts together the rules for
the files of a task, in pages that fit into one output, and lists the rest by title. Also from 2026-12-28 and not yet measured.

*Code: `src/guide-brief.js`.*

## Models by role

Strong models build, design and look for security problems. Smaller ones coordinate. A preset names a model and an effort for each role,
and the harness can differ: Claude Code builds, Codex reviews. Two companies' models make different mistakes, at least that is the hope; I
have not measured it.

*Code: `src/presets.js`, `src/harness.js`.*
