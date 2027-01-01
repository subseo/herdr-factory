# herdr-factory

A software factory for coding agents, built on [herdr](https://herdr.dev) and
[Claude Code](https://claude.com/claude-code). You describe features. A team of agents specs, plans, builds,
tests, reviews and merges them, several jobs in parallel, each in its own git worktree. You decide what gets built,
and you answer what the agents may not decide alone.

![The factory band above the prompt: what waits for you, answered with one key](docs/images/band.png)

> **What this is.** My own working setup, published as a template and a source of ideas. I have used it every day since
> December 10, 2026, on Linux and on my own projects, so it is young. There is no support and no promise that updates won't break yours. Fork it, take the
> parts you like, or just read [the concepts](docs/concepts.md) and [the lessons](docs/lessons-learned.md).

## The idea in one minute

Most of the work in a multi-agent setup is not building. In the first version, where agents did everything by hand, about
90 % of the tokens in one project went into coordination and checking, and 10 % into code. So the mechanical steps moved into a tested
command line tool, `factory`:

- **The CLI does what needs no judgment**: worktrees, starting agents, running checks, picking reviewers, the merge queue,
  cleaning up.
- **Agents do what needs judgment**: specs, plans, code, reviews.
- **You do what only you should do**: say what gets built, approve a big spec, look at a design, answer a real question.

```mermaid
flowchart LR
    you([You]) -- "/factory …" --> manager["Manager<br/>your Claude Code session"]
    manager --> lead1["Lead, job 1<br/>own worktree"] & lead2["Lead, job 2<br/>own worktree"]
    lead1 --> dev1["Developers<br/>a worktree per task"]
    lead1 -.-> sub1["Architect, reviewers"]
    lead2 --> dev2["Developers"]
    lead1 & lead2 -- "gate passed" --> queue[["Merge queue<br/>main into the branch, full check"]]
    queue --> main[(main)]
```

One real job from start to end, with its files: [an example job](docs/example-job.md).

## Worth stealing

These work without the rest of the factory. Each links to the reasons and the code.

| Idea | Why |
|---|---|
| [A CLI for the mechanics](docs/concepts.md#mechanics-belong-in-a-cli) | cheaper, testable, the same in every project |
| [Files are the truth, messages only point at them](docs/concepts.md#files-are-the-truth) | any agent can die and be replaced |
| [Process by size](docs/concepts.md#the-size-decides-the-process) | a one-file fix needs no architect |
| [A gate that computes instead of believing](docs/concepts.md#a-gate-that-computes) | an agent cannot quietly leave out a reviewer the diff needs |
| [Follow-ups wait](docs/concepts.md#follow-ups-wait) | reviewers create work faster than anyone needs it |
| [Queues for tests](docs/concepts.md#tests-are-the-scarce-resource) | ten agents, one machine |
| [Three layers against a push](docs/concepts.md#guards-in-layers) | a rule in a prompt is not a guard |

## Before you run it

Read this part. The factory starts agents that work for hours without you.

- **Agents run commands on your machine, as your user.** Claude agents start in Claude Code's `auto` permission mode, so
  most commands run without asking you. There is no container and no VM around them (the project's tests can run in [microVMs](docs/manual.md#checks-in-microvms), the agents do not). Use a machine and an account
  where that is acceptable, or put the whole setup into a VM.
- **The guards stop mistakes, not an attacker.** They block `git push` from the factory's worktrees, edits of the board with the edit tools (not
  through the shell) and some commands that hit too many processes. Review verdicts and check results are files an agent could forge. An agent that
  works around the guards on purpose gets through. On 2026-12-26 an unquoted variable in one agent's `kill`
  ended nearly every process of my session ([what I learned](docs/lessons-learned.md#an-agent-ended-my-whole-session)).
- **`factory init` changes the permissions of the repo.** It adds allow rules to `.claude/settings.json`, among them `Bash(git *)`, `Bash(hc *)` and
  `Bash(factory *)`. They hold for every Claude session in that repo, and for everyone you share the file with.
- **Codex agents** run in Codex's own sandbox. What needs to leave it, Codex's automatic review approves, not you (`--approve-for-me`). They also start with
  `--dangerously-bypass-hook-trust`, so that the factory's hooks run.
- **`pi` agents have no permission system at all.** Only the hooks guard them.
- **Prompt injection is a real risk.** Agents read your code, its dependencies and command output. Don't point the factory
  at a repo you don't trust.
- **It merges into your local `main` by itself** (or into a staging branch) when a job passes its gate and its check. It pushes nothing but the branch and the tag of a release you asked for, and it never merges that.
- **You say how closely you follow.** `/factory auto supervised`: jobs start alone, and you look at what they change in the app before it merges. `/factory auto standard`: they also merge without your look, and you are asked only when a spec, a manual check or a decision needs you. With a staging branch it also decides how much each job is tested.
- **With the autopilot on it finds its own work too**: bugs that reviewers proved and security findings become jobs without a question to you.
- **It uses many tokens.** Over 122 jobs a job cost about 20 $ on average at API list prices, with a wide spread. I
  run it on subscriptions. Start with one job at a time: `factory config --max-parallel 1`, in a plain shell, after the
  set-up commit (it commits `factory/project.json`).

What each guard covers and what it does not is in the [manual](docs/manual.md#rules-every-agent-follows).

## Quick start

You need Linux, [herdr](https://herdr.dev), [Claude Code](https://claude.com/claude-code) 2.1.211 or newer, Node 22 or newer, pnpm,
git 2.46 or newer (Ubuntu 24.04 ships 2.43), `flock` and `jq`. Details: [requirements](docs/manual.md#requirements).

```sh
pnpm add -g github:subseo/herdr-factory
factory settings                 # once per machine: Claude only, or Claude and pi

cd my-project                    # a git repo with at least one commit
factory init                     # detects the stack, writes factory/, .claude/, .codex/hooks.json and .agents/
git add .claude .codex/hooks.json .agents/skills/factory factory
git commit -m "Set up the factory"
factory doctor                   # what is still missing
```

`factory init` also installs the herdr panel (not with `--no-mod`) and, for this checkout, a small Claude Code plugin: the band in the picture above.

Then open a herdr terminal in the project, start `claude`, accept the trust dialog and type:

```
/factory setup                   the manager reads the code and asks what it cannot tell
/factory Add a CSV export        one feature, as a job
/factory status                  who works on what, what waits for you
```

An empty folder works too: `factory init` and `/factory setup` start with a small runnable app
([a new tool from scratch](docs/manual.md#a-new-tool-from-scratch)).

## Daily use

| You type | What happens |
|---|---|
| `/factory <feature>` | a new job |
| `/factory discover <idea>` | clarify the idea first, then it becomes a job |
| `/factory capability <text>` | something too big for one job: cut into 2 to 6 features that run in order |
| `/factory auto standard 5` | build the backlog, at most 5 jobs |
| `/factory night all` | work overnight. You answer the open questions before; then the manager decides by fixed rules, also merges jobs whose manual check you still have to do, and reports in the morning |
| `/factory approve`, `/factory rework <job> <note>` | your decision about a job that waits for you |

Everything else, every command and every file: [the manual](docs/manual.md).

## What is solid and what is not

| Part | State |
|---|---|
| Jobs, checks, reviews, merge queue with Claude Code | used daily since December 10, 2026, several hundred jobs |
| Building with Claude Code, reviewing with Codex | used in real projects |
| Codex for everything | works, less used; some rough edges with its sandbox |
| Night run | experimental: a few real nights |
| `pi` with other models | experimental: a handful of jobs |
| macOS, Windows | never tested |

Checked with herdr's `hc` 0.1.23 and `herdr-app` 0.1.21, and Claude Code 2.1.358. herdr and Claude Code change fast, so a newer version
may break something here.

## Read more

- [Concepts](docs/concepts.md): the ideas, why they are built this way, and where in the code
- [Lessons learned](docs/lessons-learned.md): what broke in real runs, with numbers
- [An example job](docs/example-job.md): spec, plan, decision and follow-up of a real job
- [Manual](docs/manual.md): every command, file and rule
- [Design decisions](docs/design.md): the running log of decisions, in German
- [Changelog](CHANGELOG.md)

## Working on it

Plain JavaScript modules with JSDoc types. No build step, no runtime dependencies.

```sh
pnpm install
pnpm typecheck
pnpm test        # about 3000 tests with a fake herdr, in temp folders
```

`src/` is the CLI, `templates/` is what `factory init` writes into a project (all agent prompts are in
`templates/claude/`), `mod/` is the herdr panel. The conventions are in [CLAUDE.md](CLAUDE.md).
Bugs and small fixes: [CONTRIBUTING.md](CONTRIBUTING.md). Security: [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
