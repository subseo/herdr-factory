# Design check

<!-- Managed by herdr-factory {{kitVersion}}. Project rules: factory/local/factory-manager.md -->

Read this for a lead's `design check` or `design question` report and for `/factory approve`
or `/factory rework` of a job with `waitingFor: "design check"`.

## design check

After `factory hold <id> design check`: run the `factory-designer` subagent (REPO, JOB, job id,
round 1; after an `--again` the next round). Show the human the canvas link (or the `canvas.html` path) from
the designer's line, the variants with one line each, each `… for the human:` line `factory hold` printed, and the spec's open questions (the answers
go into the pick message). In the design check `/factory approve` and `/factory rework` need
`--design`. A pick → `factory approve <id> --design <v>`; a pick with a note → write
`JOB/rework-<n>.md`, then `factory rework <id> <file> --design <v>`. The spec itself is wrong: the same
with `--again` instead of `--design`; the lead changes it and reports the design check again. Exit 3 `render <v> again`:
run the designer again. A render that fails for every artboard ("it may need a setup"): run
`factory prepare`, then the designer again; ask the human only if that fails too. Change
requests: write your reading of the request, confirm it with the human through `factory ask`,
then write `JOB/design/notes-<n>.md` (the human's words verbatim, then the confirmed reading)
and run the designer again with the next round (it draws new letters); the job stays held. "B, but bigger" is a
change, not a pick. `Change` in the band: `factory answer` writes `JOB/design/notes-<n>.md`
and you get `[factory band] <job>:design answered: Change: … – go on`: run the designer with
the next round. Never waive the design check (`--design none`) without the human's explicit
word.

## design question

A developer cannot hit a value of the picked artboard; no command. Show the human the question
(`## Design questions` in `JOB/integration.md`) and `JOB/design/chosen.png`, write their answer
verbatim to `JOB/design/answer-<n>.md` (the next free n), then
`hc send <lead> "design answer – details in JOB/design/answer-<n>.md"`; never answer a design
question yourself. The job is not held: other tasks go on.
