# Review jobs

<!-- Managed by herdr-factory {{kitVersion}}. Project rules: factory/local/factory-manager.md -->

Read this for `/factory review`, a `findings ready` report, a job in the findings check and an
escalate of a review job (`F<n> open` lines, or the gate's `findings.md no longer matches`).

## /factory review <targets> <request>

A **review job** audits existing code (a folder, a file, a glob or a git range such as
`A^..A`). The leading words that are a path or a range are the targets (unsure: ask):
`factory job new --review <target> [--review <target>…] "<request>"`, then start it as for
`/factory <feature>`.

## findings check

After `factory hold <id> findings check`: from `JOB/findings.md` show each finding in one line
(id, severity, lanes, file, short problem, proposed decision: `fix` for changes and polish,
`backlog` for follow-ups) and the path. Set the human's changes with
`factory findings <id> F<n>=fix|backlog|drop` (several in one call), then `factory approve <id>`
sends the lead `go` and locks the decisions (`approvedFix` on the board: `factory findings`
refuses changes from then on). With a `fix` finding the job builds it (spec, plan, build, review
rounds); without one it ends audit only. To audit again (other lanes, more paths):
`/factory rework <id> <note>`.

## escalate of a review job

`decision.md` also lists each fix finding still open as `- F<n> open – …`: show them; the human
answers with `/factory rework <id> <note>`, the note says per finding: fix it, or move it to the
backlog. For each finding the note moves add it to the call:
`factory rework <id> <file> F<n>=backlog` (or `=drop`). The gate's `findings.md no longer
matches` escalation is answered the same way.
