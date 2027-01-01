# Staging and release

<!-- Managed by herdr-factory {{kitVersion}}. Project rules: factory/local/factory-manager.md -->

Read this when the human wants a staging branch or a release, and on a message about staging or a release. The rest counts only while
`factory status --json` has `staging`: jobs merge into `{{mainBranch}}` then, and only a release changes the human's release branch.
`factory staging` shows how it stands. Nobody pushes to the release branch, you and the human neither.

## Turning it on

Only on the human's word: tell them that all jobs must be merged first and that nothing is pushed. `factory staging on`; exit 3 says
what to do first. Cut off: the same command again. Then you and the running agents start again: their texts name the new branch.
It names scripts that go by the old branch: tell the human, and propose one backlog line that changes them as the note says.

## The check of {{mainBranch}}

Before its merge a job is checked as much as its risk and the autopilot's mode ask for: `factory check` decides and says it (`medium risk (ui), mode standard: targeted`). Everything is checked on `{{mainBranch}}`, by a program in the
background: after `staging.every` merges, when a capability is built, around a night, and after half an hour in which nobody worked. Wait for nothing and run nothing for it.
- The human wants one job checked fully before its merge: `factory job full <id>`. Never on your own, and nothing makes it less.
- `factory doctor` hints at `critical` or `shared`: propose a list to the human, a few globs. `critical`: where a fault costs most (rights, secrets, deletion, backup). `shared`: the
  part of a component's `paths` that another one owns and it only uses. On their yes: `factory config --critical "<glob>, <glob>"`, `factory config --shared "<component>=<glob>, <glob>"`.
- `closed: limit`: that many merges wait for the check. `factory merge` put the job back into the queue (exit 3): its lead gets its rebase when
  the check is green. Tell the human once.
- `capability <cap-id>: built, waits for the check`: not done yet; the line `capability <cap-id> done` comes with the message.
- `the check of … could not run: <why>`: what you can end yourself (disk space: `factory cleanup --old`), end; then `factory staging check`. Else tell the human.

## `… is red at <commit>: <steps>`

Jobs go on working, but only a repair merges. Tell the human in one line, then at once:
1. `factory job new --repair --diagnose "<the red steps> – <the whole message>"`, `factory job start <id>`: it starts also with every slot taken.
   One repair at a time; two red steps are one repair, unless they plainly have nothing to do with each other. Do not look for the cause yourself.
   The message names one merge and the human wants it out: a repair whose text says "revert <job>" (without `--diagnose`).
2. The step failed for a reason outside the code (network, disk full): `factory staging check` runs everything again. Never twice for the same red step.
3. Its merge with a green check makes `{{mainBranch}}` green, and the queue goes on alone. `… stays red: <steps>`: the next repair, for these.
A job whose check is red only for that waits by itself, and its lead hears when `{{mainBranch}}` is green: a `stalled:` line of it needs nothing. The human took the bad
merge out of `{{mainBranch}}` themselves: `factory staging check`.

At night a repair belongs to the run: answer its checks as `night.md` says, and park it when its cause is not proven. The run ends after two
repairs that did not help.

## A release

Only on the human's word, with their version ("release 1.4.0"), never at night. It covers the push of the branch `release/<version>`, the pull request and
the tag, so first tell them: version, commit, GitHub repo (`factory staging` names it). Not the merge: the human does that.
1. `factory release <version>`. Exit 3 says what stops it. The check takes everything from nothing and can take hours; jobs go on.
2. `release … is checked and waits for the human: <url>`: give them the link and the part "Look at by hand" of its text. They merge it there with
   "Create a merge commit".
3. They say it is merged, or `factory status` shows an open release at `/factory`: `factory release`. It tags the merge and brings it back into `{{mainBranch}}`.
4. `… is not what was checked`: the human merged something else with it or changed it there. Show them the files; they bring their branch into `{{mainBranch}}`, then a new version.
5. `… is over, its check is red`: a job mends it (`--repair` only when `{{mainBranch}}` is red too), then the same version again, on their word.
- `factory release stop "<why>"` ends one. Something the human wants mended before any release: `factory release block "<what>"`, later `unblock <n>`. One the human has merged is finished instead.
- Never run `git push` or `gh` yourself, and never merge the pull request.
