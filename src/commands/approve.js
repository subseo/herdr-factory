// factory approve | hold | rework: the human's answers the manager used to write into board.json by hand.
// approve: after the spec check the lead goes on; after APPROVE the job joins the merge queue.
// hold: the job waits for the human. rework: the lead gets the human's note (spec check: with its go).
// The design check: approve and rework need the human's pick (--design <v|none>), which
// src/design-pick.js checks and copies to JOB/design/chosen.*; the board records it as designPick
// (what factory go checks), then the lead gets its go.
// The diagnosis check of a bug job: approve stores the way the human picked (--fix <n|none>, fixPick), which factory go and factory
// gate ask for; rework there runs the debugger again.
// A review job's findings check: approve checks every decision in findings.md, stores the fix ids
// on the board (approvedFix), then the lead goes on. rework F<n>=… sets decisions in findings.md
// (only the human, through the manager) and keeps approvedFix in step.
// hold … escalate shows the human the job's weakened check keys at its branch and stores them
// (escalatedCheckChanges); approve after it records those the branch still weakens as
// approvedCheckChanges, so factory merge lets them through. hold … spec check does the same with
// spec.md's `## Check changes` (specCheckChanges); approve there stores those, a rework none. A key
// added after the hold was never shown.
// All three are manager-only (assertManager, src/manager.js): in a herdr terminal that is not the
// board's managerAddress they refuse before anything is read or changed.
// Each answers the lead's report, so each
// clears a pendingReport the lead could not deliver (factory report); a broken lead.json is left
// as it is with a warning line: the human's answer never stops on it.
import { isAbsolute, join, relative, resolve } from "node:path";
import { register } from "../cli.js";
import { assertBaseMerged } from "../based-on.js";
import { findJob, readBoard, updateBoard } from "../board.js";
import { checkChanges, formatChange, specCheckChanges } from "../check-changes.js";
import { loadConfig } from "../config.js";
import { NOT_A_FOLDER, designDir, irregularDesignDir } from "../design.js";
import { DESIGN_CHECK, assertPickable, designValue, noPickError, writePick } from "../design-pick.js";
import { DIAGNOSIS_CHECK, NO_FIX, assertDiagnosed, fixValue, readDiagnosis, soundDiagnosis, wayLines, waysSeen } from "../diagnosis.js";
import { FactoryError } from "../errors.js";
import { cut, exists, oneLine, readPlainText, someOf } from "../files.js";
import { FINDINGS_CHECK, fixIds, invalidDecisions, parseDecisionArgs, readFindings, setDecisions, setSummary, withApproved }
  from "../findings.js";
import { assertManager } from "../manager.js";
import { lookFiles, markLook, tipOf } from "../look.js";
import { advanceMergeQueue, enqueueMerge } from "../merge-queue.js";
import { jobNames } from "../names.js";
import { MANUAL_CHECK } from "../questions.js";
import { irregularJobDir, jobPaths, mainSha, repoRoot, worktreeBase } from "../repo.js";
import { PARKED } from "../night.js";
import { WHO, WHO_USAGE, answerAs, closeNight, nightReason, parkHint, recordDecision } from "../night-run.js";
import { failureText, runSetups, withSetup } from "../prepare.js";
import { assertNightMayDecide, assertNotPaused, endPause, keepMark, tellLead } from "../restart.js";
import { openReviewPoints, specReviewProblem } from "../spec-review.js";
import { clearPendingReport } from "../status-file.js";
import { isActive } from "./job.js";
import { releaseWaiters } from "./go.js";

/** @typedef {import("../ctx.js").Ctx} Ctx */
/** @typedef {import("../board.js").Job} Job */

const SPEC_CHECK = "spec check";
/** The hold reason of an ESCALATE (SKILL.md: `factory hold <id> escalate`). */
const ESCALATE = "escalate";
/** Times the manager may send a job back after an ESCALATE in one night. */
const NIGHT_REWORKS = 2;

/** The check changes of a job branch, both refs by their full names (a tag called like one would win).
 *  @param {Ctx} ctx @param {string} repo @param {string} branch */
const branchChecks = async (ctx, repo, branch) =>
  checkChanges(ctx, repo, `refs/heads/${branch}`, await mainSha(ctx, repo, (await loadConfig(repo)).mainBranch));

/** The `warning` field and `warning: …` lines of a command's output. @param {string[]} warnings */
const warned = (warnings) => ({ data: warnings.length ? { warning: warnings.join("\n") } : {},
  lines: warnings.map((w) => `warning: ${w}`) });

/** The `approvedCheckChanges` field and line of an answer that approves check changes: every key stored, when there are any. @param {string[]} keys */
const approvedChecks = (keys) => ({ data: keys.length ? { approvedCheckChanges: keys } : {},
  lines: keys.length ? [`check changes approved: ${keys.join(", ")}`] : [] });

/** Clears the lead's pendingReport; a warning (broken lead.json) goes into `warnings`.
 *  @param {Ctx} ctx @param {string} repo @param {string} id @param {string[]} warnings */
async function clearReport(ctx, repo, id, warnings) {
  await keepMark(ctx, repo, id);
  const w = await clearPendingReport(ctx, join(repo, "factory/jobs", id));
  if (w) warnings.push(w);
}

/** Every decision in findings.md is valid, else exit 3 listing `F<n> (<value>)`.
 *  @param {string} repo @param {string} id @returns {Promise<import("../findings.js").Finding[]>} the checked findings */
