// factory gate: the mechanical approval – a green check at HEAD that covers the diff, a clean last review round,
// follow-ups collected, nothing uncommitted. Writes decision.md; the approver runs only for L jobs.
// A review job that changed nothing (audit only) needs no check and no round: valid decisions in findings.md.
// A review job with fix findings also needs every fix finding confirmed closed in the last round.
// A review job whose findings.md no longer matches the fix ids the human approved (approvedFix on
// the board) gets VERDICT: ESCALATE before anything else: only the human moves a fix finding.
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { assertBaseMerged } from "../based-on.js";
import { register } from "../cli.js";
import { findJob, readBoard, roundPicks, updateBoard } from "../board.js";
import { isStaging, leftRed, missingSteps } from "../staging.js";
import { jobFiles, judge } from "../needs.js";
import { checkChanges, formatChange, mainConfigAt, neverText, unapproved } from "../check-changes.js";
import { checkOutputs } from "../check-partial.js";
import { loadConfig, loadJobConfig, REVIEWER_KEYS } from "../config.js";
import { designDir, irregularDesignDir } from "../design.js";
import { hasChosen, pickState } from "../design-chosen.js";
import { DIAGNOSIS_CHECK, NO_FIX, assertDiagnosed } from "../diagnosis.js";
import { FactoryError } from "../errors.js";
import { exists, readJson, readText, writeTextAtomic } from "../files.js";
import { jobMeta } from "../job-meta.js";
import { componentsFor, diffChoice } from "../affected.js";
import { lookFiles, markLook } from "../look.js";
import { approvalDrift, closingCheck, invalidDecisions, readFindings } from "../findings.js";
import { changedFiles, dirtyFiles, git, headSha, jobPaths, mainSha, repoRoot, untrackedFiles, workingChanges, worktreeBase } from "../repo.js";
import { verdictOf } from "../review-files.js";
import { NO_ACS, changedTestFiles, hasAcs, isTestTask, jobNeedsTests, readAcs, testFileProblems, textsAt, uncovered } from "../test-tasks.js";
import { parsePlanTasks } from "../plan.js";
import { hasRoundHeads, laneReviews } from "../review-rounds.js";
import { fingerprint, withoutOutputs } from "../code-state.js";

/** The numbers in file names matching `re` (first group), ascending. @param {string[]} names @param {RegExp} re */
const numbersOf = (names, re) => names.map((f) => re.exec(f)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b);

/** decision.md's note for a job after factory codex-off. */
const CODEX_OFF_NOTE = "Codex was switched off for this job: no second opinion";

/**
 * The gate's result: on the board with HEAD, and as decision.md. gate-decision.md (this file moved aside by
 * factory agent start approver) goes first, so a decision.md beside it is always the approver's.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {string} id @param {string} dir the job folder @param {string} head @param {string} decision
 */
async function pass(ctx, repo, id, dir, head, decision) {
  const board = await readBoard(repo), look = await lookFiles(ctx, repo, board, findJob(board, id));
  await rm(join(dir, "gate-decision.md"), { force: true });
  await writeTextAtomic(join(dir, "decision.md"), decision);
  await updateBoard(repo, (b) => {
    const job = findJob(b, id);
    job.gatePassed = head;
    markLook(job, look);
  });
}

/** The rounds the board has picks for, ascending (keys "1", "2", …; anything else ignored).
 *  @param {import("../board.js").Job} job @returns {number[]} */
const pickedRounds = (job) => numbersOf(Object.keys(job.reviewerPicks ?? {}), /^([1-9]\d*)$/);

/** Whether a review has a `## Spot check` heading followed by a non-empty line before the next `## ` heading. @param {string} text */
function hasSpotCheck(text) {
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => /^## Spot check[ \t]*$/.test(l));
  if (at < 0) return false;
  for (const l of lines.slice(at + 1)) {
    if (l.startsWith("## ")) return false;
    if (l.trim()) return true;
  }
  return false;
}

/**
 * What a review job's gate needs of findings.md: the file, and valid decisions. Shared by both
 * review job gates, so their texts don't drift.
 * @param {string} id @param {import("../findings.js").Finding[]|null} findings @returns {string[]}
 */
