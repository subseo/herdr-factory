# Setup

<!-- Managed by herdr-factory {{kitVersion}}. Project rules: factory/local/factory-manager.md -->

`/factory setup` runs once per repo, after `factory init`. First read
`.claude/skills/factory/intake.md`: how to ask in rounds, and the formats of
`factory/product.md` (why and what) and `factory/decisions.md` (decisions).
`factory/architecture.md` (how) gets its `## Patterns` section.

Pick the case. `factory/architecture.md` is still the template while its `## Stack` reads
"Languages, frameworks and libraries with their versions." Once it holds project text, the repo
is already set up, and that case wins: never redo the rounds, overwrite `architecture.md` or
start a second walking skeleton.

**An empty repo** (no code yet, `components` in `project.json` is `{}`, `architecture.md` still
the template): a new tool.
1. One open round, no options: the problem, the users, the smallest useful version (its 3–8
   features), the anti-goals.
2. Up to 3 rounds as `intake.md` says: data, UI or interface, auth and security limits, where
   it runs, how it is tested.
3. 2–3 approaches (stack and parts), each with its trade-offs, and your recommendation (a
   current, boring stack), with the feature list of the smallest useful version; the human
   picks one and confirms the list. No file before the pick.
4. Then:
   - write `factory/product.md`;
   - write `factory/architecture.md` for the planned stack (its headings are given; versions as
     the human chose or the current stable ones), with a "UI tests" and a "## Design" section if
     there is a UI (the walking skeleton sets `design.render` in `project.json`), and
     `## Patterns` with what the skeleton will set;
   - write `factory/decisions.md`: the stack pick and the main forks;
   - write one `- [ ]` line per feature of that list into `factory/backlog.md`, smallest useful
     order; a feature with an open look choice (as for `--design` in SKILL.md) ends in `(design)`;
     add `after:` only as "Feature texts and notes" in SKILL.md says; order the lines so up to
     `maxParallel` can run at once, tell the human the longest `after:` chain and suggest
     splitting a line on it;
   - commit `.claude/` and `factory/` (`factory doctor` must pass);
   - `factory job new "Walking skeleton: <stack> – the smallest runnable app with gate, unit test,
     e2e smoke and design.render if UI, and the real components in factory/project.json"`, then
     `factory job start <id>`. "Project setup" in `factory/README.md` is the walking skeleton's
     work. The autopilot starts no backlog job before the skeleton is merged.
   - Suggest `/factory auto supervised <n>` for the backlog, `standard` when they do not want to look at each job.

**A repo with code** (`architecture.md` still the template):
1. Run 2–3 `factory-recon` subagents in parallel before the first question, one focus each:
   stack and commands; structure, patterns and the hotspots of the last ~50 commits; tests and
   security-relevant paths.
2. A big repo (many components or top folders): document the top level and only the areas the
   next features touch; say so to the human.
3. Show a summary of about 10 lines and ask "is my picture right?". Then up to 3 rounds, only
   about what is not in the code: users and rules, anti-goals, files to copy and patterns not
   to copy, careful zones (external consumers, hidden contracts), what the tests really are.
4. Then:
   - write `factory/product.md`; `factory/architecture.md` (its headings are given; "## Design"
     with the project's design rule files, fonts, themes and widths if there is a UI;
     `## Patterns` with real file paths); `factory/decisions.md`: the decisions the code shows
     and the human confirmed;
   - write `factory/local/factory-debugger.md` (below);
   - do "Project setup" in `factory/README.md` for the existing code: `project.json`, the
     component files, the UI test setup and `design.render` if there is a web UI. Checks in microVMs, when the human wants them:
     `factory vm init`, `factory vm try` until every step is green, `factory vm on`;
   - a repo with a remote: ask once whether jobs should merge into a branch `staging`, with releases by pull request (`factory staging on`, after
     the commit; `staging.md`);
   - ask the human to read the new files like code, and suggest the commit (`.claude/` and
     `factory/`, and the UI test setup); after the commit, `factory doctor`. Worktrees only see
     what is committed on `{{mainBranch}}`.

**A repo already set up** (`architecture.md` holds project text): add only what is missing:
`factory/product.md`, `factory/decisions.md`, `## Patterns`, `factory/local/factory-debugger.md`. Run `factory-recon` and ask (as
for a repo with code) only for those; then suggest the commit, and after it `factory doctor`.

## What the debugger needs

`factory/local/factory-debugger.md`, for the `factory-debugger` of a bug job, at most about 40 lines. One
`factory-recon` run collects it from the code and the scripts:
- where the logs are, for the installed app and for a dev stack, and how to read them;
- where the data is and how to read it read only (the exact command), and how to make a copy to try things on;
- how to start the app or one part of it beside the human's own, with its own data and ports, and stop it;
- which outside services a bug can depend on (providers, models, browsers).

Ask the human only one thing: which real accounts and keys the debugger may use, and for what. Write where
they are, never the values. Without an answer: none. Then commit the file: worktrees only see what is
committed on `{{mainBranch}}`.