async function assertDecisions(repo, id) {
  const findings = await readFindings(join(repo, "factory/jobs", id));
  if (!findings) throw new FactoryError(`no findings.md yet: factory findings ${id}`, 3);
  const bad = invalidDecisions(findings);
  if (bad.length) throw new FactoryError(`${id}: findings.md has decisions that are not fix, backlog or drop: ${bad.join(", ")} – `
    + `set them with factory findings ${id} F<n>=fix|backlog|drop, then factory approve ${id} again`, 3, { invalid: bad });
  return findings;
}

/** The job still waits for the findings check (checked again inside the board lock). @param {Job} job */
function assertStillFindingsCheck(job) {
  if (job.waitingFor !== FINDINGS_CHECK)
    throw new FactoryError(`${job.id} no longer waits for the findings check (now: ${job.waitingFor ?? job.stage}): nothing changed`, 3);
}

/**
 * The lead's go after the spec or the design check: a picked artboard first, then the human's
 * note (rework) or the older spec-notes.md.
 * @param {string} jobDir @param {string|null} design the pick (null: spec check, "none": waived)
 * @param {string|null} file the rework's note as the lead knows it (JOB/…)
 */
async function goMessage(jobDir, design, file) {
  if (design && design !== "none") return `go – design JOB/design/chosen.md${file ? `, apply ${file}` : ""}`;
  if (file) return `go – apply ${file}`;
  return (await exists(join(jobDir, "spec-notes.md"))) ? "go – apply JOB/spec-notes.md" : "go";
}

/**
 * approve, or rework with `rework`, of a job in the design check (or any job when --design is
 * given): checks the pick, writes chosen.*, sets stage spec and sends the lead its go. Every
 * refusal comes before anything changes.
 * @param {Ctx} ctx @param {string} repo @param {Job} job @param {string|null} design @param {Record<string, unknown>} values
 * @param {{note: string, file: string}|null} rework the note as typed and as JOB/…
 * @returns {Promise<import("../cli.js").CommandResult>}
 */
async function answerDesignCheck(ctx, repo, job, design, values, rework) {
  const { id } = job;
  if (design !== null && job.waitingFor !== DESIGN_CHECK)
    throw new FactoryError(`${id} is not in the design check (waiting for: ${job.waitingFor ?? "nothing"}): run the command without --design`, 3);
  if (nightReason(values) !== null) {
    if (design === "none") throw new FactoryError(`${id}: at night never without a design – ${parkHint(id)}`, 3);
    await assertReviewed(repo, id);
  }
  // A linked folder would make every file check pass and the pick write chosen.* outside JOB.
  const folder = await irregularDesignDir(repo, id);
  if (folder) throw new FactoryError(`${id}: ${folder} ${NOT_A_FOLDER}: replace it with a real folder, `
    + "the designer writes and renders the artboards into it, then pick again", 3);
  const dir = designDir(repo, id);
  if (design === null) throw await noPickError(dir, id, rework ? "rework" : "approve");
  if (design !== "none") await assertPickable(dir, id, design, rework ? `factory rework ${id} ${rework.note}` : `factory approve ${id}`);
  // The files come before the board: a board with designPick always has its chosen.*.
  await writePick(dir, design);
  await updateBoard(repo, (b) => {
    const j = findJob(b, id);
    if (j.waitingFor !== DESIGN_CHECK) throw new FactoryError(`${id} is no longer in the design check`, 3);
    if (answerAs(b, j, values, ctx) === "manager") recordDecision(b, id, DESIGN_CHECK, `approve --design ${design}`, values, ctx);
    delete j.parked;
    j.stage = "spec";
    j.waitingFor = null;
    j.designPick = design;
  });
  const jobDir = join(repo, "factory/jobs", id);
  /** @type {string[]} */
  const warnings = [];
  await endPause(ctx, repo, id);
  await clearReport(ctx, repo, id, warnings);
  const message = await goMessage(jobDir, design, rework?.file ?? null);
  const w = await tellLead(ctx, repo, id, message);
  if (w) warnings.push(w);
  const done = rework ? `sent ${message}` : `go – design ${design === "none" ? "waived" : design}`;
  const out = warned(warnings);
  return { data: { go: true, design, ...(rework ? { file: rework.file } : {}), merging: null, ...out.data },
    text: [`${id}: ${done}`, ...out.lines].join("\n") };
}

/** @param {Job} job */
function assertDiagnosisCheck(job) {
  if (job.stage !== "needs-human" || job.waitingFor !== DIAGNOSIS_CHECK)
    throw new FactoryError(`${job.id} is not in the diagnosis check (now: ${job.waitingFor ?? job.stage}): nothing changed`, 3);
}