function findingsProblems(id, findings) {
  if (!findings) return [`findings.md missing: factory findings ${id}`];
  const bad = invalidDecisions(findings);
  return bad.length ? [`findings.md has decisions that are not fix, backlog or drop: ${bad.join(", ")} – `
    + `the manager sets them with factory findings ${id} F<n>=fix|backlog|drop`] : [];
}

/**
 * What a job with a test-writer still lacks. Worked out from the spec, the board and git, not from what
 * factory go found: skipping go, changing the plan or the spec later avoids nothing.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {{dir: string, worktree: string}} jp @param {string} main main's sha
 * @param {import("../board.js").Job} job @returns {Promise<string[]>}
 */
async function testProblems(ctx, repo, jp, main, job) {
  if (!job.testWriter || job.codexOff) return [];
  const planned = parsePlanTasks((await readText(join(jp.dir, "plan.md"))) ?? "").filter(isTestTask).map((t) => t.id);
  const testTasks = { ...Object.fromEntries(planned.map((t) => [t, {}])), ...job.testTasks };
  const problems = await testFileProblems(ctx, jp.worktree, "HEAD", main, { ...job, testTasks });
  const spec = (await readText(join(jp.dir, "spec.md"))) ?? "";
  if (!jobNeedsTests(job, spec, await mainConfigAt(ctx, repo, main))) return problems;
  if (!Object.keys(testTasks).length) return [...problems, `${job.id} needs acceptance tests from the test-writer: add a task line with "| by: test-writer" to plan.md, `
    + `then factory go ${job.id} --self and factory task start`];
  if (!hasAcs(spec)) problems.push(NO_ACS);
  const { testable, untagged } = readAcs(spec);
  if (untagged.length) problems.push(`spec.md: ${untagged.map((n) => `AC${n}`).join(", ")} has no test kind ([unit], [integration], [e2e], [live], [review] or [manual])`);
  const missing = uncovered(testable, await textsAt(ctx, jp.worktree, "HEAD", Object.keys(job.testFiles ?? {})));
  if (missing.length) problems.push(`no test of the test-writer names ${missing.map((n) => `AC${n}`).join(", ")}: it adds them, then factory task merge`);
  return problems;
}

/**
 * VERDICT: ESCALATE for a review job whose findings.md no longer matches approvedFix: decision.md
 * names each difference, and the human answers with factory rework <id> <note-file> F<n>=….
 * @param {string} id @param {string} dir the job folder @param {string} size @param {string[]|undefined} approved @param {string[]} drift
 * @returns {Promise<import("../cli.js").CommandResult>}
 */
async function driftEscalate(id, dir, size, approved, drift) {
  const decision = `VERDICT: ESCALATE\n\nGate (size ${size}): findings.md no longer matches the fix findings the human approved `
    + `at the findings check (approved: ${approved?.join(", ") || "none"}):\n${drift.map((d) => `- ${d}\n`).join("")}\n`
    + `The human decides: factory rework ${id} <note-file> F<n>=fix|backlog|drop.\n`;
  await writeTextAtomic(join(dir, "decision.md"), decision);
  return { code: 3, data: { ok: false, escalate: true, problems: drift },
    text: ["gate: ESCALATE – findings.md does not match the fix findings approved at the findings check; decision.md written",
      ...drift.map((d) => `  - ${d}`)].join("\n") };
}

/**
 * The gate of a bug job the human wants no fix for: nothing uncommitted, nothing built. Nobody writes follow-ups for it: a line in the
 * triage would be built by the autopilot.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {string} id @param {{dir: string, worktree: string}} jp @param {string} main
 * @returns {Promise<import("../cli.js").CommandResult>}
 */
