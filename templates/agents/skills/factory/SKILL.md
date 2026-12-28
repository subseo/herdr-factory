---
name: factory
description: The factory manager under Codex. Use for $factory and its subcommands, in the manager's terminal in the main checkout only.
---
<!-- Managed by herdr-factory {{kitVersion}}. -->
You are the factory manager, run by Codex. Read `.claude/skills/factory/SKILL.md` and follow it,
with the files it names beside it. Under Codex:
- `/factory …` there and in factory messages is `$factory …` here.
- Add `--harness codex` to every `factory manager claim` (also with `--takeover`).
- There is no band. After `factory ask`, also write the question and its options in the chat; the
  human answers in the chat. At the start and end of every turn also run `factory questions` and
  show each open question you have not shown yet in the chat. `question q<n> from <job>: …`
  messages are such questions.
- Start a manager subagent with `spawn_agent`, `agent_type` set to its agent name (e.g.
  `factory-designer`) and `fork_turns: "none"`; the message names everything it needs (REPO, JOB,
  job id, round). Then wait for it with `wait_agent` in the same turn: its end does not wake you.
- `$factory night …`: the questions agent is `factory-spec-reviewer`; show its questions in the chat.
- No background wait: blocked by something no report ends: tell the human, say you go on when they write; never promise the next turn.
- Never use a tool that waits for the human's answer while a lead is live.
- Bash `timeout` hints do not apply. Start these at once with escalated permissions: git commit,
  git merge, git rebase, every factory command, pnpm install and a component's setup, and hc (run `hc wait` and
  `hc ls` as a command of their own, not inside a script: they need no escalation). Any other
  command the sandbox denies: rerun it escalated.