/** The way approve stores: the one picked, or the only one there is. @param {string} repo @param {Job} job @param {string|null} fix @param {boolean} night the manager decides alone */
async function pickedWay(repo, job, fix, night) {
  const { id } = job;
  if (fix === NO_FIX) {
    if (night) throw new FactoryError(`${id}: at night a bug is never left without a fix: ${parkHint(id)}`, 3);
    return fix;
  }
  const d = await soundDiagnosis(repo, id, `factory rework ${id} <note-file> has the factory-debugger complete it`);
  if (night && (d.verdict !== "PROVEN" || job.diagnose === "only"))
    throw new FactoryError(`${id}: ${job.diagnose === "only" ? "the human asked only for the analysis" : `the verdict is ${d.verdict}`}, that is not decided at night: ${parkHint(id)}`, 3);
  if (job.fixSeen !== undefined && job.fixSeen !== waysSeen(d))
    throw new FactoryError(`${id}: the ways in JOB/diagnosis.md changed since the human saw them – factory hold ${id} ${DIAGNOSIS_CHECK} again, then ask again`, 3);
  const way = fix ?? (d.ways.length === 1 ? "1" : null);
  if (way !== null && Number(way) <= d.ways.length) return way;
  const answers = `factory approve ${id} --fix <${[...d.ways.map((_, i) => i + 1), NO_FIX].join("|")}>, or factory rework ${id} <note-file> to look again`;
  throw new FactoryError([`${id}: ${way ? `the diagnosis has no fix ${way}` : d.ways.length ? "the diagnosis names several ways" : "the diagnosis names no way to fix it"} – ${answers}`,
    ...wayLines(d)].join("\n"), 3, { ways: d.ways });
}

/**
 * approve in the diagnosis check: the lead goes on to the spec with the way, or ends the job without a fix. Every refusal comes before
 * anything changes.
 * @param {Ctx} ctx @param {string} repo @param {Job} held @param {string|null} fix @param {Record<string, unknown>} values
 * @returns {Promise<import("../cli.js").CommandResult>}
 */
async function answerDiagnosis(ctx, repo, held, fix, values) {
  const { id } = held;
  assertDiagnosisCheck(held);
  const way = await pickedWay(repo, held, fix, nightReason(values) !== null);
  await updateBoard(repo, (b) => {
    const job = findJob(b, id);
    assertDiagnosisCheck(job);
    if (answerAs(b, job, values, ctx) === "manager") recordDecision(b, id, DIAGNOSIS_CHECK, `approve --fix ${way}`, values, ctx);
    delete job.parked;
    job.stage = "spec";
    job.waitingFor = null;
    job.fixPick = way;
    // It counts for an empty branch or for an older pick.
    delete job.gatePassed;
  });
  /** @type {string[]} */
  const warnings = [];
  await endPause(ctx, repo, id);
  await clearReport(ctx, repo, id, warnings);
  const message = way === NO_FIX ? "go – no fix" : `go – fix ${way} of JOB/diagnosis.md`;
  const w = await tellLead(ctx, repo, id, message);
  if (w) warnings.push(w);
  const out = warned(warnings);
  return { data: { go: way !== NO_FIX, fix: way, merging: null, ...out.data }, text: [`${id}: sent ${message}`, ...out.lines].join("\n") };
}

/** What was answered, approved or built for an earlier diagnosis says nothing about the next one. @param {Job} job */
function forgetAnswers(job) {
  for (const k of /** @type {const} */ (["fixPick", "fixSeen", "gatePassed", "specApproved", "approvedCheckChanges", "designPick", "built"])) delete job[k];
}

/** A note to this job is one for the debugger: it waits in the diagnosis check, or has not started to build. Parked, it goes back to where it was. @param {string} repo @param {Job} job */
async function isUndiagnosed(repo, job) {
  if (!job.diagnose || !isActive(job.stage) || job.waitingFor === PARKED) return false;
  if (job.waitingFor === DIAGNOSIS_CHECK || job.stage === "spec") return true;
  try { await assertDiagnosed(repo, job); }
  catch (e) { if (e instanceof FactoryError) return true; throw e; }
  return false;
}

/**
 * rework of a bug job that does not build yet, whatever stage it is in: the debugger looks again with the human's note, and an earlier
 * answer is gone. Back to `review` like another job, it would build what nobody has diagnosed.
 * @param {Ctx} ctx @param {string} repo @param {Job} held @param {string} file the note as the lead knows it @param {Record<string, unknown>} values
 * @returns {Promise<import("../cli.js").CommandResult>}
 */
async function diagnoseAgain(ctx, repo, held, file, values) {
  const { id } = held;
  if (nightReason(values) !== null) throw new FactoryError(`${id} has no answered diagnosis, that is not decided at night: ${parkHint(id)}`, 3);
  let wasMerging = false;
  await updateBoard(repo, (b) => {
    const job = findJob(b, id);
    assertStillWaiting(job, values);
    if (job.stage !== held.stage || job.waitingFor !== held.waitingFor) throw new FactoryError(`${id} changed meanwhile (now: ${job.waitingFor ?? job.stage}): look again`, 3);
    answerAs(b, job, values, ctx);
    wasMerging = job.stage === "merging";
    b.mergeQueue = b.mergeQueue.filter((q) => q !== id);
    job.stage = "spec";
    job.waitingFor = null;
    forgetAnswers(job);
    for (const k of /** @type {const} */ (["parked", "escalatedCheckChanges", "specCheckChanges"])) delete job[k];
  });
  /** @type {string[]} */
  const warnings = [];
  await endPause(ctx, repo, id);
  await clearReport(ctx, repo, id, warnings);
  const message = `diagnose again – details in ${file}`;
  const w = await tellLead(ctx, repo, id, message);
  if (w) warnings.push(w);
  const merging = wasMerging ? await advanceMergeQueue(ctx, repo, warnings) : null;
  // It no longer builds or waits for its merge: who waited for that goes on.
  const { released, warnings: more } = await releaseWaiters(ctx, repo, id);
  warnings.push(...more);
  const out = warned(warnings);
  return { data: { go: false, file, merging, released, ...out.data },
    text: [`${id}: sent ${message}`, ...(merging ? [`${merging}: merging – rebase sent to its lead`] : []), ...released.map((r) => `${r}: go`), ...out.lines].join("\n") };
}

