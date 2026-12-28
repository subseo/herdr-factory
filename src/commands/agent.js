// factory agent start: the reviewers, the spec reviewer and the approver that a mixed preset runs on Codex (its codex block),
// each in a terminal of its own, a child of the lead. Terminals and not subagents: Claude Code cannot run a
// Codex agent. What a reviewer's message names comes from the board (reviewerPicks, reviewerNotes), so the
// lead cannot leave anything out. Developers and the test-writer start with factory task start.
import { rename } from "node:fs/promises";
import { basename, join } from "node:path";
import { register } from "../cli.js";
import { findJob, readBoard } from "../board.js";
import { codexTrustCheck } from "../codex-trust.js";
import { REVIEWER_AGENTS, REVIEWER_KEYS, REV_ROLES } from "../config.js";
import { FactoryError } from "../errors.js";
import { exists, isRegularFile } from "../files.js";
import { agentCommand, codexBlocker } from "../harness.js";
import { hcList, hcRun, herdrRename, newId, ownTerminal } from "../herdr.js";
import { jobMeta, sourceLines } from "../job-meta.js";
import { jobNames } from "../names.js";
import { codexRole, jobPreset } from "../presets.js";
import { assertNotPaused } from "../restart.js";
import { guardPushes } from "../push-guard.js";
import { headSha, jobDirs, jobPaths, repoRoot, worktreeBase } from "../repo.js";
import { JOB_PART, useTemp } from "../temp-folder.js";
import { readUserSettings } from "../user-settings.js";

/** @typedef {import("../board.js").Job} Job */

const USAGE = "factory agent start <job> <role>… [--round <n> | --audit [--note rework-<n>.md]]";
/** Terminal key per role ("code-reviewer" → "code"). */
const KEYS = new Map(Object.entries(REV_ROLES).map(([key, role]) => [role, key]));
const ROLES = [...KEYS.keys()];
/** A role that reviews the diff, in a round or an audit. @param {string} role */
const isLane = (role) => REVIEWER_KEYS.includes(KEYS.get(role) ?? "");

/**
 * The agent's result file and where its older version goes at a start: left in place, it would pass for the
 * new result when the agent stops without writing one.
 * @param {string} dir the job folder @param {string} key @param {string|null} round
 */
const resultOf = (dir, key, round) => key === "approver"
  ? { file: join(dir, "decision.md"), aside: join(dir, "gate-decision.md") }
  : key === "spec" ? { file: join(dir, "spec-review.md"), aside: join(dir, "replaced-spec-review.md") }
  : { file: join(dir, round === "audit" ? "audit" : `round-${round}`, `review-${key}.md`),
    aside: join(dir, round === "audit" ? "audit" : `round-${round}`, `replaced-review-${key}.md`) };

/**
 * The part of a reviewer's message after the job line: the round or the audit, and only the extras that apply.
 * @param {string} key @param {string} round "1", "2", … or "audit" @param {string|null} note the human's note for another audit
 * @param {NonNullable<Job["reviewerNotes"]>[string]|undefined} notes
 */
function reviewLines(key, round, note, notes) {
  const audit = round === "audit";
  return [
    audit ? "Review: audit, targets: JOB/audit/targets.md." : `Review round ${round}.`,
    // The architect's agent file has several modes; the others only review.
    key === "architecture" ? `mode: ${audit ? "Audit" : `Review round ${round}`}.` : "",
    `Write JOB/${audit ? "audit" : `round-${round}`}/review-${key}.md.`,
    note ? `Audit again: apply the human's note JOB/${note}.` : "",
    notes?.lanes.length ? `extra lanes: ${notes.lanes.join(", ")} (in addition to your own lane).` : "",
    notes?.fix.length ? `fix findings: ${notes.fix.join(", ")} (JOB/findings.md).` : "",
    notes?.design && key === "ui" ? "This job builds to a picked artboard: compare JOB/screenshots/ with JOB/design/chosen.png." : "",
  ];
}

