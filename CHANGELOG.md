# Changelog

One section per version, newest first. `package.json` `version` is also the kit version that
`factory update` writes into a project's `factory/kit.lock.json`. Versions before 0.10.0 were
not written down (0.9.0 is everything up to 2026-12-15).

After 0.44.0 every section has the same form, and the notes of the GitHub release are made from it: a
summary, then what applies of Before you update, New, Changed, Fixed and Security.

## 0.52.1 – 2027-01-02

The manager no longer warns about the folder its herdr space was started in, and turning on a staging branch shows which of your own scripts do not fit it. Checks in VMs no longer fill the disk with states nobody needs, which mattered most on ext4, and a new VM base no longer installs all your tools again.

### New

- `factory staging on` names the scripts that compare something with your main branch, and `factory doctor` those whose path stands in a step of `factory/project.json`. With a staging branch, main is the last release: such a script then runs everything, or takes the wrong changes, and nobody said so. The manual says what to change, and why a script that leaves out steps by itself must go: [A staging branch](docs/manual.md#a-staging-branch).

### Changed

- A new VM base no longer installs the tools of `vm.setup` again, which often took most of its time. They are kept in a layer of their own (`factory vm` shows it as `tools`), and each new base starts from it. They are installed again when the image, `vm.setup` or `vm.diskGb` changes, and once a week in the background; a release still installs them from nothing. The first base after the update makes that layer. On ext4 it takes about the size of your tools once more.
- On a disk that writes every copy in full (ext4), a check in a VM now wants room for its VM and for the state it saves, and a test VM whose copy has no room waits until another VM has ended. Before, a check looked once at what was free and then started all its VMs, so a few of them could fill the disk. With a VM base of 48 GB that means 112 GB of free disk: `factory doctor` says when it is not there.
- For want of room, VM states of other `vm` settings that nobody used for a day go first, also their base. Before, that base stayed for three days.

### Fixed

- VM states that a newer one had replaced stayed on the disk until the whole task or job was done: microsandbox did not give them up, and the factory took that for an answer. On btrfs or XFS that cost little, on ext4 about the size of the base with every check. They go now as soon as nobody uses them, and those that are left go with the next check.
- `factory vm` and the VMs tab showed too little on ext4: they counted what VM states share, and there they share nothing.
- The runner built a new base for the VMs also when only the backlog or docs had changed on your main branch. Now it does that only when a component, or one of its `setup` or `build` commands, has changed.
- While the runner installed the tools of a new VM base (`vm.setup`), it kept its room, so a check that came then waited for minutes. Now the runner gives its room back at once there too.
- When the runner had waited behind a job's own check, it ran the same tests on the same code once more, with UI tests often for minutes on many cores. Now it waits for the end of that check and runs only what is left.
- The runner went on with the tests of a job that was merged meanwhile, and new jobs waited for its cores. Now it stops them within seconds.
- When VM states were missing, removed by hand or because `~/.microsandbox` was moved to another disk, every check ended with "snapshot not found". Now the factory drops them from its list and makes a new base.
- When `~/.microsandbox` is on a disk of its own, the factory looked only at the disk of your home folder. Now it looks at both.
- After `/factory` in a new herdr space, the manager warned that the terminal and the space start in another folder, and told you to open a new space. That was wrong: herdr opens new tabs and panes where the current terminal is, also after a `cd`. The warning is gone.

## 0.52.0 – 2027-01-01

You say how closely you follow the work, and the factory tests each job accordingly: little when you look at it yourself, more when nobody does, and all tests of what it touches where a fault would cost most.

### Before you update

- While the autopilot is off or in the new mode `supervised`, a job that changes what your app shows now waits for your look before its merge, also in a project without a staging branch. You don't want that: `/factory auto standard` (the next backlog lines then start by themselves too). An autopilot that is on now stays on, as `standard`.
- `factory auto` can only be switched by the manager or in the band, no longer from any terminal.
- With a staging branch, jobs are tested less before their merge than in 0.51.0. What is left out runs in the check of the staging branch. Let the manager propose the lists `critical` and `shared` for your project first: `factory doctor` says where they help.

### New

- The autopilot has modes: `/factory auto supervised` and `/factory auto standard`; a night run is the third. The band's Settings tab has a switch for it. See [Modes](docs/manual.md#modes).
- In `supervised` and with the autopilot off, the manager shows you each job that changed the app, before it merges. A wish goes back to the agents that built it. The jobs nobody looked at are named in the next release.
- With a staging branch, the factory works out the risk of each job from the files it changes. Risk and mode say how much is tested before the merge; the check says it in its first line and names what it left out. See [How much a job is checked](docs/manual.md#how-much-a-job-is-checked).
- `critical` in `factory/project.json` (`factory config --critical`): the places where a fault costs most. A change there always runs all tests of what it touches.
- `shared` for a component (`factory config --shared`): code it only uses. A change there no longer runs all its tests in every job.
- `factory job full <job>`: this one is tested completely before its merge.

### Changed

- The staging branch is also checked when nobody has worked for 30 minutes and the last merges left tests out. When it is red, the merges that had left the red step out are named first.
- `taskBudget` also counts for the task of a small job and of a job with a single task, in a project with a staging branch. Before, those ran every test.

## 0.51.0 – 2027-01-01

Jobs can merge into a staging branch that is checked as a whole now and then, instead of the whole project being checked in every job. A release brings it to your main branch as a pull request that you merge.

### Before you update

- Nothing changes in a project until you turn staging on. To do that, let all open jobs merge, then let the manager run `factory staging on`, and start the manager again.
- A release needs the program `gh`, logged in, and a repo on GitHub.

### New

- `factory staging on` moves the jobs of a project to a branch `staging`. Your main branch then changes only with a release. A hook in your checkout refuses pushes to the main branch, yours too. See [A staging branch](docs/manual.md#a-staging-branch).
- With staging, a job runs all steps of the components it touches before its merge (`factory check <job> --merge`). Before, every job ran the whole project. The whole staging branch is checked in the background after 10 merges (`staging.every`), when a capability is complete and around a night run. The next merge waits when 10 merges have no green check behind them.
- When that check is red, the manager hears the steps and the merges that may have caused it, and only a repair (`factory job new --repair`) merges until it is green. A capability counts as done only after a green check.
- `factory release <version>` checks the staging branch from nothing, pushes it as `release/<version>` and opens a pull request that says what to look at by hand and what was not checked. After you merged it, `factory release` tags it. See [Releases](docs/manual.md#releases).
- `release.steps` in `factory/project.json`: checks that only a release runs, such as an update from the last version.
- The band and `factory status` show a red staging branch and an open release.

### Changed

- `factory doctor` says how large the base is that each microVM copies, when your disk cannot copy without cost (ext4).
- The manual says how tests run Podman without root in a microVM.

## 0.50.0 – 2027-01-01

Agents write fewer UI tests, and UI tests no longer run for a part that other tasks are still building. A small job that grows while it is built goes on without work by hand.

### Before you update

- Look at "UI tests" in your `factory/architecture.md`. Name the one theme and size the tests run in. If it asks for every theme or size, the agents still do that: your rule wins over the new one. Tests that are there stay until a job removes them.

### New

- `factory/ui-tests.md` says what gets a UI test: only what needs a browser, in one theme and one size, with one screenshot for each new or changed view. Before, the agents wrote one for everything a user sees, with a picture of every state, and the reviewers asked for more.
- `factory merge` says how many UI tests there are and how many the job added: `ui: 2908 UI tests, 34 more than before`. `factory checks --spent` shows the number beside the step.

### Changed

- While another task of the job builds the same component, `factory check --task` leaves its `e2e` step for the job's check and names those tasks. The [runner](docs/manual.md#the-runner) waits for the last of them too. Before, these runs took a long time and most of the red ones were red only because the rest was missing. `--all`, `"inTask": { "e2e": "always" }` and `"taskBudget": 0` run the step as before. What a job needs before its review and its merge is unchanged.

### Fixed

- A task of a size S job is built in the job worktree, without a branch of its own. When the job then grew to M or L, `factory task merge` failed with `git merge-base … failed`, and `factory check`, `factory test` and `factory live` with `--task` asked for a worktree that never existed. Now the task stays in the job worktree, and `factory task merge` checks its files against the task line as before. This counts for tasks started with this version: one that is already running is noted at its next `factory task start` while the job is still size S.
- On a busy machine `factory runner` could keep its state file to itself, so a check beside it waited long or stopped with `the runner's file stayed locked for 10 s`. And a check that began just before the runner was done ran the same step a second time. Both no longer happen.

## 0.49.1 – 2027-01-01

For projects whose checks run in microVMs: a run ends in time before your disk is full, also on btrfs, and tests that start containers work.

### Before you update

- Only when `vm.start` in your `factory/project.json` starts Podman: `factory update` does not change it. Take the new line from `docs/manual.md` ("Containers in a VM") and add `nftables aardvark-dns` to the packages in `vm.setup`.

### New

- `factory vm init`, `factory vm try` and `factory doctor` name a component whose `cargo test` stands inside a longer command. Nothing was compiled ahead for it, so each test VM compiled everything, and nobody said so. Set `components.<name>.build`.

### Changed

- A run in a VM ends when less than half of `--vm-free-disk` is free (10 GB when you set nothing). Before, the limit was always 5 GB.

### Fixed

- On btrfs, what programs write counts as taken at once. btrfs shows it up to a minute late, so a large build could fill the disk while the factory still saw room, and failed with `Input/output error`.
- A step that fails on a disk that is full by then ends the check with exit 3, and the message names its log. Before, it was a red step, as if the code were wrong.
- Containers in VMs: with what `factory vm init` wrote, the Podman service never started, containers had no network, and in a VM from a saved disk the start was green without a service. Now they run, also with names in a network, and a service that does not answer makes `vm.start` red with its log.

## 0.49.0 – 2027-01-01

You decide how much of your machine the VMs may use, with a click in the band. Its new VMs tab shows what they use now, and how this project's checks run.

### Before you update

- Run `factory update` in each project: the tab is part of the band.
- A key in `vm` of `~/.config/factory/settings.json` that the factory does not know is an error now. `cores`, `memoryGb` and `minFreeDiskGb` are allowed.
- `factory vm off` counts at once for open jobs too. Before, they went on in VMs until they had merged main.

### New

- **The VMs tab in the band.** The cores, memory and free disk for all VMs of all projects, and what is in use. For this project: checks in VMs or on your machine, the network of the tests, the size of each VM next to the usual time of its step, and the disk its layers take.
- **`factory settings --vm-cores`, `--vm-memory` and `--vm-free-disk`** set what all VMs together may use. Two thirds of the cores and half of the memory are only the default now; `default` goes back to it. A change counts at once, also for checks that wait.
- **`factory config --vm network=…` and `--vm build=…`** set the network of the test VMs and the size of the VM that builds.

### Changed

- Every check removes the VM layers of repos that are gone, and those of other projects that nobody used for 3 days. Before, only a project's own checks removed its layers, so a resting project kept its disk.
- A single `factory test` goes first only in the 2 cores and 4 GB kept for it. Before, many short tests one after the other could hold up a job that merges.
- `network`, `user`, `env` and `buildSize` always come from the main branch, also while `vm` is off there. A job that changes `buildSize` needs your approval, as with the others.

### Fixed

- A run in a VM ends with exit 3 when less than 5 GB of disk are free. Before, your disk could run full, and the step looked red.
- Two VMs that start one after the other no longer get the same free memory promised.
- `factory settings` keeps what another command set meanwhile, for example while `--pi on` installs.

## 0.48.1 – 2027-01-01

For projects whose checks run in microVMs: the check before the merge runs every setup itself, and the VMs' layers take much less of your disk.

### Before you update

- The first check after the update makes the base of each project's VMs anew, which takes some minutes. The old layers go by themselves.

### Fixed

- `factory check --full` runs the `setup` of every component, and takes over no result of a check that did not. Before, it used what the main branch's setup had made when no lockfile had changed: a job that broke a setup, or a file the setup reads, could be green and get merged.
- The other checks run a setup again also when a script it names has changed, and for `Gemfile.lock` and `composer.lock`.
- A task's layer that takes more than twice the space of the base is made anew from the base. Before, each build added to the one before without an end: one task of a large Rust project filled about 300 GB in 75 minutes.
- Layers are removed in the right order, all at once. Before, `factory vm clean` and a check on a full disk called layers removed that were still there, and a check could stop for want of space although it could have made some.
- A VM that microsandbox does not remove keeps its cores and memory until it is gone: the next check tries again, and the message names the VM. Before, its room went to another VM while it still ran.

## 0.48.0 – 2026-12-31

Checks and tests can run in microVMs: nothing of them stays on your machine, each step has fixed cores and memory, and long tests run in the background. The check of a task has a budget now, in every project, so a job waits much less for its checks.

### Before you update

- Run `factory update` in each project, so the agents know the new rules. The budget counts from the next check on, also for jobs that run already.
- From now on a fault in a long test shows after the tasks are merged, and no longer in the check of the task. `"taskBudget": 0` in the `factory/project.json` of your main checkout keeps the old way.
- UI tests over 5 minutes are left out of task checks as a whole when nobody knows what each of them uses. With the recorder in your Playwright tests ("Which UI tests a task check runs" in the manual) the tests a task changed still run there.
- MicroVMs are off until you switch them on, project by project: install [microsandbox](https://docs.microsandbox.dev) 0.8, then `factory vm init`, `factory vm try` and, when every step is green, `factory vm on`. They are tested on Linux only.
- In a project that uses them, `queues.*.slots`, `maxChecks`, `minFreeGb` and `tempInRam` have no effect, and open jobs use VMs only after `factory job rebase`.

### New

- **Checks in microVMs.** With `vm` in `factory/project.json` every step of `factory check`, `factory test` and `factory design render` runs in a small virtual machine of its own, which is there in about a second with a warm build and gone afterwards.
  Before, tests left files and processes behind and slowed each other down. `factory vm` shows and cleans up what they keep on the disk.
- All VMs together use at most two thirds of the cores and half of the memory. `"vm": {"cores": n, "memoryGb": n}` in `~/.config/factory/settings.json` sets another share.
- Each `test` and `e2e` step has a VM of 2, 4 or 8 cores. The factory measures which one fits; `factory config --size` sets it by hand.
- In VMs a time limit counts what a step used, not how long it took: a busy machine no longer ends a test that would have been green.
- `factory runner` runs in the background what task checks left out, in VMs nobody else needs, and tells the lead when something is red. It starts and ends by itself.
- `factory checks --same [days]` shows how much the times of a step differ on the same files, in the same size, on the same machine.
- `taskBudget` in `factory/project.json`: the minutes of `test` and `e2e` steps in a task's check, 5 when it is not set. The quick steps run first; the others are named as `left for the job's check`. Nothing is left out in a small job (size S), in a job with one task, or for a step that was red in the newest check of the job or the task. In VMs it counts cores too.
- `"inTask": { "test": "always" }` or `"never"` in a component, also for `e2e`: the step runs in every task check, or in none.
- `factory check <job> --task <task> --all` runs all steps, whatever they take.
- When the check of a job is red, it names the tasks that changed the files of the red step.
- `factory checks --spent [days]` lists the check steps of the project by minutes, over all its jobs and for the last 7 days unless you give a number: runs, red, reused, picked and left out, the median, and the minutes that ran again on files that were green before.

### Changed

- `factory doctor` checks microsandbox, KVM and the free space of a project with `vm`. It also says when a long UI step is left out of the task checks because of the budget, and names the minutes that ran again unchanged, from 30 on and without what `--full` checks repeat.
- `factory checks` with a word behind it that it does not know, like `factory checks shop`, now says how it is used; before, it ignored the word.

## 0.47.0 – 2026-12-31

The check of a task runs only the UI tests its changes can concern, instead of all of them. You need one small change in your Playwright tests for it.

### Before you update

- `factory update` adds the folder `factory/tools/` to your project. Commit it like the other files of the kit.
- Without the change in your tests everything stays as it is. To use it, call `testMap` of `factory/tools/test-map.mjs` in a fixture that every UI test has, and build the tested app with source
  maps. The manual shows both under "Which UI tests a task check runs". `factory doctor` names the backlog line when your UI tests take over 3 minutes.

### New

- `factory check <job> --task <task>` runs the UI tests that used one of the changed files, new tests and those the task's plan line names. When it cannot tell, it runs all of them, and it says what it
  chose: `ui e2e: 23 of 131 specs (2 changed files)`. The job's own check and `--full` always run every test. It works with Playwright and Chromium.
- UI tests that another task left red are left out of a task's check, so a developer no longer looks for the cause of somebody else's red test. `factory task merge` keeps the list
  (`red-tests.json` in the job's folder), and the job's own check still runs them.
- `"pick": { "e2e": false }` in a component of `factory/project.json` turns both off.
- `factory doctor` names Playwright steps over 3 minutes that every task's check runs as a whole.

### Changed

- The second run of a red Playwright step gets `--trace retain-on-failure`: a test that is red twice now has a trace, also when your config makes none.

## 0.46.0 – 2026-12-30

Checks are faster on a busy machine: tests keep their temp files in RAM while they run.

### Before you update

- Each test step now gets a new, empty `TMPDIR`; before, all steps of a task shared one. Caches there start cold: Jest keeps its cache in `TMPDIR`, so set its `cacheDirectory` to a folder in the
  project that git ignores. Files that `setup` or `gate` leaves in `$TMPDIR` for the tests are not there any more. When your tests need the old way, set `"tempInRam": false`.

### New

- `test` and `e2e` steps of `factory check`, and `factory test`, get a temp folder in `/dev/shm`. Since 0.40.0 it was on disk, and tests that make many small files, such as git repos, took up to
  three times as long there while other jobs ran. The folder goes when the step ends. The log says `# temp: RAM` or why the step works on disk.
- The step works on disk, as before, when the machine is short of memory, when `/dev/shm` has less than 4 GB free, or when the step needed more than 1 GB in one of its last 20 runs. macOS has
  no `/dev/shm`, so nothing changes there.
- A step that uses more than 4 GB of RAM is ended and runs again on disk, as a whole. That does not count as a flaky test. `factory test` has no second run: it says to run it again.
- `"tempInRam": false` in `factory/project.json` turns it off for a project. The file in the main checkout counts, not the one in a job's branch.

### Changed

- The next test step, `factory merge`, the start of `/factory` and `factory cleanup --old` also remove what a killed check left in RAM.

## 0.45.0 – 2026-12-30

A bug gets its own kind of job: an agent reproduces it and proves the cause before anyone plans a fix. And you see at a glance what kind of job each lead works on.

### Before you update

- After `factory update`, run `/factory setup` in a project with code: it writes `factory/local/factory-debugger.md`, which tells the new debugger where logs and data are and
  which accounts it may use. Without it the first bug job asks you.
- Run `factory mod install` again and restart herdr, so that the panel shows the type.

### New

- `/factory bug <text>`, or just telling the manager that something is wrong, starts a bug job. Before, the manager looked for the cause itself, and its guess became the request.
  Now a `factory-debugger` proves the cause with an experiment and writes `diagnosis.md`. With a proven cause and one way to fix it the job goes on by itself.
- The diagnosis check: when the cause is not proven, when it is no bug, or when there are several ways to fix it, the job stops and asks you. Answer in the band or with
  `factory approve <job> --fix <n|none>`; `none` ends the job without code and keeps the diagnosis.
- `factory job new --diagnose` and a backlog line ending in `(diagnose)` start a bug job without the manager's help. `--diagnose-only` only finds out why, and always stops for you.
- The role `debugger` in presets, `models` and `effort`. Claude jobs use Opus with high effort; a pi or Codex preset that does not name it uses its `architect`.

### Changed

- Every job shows its type. The herdr space is named `bug 190-totals` instead of only the id, the lead's tab `Bug Job dv190`, and `factory status` and the panel show type and size.
  The address of the lead, `lead-dv190`, stays the same.
- `factory status set` accepts only the known types, and only the lead sets one. Before, any word was taken.
- Developers start a bugfix from the test that shows the bug, and the code reviewer checks that the change removes the proven cause instead of hiding it.

## 0.44.0 – 2026-12-28

The kit holds nothing of one machine or one person any more, so a project works in a clone and for a team. MIT license.

- The folders agents may work in and the band's entries move from the committed `.claude/settings.json` into `.claude/settings.local.json`, which git ignores. `factory update` moves
  them; commit the changed `.claude/settings.json` and `.claude/.gitignore`.
- **After a clone run `factory update` once.** `factory doctor` fails the new check `folders` until then, and on a Claude Code older than 2.1.211, which does not read that file in a
  worktree. It hints at folders of another machine that an older kit left in `.claude/settings.json`.
- The band's marketplace file is written per checkout to `.claude/.claude-plugin/`, which git ignores, and is no longer part of the kit. A band you disabled stays off after an update.
- `factory init` leaves logging off: a log holds everything agents read, also secrets. `factory log on` turns it on; where it is on, it stays on.
- The lead keeps no herdr task notes any more; the kit does not use the `cc-tasks` mod. In a project of an older kit its allow rule stays in
  `.claude/settings.json` until you delete it.

## 0.43.0 – 2026-12-28

Agents get what the project's guides say about their files, instead of the first 2 KB of all of them:

- New: `factory brief <job> [--task <task> | --files <path>…] [--page <n>]` prints the entries of `architecture.md`, the component guides and `lessons.md` that name one of the files whole, and all
  others by their beginning and line numbers, in pages of at most 28,000 characters. Leads, architects, developers, test-writers and reviewers run it instead of reading the guides.
- The architect's additions to `architecture.md` have at most 5 lines and name their files; what concerns one component goes into its guide.
- `factory doctor` hints from 60 KB on that `architecture.md` is too big, with its biggest sections.
- Agents read `factory/README.md` in a call of its own, so that it is not cut.

## 0.42.0 – 2026-12-28

Only a proven bug or a security problem becomes a job of its own:

- Reviewers tag each follow-up: `[bug]` with a `(proof: …)`, `[security]` or `[later]`. `factory followups` names what lacks a proof, a tag or a file.
- `factory merge` puts proven bugs and security problems under `## Triage`, everything else into the new `factory/later.md`. No job starts from there.
- `factory later <job>` shows a plan the waiting items of its files; the job takes at most 3 small ones along. What it built leaves the list with the merge.
- A flaky step reaches the triage once 3 jobs had it.
- `factory triage later "<title>"` moves a backlog line to `factory/later.md`. After the update, ask the manager once to go through the old open lines
  that came from earlier jobs.

## 0.41.0 – 2026-12-28

Errors that went wrong without a word:

- After a restart herdr brought a lead back without the models its preset names for subagents, so reviewers ran on other models. `factory job
  start`, `approve`, `rework` and `answer` start such a lead again with them, in the same session. A lead that works is left alone, with a warning.
- A broken `board.json` no longer counts as an empty board. The CLI goes on with its last copy (`factory/log/board.last.json`) and warns, or exits 3.
- `factory approve` puts a job into the merge queue only when `factory gate` passed at the tip of its branch, or on your yes to an escalate or a manual
  check. `factory task start` refuses before `factory go` and while the job waits.
- `factory job rebase`, `task merge` and the merge that wakes a waiting job leave a git merge that is still open alone.
- A job that waits for one that is merged, split or gone shows in `factory status`, and `factory watch` reports it as stalled.
- A moved file counts for its old place too, so the checks and reviewers of both places run.
- A lock is taken over only from a process that has ended. `next`, `merge` and the `capability` commands change `backlog.md` one after the other.
- Setups and the design render have a time limit, and a command that prints more than 200 MB is ended.
- An unknown role under `models` in `project.json` is refused instead of ignored.

## 0.40.1 – 2026-12-26

- `factory task merge` waits up to 30 s for the developer's turn to end before it cleans. A lead merges right on the report, so in about every third
  merge the developer counted as working, and the build folders stayed until the end of the job.
- Files a container wrote (they belong to a sub-uid of yours) go too, through `podman unshare`: in build folders, temp folders and worktrees. A
  worktree that git forgot but could not empty is no longer left over with its branch.

## 0.40.0 – 2026-12-26

- Each job has one temp folder on disk, `~/.cache/factory/tmp/<code><job number>/`, with one part per task. Agents and every `factory check`,
  `test` and `live` run get it as `TMPDIR` (Claude also as `CLAUDE_CODE_TMPDIR`), so caches, test data and scratchpads no longer fill `/tmp`.
- `factory task merge` empties the task's part and deletes the build folders of its worktree; a later run for the task copies them from the job
  worktree again. The end of a job (`merge`, `split`, `cleanup --all`) deletes its temp folder.
- The `screenshots/` and `test-results-*` of a job go 14 days after its merge. The first `factory merge` or `/factory` after the update deletes those of
  all jobs merged longer ago.
- New `factory cleanup --old [--dry-run]`: what jobs that are done left. `factory merge` and `factory manager claim` do it by themselves.
- `factory go` and `factory task start` refuse a plan with two tasks of the same number (`t1-a`, `t1-b`).
- `seed` copies beside the place and renames: no run ever builds on half a copy. The copy gets a time before the worktree's, so Cargo never takes
  another worktree's build for one of this code. It never follows a link or a path out of the worktree.
- `factory check --task` of a task without a worktree says so (exit 3).

## 0.39.0 – 2026-12-26

- After a restart (reboot, crash of the session or of herdr) the jobs are **paused** until you start them: the autopilot starts nothing, the
  watch is quiet about them, and no command wakes a lead. `factory status` shows it.
- `/factory` or `/factory resume` shows one table and asks which jobs go on. `factory job start` lets a paused job go on: a living lead gets a
  message, one that came back as a shell is replaced. `factory approve` and `rework` go through for a job that waits for you; the manager's own
  approve and `--night` do not.
- New `factory job state [<job>] [--task <task>]`: changed files, cut-off runs, an unfinished merge, messages that wait, an older kit, and the
  steps to follow. Every agent runs it before it goes on.
- `factory status --for resume` also lists paused jobs and jobs whose lead is only a shell.
- A slot of an earlier boot no longer counts as taken when another process has its process id.
- Developers break code on purpose only when their work is committed.

## 0.38.0 – 2026-12-26

- The no-push hook denies the few commands that hit far more processes than the agent started: `kill` on a group from an unquoted
  variable or on `-1`, `ps` with an unquoted variable that is no option's value, `killall`, `pkill`
  without `-f`, `-P`, `-g`, `-s`, `-t` or `-F`, and ending the session or the machine. Each denial names the right form. On 2026-12-26 one such `kill` ended every session of the human.
- It counts in every session of the repo, for Claude, Codex and pi. Commands in script files are not seen.
- After `factory update` a running job of Claude or pi still has the old hook in its worktrees: it is guarded once main is merged into its
  branches. Codex agents use the hook of the main checkout, so they are guarded at once.

## 0.37.0 – 2026-12-24

- Two built-in Claude presets instead of one: `Claude Code low` (the default, today's models and efforts) and `Claude Code high` (every job role at
  effort high, the code reviewer on opus). Choose with `factory settings --preset "Claude Code high"`, with `--project`, per job, or in the Settings tab.
- `Claude Code` still works everywhere and means `Claude Code low`: boards, jobs and settings need no change. Commands and `--json` now say the new name.
- `factory manager start` with a built-in preset runs the manager on opus with effort medium. Before, it took your own Claude Code defaults.
- A preset of your own called `Claude Code low` or `Claude Code high` in `presets.json` is refused now: rename it.
- Going back to 0.36.0: it does not know the new names. Run `factory settings --preset "Claude Code"` there (also with `--project`); a job that
  started on a new name needs `"preset": "Claude Code"` on the board.

## 0.36.0 – 2026-12-24

- After a red Playwright step a check during a job repeats only its red tests, by itself: nothing to turn on, nothing to judge. The rules for
  when that is safe are those of 0.35.0; the log says why when the whole step runs again.
- A `--full` check always repeats the whole step, also with a `rerun` in `project.json`, and never reuses a step that got green by repeating
  only what had failed (new field `whole` in the check's JSON). So a test that is green only alone is found before the merge.
- `factory config --rerun <component>.e2e=off` and the switch in the Settings tab now write `"rerun": { "e2e": null }`; `on` takes that away.
  A change of `rerun` on main sends no finished job to a rebase any more. A job that takes your `null` away needs your approval.
- A `rerun` of your own counts during the job only. Before, it also counted in a `--full` check.
- After the update there is nothing to do. Who wants the whole step again also during a job turns the switch off.

## 0.35.0 – 2026-12-24

- `factory update` writes the `queue` of each `test` and `e2e` step that has none, from the times in `factory/jobs` (at least 3 runs of today's
  command), and moves an outdated `maxChecks` to `queues.long.slots`. A value that is there stays. `factory init` writes no `queue` any more.
- New `factory config --queue auto` (fills only what is missing; the manager runs it when `factory doctor` says so) and
  `factory config --queue <component>.<test|e2e>=<short|mid|long>`. A change of only `queue` values on main sends no finished job to a rebase.
- New `factory config --rerun <component>.e2e=<on|off>`: after a red run only the red Playwright tests run again. It writes the step's own command
  with `--last-failed`, and says why when it cannot be sure that this is right.
- The band's Settings tab shows the queue and the usual time of each step and the `rerun` of each e2e step. A click changes them.
- `factory merge` no longer asks for a rebase when main's commits since then cancel each other out, e.g. a setting changed and changed back.
- After the update: run `factory update` in each project, commit, and type `/reload-plugins` in running Claude sessions. The queues need nothing
  else, except in a project set up with 0.32 to 0.34: `factory init` wrote `long` everywhere there, so run the commands `factory doctor` names. Turn `rerun` on yourself, in the Settings tab, for a suite in which no test needs what another one left behind.

## 0.34.0 – 2026-12-24

- New `factory test <job> [--task <task>] [--repeat <n>] [--keep-going] [--queue mid|long] -- <command>` for tests in a loop and
  whole suites outside a check. It takes a slot and has the queue's time limit for all its runs together. No gate and no merge counts it.
  A single run of a few tests needs nothing, as before.
- In a job or task worktree the no-push hook also denies tests in a shell loop or with `--repeat-each` and names `factory test`. This is
  best effort: a form it does not know passes.
- New `factory checks`: what runs and waits in the slots of this machine, across projects, with the usual time and the limit of each step,
  and the processes that ended runs left running. `factory status` and the panel show one line of it.
- `factory watch` tells the manager once about a step that runs far longer than usual (`slow:`), a check that waits over 30 minutes for one
  slot (`waits:`) and a process that an ended run left running (`left over:`). The night report has a new part **Still running**. Nothing ends
  such a process by itself: the watch's line has the `kill` for you, the report names `factory checks`.
- The steps of a check, `factory test` and `factory live` run with `FACTORY_RUN` in their environment: a process they leave running is known by it.
- `factory live` takes its number before it waits for the app slot. A run stopped while it waits leaves an empty log.
  When the job has no worktree, or its folder in `factory/jobs` is a link, it stops at once with exit 3 and says what to do.
- After the update: run `factory update` in each project (the hook and the prompts come with the kit) and commit, then
  `factory mod install` and restart herdr for the panel's line. There is no new setting. Open Claude and pi jobs have the
  hook after their next merge of main, Codex jobs at once (Codex runs the main checkout's copy). An agent that already runs keeps its old
  prompt until its job has merged main and it is started again.

## 0.33.1 – 2026-12-23

- A new file in a component's `paths` that appears while `factory check` or `factory live` runs is no longer output: it can be source
  somebody forgot to commit. `factory gate` refuses the job until the file is committed or git ignores it, and a check that saw it come
  is not clean, so `factory merge` does not take it. Before, a commit that needs such a file could reach main without it.
- Before the update: add reports and caches your tests write into a component's `paths` to `.gitignore` on main, or every job stops there.

## 0.33.0 – 2026-12-23

- `factory check` no longer runs a command that main has changed since the branch left it. It exits 3 before it takes a slot and says
  what to do: `factory job rebase`, or merge the job branch into the task.
- New key `components.<name>.rerun` in `project.json`, for `test` and `e2e`: the second run of a red step runs only the tests that failed,
  e.g. with Playwright's `--last-failed`. The first run lists them in `$FACTORY_RERUN_DIR`. Without a usable list the whole step runs
  again, as before. A job that sets or changes a `rerun` needs your approval, like for a weakened check.
- A tracked file that changes while a step runs and is back at the end, or uncommitted changes that are gone by then, make the check
  not clean: `factory gate` and `factory merge` refuse it. The same for an untracked file that goes while a step runs, unless a check
  wrote it: before, a commit that needs a file nobody committed could reach main that way.
- No `--full` check reuses a step during which a tracked file changed; an affected one does when the files that count for the step's
  component stayed the same. A step is reused only with the same `rerun` as before.
- A problem with a screenshot is a warning and never ends `factory check`. A link among the screenshots is left out, and with a link or a
  file in the place of `JOB/screenshots` nothing is removed or copied: before, the folder behind the link was emptied.
- `factory job rebase` asks for a `--full` check only in the merge queue, before that for a normal one.
- `factory doctor` counts the longer run of a step with `rerun`. A command that a signal ended has the exit code 128 + the signal's
  number in the results, not 1.
- After the update: where `e2e` runs on Playwright, read "Rerun only what failed" in the README, set `rerun` on main and commit, e.g.
  `"rerun": { "e2e": "pnpm --dir ui exec playwright test --last-failed" }`. When in doubt set none. Open jobs have it after their next
  merge of main. Reports in a component's `paths` that git does not ignore make the whole step run again: put them into `.gitignore`.
  Where one step changes a tracked file and a later one restores it, do both in one step.

## 0.32.0 – 2026-12-23

- `factory check` takes a slot per step instead of one for the whole check, in one of three queues: `short` (4 slots, 10 minutes), `mid`
  (2, 20) and `long` (2, 30). So a lint no longer waits for another job's tests. `gate` runs in `short`, `test` and `e2e` in
  `long`, until the project sets `components.<name>.queue`. New keys `queues` and `minFreeGb` in `project.json`; `maxChecks` is
  outdated and counts as `queues.long.slots` when that is missing. Queues and limits come from the main checkout, so a change counts
  for every open job.
- Each run of a step has the time limit of its queue. A step over it is ended with everything it started, is red (`timedOut`) and is not
  repeated.
- A `mid` or `long` step waits while less than `minFreeGb` (8) of memory is free and another one runs on the machine.
- A check that is ended keeps its finished steps in `partial-check-<n>.json`, and the next check reuses them.
- A step counts only for the code it ran on. A commit, or an edit of a tracked file between two steps, stops the check: exit 3 and no
  result. An untracked file somebody else writes meanwhile, or a tracked file that changes while a step runs (also by the step
  itself), makes the check not clean, and `factory gate` and `factory merge` refuse it.
- Ctrl-C, SIGTERM and now a closed terminal give a step, and the script of `factory live`, up to 10 s to clean up. The last lines of
  such a script's output no longer get lost under load. The step ends also when the CLI itself is killed first (`hc kill`).
- `factory doctor` names each `test` and `e2e` step in the wrong queue with the line to change, a `gate` command over 3 minutes,
  and `maxChecks`.
- After the update: run `factory doctor` in each project, set the `queue` lines it names and commit. Put test reports that git does not
  ignore into `.gitignore`: they make finished steps run again.

## 0.31.0 – 2026-12-23

- Check and app slots go by importance: a merging job first, a fill job last (after 60 minutes of waiting it counts as normal). Within a
  rank they stay fair between projects. A check that runs only the repo's own `gate` takes no slot.
- A fill job starts only when two slots are free after counting the jobs that wait for the human (parked ones don't count).
- Two checks of one job at the same time no longer share a number and overwrite each other's result.
- `factory update` restarts the repo's live `factory watch` with the new version.

## 0.30.0 – 2026-12-23

- Night runs use free slots: when no line of the run can start and two slots are free, `factory next --auto` starts another plain
  open line as a fill job (board field `fill`), also a follow-up of the same night after its triage. `factory night check`
  lists the lines that could fill, `factory night start … --only` switches it off.
- Jobs of the run go first: they never wait for a fill job and merge before it. Fill jobs don't keep a run open.
- `factory merge` keeps REPO's backlog: a line only the job's branch has does not reach main (warning); follow-ups still do.
- The night report has a new part **Also done**; `factory status` marks a fill job.

## 0.29.0 – 2026-12-23

- A waiting job starts earlier: as soon as the job it waits for begins its review with a green check, `factory reviewers` merges
  that commit into the waiting job's branch and sends its lead `go`. New board fields `built` and `basedOn`.
- Until the other job is merged, such a job gets no review, gate, approval or merge (exit 3). The merge of the other job
  brings main into its branch and sends it on to its review.
- `factory split` refuses a job that another one builds on. `factory status` and the night report name the job it builds on.

## 0.28.0 – 2026-12-23

- Jobs wait for each other less often: `factory overlap` says wait only when both jobs change a hotspot, both change the same
  file in their contract task, or both name a migration in the same folder (also with different file names).
- Manifests and lockfiles are no default `hotspots` any more. A project that lists them keeps them; `factory doctor` names them as
  a hint. `factory task merge` still refuses one that the task line does not list, now also in a subfolder.
- The architect names each new migration by its file name.
- After the update: run `factory doctor`, remove the manifests it names from `hotspots`, commit, then run `factory go <job>`
  for a job that already waits.

## 0.27.0 – 2026-12-22

- New `/factory night <cap-id|n|all>`: the factory works alone overnight. In the evening it collects the questions that
  would stop it or make an agent guess; at night the manager decides by fixed rules or parks a job with a question; in the
  morning there is one report. CLI: `factory night check`, `start`, `park`, `stop`, `report`.
- During a run `factory approve`, `rework` and `answer` need `--night "<why>"` (the manager decides, recorded) or `--human`
  for its jobs. M and L jobs of a run get the spec review of 0.26.0.
- `--decide` leaves open questions to the manager; risky ones (data, rights, public interfaces, cost) stay parked.
- The band shows `night ● 2/5` during a run; `factory status` shows the run until its report was made.
- `factory merge` keeps `spec-review.md` in `factory/history/<job>/`.

## 0.26.0 – 2026-12-22

- New agent `factory-spec-reviewer`: for a job with `specReview: true` on the board it checks the spec before the job
  builds, and `factory go` refuses without a pass for the current `spec.md`. First part of the unattended night run; no
  command sets `specReview` yet. On Codex: `factory agent start <job> spec-reviewer`.
- New optional preset role `spec-reviewer`: without it the model of `code-reviewer` counts, `presets.json` files stay valid.
- `factory rework <job> <file> --again`: in the spec or design check, sends the spec back without approving it.

## 0.25.0 – 2026-12-22

- `factory watch` also reports the autopilot's own step when the manager stopped before it: follow-ups nobody sorts, a
  queued job or a backlog line that could start while a slot is free. It now runs as long as the autopilot is on, also
  without an active job, and `factory auto on` starts it. A watch from 0.24.0 keeps running with the old code: close its
  `watch-<code>` terminal once after the update.

## 0.24.0 – 2026-12-22

- "sent" means the receiver started: when `hc send` answers `started: false` (a dialog took the message), the factory
  sends again, and `factory report` keeps the report as `pendingReport`. A receiver that started late gets it once.
- New `factory watch`: tells the manager about a job that stands still for 15 minutes, also next to working jobs, and
  shows a desktop notification when the manager does not react. Starting a lead starts it in its own terminal; needs
  `factory update` for the manager's rule.

## 0.23.1 – 2026-12-22

- Codex agents and a Codex manager start without the rate-limit dialog ("Switch to a smaller model?"). Near the usage
  limit it swallowed the next message, and the message's Enter confirmed the switch.

## 0.23.0 – 2026-12-22

- A preset per project: `factory settings --preset "<name>" --project` (manager only) sets the preset of a repo's new
  jobs, also from the backlog and the autopilot; `--preset default --project` goes back to the machine's. It is
  stored on `factory/board.json`. A job's own `--preset` still wins, started jobs keep theirs.
- `factory status`, `factory settings`, `factory doctor` and the band name the preset that counts here; the band's
  preset button changes the project's when it has one. Needs `factory update` for the band and the skill;
  until then the old band's preset button still changes the machine's preset.

## 0.22.0 – 2026-12-22

- Test-writer: with `test-writer` in a mixed preset's `codex` block, a Codex agent writes the acceptance tests
  from the spec and the contract, in its own worktree and without the developers' code, also in S jobs. Its task
  line ends with `| by: test-writer`; `factory go` refuses a plan without one.
- Only the test-writer changes its tests: `factory task merge`, `factory gate` and `factory merge` refuse any other
  change. `factory merge` lists them in the new, committed `factory/acceptance-tests.json`, which protects them in later
  jobs that have a test-writer.
- Every testable AC must be named in a test, and every AC needs a test kind.
- `factory task merge` no longer counts a file that a task changed and took back (every job); a renamed file counts
  under both names.
- Jobs without a test-writer run as before. The kit has a new agent file, `factory-test-writer.md`: needs
  `factory update`.

## 0.21.0 – 2026-12-22

- Mixed presets: a claude preset may have a `codex` block with the roles that run on Codex (reviewers,
  `architecture-reviewer`, approver; `test-writer` comes with 0.22.0). The lead starts them with the new
  `factory agent start`, each in its own terminal `rev-<code><n>-<lane>`.
- `factory codex-off <job>` (manager only): Claude takes over for one job when Codex is not usable.
- `models` and `effort` of a claude preset now apply (before, `models` was checked but not used, `effort`
  refused); `manager` is allowed there and sets how `factory manager start` runs claude. **Check your own
  claude presets: the models they name now run.** The built-in `Claude Code` changes nothing.
- `factory reviewers <job> audit` stores its picks on the board. `factory reviewers` stops (exit 3) when the
  job's preset is gone from `presets.json`.

## 0.20.1 – 2026-12-22

- Codex leads wait for their subagents inside the turn (`wait_agent`). Codex does not wake an agent when a
  subagent finishes after its turn ended, so leads stood idle after the spec, the plan or a review round
  until someone wrote to them. The Codex manager's skill says the same.

## 0.20.0 – 2026-12-22

- Every Claude agent runs on a fixed effort: `high` for the security reviewer, `medium` for all others.
  Before, it was not set and the same role ran on different efforts. `effort` in `project.json` changes
  it per role (same keys as `models`; an unknown role or level is a config problem).
- The effort is in the agent files (subagents) and passed as `--effort` to the lead and the developers,
  because Claude Code ignores the file's line for `claude --agent`. The resume hook keeps the flag.
  Needs `factory update`; a job whose branch still has the old agent files starts as before.
- pi and codex jobs are not affected; pi copies leave the `effort:` line out.

## 0.19.0 – 2026-12-21

- Terminal names carry a 2-character project code: `lead-hm051`, `dev-hm051-t1-x`, `tests-hm051-t1-x`.
  hc names are machine-wide and job numbers are per project, so two projects with job 051 blocked
  each other (and a cleanup could end the other's terminals). The codes are in
  `~/.config/factory/codes.json` (written under a lock; `factory doctor` shows the project's). A code is
  never two digits; a `codes.json` with one code for two repos is refused (exit 1); a sandbox that
  denies the write gives exit 3 with the escalation hint.
  From job 1000 a 20-character task id does not fit hc's 32 characters: `factory task start` refuses it
  (exit 2) and names the longest id that fits.
- Jobs started before the update keep their names (`lead-051`, `dev-051-…`): every command takes them
  from the job's `lead` on the board. `factory cleanup`/`merge`, `factory status` and the start checks
  count a terminal of either form as the job's own only when its folder is REPO or a worktree git lists
  for the job (not the computed path, which two repos with the same folder name share).
  `factory status --json` shows each job's terminal names; the log hook and the panel read both forms.
- Check slots are fair between projects: a project that holds fewer slots gets a free one first, then the
  one that waits longer (waiters register in `<pool>/.wait/`). The waiting line names the holders'
  projects. A check whose only step to run is `setup` takes no slot. Give every repo the same
  `maxChecks` and `maxLive`.
- Codex subagents start with `fork_turns: "none"`: they get their role file and the lead's message, not
  the lead's whole history (reviewers were 35 % of all input tokens and read the lead's reasoning).
  Round-1 reviewers, the architecture review and the approver start new.
- Codex note lists the commands that always need escalation (`git commit`/`merge`/`rebase`, every
  `factory` command, `pnpm install`/`setup`, `hc`) and says to run `hc wait`/`hc ls` as their own command;
  any other command the sandbox denies is rerun escalated. The codex manager's skill has the same list.
  `trustCodexProject` reads the config first and takes no lock for a trusted project; a read-only
  sandbox gives exit 3 with a hint instead of a stack trace.
- `factory report` stops at once on a sandbox write denial (read-only file system): one try,
  `pendingReport` kept, exit 3 `rerun factory report with escalated permissions`. Other errors keep
  the retries. The lead and developer rerun it escalated when the message says so.
- `factory settings --design-canvas on|off` (default off): the designer publishes the canvas to claude.ai
  only when it is on: the text of `factory design render` then ends with `design canvas on: publish it
  to claude.ai` (`--json`: `publishCanvas`). `canvas.html` is always written.
- Design check: a letter is a real alternative (other widths, dark theme and other states are frames
  inside the artboard). For a request that leaves a layout choice open the manager writes its reading,
  asks the human with `factory ask`, and starts the designer after the answer.
- New `SessionStart` hook `.claude/hooks/factory-manager-hint.mjs` (`startup|resume|clear`): in the
  manager's session it says to run `/factory` first, so a feature request after `/clear` does not go
  through other planning skills. Silent elsewhere. `factory doctor` checks it.
- `factory merge`/`cleanup` copy the transcripts of the lead and the developers before they end the
  terminals (a copy only from `~/.claude/projects`, `~/.codex/sessions`, `~/.pi/agent/sessions`; a
  failure is a warning; a fork's events at the end of a session's log do not hide its transcript).
- Lead rules: Polish items go with the CHANGES fixes of the same round; applying an existing guard in
  one more place, in one task, is size M. Manager rules: a start that waits on something outside is
  said to the human and waited for in the background (or the manager goes on when the human writes), never
  "in the next turn"; a manual check goes on the band only through `factory hold`.

## 0.18.0 – 2026-12-20

- `factory manager start [--preset]` starts the manager on this herdr terminal: `claude "/factory"`
  for a claude preset; for a codex preset it trusts the repo, writes the manager's codex files into
  the main checkout (`.codex/config.toml` with the 3 manager subagents, their role files, rules, a
  `.gitignore`; each with a `# Written by herdr-factory` line, a foreign file there stops it) and
  runs `codex … '$factory'`.
- Codex presets may name manager models: `models.manager`, `designer`, `recon`,
  `capability-planner` (else the lead's model and effort).
- Codex rules (`.codex/rules/factory.rules`): the manager runs `factory`, `hc` and
  `herdr-app do|ls|status` without a question; in a worktree only `hc wait` and `hc ls`; `git push`
  is forbidden everywhere.
- The kit installs `.agents/skills/factory/SKILL.md`, the manager's skill for Codex (commit it:
  `git add .claude .codex/hooks.json .agents/skills/factory factory`). A Codex manager has no band:
  questions go in the chat.
- `factory manager claim --harness claude|codex` stores `managerHarness` (without the flag:
  `FACTORY_MANAGER_HARNESS` from `factory manager start`, else `claude`); with `codex` a lead's
  `factory ask` also sends the manager a line.
- The read-only hook of recon and the capability planner also runs under Codex (on `Bash` and
  `apply_patch`). `factory doctor` no longer counts the factory's own `.codex/agents/factory-*.toml`
  as leftovers of Codex's Claude import.

## 0.17.0 – 2026-12-20

- Presets: harness `codex` runs a whole job on the Codex CLI (OpenAI models through the Codex
  login), with an optional `effort` per role. `factory settings --pi off` no longer resets an
  active codex preset.
- A codex start writes a git-ignored `.codex/` into the agent's worktree (subagent roles with the
  preset's models, `CLAUDE.md` as project doc, the full environment), trusts the main checkout in
  `~/.codex/config.toml` (append only) and starts `codex --no-daemon … --approve-for-me`. A tracked
  `.codex/config.toml` or role file, a symlinked `.codex`, or another trust level refuse the start
  before any slot or worktree change.
- `factory init` / `update` write `.codex/hooks.json` (no push on `Bash`, board guard on
  `apply_patch`, log); commit it with the kit (`git add .claude .codex/hooks.json factory`); the hooks run the main checkout's scripts. The board guard,
  log and resume hooks understand Codex events.
- `factory doctor`, when a preset uses codex: `codex`, its login, the project trust, Codex's Claude
  import (on, or its leftovers) and `.codex/hooks.json`; hints for foreign hook entries and an
  `AGENTS.md` that differs from `CLAUDE.md`.

## 0.16.0 – 2026-12-19

- `factory panel`: the manager opens the herdr panel beside its own pane once; `board.json`
  `panel` remembers it, so a second `/factory` no longer opens another one.
- `factory manager claim` warns (`warnings`, exit 0) when the manager's terminal was started in
  another folder or its herdr space starts new terminals elsewhere, and says how to fix it.
- `factory update` says to type `/reload-plugins` in running Claude sessions when a band file
  changed.

## 0.15.1 – 2026-12-19

- Factory band: the arrows and Tab walk the whole `/factory` command list, not only the 6 rows
  shown; the list scrolls along with the focus (`↑ n more` / `↓ n more`).

## 0.15.0 – 2026-12-19

- Factory band: labelled sections (`NOW`, `OPEN`, `SETTINGS`) with rules between them; the
  settings moved to a `Settings` tab in the header; the autopilot badge (`auto ● <n> left`,
  `auto ● ∞ endless`, `auto ○ off`) is always in the header; the budget offers `∞ endless` and
  `limit to <n> jobs`.
- Factory band footer: the `/factory` commands; while you type `/factory …` it lists the matching
  ones with their arguments (at most 6, in place of the question cards), and a click fills the
  prompt.
- `factory band --json` has `commands` (the manager's `/factory` commands); the manager skill's
  `argument-hint` names `triage`.

## 0.14.3 – 2026-12-19

- Lead template: `Other – <text>` in an answer is the human's own words.

## 0.14.2 – 2026-12-19

- Factory band drawn as on the canvas: settings as chips (no brackets), each setting a group that
  wraps whole; badges and option keys on tinted grounds instead of inverse colors (readable on
  the band's ground); the picked option and send filled in its color; tabs underlined; a lighter
  grey-blue ground; two blank rows less, so a question fits.

## 0.14.1 – 2026-12-19

- `factory init` and `factory update` also run `claude plugin update factory-band@<marketplace>
  --scope project`: `install` kept Claude Code's cached copy of an installed band, so a new band
  never showed.

## 0.14.0 – 2026-12-19

- Factory band: one press on an option answers (after the 5 s undo time), with a note typed
  first; an option that needs a note is only picked, and Enter in the note sends it.
- A question with options always offers `Other` with a note: `factory answer q<n> Other --note
  <text>` answers in your own words (`Other – <text>`); `Other` without a note exits 2.
- The factory band has a look of its own: a round, dim blue frame on a dark grey-blue ground, the open
  count as a badge, and option keys in the color of what they do (Approve and Run green, Rework
  and Change amber, Not now grey); the picked option is filled and the send button takes its color.

## 0.13.0 – 2026-12-19

The factory band: questions, state and settings above the manager's prompt.

- New `factory ask <job-id|-> "<question>" --option <o>… --link <file|url>…`: a lead (its own job) or the
  manager asks the human; the question is `q<n>` on the board.
- New `factory questions [q<n>]` lists the questions; `factory answer q<n> …` answers one (also
  the board's decisions: approve, rework, design pick, design Change, autopilot). The manager gets
  a message only when it has something to do (`[factory band] <id> answered: …`).
- `factory approve` and `factory rework`, called from `factory answer`, refuse a job that is no
  longer waiting.
- New `factory band`: one read call for the band (manager, summary, now, idle, settings, presets, questions).
- New `factory app <job>`: starts the job's app for a manual check from main's `app.start`
  (a check change: it needs approval like other `project.json` commands).
- New `factory config --max-parallel <n>`: changes `maxParallel` with one command.
- Board fields `questions`, `nextQuestion` and `pendingSetups`.
- `factory status` shows `q<n> answered, not delivered`; `factory answer q<n> --resend` sends it again.
- The band plugin is installed per project by `factory init` and `factory update`
  (`.claude/` of the project, not user-wide; not while its files are changed by hand), and shows
  only in the manager session.
- Kit rules: the manager and leads ask the human only with `factory ask`; a lead checks the
  board's answer (`factory questions q<n> --json`) before it acts and before it ends its turn.

## 0.12.0 – 2026-12-18

Less waiting: fixes from the project-b run.

- A job in `needs-human` holds no slot; `factory next --auto` stops only when `maxParallel` jobs
  need the human (`<n> jobs need the human: …`).
- Jobs that wait for another job get `go` as soon as it no longer blocks: `factory hold`,
  `factory split` and a `factory go` that makes it wait release them, as `factory merge` did
  (`released`).
- New `factory prepare [<job>] [--component <c>]…` (manager only): runs the components' `setup`
  from main's `project.json` in REPO or a job worktree. `factory merge` runs it in REPO for the
  components the merge changed, after the go and rebase messages (a setup the job adds or changes
  is only shown for the human: `setup not run: …`, `notRun`);
  `factory hold <job> manual check` runs every setup in the job worktree. A design render that
  fails for every artboard points to `factory prepare`.
- `factory merge` no longer sends a job back to rebase when main is ahead only by
  `factory/backlog.md` commits (triage).
- `factory status --json` has `idle` (`{minutes, reasons}` when no job terminal works and no status
  file changed for 10 minutes) and `designer` per job; the text and the panel show both.
- `factory task merge` takes files of the task's own component that no other task line names and
  that are no hotspot, `factory/` file or dot path (`accepted`); `factory task start` names the task that adds a missing
  component (exit 3).
- The log hook writes a lead's or developer's own forks into the session's file.
- Kit: the manager never makes a lead wait by message and reports `idle`; manual checks use a fresh
  temporary data folder and are listed together; `[manual]` only when no test can see it; setup and
  intake name the longest `after:` chain; developers may change their own component's files;
  the architect lists tests that count entries.

## 0.11.0 – 2026-12-17

Resume after a reboot.

- `factory settings --resume on|off` (menu option 4) sets `resume` in
  `~/.config/factory/settings.json`.
- New kit hook `.claude/hooks/factory-resume.mjs` on `SessionStart` and `SessionEnd`: with
  `resume` on (Linux, herdr) a Claude session reports `claude --resume <id>` with its agent flags
  via OSC 7577, so herdr brings it back after a reboot; `/exit` clears it.
- `factory doctor` hints when `resume` is on and the repo has no resume hook.

## 0.10.0 – 2026-12-16

Fixes from the project-a run.

- Status files: `factory status set` writes an agent's status file under a lock; a broken
  file is shown as broken and blocks the agent's own commands, never the human's. Only the
  lead sets the size, a size only grows, and from `factory go` on the board keeps it; XL gets
  L's checks until the split.
- `factory manager claim [--takeover]` sets the manager's address on the board.
- A job that waits on another job's overlap frees its slot; `factory merge` tells it to run
  `factory job rebase <id>` when main conflicts with its branch.
- Check changes: a job that weakens `factory/project.json` checks or changes `.gitattributes`
  needs the human's approval (at the spec check or with `factory hold <id> escalate`);
  `factory merge` refuses it otherwise.
- Review rounds 2+ run only the lanes the new changes touch; each lane keeps the head it
  reviewed. Style findings never go into `## Polish`.
- `factory check` reports its runs, flags steps slower than 300 s, copies screenshots only for
  the picked components; the kit README has a `## Fast checks` section.
- `factory merge` refuses a branch that adds files REPO already has but main does not track,
  and at a capability's last feature commits the approved capability text with `Status: done`.
- The capability planner runs read-only (a hook allows only read commands and writes only to
  capability documents); `factory doctor` checks the hook scripts.
- Kit: the manager's skill is split into on-demand files (`capabilities.md`, `triage.md`,
  `design-check.md`, …); the lead ends its turn instead of polling; the designer renders only
  through the CLI; triage never appends to an open line when that changes its size.
- CLI: group help (`factory job --help`), short merge commit subjects, `factory log` is on
  after `factory init`.
- Update the CLI with `pnpm remove -g herdr-factory` first: a second `pnpm add -g` keeps the
  old commit.
