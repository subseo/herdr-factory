# Picking a job

<!-- Managed by herdr-factory {{kitVersion}}. Project rules: factory/local/factory-manager.md -->

Read this for `/factory approve` or `/factory rework` without an id.

Without an id, run `factory status --for <approve|rework> --json` and let the human pick
from `candidates` with the `AskUserQuestion` tool, only when no lead is live (see "Asking the
human" in SKILL.md); otherwise ask with `factory ask -` and one `--option` per candidate id
(the band shows them as a numbered text list). Header: the action (`Approve`, `Rework`); each option's label is the job id, its description the feature and, if set,
`waiting for <waitingFor>`.
- No job fits: say so and stop.
- One job fits: ask "<Action> <id>?" with the options `Yes` and `Cancel`.
- Two to four fit: one option per job.
- More than four: 3 jobs and `More jobs` per page (its description: how many are left).
  `More jobs` shows the next page; once four or fewer are left, that page shows them all and
  no `More jobs`.
- "Other" takes a typed job id; run the command with it as typed.
- A candidate with stage `capability` is a capability that waits for the check: its id is a
  `cap-` id.
- Without `AskUserQuestion` (e.g. a non-interactive session), list the candidates as text and
  ask for the id.
