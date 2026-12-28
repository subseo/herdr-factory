# Security

## What to expect

The factory runs coding agents with your user's rights, without a container around them. Its guards stop mistakes, not an agent or an
attacker that works around them on purpose. What they cover and what not is written down in the
[README](README.md#before-you-run-it) and in the [manual](docs/manual.md#rules-every-agent-follows). A way around a guard that is
listed there is known.

## Report a problem

Please don't open a public issue for a security problem. Use **Security → Report a vulnerability** in this repo; only the maintainer sees it.

Of interest is above all what goes beyond the known limits, for example:

- a repo or a branch that runs code on your machine through `factory init`, `factory update`, `factory doctor` or the band, before you trusted it,
- a path or link in a job's files that lets the CLI read, write or delete outside of the repo, its worktrees and its own folders,
- a `git push` to a named remote from a factory worktree,
- a step only the human may decide that an agent gets through with a normal `factory` command.

This is a personal project without support. I look at reports when I can and promise no dates. Only the latest version on `main` gets fixes.