async function noFixGate(ctx, repo, id, jp, main) {
  const changed = await changedFiles(ctx, jp.worktree, main), dirty = await dirtyFiles(ctx, jp.worktree);
  // Commits that cancel each other out would still bring what they held into main's history.
  const own = (await git(ctx, ["rev-list", "--count", `${main}..HEAD`], jp.worktree)).trim();
  const problems = [...changed.length ? [`the human wants no fix, but the branch changes ${changed.join(", ")}: take that back, or the human picks a fix `
    + `(the manager runs factory hold ${id} ${DIAGNOSIS_CHECK}, then factory approve ${id} --fix <n>)`]
    : own !== "0" ? [`the human wants no fix, but the branch has ${own} commits of its own, though they change nothing: git reset --hard "$(git merge-base HEAD ${main})"`] : [],
  ...dirty.length ? [`the job worktree has uncommitted changes: ${dirty.join(", ")}`] : []];
  if (problems.length) return { code: 3, data: { ok: false, noFix: true, problems }, text: [`gate: not yet (${problems.length})`, ...problems.map((p) => `  - ${p}`)].join("\n") };
  const decision = "VERDICT: APPROVE\n\nGate: diagnosis only, the human wants no fix – no change, so no check and no review round.\n";
  await pass(ctx, repo, id, jp.dir, await headSha(ctx, jp.worktree), decision);
  return { data: { ok: true, decision, noFix: true }, text: "gate: APPROVE (diagnosis only) – decision.md written" };
}

/**
 * The gate of an audit-only review job: findings.md with valid decisions, follow-ups.md, nothing
 * uncommitted. The check and the review round are left out: the branch changes nothing.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {string} id @param {{dir: string, worktree: string}} jp
 * @param {string} size @param {string} mainBranch @param {import("../findings.js").Finding[]|null} findings
 * @param {boolean} codexOff
 * @returns {Promise<import("../cli.js").CommandResult>}
 */
async function auditOnlyGate(ctx, repo, id, jp, size, mainBranch, findings, codexOff) {
  const problems = findingsProblems(id, findings);
  if (!(await exists(join(jp.dir, "follow-ups.md")))) problems.push(`follow-ups.md missing: factory followups ${id}`);
  const dirty = await dirtyFiles(ctx, jp.worktree);
  if (dirty.length) problems.push(`the job worktree has uncommitted changes: ${dirty.join(", ")}`);
  if (problems.length)
    return { code: 3, data: { ok: false, auditOnly: true, problems }, text: [`gate: not yet (${problems.length})`, ...problems.map((p) => `  - ${p}`)].join("\n") };
  const count = (/** @type {string} */ d) => (findings ?? []).filter((f) => f.decision === d).length;
  const decision = `VERDICT: APPROVE\n\nGate (size ${size}): audit only: ${count("backlog")} to the backlog, ${count("drop")} dropped`
    + ` – no change against ${mainBranch}, so no check and no review round.\n${codexOff ? `\nNote: ${CODEX_OFF_NOTE}.\n` : ""}`;
  await pass(ctx, repo, id, jp.dir, await headSha(ctx, jp.worktree), decision);
  return { data: { ok: true, size, decision, auditOnly: true }, text: "gate: APPROVE (audit only) – decision.md written" };
}

