# An example job

The factory built itself for a while. This is one of its jobs, number 025, with the files it left behind, word for word. It is a small one (size S): the lead
writes spec and plan, one developer builds, two reviewers look at it.

## The problem

`factory gate` decides whether a job may merge. It accepted the review verdict `SKIPPED` for every reviewer, because a job that touches no UI needs
no UI review. But it did not ask whether the reviewer *should* have been skipped. An agent that marked the security review as skipped
would have passed.

## The spec

```markdown
# Spec: Gate refuses skipped lanes

Job 025-gate-refuses-skipped, size S, bugfix. From 021 (security review).

## Goal
`factory gate` accepts `VERDICT: SKIPPED` for every lane, and `closingCheck` (src/findings.js) treats a SKIPPED lane as not reviewed. A hand-written or leftover SKIPPED review for a lane that `factory reviewers` picked (integration.md `## Reviewers (round n)`, line `- picked:`) therefore passes the gate and lets the code reviewer alone close a security fix finding. The docs also lack the own-lane rule.

## Acceptance criteria
- AC1 [unit] Bug: with a last round whose `## Reviewers (round <n>)` block lists lane X under `- picked:` and `round-<n>/review-X.md` is `VERDICT: SKIPPED`, `factory gate` reports a problem naming round, lane and file (rerun that reviewer). Test: Given integration.md picks security and review-security.md is SKIPPED, When gate runs, Then a problem `round-1: security is SKIPPED but factory reviewers picked it`.
- AC2 [unit] A lane not listed as picked, or a round with no Reviewers block (older jobs), may still be SKIPPED: the existing gate tests stay green. Only the block of the gate's round counts.
- AC3 [review] templates/factory/review-format.md "Fix findings" states the own-lane rule: a fix finding's `closed` line must come from one of its own lanes when that lane reviewed the round; the code reviewer's line alone doesn't close another lane's finding.
```

The tags say how each criterion is proven: `[unit]` by a test, `[review]` by a reviewer. Larger jobs also have `[live]` and
`[manual]`.

## The plan

```markdown
# Plan: Gate refuses skipped lanes

Size S, one task, no new contract.

## Contract
None. In src/commands/gate.js, in the review loop, read the `## Reviewers (round <round>)` block of integration.md, take its `- picked:` line (comma-separated lanes, or `none`); a lane in it whose verdict is SKIPPED adds the problem above.

## Tasks

- t1-skipped-lanes | node | after: - | src/commands/gate.js, test/gate.test.js, templates/factory/review-format.md, README.md
```

One line per task: its name, the component, what it waits for, the files it may change. Tasks that share no file run in parallel.

## The decision

```
VERDICT: APPROVE

Gate (size S): check-1 green at d3c2192, round 1: security PASS, ux SKIPPED, ui SKIPPED, code PASS, architecture SKIPPED.
```

The gate wrote this, not an agent. UX and UI reviewers were not set up in this project, and a job of size S gets no architecture review.

## The follow-up

The security reviewer passed the fix and wrote down two things that were still open. This is the first:

> src/commands/gate.js:187 – The picks come from integration.md, which the lead writes by hand (templates/claude/agents/factory-lead.md:21,144,149). A last round that has no `## Reviewers (round n)` block also passes (AC2, "older jobs"). So an agent that makes `round-<n+1>/` itself without running `factory reviewers`, or deletes or edits the block, can still SKIP security and let the code reviewer close a security fix finding (the 021 bypass). It is the same agent-writable-source problem 022 fixed for `designPick`. → Store the picks of each round where only the CLI writes them (the job's board entry, like `designPick`, written by `factory reviewers`), and have the gate read them from there. As a smaller step: when integration.md has any `## Reviewers (round k)` block, require a block for the gate's round too (a missing one means a hand-made round: rerun `factory reviewers <job> <n>`). (review-security, round 1)

That is a good follow-up: the fix was right, and the source it relied on was not. It became job 027, which stores the picks on the board, where
the CLI writes them. The rule from it is now part of [the concepts](concepts.md#a-gate-that-computes).