/**
 * factory answer passes `expectWaiting` (values, never a CLI flag): the job must still wait for
 * that, checked before approve and rework pick their branch and again inside the board lock, so a
 * second answer of the same question changes nothing (an approve of a job no longer held would
 * queue it for merge).
 * @param {Job} job @param {Record<string, unknown>} values
 */
function assertStillWaiting(job, values) {
  const want = values.expectWaiting;
  if (typeof want === "string" && (job.stage !== "needs-human" || job.waitingFor !== want))
    throw new FactoryError(`already answered: ${job.id} no longer waits for the ${want} (now: ${job.waitingFor ?? job.stage})`, 3);
}

/** At night the independent review stands in for the human's own look at the spec. @param {string} repo @param {string} id */
async function assertReviewed(repo, id) {
  const problem = await specReviewProblem(join(repo, "factory/jobs", id));
  if (problem) throw new FactoryError(`${id} needs a passed spec review at night: ${problem} – factory rework ${id} <file> --night "<why>" sends the spec back, ${parkHint(id)}`, 3);
}

/** @param {Job} job */
function assertCanQueue(job) {
  if (job.waitingFor === PARKED) throw new FactoryError(`${job.id} was parked while it worked, there is nothing to approve: answer its question, or factory rework ${job.id} <file>`, 3);
  if (!isActive(job.stage)) throw new FactoryError(`${job.id} is ${job.stage}: nothing to approve`, 3);
  if (["merge-queue", "merging"].includes(job.stage)) throw new FactoryError(`${job.id} is already in stage ${job.stage}`, 3);
}

/**
 * The approver judges after factory gate, and nothing but the board knows that both ran at this commit. The human's yes to an escalate or a
 * manual check stands above it, the manager's at night does not.
 * @param {Job} job @param {string|null} tip the commit at the end of the job's branch @param {boolean} manager who says yes
 */
function assertGatePassed(job, tip, manager) {
  if (!manager && [ESCALATE, MANUAL_CHECK].includes(job.waitingFor ?? "") || (tip !== null && job.gatePassed === tip)) return;
  throw new FactoryError(`the gate has not passed at ${tip?.slice(0, 7) ?? job.branch}: the lead runs factory gate ${job.id}, then approve again `
    + `(hc send ${jobNames(job).lead} 'run factory gate ${job.id}, then report')`, 3);
}

/** @param {string[]} files of lookFiles */
const lookText = (files) => `look at what changed in ${someOf(files.map(oneLine), 5)}`;

const APPROVE_USAGE = `factory approve <job> [--design <v|none> | --fix <n|none>] ${WHO_USAGE}`;

