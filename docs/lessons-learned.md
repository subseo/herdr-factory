# Lessons learned

What went wrong in real runs, and what changed. Most numbers come from two of my own projects in December 2026, both apps in
Rust and TypeScript, built by several agents at a time on one Linux machine. Costs are API list prices, not what a
subscription costs. Two projects and one person are no study, so read the numbers as examples. The changes marked
*new* are from 2026-12-28: built, but not yet measured in a real run.

## The numbers

From 122 jobs in the last week of that time:

| | S | M | L |
|---|---|---|---|
| start to merge, median | 70 min | 86 min | 7.7 h |
| time with any activity, median | 50 min | 66 min | 3.5 h |

- 845 checks, 7.6 % of them red. 31 % of the steps were reused instead of run again.
- About 28 % of the jobs had to change something after the first review.
- About 20 $ per job on average.

## The factory was busy with itself

**113 of 122 jobs were follow-ups of earlier jobs, and they took 76 % of the cost.** Some chains went on for eight generations. Each
reviewer wrote down what it saw beside the job, the manager turned part of it into jobs, and the free slots were always full.
Much of it was useful. But nobody had decided that it was more important than the next feature.

*Changed (new):* only proven bugs and security problems become jobs. The rest [waits](concepts.md#follow-ups-wait).

## Most of the time nothing happened

**For 62 % of their time the jobs stood still**: 495 of 798 hours. The largest parts were approvals and the way through the merge
queue (129 h), approvals of a spec or design (122 h), and waiting for another job (about 90 h). Faster models would have changed little.

*Still open.* This is what was left although a waiting job already freed its slot, questions already showed up above the prompt with one key to answer,
and a [night run](manual.md#night-run) already asked its questions in the evening.

## The tests waited, not the machine

In two days checks waited **38 hours** for a free slot, while the processor was mostly idle. One slot covered a whole check, so a formatter waited
behind a ten-minute suite. One red test repeated everything, although in the median exactly one test had failed.

*Changed:* [three queues](concepts.md#tests-are-the-scarce-resource), a repeat of only the red tests (for Playwright), time limits. The wait per
check fell from 3.9 to 1.0 minutes.

## A clean-up made the tests slower, and nobody saw it

Agents' builds and caches in `/tmp` had filled the RAM, so each job got its temp folder on disk. I measured the tests before: hardly any
difference. But the machine was idle then. With several jobs at work the same test program took 143 seconds on disk and 48 in RAM, another
one 141 and 71. They make many small git repos. UI tests showed no clear difference.

Nothing was red, the checks only got slower, and new tests were an easy explanation. It took four days and an analysis of the check times to see it.

*Changed (2026-12-30, not yet measured in a real run):* [test steps work in RAM](manual.md#temp-folders-and-old-data) while they run, with a
size limit. Everything else stays on disk. The pattern: measure under the load you really have, and compare the times of the same step over weeks.

## A guard can be tested in halves and still be open

The size limit above had tests: one for "too big is noticed", one for "a command can be ended". A reviewer took out the one argument that connects
both, and every test stayed green. The limit worked, but any later change could have switched it off without a word. Of 42 small faults the
reviewer built in, 11 went unnoticed.

*Changed:* one test goes the whole way: a step takes too much, is ended, and is green on disk. For a guard, take out a line and look whether
a test turns red.

## An agent ended my whole session

A developer agent wanted to test whether its script cleans up after an abort:

```sh
pg=$(pgrep -f 'some script' | head -1); g=$(ps -o pgid= $pg | tr -d ' ')
kill -TERM -- -$g
```

`pgrep` found nothing. With an empty variable `ps` listed every process. Without quotes, `-$g` became a long list
of targets. The desktop session and all agents were gone within moments.

*Changed:* a hook denies this form of `kill` and names the safe one. After a restart jobs wait until you let them go on. The honest
lesson: agents with your user's rights can do what you can do.

## Silent failures are the expensive ones

- After a reboot the leads came back **without the settings for their reviewers**. 15 code reviews in 9 jobs ran on a smaller model than
  chosen. Nothing was red.
- Agents were told to read the project guide. The tool cut long output, and **code reviewers got 6 % of it, developers 11 %**.
  They did not complain.
- One night the factory stood still for 3.5 hours. The message "ready to merge" never reached the manager, most likely because a dialog of the tool was open and
  swallowed it. The sender saw "sent". A second job stood still because its lead ended its turn while a reviewer still worked.
  Nobody reported it; I found out in the morning.

*Changed:* `factory watch` tells the manager about jobs that stand still. *New:* the CLI starts leads again with their models, and `factory brief` gives
out rules in pages. The pattern: check that something *arrived*, not that it was sent.

## A prompt is not a rule

Agents follow instructions most of the time. For the rest:

- What an agent can write, it can write wrongly. Facts for a decision come [from the CLI](concepts.md#a-gate-that-computes).
- "Wait for the message, don't poll" was in the prompt, and agents still wrote `sleep` loops.
- Every rule costs tokens in every job. When a command can enforce it, the sentence can go.

## Green tests, broken feature

A chat with an external model provider failed. One job fixed it by guessing, against a stub, with green tests. The chat still failed. The next
job called the real provider and found the cause: an event the stub did not know.

The tool for this was already there: a spec can mark a criterion as `[live]`, and the gate then wants a green run against the real thing. It only helps when someone
thinks of it. For anything that talks to a foreign service, assume that the stub is wrong.

## Manual checks were rarely worth it

In one run I did 13 manual checks and found no bug. Each one blocked a job until I had time.

*Changed:* a manual check is only for what no test can see.

## More effort did not show

Jobs with high reasoning effort got about as many change requests in the first review as jobs with low effort: 43 % and 45 % at size L, 16 %
and 14 % at size M. The jobs differed, so this is a hint and not a result. Low is the default here.

## Subagents may inherit everything

With one harness, subagents started with the lead's whole conversation. That was about three quarters of their input
tokens, and reviewers knew the lead's opinion before they looked at the code. Check what a subagent gets at its start.

## What worked from the start

- One worktree per task. When two branches did conflict, a developer solved it in minutes.
- The security reviewer. It was the most useful one for its cost.
- A test that shows the bug before the fix.
- Files instead of memory. After the crash above, no committed work was lost.
