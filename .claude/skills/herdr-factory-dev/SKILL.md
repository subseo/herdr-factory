---
name: herdr-factory-dev
description: Use before planning, building, reviewing or debugging any change in the herdr-factory repo (the factory CLI, the kit in templates/, the herdr panel in mod/). Gives the workflow on top of the superpowers skills, the change checklist, the review lanes and how to verify a change for real.
---

# Working on herdr-factory

Project knowledge (stack, structure, conventions, tests, lessons) is in `CLAUDE.md`. This
skill says **how** to change the repo. It replaces the factory's own job flow: the repo is
no longer built by the factory.

## Workflow (superpowers)

Pick the size first, then follow the matching path.

| Size | What | Path |
|---|---|---|
| S | one file or one clear fix, no behaviour question | TDD (`superpowers:test-driven-development`) → verify → review (code lane) → commit |
| M | a new or changed command, flag, template rule, several files | brainstorm → spec → plan → build with TDD → verify → review all picked lanes → commit |
| L | a new capability (several features that each merge alone) | brainstorm → spec → split into M changes in one plan → each M change as above |

- **Bug**: `superpowers:systematic-debugging` first; the fix starts with a failing test.
- **Brainstorm** (`superpowers:brainstorming`): open questions that change what the user
  sees or what an agent does go to the human before the spec, not into assumptions. Quote the
  human's request verbatim in the spec; mark your own solution ideas as ideas.
- **Spec**: `docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md`, with numbered acceptance
  criteria, each tagged `[unit]`, `[integration]` or `[manual]` (what the human must look at,
  e.g. the panel in herdr or a real run in a project).
- **Plan** (`superpowers:writing-plans`): `docs/superpowers/plans/YYYY-MM-DD-<topic>.md`;
  name every file a task touches. Changes to `src/board.js`, `src/config.js`, `approve.js` or
  `merge.js` are hotspots: keep them in one task.
- **Build**: `superpowers:subagent-driven-development` (or `superpowers:executing-plans`
  inline) with `superpowers:test-driven-development`. Work on a branch or a worktree
  (`superpowers:using-git-worktrees`), not on `main` directly.
- **Verify** (`superpowers:verification-before-completion`): `pnpm run typecheck && pnpm run
  test` green, plus the checklist below.
- **Finish**: `superpowers:finishing-a-development-branch`, then "Going public" below. Before that, bump the version and add
  its `CHANGELOG.md` lines (rule in CLAUDE.md), and tick every built step in the plan: only what is
  really open (e.g. a manual check) stays `- [ ]`. Push only when the human asks for it; tell the
  human what is ready.

## Private notes

`docs/superpowers/`, `docs/runs/` and `docs/backlog.md` are not in this public repo. In the
maintainer's main checkout they are links into a private repo; without them, keep such notes to yourself.
- Always write them through the absolute path of the **main checkout**. In a worktree the links do not
  exist: a spec written there is ignored by git and goes with the worktree.
- Commit them in the private repo. Never replace a link by a file (`sed -i` does that).

## Going public

A pushed branch is public at once and stays readable after a delete. So everything is checked before:
1. The reviews are done and their CHANGES fixed, the version and its section in `CHANGELOG.md` are right (rule "Release notes" in CLAUDE.md), everything is committed.
2. Ask the human for the push. Only then `git push -u origin <branch>`: the pre-push hook looks for
   private names, addresses, ignored files and secrets in every new commit and runs typecheck and tests.
   It cannot read pictures and archives: look at a new one yourself first.
   When it refuses, fix the commit that holds the problem (a later commit does not help). Never use `--no-verify`.
   No space left in `/tmp`: `TMPDIR=/dev/shm git push …`.
3. `gh pr create` with a text without real project names; wait for green CI.
4. Ask the human for the merge, then `gh pr merge --merge --delete-branch` and `git pull`.
5. When the merge brought a new version, it gets a release: show the human the output of `node scripts/release-notes.mjs`,
   and on their OK run `node scripts/release-notes.mjs | gh release create v<version> --target <sha of the merge> --title "herdr-factory <version>" --notes-file -`.
   A mistake in the notes is fixed in `CHANGELOG.md`, never only on GitHub.

A new clone has no hook: `node scripts/pre-push.mjs --install <file with the private names>`. A new
private project gets its name into that file first.

## Change checklist

A behaviour change usually touches all of these; say in the plan which ones and why not:
1. `src/commands/<cmd>.js` (or the `src/*.js` module) and its `test/<area>.test.js`.
2. `docs/manual.md`: the command table and the command's section. `README.md` and `docs/concepts.md` only when what they say changes.
3. The template prompt in `templates/claude/**` that tells an agent or the manager when to
   run it. Say a rule once, in the file of the agent that acts on it, and name the CLI
   command instead of describing its steps.
4. `test/templates.test.js` when another file refers to the new phrase or command.
5. `docs/design.md` (German) for a design decision.
6. `templates/factory/README.md` / `review-format.md` when the job flow or a file format
   changes.
7. `mod/main.js` and `test/mod.test.js` when `factory status --json` gets a field the panel
   should show.

## Review lanes

Run `superpowers:requesting-code-review` once per picked lane, each with the diff
(`git diff main...HEAD`) and the spec. Read the findings with
`superpowers:receiving-code-review`.

| Lane | When | Looks at |
|---|---|---|
| code | always | correctness, every AC proven by a test, error paths, exit codes and messages |
| architecture | always | conventions in CLAUDE.md (ctx, FactoryError, send.js, harness, locks, no runtime deps), one place per rule, templates consistent with README |
| security | `bin/**`, `src/**`, `mod/**`, `templates/claude/**` changed | shell injection (argv, never `sh -c` with data), symlinks and paths from agent-written files, what can reach git or leave the machine, steps an agent could skip, push guard |

- Each finding is CHANGES (must fix), Polish (fix now if small) or Follow-up (later).
- At most two fix rounds per change. A security lane that hunts attacks finds a new variant
  each round: fix the class the spec named, send new variants to `docs/backlog.md`.
- Follow-ups go to `docs/backlog.md` as one line each; drop style, taste and "could later".

## Checking a change for real

Tests run against temp repos and a fake `hc`/`herdr-app`/`pi`. A change in how agents behave,
in the panel or in pi is proven only in a real run:
- CLI only: run `node bin/factory.js …` from your branch in a scratch repo under the
  scratchpad (`git init`, `factory init`), never against a real project.
- Kit, panel, pi: after the merge on GitHub ("Going public") the human runs `pnpm remove -g herdr-factory && pnpm add -g
  github:…/herdr-factory` (without the remove pnpm keeps the old commit), then
  `factory update` (and `factory mod install` plus a herdr restart for the panel) in a test
  project such as project-c. List these `[manual]` checks for the human at the end.
- The band in a real terminal (before you hand over a look): render the plugin with the kit
  values into the scratchpad, put a fake `factory` (prints a `factory band --json`) and `hc`
  first on PATH, `git init` a scratch repo with `factory/board.json`, then run
  `tmux new-session -d -x 130 -y 56 -c <repo> "env -u TMUX -u TMUX_PANE TERM=xterm-256color
  COLORTERM=truecolor HC_TERMINAL_ID=t1 PATH=<fake>:\$PATH claude --plugin-dir <plugin>"`, trust
  the folder (Down, Enter), `tmux capture-pane -e -p | aha --black`, and screenshot the HTML with
  `google-chrome --headless=new --screenshot`. Without `-u TMUX` Claude Code draws 256 colors.
- Analysing a run in another project: read its `factory/jobs/<id>/` and `factory/log/`; do
  not change that project.
