# Review format

<!-- Managed by herdr-factory {{kitVersion}}. -->

Every review file (plan check, review rounds and audits) has this shape. The first line is the
verdict; the three sections have these exact names, in every reviewer's file.

```
VERDICT: PASS            (or VERDICT: CHANGES)

<two or three lines: what you checked>

## CHANGES
- <file>:<line> – <problem> → <concrete fix>

## Polish
- <file>:<line> – <problem> → <concrete fix>

## Follow-ups
None.
```

The code reviewer adds `## Spot check` after the verdict lines (checked ACs and results, or
`None: <why>`); `factory gate` refuses a code PASS without it.

- `## CHANGES`: must be fixed before the job can pass. Any item makes the verdict CHANGES.
  Only real problems in your lane. Write `None.` when there are none.
- `## Polish`: small, clearly right, inside the job's own files and scope (a missing focus
  style or `role="alert"`, duplicated CSS, a misplaced helper, a missing try/catch). Doesn't
  block a PASS; a developer builds it before the merge. `None.` when there are none.
  Style (line wrapping, naming, comment or doc wording, a type alias) is never `## Polish`: put it under `## Follow-ups`.
- `## Follow-ups`: outside the job's files or scope, or structural work. Doesn't block. Begin
  each item with its tag, then the file: `- [later] <file>:<line> – <problem> → <concrete fix>`.
  - `[bug]`: wrong behaviour you showed. End the item with
    `(proof: <the test, the command with its output, or the steps>)`. Only read in the code: `[later]`.
  - `[security]`: a problem with a concrete way to use it, said in one sentence.
  - `[later]`: everything else (clean-up, tests, scripts, style, a bug nobody showed).

  A `[bug]` with its proof and a `[security]` item can become a job. A `[later]` item waits in
  `factory/later.md` until a job changes its file. `None.` when there are none. Follow-ups of earlier rounds are already collected:
  don't repeat them. Notes go outside `## Follow-ups` (or under a `Notes:` line), never after
  `None.`: the CLI reads no item after a `None.` or `Notes:` line.
- Don't report what `factory check` already covers (formatting, lint, type errors, failing
  tests): read the latest `JOB/check-<n>.json` instead.
- What `## Taken along` in `JOB/plan.md` lists is in the job's scope, also without an AC: review it like the rest.
- Stay in your lane; the other reviewers cover the rest.

**Audit** (a review job, `JOB/audit/review-<key>.md`): the verdict is `VERDICT: FINDINGS` (any
item) or `VERDICT: CLEAN` (none), and a `## Checked` section follows the verdict lines, one
`- <file or range> – <what you read in it>` line each; `factory findings` refuses a file
without it. The three sections stay as above. Every item becomes one finding in
`JOB/findings.md`, its section the severity, so start each with `<file>:<line>` (no tags in an audit). The proposed
decision is `fix` for a CHANGES or Polish item, `backlog` for a Follow-up; the human decides.

**Fix findings** (a review round of a review job, when the lead's message has
`fix findings: F1, F2 (JOB/findings.md)`): read those findings in `JOB/findings.md` and add, after
the three sections:

```
## Findings
- F<n> closed – <where and how it is fixed>
- F<n> open – <what is missing>
```

One line per fix finding of your lanes (the code reviewer: every fix finding). An open one is
also a CHANGES item. `factory gate` needs a `- F<n> closed – ` line and no `- F<n> open – ` line
in the last round for every fix finding; a line outside `## Findings` doesn't count. When one
of the finding's own lanes reviewed the round (its file is not SKIPPED), the `closed` line must
come from that lane: the code reviewer's line alone doesn't close another lane's finding.

Run `factory status set <job-id> <your agent name> state=working doing=…` at the start and `state=done` at the end.
Start no agents, keep no herdr task notes, edit no code. Return one line: verdict and file.
