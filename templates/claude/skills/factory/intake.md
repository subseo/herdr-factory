# Intake

<!-- Managed by herdr-factory {{kitVersion}}. Project rules: factory/local/factory-manager.md -->

Read this when you clarify a request with the human: `/factory setup`, `/factory discover`,
`/factory capability`.

## /factory discover <idea>
A `factory-recon` run on the code the idea touches, the rounds, then the brief
`factory/briefs/<slug>.md`. One job: its backlog line ends in `(brief: <slug>)` (`## Brief` below).
More than one job: commit the brief and the human's `factory/decisions.md` entries first, then
`/factory capability` with the request and the line `Brief: <REPO>/factory/briefs/<slug>.md`.

## Rounds
- Read `factory/product.md` and `factory/decisions.md` if they exist: never ask what they answer,
  and a brief never contradicts them without saying so.
- Code first: a `factory-recon` run answers what the code can answer. Never ask the human that.
- A round bundles every question that does not depend on another. Give each a recommendation
  and its reason, so "yes" takes it. Ask no obvious questions.
- Use `AskUserQuestion` only for a clear fork and only while no job has `lead.live: true`;
  otherwise ask with `factory ask -`.
- A feature gets at most 3 rounds. Big open branches after that mean more than one job: propose
  `/factory capability` with the brief as its input.
- A look question becomes the line's `design` tag (the design check). A feasibility question
  goes into the brief's `## Open questions` with the assumption and "check first" for the lead.
- The human took every recommendation two rounds in a row: before you write, show once the 3
  decisions that are hardest to reverse ("X instead of Y – consequence Z").
- List the decisions you made yourself under `## Assumptions`, never as the human's.

## product.md
`factory/product.md`: what the product is for, at most about two pages. `/factory setup` writes
it; `factory init` does not.

```markdown
# Product

## Purpose
<the problem it solves and for whom, in a few sentences>

## Users
<who uses it and what each wants>

## Core flows
<the main things users do, one line each>

## Rules
<business rules and invariants the code must keep>

## Anti-goals
<what the product does not do>

## Glossary
<domain words and what they mean here>
```

## decisions.md
`factory/decisions.md`: one entry per decision, newest last. `/factory setup` starts it;
`factory init` does not. Each entry is the heading and 2–4 lines: the decision, the rejected
alternative, why, how hard it is to reverse, the source.

```markdown
## <date> <short title>
<decision> instead of <rejected alternative>, because <why>.
Hard to reverse: <low | high, and what it would cost>. Source: <setup | job-id | cap-id | brief <slug>>.
```

## Brief
`factory/briefs/<slug>.md`, about 60–100 lines at most. The slug is `[a-z0-9-]+`, from the
title. The slug is new: no brief in `factory/briefs/` has it yet. The brief of a started line
(`- [x]`) is not changed.

```markdown
# Brief: <title>

## Goal
<the problem and the value for users, the human's words quoted>

## Decisions
- <decision> (instead of <alternative>, because <reason>)

## Anti-goals
- <what this feature does not do>

## Acceptance
- B1 [unit|integration|e2e|review|live|manual]: Given <value> · When <action> · Then <result>

## Code
- Components: <names>; files to copy: <paths>; traps the recon found: <paths, why>

## Assumptions
- <a small decision the manager made itself> (or "None.")

## Open questions
- <question> – assumption: <…>, check first (or "None.")
```

Once the human agrees, for one job:
- Add the backlog line `- [ ] <Title> – <one sentence> (brief: <slug>)` where it belongs in
  priority; `after:` only for code it needs. If it lengthens the longest `after:` chain, tell
  the human and suggest a split. Tag order: `after, brief, design, spec check` (`design` for an open look choice,
  `spec check` if the human wants to see the spec).
- Add the `factory/decisions.md` entries the human made (source `brief <slug>`).
- Commit the brief, `factory/backlog.md` and `factory/decisions.md` at once.
- Say how it starts: `/factory next` or the autopilot. "Start now": put the line first and run
  `factory next`.