register("approve", {
  summary: "The human approves a job: after the spec check the lead goes on, after the design check with the picked artboard (--design), after the diagnosis check of a bug job with the way to fix it (--fix); otherwise it joins the merge queue",
  usage: APPROVE_USAGE,
  options: { design: { type: "string" }, fix: { type: "string" }, ...WHO },
  async run(ctx, { positionals: [id], values }) {
    if (!id) throw new FactoryError(`usage: ${APPROVE_USAGE}`, 2);
    const design = designValue(values.design), fix = fixValue(values.fix);
    if (design !== null && fix !== null) throw new FactoryError(`--design and --fix answer different checks\nusage: ${APPROVE_USAGE}`, 2);
    const repo = await repoRoot(ctx);
    await assertManager(ctx, repo, "factory approve");
    const reason = nightReason(values);
    await closeNight(ctx, repo);
    const boardNow = await readBoard(repo);
    const held = findJob(boardNow, id);
    // The gate's own APPROVE is no decision of the human's: a job that waits for nothing needs no flag.
    const decides = held.stage === "needs-human" || reason !== null;
    if (decides) answerAs(boardNow, held, values, ctx);
    else await assertNotPaused(ctx, repo, held);
    if (reason !== null) await assertNightMayDecide(ctx, repo, held);
    // Before the branch is picked from held: a job that moved on would take another branch.
    assertStillWaiting(held, values);
    if (design !== null || held.waitingFor === DESIGN_CHECK) return answerDesignCheck(ctx, repo, held, design, values, null);
    if (fix !== null || held.waitingFor === DIAGNOSIS_CHECK) return answerDiagnosis(ctx, repo, held, fix, values);
    if (reason !== null && held.waitingFor && ![SPEC_CHECK, MANUAL_CHECK].includes(held.waitingFor))
      throw new FactoryError(`${id}: ${held.waitingFor} is not approved at night: ${parkHint(id)}`, 3);
    if (reason !== null && held.waitingFor === SPEC_CHECK) await assertReviewed(repo, id);
    // findings.md is checked before the board changes: a refusal leaves board and lead as they were.
    if (held.waitingFor === FINDINGS_CHECK) {
      const approvedFix = fixIds(await assertDecisions(repo, id));
      await updateBoard(repo, (b) => {
        const job = findJob(b, id);
        assertStillFindingsCheck(job);
        answerAs(b, job, values, ctx);
        delete job.parked;
        job.stage = "audit";
        job.waitingFor = null;
        job.approvedFix = approvedFix;
      });
      /** @type {string[]} */
      const warnings = [];
      await endPause(ctx, repo, id);
      await clearReport(ctx, repo, id, warnings);
      const w = await tellLead(ctx, repo, id, "go");
      if (w) warnings.push(w);
      const out = warned(warnings);
      return { data: { go: true, merging: null, approvedFix, ...out.data }, text: [`${id}: go`, ...out.lines].join("\n") };
    }
    // An ESCALATE approved: the keys the hold showed the human that the branch still weakens (read from its
    // commits, as factory merge does). Recorded only when the job still waits for it inside the lock.
    const weakNow = held.waitingFor === ESCALATE && held.escalatedCheckChanges?.length
      ? (await branchChecks(ctx, repo, held.branch)).weakened.map((c) => c.key) : [];
    const tip = (await ctx.run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${held.branch}`], { cwd: repo })).stdout.trim() || null;
    // What came after they were sent to look: their yes is not about that.
    const unseen = held.waitingFor === MANUAL_CHECK && held.lookAt && reason === null ? await lookFiles(ctx, repo, boardNow, { ...held, lookedAt: held.lookAt }) : [];
    if (unseen.length) throw new FactoryError(`${id} changed again what the human sees (${someOf(unseen.map(oneLine), 3)}) since they were asked to look: run factory hold ${id} ${MANUAL_CHECK} again, then they look once more`, 3, { look: unseen });
    const look = held.waitingFor === SPEC_CHECK || held.waitingFor === MANUAL_CHECK ? [] : await lookFiles(ctx, repo, boardNow, held), toLook = held.waitingFor === ESCALATE && look.length > 0;
    let specCheck = false;
    /** @type {string[]} */
    let escalateChecks = [];
    /** @type {string[]} */
    let specChecks = [];
    /** @type {string[]} */
    let notApproved = [];
    await updateBoard(repo, (b) => {
      const job = findJob(b, id);
      assertStillWaiting(job, values);
      const manager = decides && answerAs(b, job, values, ctx) === "manager";
      if (manager && job.waitingFor !== held.waitingFor) throw new FactoryError(`${id} changed meanwhile (now: ${job.waitingFor ?? job.stage}): look again`, 3);
      specCheck = job.waitingFor === SPEC_CHECK;
      escalateChecks = [];
      specChecks = [];
      notApproved = [];
      if (specCheck) {
        job.stage = "spec";
        job.specApproved = true;
        // What the hold showed the human, never spec.md as it is now: no snapshot, no key.
        // A weaker check is never the manager's decision: factory merge refuses it until the human approved it.
        if (manager) notApproved = job.specCheckChanges ?? [];
        else if (Array.isArray(job.specCheckChanges)) job.approvedCheckChanges = specChecks = [...job.specCheckChanges];
      }
      else {
        assertCanQueue(job);
        assertBaseMerged(b, job);
        assertGatePassed(job, tip, manager);
        if (look.length && !toLook) throw new FactoryError(`${id} changed what the human sees (${someOf(look.map(oneLine), 3)}), and they look at it before the merge: run factory hold ${id} ${MANUAL_CHECK}, `
          + "they answer with approve or rework", 3, { look });
        if (job.waitingFor === ESCALATE) {
          const shown = job.escalatedCheckChanges ?? [];
          const before = job.approvedCheckChanges ?? [];
          const added = weakNow.filter((k) => shown.includes(k) && !before.includes(k));
          if (added.length) job.approvedCheckChanges = [...before, ...added];
          escalateChecks = job.approvedCheckChanges ?? [];
        }
        if (job.waitingFor === MANUAL_CHECK && !manager) {
          job.lookedAt = tip ?? "";
          delete job.lookDue;
          delete job.lookAt;
        }
        if (toLook) {
          job.stage = "needs-human";
          markLook(job, look);
          if (tip) job.lookAt = tip;
        } else {
          job.stage = "merge-queue";
          enqueueMerge(b, job);
        }
      }
      if (manager) recordDecision(b, id, job.waitingFor ?? "merge", "approve", values, ctx);
      delete job.escalatedCheckChanges;
      delete job.specCheckChanges;
      delete job.parked;
      job.waitingFor = toLook ? MANUAL_CHECK : null;
    });
    /** @type {string[]} */
    const warnings = [];
    if (notApproved.length) warnings.push(`check changes are not approved at night: ${notApproved.join(", ")} – factory merge refuses the job while it needs them`);
    await endPause(ctx, repo, id);
    await clearReport(ctx, repo, id, warnings);
    if (specCheck) {
      const w = await tellLead(ctx, repo, id, await goMessage(join(repo, "factory/jobs", id), null, null));
      if (w) warnings.push(w);
      const out = warned(warnings);
      const checks = approvedChecks(specChecks);
      return { data: { go: true, merging: null, ...checks.data, ...out.data }, text: [`${id}: go`, ...checks.lines, ...out.lines].join("\n") };
    }
    const checks = approvedChecks(escalateChecks);
    // The human said yes to what the approver asked, and has not seen the job yet: the same question as any other look.
    if (toLook) {
      const prepared = await prepareJob(ctx, repo, id, warnings), out = warned(warnings);
      return { data: { queued: false, merging: null, waitingFor: MANUAL_CHECK, look, prepared, ...checks.data, ...out.data }, text: [`${id}: waits for the human (${MANUAL_CHECK}): ${lookText(look)}`, ...checks.lines, ...out.lines].join("\n") };
    }
    const merging = await advanceMergeQueue(ctx, repo, warnings);
    const out = warned(warnings);
    const text = [`${id}: in the merge queue`, ...(merging ? [`${merging}: merging – rebase sent to its lead`] : []), ...checks.lines, ...out.lines];
    return { data: { queued: true, merging, ...checks.data, ...out.data }, text: text.join("\n") };
  },
});

/**
 * Every component's setup (main's config) in the job worktree, for the human's manual check. Never
 * stops the hold: a failure or a missing worktree is a warning.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {string} id @param {string[]} warnings
 * @returns {Promise<string[]>}
 */
async function prepareJob(ctx, repo, id, warnings) {
  try {
    const config = await loadConfig(repo);
    const folder = await irregularJobDir(repo, id);
    if (folder) { warnings.push(`no setup run: ${folder} ${NOT_A_FOLDER}`); return []; }
    const jp = jobPaths(repo, await worktreeBase(ctx, repo), id);
    if (!(await exists(jp.worktree))) { warnings.push(`no job worktree to prepare: ${jp.worktree}`); return []; }
    const r = await runSetups(ctx, config, jp.worktree, withSetup(config), join(jp.dir, "prepare.log"));
    warnings.push(...r.failed.map((f) => `${failureText(f)}: factory prepare ${id}`));
    return r.prepared;
  } catch (e) {
    warnings.push(`prepare: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
}

register("hold", {
  summary: "A job waits for the human (diagnosis check, spec check, design check, findings check, manual check, escalate)",
  usage: "factory hold <job> <why...>",
  async run(ctx, { positionals: [id, ...why] }) {
    const reason = why.join(" ").trim();
    if (!id || !reason) throw new FactoryError("usage: factory hold <job> <why...>", 2);
    const repo = await repoRoot(ctx);
    await assertManager(ctx, repo, "factory hold");
    /** @type {string[]} */
    const warnings = [];
    // An ESCALATE: the job's weakened checks now, for the human; approve records only these. A hold never stops
    // on them: a broken config or a missing branch is a warning, and no key is stored.
    /** @type {import("../check-changes.js").Change[]|null} */
    let escalated = null;
    if (reason === ESCALATE) {
      const held = findJob(await readBoard(repo), id);
      try { escalated = (await branchChecks(ctx, repo, held.branch)).weakened; }
      catch (e) { warnings.push(`no check changes stored for the human: ${/** @type {Error} */ (e).message}`); }
    }
    // A spec check: the keys spec.md's `## Check changes` lists now, for the human; approve stores only these.
    /** @type {{key: string, why: string}[]|null} */
    let specChecks = null;
    if (reason === SPEC_CHECK) {
      const text = await readPlainText(join(repo, "factory/jobs", id, "spec.md"));
      if (text === null) warnings.push("JOB/spec.md is missing or not a plain file: no check changes stored for the human");
      specChecks = specCheckChanges(text ?? "");
    }
    // The diagnosis check of a bug job: its result for the human. A hold never stops on a file that is not right.
    /** @type {string[]} */
    let found = [];
    let seen = "";
    if (reason === DIAGNOSIS_CHECK) {
      if (!findJob(await readBoard(repo), id).diagnose) throw new FactoryError(`${id} is no bug job, it has no diagnosis: nothing changed`, 3);
      const d = await readDiagnosis(repo, id);
      seen = waysSeen(d);
      if (!d) warnings.push("JOB/diagnosis.md is missing or not a plain file");
      else {
        found = [`diagnosis: ${d.verdict ?? "no verdict"}`, ...(d.cause ? [`cause: ${cut(oneLine(d.cause), 600)}`] : []), ...wayLines(d)];
        if (d.problems.length) warnings.push(`JOB/diagnosis.md: ${d.problems.join("; ")}`);
      }
    }
    const before = await readBoard(repo), look = reason === MANUAL_CHECK ? await lookFiles(ctx, repo, before, findJob(before, id)).catch(() => []) : [], lookAt = reason === MANUAL_CHECK ? await tipOf(ctx, repo, findJob(before, id)) : null;
    let wasMerging = false, specReview = false;
    await updateBoard(repo, (b) => {
      const job = findJob(b, id);
      if (!isActive(job.stage)) throw new FactoryError(`${id} is ${job.stage}: nothing to hold`, 3);
      specReview = job.specReview === true && (reason === SPEC_CHECK || reason === DESIGN_CHECK);
      wasMerging = job.stage === "merging";
      job.stage = "needs-human";
      job.waitingFor = reason;
      if (reason === MANUAL_CHECK) markLook(job, look);
      if (lookAt) job.lookAt = lookAt;
      // The lead of a parked job may report on: its question to the human stays until they answer.
      if (job.parked) job.parked.waitingFor = reason;
      // A new spec or design check needs a new answer.
      if (reason === SPEC_CHECK) { delete job.specApproved; delete job.approvedCheckChanges; }
      if (escalated) job.escalatedCheckChanges = escalated.map((c) => c.key);
      else delete job.escalatedCheckChanges;
      if (specChecks) job.specCheckChanges = specChecks.map((e) => e.key);
      else delete job.specCheckChanges;
      if (reason === DIAGNOSIS_CHECK) {
        forgetAnswers(job);
        job.fixSeen = seen;
      }
      if (reason === DESIGN_CHECK) {
        job.design = true;
        delete job.designPick;
      }
      b.mergeQueue = b.mergeQueue.filter((q) => q !== id);
    });
    await clearReport(ctx, repo, id, warnings);
    const merging = wasMerging ? await advanceMergeQueue(ctx, repo, warnings) : null;
    // A held job no longer blocks (overlap skips needs-human): the jobs that waited for it go on.
    const { released, warnings: releaseWarnings } = await releaseWaiters(ctx, repo, id);
    warnings.push(...releaseWarnings);
    // The human starts the whole app for a manual check: every component's setup, in the job worktree.
    const prepared = reason === MANUAL_CHECK ? await prepareJob(ctx, repo, id, warnings) : null;
    // The human's answer stands in for the spec review: they must see what it left open.
    const open = specReview ? await openReviewPoints(join(repo, "factory/jobs", id)) : [];
    const out = warned(warnings);
    const shown = escalated ? escalated.map(formatChange) : (specChecks ?? []).map((e) => e.why ? `${e.key} – ${e.why}` : e.key);
    const text = [`${id}: waits for the human (${reason})${look.length ? `: ${lookText(look)}` : ""}`, ...found, ...shown.map((l) => `check changes for the human: ${l}`), ...open.map((l) => `spec review for the human: ${l}`),
      ...(merging ? [`${merging}: merging – rebase sent to its lead`] : []), ...released.map((r) => `${r}: go`), ...out.lines];
    return { data: { waitingFor: reason, ...(look.length ? { look } : {}), merging, released, ...(prepared ? { prepared } : {}), ...(found.length ? { diagnosis: found } : {}), ...(shown.length ? { checkChanges: shown } : {}), ...(open.length ? { specReview: open } : {}), ...out.data }, text: text.join("\n") };
  },
});

const REWORK_USAGE = "factory rework <job> <note-file> [F<n>=fix|backlog|drop …] [--design <v|none> | --again] " + WHO_USAGE;

/** @param {Job} job */
function assertSpecOrDesignCheck(job) {
  if (job.stage !== "needs-human" || (job.waitingFor !== SPEC_CHECK && job.waitingFor !== DESIGN_CHECK))
    throw new FactoryError(`--again is for the spec or design check: ${job.id} is ${job.waitingFor ? `waiting for ${job.waitingFor}` : `in ${job.stage}`}`, 3);
}

/**
 * The spec goes back without an answer: the lead has it changed and reports it again. Until the next answer factory go
 * refuses the job: no approval and no pick stay, and a job that had no spec check of its own (an M job) gets one.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {string} id @param {string} file @param {Record<string, unknown>} values
 */
async function specAgain(ctx, repo, id, file, values) {
  await updateBoard(repo, (b) => {
    const job = findJob(b, id);
    assertStillWaiting(job, values);
    assertSpecOrDesignCheck(job);
    if (answerAs(b, job, values, ctx) === "manager") recordDecision(b, id, job.waitingFor ?? "", `rework ${file}`, values, ctx);
    delete job.parked;
    if (!job.design) job.specCheck = true;
    delete job.specApproved;
    delete job.designPick;
    // What is built follows the old spec: nobody starts on it.
    delete job.built;
    job.stage = "spec";
    job.waitingFor = null;
    delete job.specCheckChanges;
  });
  /** @type {string[]} */
  const warnings = [];
  await endPause(ctx, repo, id);
  await clearReport(ctx, repo, id, warnings);
  const message = `spec again – apply ${file}`;
  const w = await tellLead(ctx, repo, id, message);
  if (w) warnings.push(w);
  const out = warned(warnings);
  return { data: { go: false, again: true, file, merging: null, ...out.data }, text: [`${id}: sent ${message}`, ...out.lines].join("\n") };
}

register("rework", {
  summary: "The human sends a job back with a note file: in the spec check the lead goes on with it, in the design check with the picked artboard too (--design), in the diagnosis check the debugger looks again, and with --again the spec comes back to the human changed; otherwise the job goes back to review. F<n>=fix|backlog|drop sets a review job's decisions",
  usage: REWORK_USAGE,
  options: { design: { type: "string" }, again: { type: "boolean" }, ...WHO },
  async run(ctx, { positionals: [id, note, ...args], values }) {
    if (!id || !note) throw new FactoryError(`usage: ${REWORK_USAGE}`, 2);
    const sets = parseDecisionArgs(args, REWORK_USAGE);
    const design = designValue(values.design);
    if (values.again && (design !== null || sets.length)) throw new FactoryError("--again takes no --design and no F<n>=: it answers nothing yet", 2);
    const reason = nightReason(values);
    if (reason !== null && (design !== null || sets.length)) throw new FactoryError("--night takes no --design and no F<n>=: the spec comes back, or the job goes to review", 2);
    const repo = await repoRoot(ctx);
    await assertManager(ctx, repo, "factory rework");
    await closeNight(ctx, repo);
    const path = resolve(ctx.cwd, note);
    if (!(await exists(path))) throw new FactoryError(`no note file ${path}: write the human's note there first`, 2);
    // The lead knows its job folder as JOB.
    const rel = relative(join(repo, "factory/jobs", id), path);
    const file = rel && !rel.startsWith("..") && !isAbsolute(rel) ? `JOB/${rel}` : path;
    const boardNow = await readBoard(repo);
    const held = findJob(boardNow, id);
    assertStillWaiting(held, values);
    answerAs(boardNow, held, values, ctx);
    if (reason !== null) await assertNightMayDecide(ctx, repo, held);
    if (reason !== null && ![SPEC_CHECK, DESIGN_CHECK, ESCALATE].includes(held.waitingFor ?? ""))
      throw new FactoryError(`${id} (${held.waitingFor ?? held.stage}) is not sent back at night: ${parkHint(id)}`, 3);
    // At night a note never approves the spec: the changed spec is reviewed again.
    if (values.again || (reason !== null && held.waitingFor !== ESCALATE)) return specAgain(ctx, repo, id, file, values);
    // Review jobs have no design check, so decisions never go with one.
    if (sets.length && (!held.review?.length || design !== null || held.waitingFor === DESIGN_CHECK))
      throw new FactoryError("F<n>=<decision> only works for a review job", 2);
    if (design !== null || held.waitingFor === DESIGN_CHECK) return answerDesignCheck(ctx, repo, held, design, values, { note, file });
    if (await isUndiagnosed(repo, held)) return diagnoseAgain(ctx, repo, held, file, values);
    if (sets.length && !isActive(held.stage))
      throw new FactoryError(`${id} is ${held.stage}: nothing to rework`, 3);
    const findingsFile = join(repo, "factory/jobs", id, "findings.md");
    // findings.md before the board: a refused decision leaves board and lead as they were. The
    // board update below checks the stage again; if the board moved in between, findings.md is
    // changed but the rework is refused – the human runs it again.
    if (sets.length) await setDecisions(findingsFile, id, sets);
    const summary = sets.length ? setSummary(sets, findingsFile) : null;
    const set = summary ? { set: summary.set } : {};
    const setLine = summary ? [summary.line] : [];
    if (held.waitingFor === FINDINGS_CHECK) {
      // The reviewers the note names audit again; the lead collects the findings and reports again.
      await updateBoard(repo, (b) => {
        const job = findJob(b, id);
        assertStillFindingsCheck(job);
        answerAs(b, job, values, ctx);
        delete job.parked;
        job.stage = "audit";
        job.waitingFor = null;
        // The lead may collect again: the next approve stores the fix ids anew.
        delete job.approvedFix;
      });
      /** @type {string[]} */
      const warnings = [];
      await endPause(ctx, repo, id);
      await clearReport(ctx, repo, id, warnings);
      const message = `audit again – details in ${file}`;
      const w = await tellLead(ctx, repo, id, message);
      if (w) warnings.push(w);
      const out = warned(warnings);
      return { data: { go: false, audit: true, file, merging: null, ...set, ...out.data },
        text: [...setLine, `${id}: sent ${message}`, ...out.lines].join("\n") };
    }
    let specCheck = false, wasMerging = false;
    /** The stage a job parked while it worked goes back to. @type {string|null} */
    let back = null;
    await updateBoard(repo, (b) => {
      const job = findJob(b, id);
      assertStillWaiting(job, values);
      if (answerAs(b, job, values, ctx) === "manager") {
        if (job.waitingFor !== ESCALATE) throw new FactoryError(`${id} changed meanwhile (now: ${job.waitingFor ?? job.stage}): look again`, 3);
        const before = b.night?.decisions.filter((d) => d.job === id && d.check === ESCALATE).length ?? 0;
        if (before >= NIGHT_REWORKS) throw new FactoryError(`${id} was already sent back twice after an ESCALATE tonight: ${parkHint(id)}`, 3);
        recordDecision(b, id, ESCALATE, `rework ${file}`, values, ctx);
      }
      specCheck = job.waitingFor === SPEC_CHECK;
      back = job.waitingFor === PARKED && job.parked ? job.parked.stage : null;
      delete job.parked;
      // The human's note may reject a check change the spec listed: none is approved here; one the
      // reworked spec still needs comes back through the gate's ESCALATE.
      if (specCheck) { job.stage = "spec"; job.specApproved = true; }
      else if (back) job.stage = back;
      else {
        if (!isActive(job.stage)) throw new FactoryError(`${id} is ${job.stage}: nothing to rework`, 3);
        wasMerging = job.stage === "merging";
        job.stage = "review";
        // What comes back is something else than what they saw.
        delete job.lookedAt;
        delete job.lookAt;
        delete job.lookDue;
        b.mergeQueue = b.mergeQueue.filter((q) => q !== id);
      }
      if (Array.isArray(job.approvedFix)) job.approvedFix = withApproved(job.approvedFix, sets);
      // A rework answers an escalation too: the keys it showed are approved by no later approve.
      delete job.escalatedCheckChanges;
      delete job.specCheckChanges;
      job.waitingFor = null;
    });
    /** @type {string[]} */
    const warnings = [];
    await endPause(ctx, repo, id);
    await clearReport(ctx, repo, id, warnings);
    const message = specCheck ? await goMessage(join(repo, "factory/jobs", id), null, file)
      : back ? `go on – apply ${file}` : `rework – details in ${file}`;
    const w = await tellLead(ctx, repo, id, message);
    if (w) warnings.push(w);
    const merging = wasMerging ? await advanceMergeQueue(ctx, repo, warnings) : null;
    const out = warned(warnings);
    const text = [`${id}: ${specCheck ? "" : back ? `back to ${back}, ` : "back to review, "}sent ${message}`, ...(merging ? [`${merging}: merging – rebase sent to its lead`] : []),
      ...out.lines];
    return { data: { go: specCheck, file, merging, ...set, ...out.data }, text: [...setLine, ...text].join("\n") };
  },
});