register("agent start", {
  summary: "Start reviewers, the spec reviewer or the approver that the job's preset runs on Codex, each in its own terminal and tab",
  usage: USAGE,
  options: { round: { type: "string" }, audit: { type: "boolean" }, note: { type: "string" } },
  async run(ctx, { positionals: [id, ...asked], values }) {
    const roles = [...new Set(asked)];
    if (!id || !roles.length) throw new FactoryError(`usage: ${USAGE}`, 2);
    if (roles.includes("test-writer")) throw new FactoryError("the test-writer runs a task of plan.md: factory task start <job> <task>", 2);
    const unknown = roles.find((r) => !ROLES.includes(r));
    if (unknown) throw new FactoryError(`unknown role ${unknown}: use ${ROLES.join(", ")}`, 2);
    const reviews = roles.some(isLane);
    const number = values.round === undefined ? null : String(values.round);
    if (number !== null && !/^[1-9]\d*$/.test(number)) throw new FactoryError(`--round takes a round number\nusage: ${USAGE}`, 2);
    if (reviews && (number === null) === (values.audit !== true)) throw new FactoryError(`a reviewer needs --round <n> or --audit\nusage: ${USAGE}`, 2);
    const round = values.audit === true ? "audit" : number;
    if (values.note !== undefined && round !== "audit") throw new FactoryError(`--note is for another audit (--audit)\nusage: ${USAGE}`, 2);

    const repo = await repoRoot(ctx);
    const wtBase = await worktreeBase(ctx, repo);
    const job = findJob(await readBoard(repo), id);
    await assertNotPaused(ctx, repo, job);
    const jp = jobPaths(repo, wtBase, id);
    if (!job.space || !job.lead) throw new FactoryError(`${id} has no space yet: factory job start ${id} first`, 2);
    if (!(await exists(jp.worktree))) throw new FactoryError(`the job worktree is missing: ${jp.worktree}`, 1);
    const note = values.note === undefined ? null : basename(String(values.note));
    if (note !== null && !(/^rework-\d+\.md$/.test(note) && await isRegularFile(join(jp.dir, note))))
      throw new FactoryError(`--note takes the human's note, a file JOB/rework-<n>.md: there is no JOB/${note}`, 2);
    const latest = Math.max(0, ...Object.keys(job.reviewerPicks ?? {}).map(Number).filter(Number.isInteger));
    if (reviews && round !== "audit" && Number(round) < latest) throw new FactoryError(`round ${latest} is the latest of ${id}: use --round ${latest}`, 3);
    const preset = await jobPreset(ctx, job, await readUserSettings(ctx), null);

    // Every role is checked before the first start: a refusal leaves nobody running.
    const names = jobNames(job);
    const dirs = await jobDirs(ctx, repo, wtBase, id);
    const live = await hcList(ctx);
    /** @type {{role: import("../presets.js").CodexRole, key: string, terminal: string, old: boolean}[]} */
    const starts = [];
    for (const role of roles) {
      const key = /** @type {string} */ (KEYS.get(role));
      if (!codexRole(preset, role))
        throw new FactoryError(`${role} does not run on Codex in this job: start ${REVIEWER_AGENTS[key] ?? `factory-${role}`} as a subagent`, 3);
      if (role === "approver") {
        if ((await jobMeta(repo, id)).size !== "L") throw new FactoryError(`only a size L job has an approver: ${id} is done with factory gate`, 3);
        const { file, aside } = resultOf(jp.dir, key, null);
        if (job.gatePassed !== await headSha(ctx, jp.worktree) || !(await exists(file) || await exists(aside)))
          throw new FactoryError(`the approver starts after a passed gate at HEAD: run factory gate ${id} first`, 3);
        if (await exists(file) && await exists(aside))
          throw new FactoryError(`the approver has decided already: read JOB/decision.md (for a new decision run factory gate ${id} first)`, 3);
      } else if (role === "spec-reviewer") {
        if (!(await isRegularFile(join(jp.dir, "spec.md")))) throw new FactoryError(`there is no spec to review: write JOB/spec.md first, then factory agent start ${id} spec-reviewer`, 3);
      } else {
        const picks = job.reviewerPicks?.[/** @type {string} */ (round)];
        const pick = `factory reviewers ${id} ${round}`;
        if (!Array.isArray(picks)) throw new FactoryError(`no reviewers are picked for ${round === "audit" ? "the audit" : `round ${round}`} yet: run ${pick} first`, 3);
        // With the human's note any lane may audit again, also one the targets did not pick.
        if (!picks.includes(key) && note === null)
          throw new FactoryError(`${role} is not picked for ${round === "audit" ? "the audit" : `round ${round}`} (picked: ${picks.join(", ") || "none"}): start only what ${pick} names`, 3);
      }
      const terminal = names.rev(key);
      const old = live.find((t) => ownTerminal(t, terminal, dirs));
      if (old?.status === "working") throw new FactoryError(`${terminal} is still working: wait for it (hc wait ${terminal}), or end it with hc kill ${terminal}`, 3);
      starts.push({ role: /** @type {import("../presets.js").CodexRole} */ (role), key, terminal, old: !!old });
    }
    await codexTrustCheck(ctx, repo, await codexBlocker(ctx, repo, job.branch));
    await guardPushes(ctx, jp.worktree);
    const temp = await useTemp(ctx, repo, job, JOB_PART);
    const commands = [];
    for (const s of starts) {
      const message = [`Job ${id}. REPO=${repo}. JOB=${jp.dir}. Job worktree: ${jp.worktree}. Lead: ${job.lead}.`,
        ...(s.role === "approver" ? ["factory gate passed, its result is JOB/gate-decision.md: write yours to JOB/decision.md."]
          : s.role === "spec-reviewer" ? [...sourceLines(repo, job), "Check JOB/spec.md and write JOB/spec-review.md."]
          : reviewLines(s.key, /** @type {string} */ (round), note, job.reviewerNotes?.[/** @type {string} */ (round)])),
        "Read factory/README.md first. Your result is the file; end your turn when it is written."].filter(Boolean).join(" ");
      commands.push({ ...s, argv: await agentCommand(ctx, preset, s.role, jp.worktree, message, { repo, wtBase, temp }) });
    }

    /** @type {{role: string, terminal: string, address: string}[]} */
    const started = [];
    /** @type {string[]} */
    const warnings = [];
    for (const { role, key, terminal, old, argv } of commands) {
      if (old) { await ctx.run("hc", ["kill", terminal]); await ctx.run("hc", ["rm", terminal]); }
      const tab = newId("tb");
      const { file, aside } = resultOf(jp.dir, key, round);
      const moved = await exists(file);
      if (moved) await rename(file, aside);
      try {
        const { address } = await hcRun(ctx, { name: terminal, cwd: jp.worktree, space: job.space, tab, keep: true, argv });
        started.push({ role, terminal, address });
      } catch (e) {
        if (moved) await rename(aside, file);
        if (!(e instanceof FactoryError) || !started.length) throw e;
        throw new FactoryError(`${e.message}\nalready started: ${started.map((s) => s.role).join(", ")}`, e.code, { started });
      }
      const w = await herdrRename(ctx, "tab.rename", { id: tab, name: role });
      if (w) warnings.push(w);
    }
    return { data: { started, ...(warnings.length ? { warnings } : {}) },
      text: [...started.map((s) => `started ${s.terminal} (${s.address}): ${s.role}`), ...warnings].join("\n") };
  },
});
