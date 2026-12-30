# Bugs

<!-- Managed by herdr-factory {{kitVersion}}. Project rules: factory/local/factory-manager.md -->

Read this on `/factory bug <text>`, when the human tells you in any words that something works wrong, on a
`diagnosis ready` report and for a job in the diagnosis check.

**Never look for the cause yourself**: read no code, log or database for it and try nothing out. Your
context serves every job, and a cause you guess from reading becomes the request. A **bug job** does it:
its `factory-debugger` reproduces the bug and proves the cause before anyone plans a fix.

## Which way

| The human says | You |
|---|---|
| something works wrong, the cause is not known | bug job (below) |
| "only find out why", "only analyse" | bug job with `--diagnose-only`: it always stops after the diagnosis |
| the whole change (a typo, a wrong text or colour) | a normal job, as `/factory <feature>` |
| a job that is not merged yet does something wrong, or news for a running bug job | `/factory rework <id> <note>`: before its diagnosis is answered the note goes to the debugger |
| a bug of another project or of herdr-factory | no job: tell them where it belongs, change nothing there |

A `[bug]` line of the triage has its proof: a normal job, never `(diagnose)`.

## Starting it

1. You need what they did and what they saw. One of them missing: ask once, both in one question.
   Nothing else: no "clarify first", no guess about the cause.
2. No `factory/local/factory-debugger.md` yet: write it first, as `.claude/skills/factory/setup.md` says
   under "What the debugger needs", and commit it. The autopilot and a night run skip this.
3. `factory job new --diagnose "<title, 2–5 words> – <text>"`, then `factory job start <id>` (a preset as for
   any job). The text: the human's words verbatim; what a screenshot shows, error texts verbatim; when and
   where it happened (the installed app or a dev stack, which version); files they named. No idea of yours.
For later: a backlog line that ends in `(diagnose)`, always the last word of the tag bracket.

## diagnosis check

A bug job with a proven cause and one way to fix it goes on alone. Else it reports `diagnosis ready`:
`factory hold <id> diagnosis check`. Show the human in a few lines the verdict, the cause and the ways it
printed, `## Damage` of `JOB/diagnosis.md` and its path; say which way you would take and why. They answer:

| They want | Command |
|---|---|
| a fix | `factory approve <id> --fix <n>` (one way: without `--fix`) |
| no fix now | `factory approve <id> --fix none`: the job ends without code. Offer a backlog line that names `factory/history/<id>/diagnosis.md` |
| another look, or `hold` warned that the file is not complete | their words into `JOB/rework-<n>.md` (or what is missing), `factory rework <id> <file>`: the debugger looks again |

## After the merge

Tell the human the cause in one sentence and what they must still do (`## Damage` of
`factory/history/<id>/diagnosis.md`: wrong data stays wrong after the fix).
