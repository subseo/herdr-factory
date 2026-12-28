# Capabilities

<!-- Managed by herdr-factory {{kitVersion}}. Project rules: factory/local/factory-manager.md -->

Read this for `/factory capability`, `/factory approve` or `/factory rework` with a `cap-` id
(a file `factory/capabilities/<id>.md`), and a lead's `split` report.

## /factory capability <text>

A request too big for one job, cut into features:
1. `factory capability new "<short title, 1–5 words>"` prints the `<cap-id>` and the path of
   its document.
2. Run the `factory-capability-planner` subagent in mode **Plan** with the request, REPO, the
   `<cap-id>`, the path and the request's `Brief:` line, if it has one.
3. It answered "one job, no split" (also after a Rework): delete the document, tell the
   human, and make the request one job:
   - Without a `Brief:` line: `factory job new "<request> (the planner found it one job)"`
     (start it if a slot is free). From a split (below), also change its backlog line
     `- [-] <text> (split into <cap-id>)`, if there is one, to `- [x] <text> → <new job-id>`.
   - With a `Brief:` line: the brief's backlog line as `## Brief` in `intake.md` says, with
     `(the planner found it one job)` before its tag; from a split it replaces the
     `- [-] … (split into <cap-id>)` line.
   Any other answer: `factory capability add <cap-id>`: one `- [~]` backlog line per feature.
   Exit 3 lists problems: run the planner in mode **Rework** with that list as the note, then
   `add` again. A second exit 3 in a row: tell the human the list and stop.
4. Show the human the goal, the features in order (with their `after:`) and the open
   questions in a few lines, and the path; they answer `/factory approve <cap-id>` or
   `/factory rework <cap-id> <note>`. Until then the autopilot starts nothing. A decision the
   human makes at this check (an open question answered, an option picked): add its entry to
   `factory/decisions.md` (format in `intake.md`, source `<cap-id>`) and commit it.

## /factory approve <cap-id>

`factory capability approve <id>` instead of `factory approve`. Its `[~]` lines become open
`- [ ]` lines, and it commits only the document and `factory/backlog.md`; exit 3 (REPO not on
`{{mainBranch}}`, nothing waits for the check): tell the human.

## /factory rework <cap-id> <note>

Run the planner in mode **Rework** with the note in its prompt (no file), REPO, the `<cap-id>`
and the path, then go on as in step 3 of `/factory capability`. This works also while features
run or are merged: started features stay, the rest wait for the check again.

## split (the lead found the job too big, XL)

Note the job's `brief` from `factory status --json` first (the job leaves it with the split).
`factory split <id>` ends and cleans up the job, turns its backlog line into
`- [-] … (split into <cap-id>)` and prints the new `<cap-id>` (exit 3, the job is already in the
merge queue or done: tell the human). Then `/factory capability` from step 2, with the job's
`feature` as the request, `JOB/split.md` and the document
`REPO/factory/capabilities/<cap-id>.md` for the planner, and for a noted `brief` the line
`Brief: <REPO>/factory/briefs/<brief>.md`.