register("gate", {
  summary: "Approve a job mechanically: green check at HEAD covering the diff, clean last review round, follow-ups, nothing uncommitted",
  usage: "factory gate <job>",
  async run(ctx, { positionals: [id] }) {
    if (!id) throw new FactoryError("usage: factory gate <job>", 2);
    const repo = await repoRoot(ctx);
    const board = await readBoard(repo);
    const job = findJob(board, id);
    assertBaseMerged(board, job);
    const jp = jobPaths(repo, await worktreeBase(ctx, repo), id);
    // Every way out but a pass leaves none on the board.
    if (job.gatePassed) await updateBoard(repo, (b) => { delete findJob(b, id).gatePassed; });
    const { size } = await jobMeta(repo, id);
    const review = !!job.review?.length;
    const findings = review ? await readFindings(jp.dir) : null;
    // REPO's main by its full name: the job's config could name another branch, a tag could shadow it.
    const config = await loadConfig(repo), { mainBranch } = config;
    const main = await mainSha(ctx, repo, mainBranch);
    if (job.fixPick === NO_FIX) return noFixGate(ctx, repo, id, jp, main);
    // Whatever way it came here: nothing is approved that was built without a proven cause or the human's answer.
    await assertDiagnosed(repo, job);
    if (review) {
      const drift = approvalDrift(id, job.approvedFix, findings);
      if (drift.length) return driftEscalate(id, jp.dir, size, job.approvedFix, drift);
      // Audit only: no commit of its own and no finding to fix in this job.
      if (!findings?.some((f) => f.decision === "fix") && !(await changedFiles(ctx, jp.worktree, main)).length)
        return auditOnlyGate(ctx, repo, id, jp, size, mainBranch, findings, job.codexOff === true);
    }
    const names = await readdir(jp.dir).catch(() => []);
    /** @type {string[]} */
    const problems = [];
    const jobConfig = await loadJobConfig(repo, jp.worktree);

    const head = await headSha(ctx, jp.worktree);
    let checkLine = "";
    /** @type {{n: number, ok?: boolean, head?: string, tree?: string, treeId?: string, clean?: boolean, full?: boolean, components?: string[]}|undefined} */
    let last;
    for (const n of numbersOf(names, /^check-(\d+)\.json$/).reverse()) {
      const c = await readJson(join(jp.dir, `check-${n}.json`), {});
      if (c.head === head) { last = { n, ...c }; break; }
    }
    if (!last) problems.push(`no check at HEAD yet: factory check ${id}`);
    else if (!last.ok && !leftRed(board, job, last)) problems.push(`check-${last.n} is red: fix it, then factory check ${id}`);
    else {
      const ran = last.components ?? [], without = async () => last?.full ? null : componentsFor(jobConfig, await withoutOutputs(ctx, jp.dir, jp.worktree, await workingChanges(ctx, jp.worktree, main)))
        .filter((c) => !ran.includes(c)).join(", ");
      const missing = !isStaging(config) ? await without()
        : missingSteps(await judge(ctx, { repo, jobDir: jp.dir, board, job, own: jobConfig, rules: config, ...await jobFiles(ctx, jp.dir, jp.worktree, job, mainBranch) }), last, { exact: false, left: last.ok ? null : leftRed(board, job, last) });
      if (missing) problems.push(`check-${last.n} does not cover ${missing}: factory check ${id}`);
      else checkLine = `check-${last.n} green at ${head.slice(0, 7)}`;
    }
    // Untracked files the job's checks wrote (a test report git does not ignore) never reach the
    // merge: not an uncommitted change. A clean check ran on HEAD exactly, so what changed after it
    // is either such output or shows up as dirty.
    const outputs = await checkOutputs(jp.dir, jp.worktree);
    const untracked = new Set(await untrackedFiles(ctx, jp.worktree));
    const all = await dirtyFiles(ctx, jp.worktree);
    const left = all.filter((f) => outputs.has(f) && untracked.has(f));
    const dirty = all.filter((f) => !left.includes(f));
    // Without a treeId the check saw a file that came, went or was changed back while it ran: its tree at the end says nothing.
    if (checkLine && !dirty.length && last?.tree && last.clean !== true && (!last.treeId || last.tree !== await fingerprint(ctx, jp.worktree))) {
      problems.push(`check-${last.n} ran on uncommitted changes that are not in HEAD: commit them or run factory check ${id} again`);
      checkLine = "";
    }

    if ((await readText(join(jp.dir, "spec.md")))?.includes("[live]")) {
      let green = false;
      /** @type {number|null} */
      let dirtyRun = null;
      for (const n of numbersOf(names, /^live-(\d+)\.json$/)) {
        const r = await readJson(join(jp.dir, `live-${n}.json`), {});
        // As factory merge for the full check: only a run that started without uncommitted changes ran on HEAD.
        // A run from an older CLI has no clean field: it is simply run again.
        if (r.ok && r.head === head) { if (r.clean === true) green = true; else if (r.clean === false) dirtyRun = n; }
      }
      if (!green) problems.push(dirtyRun !== null ? `live-${dirtyRun} ran on uncommitted changes: commit them, then run factory live ${id} again`
        : `spec has [live] ACs: run factory live ${id} -- <the script plan.md names>`);
    }

    // The last round: a round folder, or a round on the board whose folder is gone.
    const rounds = [...numbersOf(names, /^round-(\d+)$/), ...pickedRounds(job)];
    const round = rounds.length ? Math.max(...rounds) : undefined;
    /** @type {string[]} */
    const verdicts = [];
    /** @type {{key: string, text: string|null}[]} the last round's files, for the closing check */
    const reviews = [];
    // A lane factory reviewers picked must really review: a hand-written or leftover SKIPPED
    // would pass the gate and leave fix findings of that lane to the other reviewers. The picks
    // come only from the board: any agent can write integration.md or make a round folder.
    const fromBoard = round === undefined ? null : roundPicks(job, round);
    if (round !== undefined && !fromBoard)
      problems.push(`round-${round}: the board has no reviewer picks for round ${round}: run factory reviewers ${id} ${round} – a round folder made by hand does not count`);
    // Picks are fixed when factory reviewers runs; a later commit (Polish) can open a lane the
    // round never reviewed. Recompute the diff's choice at HEAD the way factory reviewers does.
    // With round heads on the board (rounds 2+ rerun only the affected lanes), each lane the diff
    // needs counts in the last round that picked it, while the commits since its head leave it alone.
    /** @type {Map<string, number>} lanes that passed in an earlier round, for decision.md */
    const earlier = new Map();
    if (round !== undefined && fromBoard) {
      const { choice } = diffChoice(jobConfig, await changedFiles(ctx, jp.worktree, main), size);
      const next = `run factory reviewers ${id} ${round + 1} and the reviewers it picks`;
      const perLane = hasRoundHeads(job)
        ? await laneReviews(ctx, { worktree: jp.worktree, jobDir: jp.dir, config: jobConfig, size, job, keys: choice.picked, upTo: round, main })
        : null;
      const unpicked = perLane ? perLane.filter((l) => l.state === "never").map((l) => l.key) : choice.picked.filter((k) => !fromBoard.includes(k));
      if (unpicked.length) problems.push(`round-${round}: the diff at HEAD needs ${unpicked.join(", ")}, which factory reviewers did not pick `
        + `for round ${round}: ${next}`);
      for (const l of perLane ?? []) {
        // The last round's own verdicts are checked file by file below.
        if (l.state === "verdict" && l.round !== round) problems.push(`${l.key}: its last review (round ${l.round}) is not PASS (${l.verdict ?? "none"}): ${next}`);
        if (l.state === "code") problems.push(`code: the code reviewer reviewed round ${l.round}, not the last round ${round}: ${next}`);
        if (l.state === "touched") problems.push(`${l.key}: the commits after round ${l.round} touch its paths: ${next}`);
        if (l.state === "ok" && l.round !== null && l.round !== round) earlier.set(l.key, l.round);
      }
    }
    const picked = fromBoard ?? [];
    if (round === undefined) problems.push(`no review round yet: factory reviewers ${id} 1`);
    else for (const key of REVIEWER_KEYS) {
      const text = await readText(join(jp.dir, `round-${round}`, `review-${key}.md`));
      reviews.push({ key, text });
      if (text === null) { problems.push(`round-${round}: review-${key}.md missing`); continue; }
      const v = verdictOf(text);
      if (v === "CHANGES") problems.push(`round-${round}: ${key} says CHANGES`);
      else if (v === "SKIPPED" && picked.includes(key))
        problems.push(`round-${round}: ${key} is SKIPPED but factory reviewers picked it: rerun that reviewer for round-${round}/review-${key}.md`);
      else if (v !== "PASS" && v !== "SKIPPED") problems.push(`round-${round}: ${key} verdict is not PASS or SKIPPED (${v ?? "none"}): rerun that reviewer`);
      if (key === "code" && v === "PASS" && !hasSpotCheck(text))
        problems.push(`round-${round}: review-code.md has no "## Spot check" section: rerun the code reviewer`
          + ` – it must write "## Spot check" with the checked ACs and results, or "None: <why>"; a lane never replaces it`);
      verdicts.push(`${key} ${v === "SKIPPED" && earlier.has(key) ? `PASS (round ${earlier.get(key)})` : v ?? "?"}`);
    }
    if (round !== undefined && verdicts.length === REVIEWER_KEYS.length && !verdicts.some((v) => v.endsWith(" PASS")))
      problems.push(`no reviewer passed round ${round}: at least one review must be PASS`);
    // A design job builds to its pick: the pick must be on the board, a real pick needs its
    // chosen.md in a real JOB/design (a linked folder makes every file check pass) and the ui review.
    const design = pickState(job);
    if (design === "missing")
      problems.push(`${id} is a design job and has no pick on the board: tell the manager – the pick comes only from factory approve ${id} --design <v|none>`);
    if (design === "picked" && ((await irregularDesignDir(repo, id)) !== null || !(await hasChosen(designDir(repo, id)))))
      problems.push(`${id} is a design job and JOB/design/chosen.md is missing: tell the manager – the pick comes only from factory approve ${id} --design <v>`);
    if (design === "picked" && round !== undefined
      && verdictOf((await readText(join(jp.dir, `round-${round}`, "review-ui.md"))) ?? "") === "SKIPPED")
      problems.push(`round-${round}: review-ui.md is SKIPPED, but ${id} builds to the picked artboard: `
        + `run the factory-ui-reviewer for round ${round} (it compares JOB/screenshots/ with JOB/design/chosen.png)`);
    /** @type {string[]} */
    let closed = [];
    if (review) {
      problems.push(...findingsProblems(id, findings));
      if (findings && round !== undefined) {
        const r = closingCheck(findings, reviews, round);
        problems.push(...r.problems);
        closed = r.closed;
      }
    }
    problems.push(...await testProblems(ctx, repo, jp, main, job));
    // Committed changes only: an uncommitted edit is a problem of its own below.
    const checks = await checkChanges(ctx, jp.worktree, "HEAD", main);
    const never = neverText(checks.weakened), open = unapproved(checks.weakened, job.approvedCheckChanges).filter((c) => !c.never);
    if (never) problems.push(never);
    if (open.length) problems.push(`this job changes ${mainBranch}'s checks (factory/project.json, .gitattributes) without the human's approval `
      + `(${open.map(formatChange).join("; ")}): only the human approves that – write decision.md with VERDICT: ESCALATE and why`);
    if (!(await exists(join(jp.dir, "follow-ups.md")))) problems.push(`follow-ups.md missing: factory followups ${id}`);
    if (dirty.length) problems.push(`the job worktree has uncommitted changes: ${dirty.join(", ")}`);

    if (problems.length)
      return { code: 3, data: { ok: false, problems }, text: [`gate: not yet (${problems.length})`, ...problems.map((p) => `  - ${p}`)].join("\n") };
    const fixed = closed.length ? `; fix findings closed: ${closed.join(", ")}` : "";
    // In decision.md, which the human reads: a real file a developer wrote while its check ran
    // would show up here, not in the merge.
    // Every file a check of the job wrote, also one the lead deleted since: the advice still holds.
    const everyOutput = [...await checkOutputs(jp.dir)].sort();
    const rewritten = job.codexOff ? await changedTestFiles(ctx, jp.worktree, "HEAD", { testFiles: job.testFiles }) : [];
    const notes = [...job.codexOff === true ? [CODEX_OFF_NOTE] : [],
      ...rewritten.length ? [`changed after the test-writer wrote it: ${rewritten.join(", ")}`] : [],
      ...checks.weakened.map((c) => `check changes approved: ${formatChange(c)}`),
      ...checks.added.length ? [`adds checks: ${checks.added.map((c) => c.key).join(", ")}`] : [],
      ...everyOutput.length ? [`the checks leave ${everyOutput.join(", ")}, which git does not ignore: `
        + `${left.length ? "it stays out of the merge – " : ""}add it to .gitignore in a later job`] : []];
    const decision = `VERDICT: APPROVE\n\nGate (size ${size}): ${checkLine}, round ${round}: ${verdicts.join(", ")}${fixed}.\n`
      + notes.map((n) => `\nNote: ${n}.\n`).join("");
    await pass(ctx, repo, id, jp.dir, head, decision);
    return { data: { ok: true, size, decision, notes, ...(review ? { closed } : {}) },
      text: [`gate: APPROVE (size ${size}) – decision.md written`, ...notes.map((n) => `  note: ${n}`)].join("\n") };
  },
});
