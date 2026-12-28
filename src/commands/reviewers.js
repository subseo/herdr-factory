// factory reviewers: pick a review round's reviewers from the diff, or a review job's audit
// reviewers from its target files, and write SKIPPED files for the rest. A round's picks also go
// on the board (reviewerPicks, with the round's HEAD in reviewerHeads), never trusted from
// integration.md or the review files. Round 2+ reruns only the affected lanes (src/review-rounds.js);
// without round n-1's head it carries over round 1's picks, as before.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { assertReviewable, greenCheckAt } from "../based-on.js";
import { register } from "../cli.js";
import { diffChoice, inOrder } from "../affected.js";
import { findJob, readBoard, roundPicks, updateBoard } from "../board.js";
import { loadConfig, loadJobConfig, REVIEWER_AGENTS, REVIEWER_KEYS, REVIEWER_ROLES } from "../config.js";
import { pickState } from "../design-chosen.js";
import { FactoryError } from "../errors.js";
import { exists, readText, writeTextAtomic } from "../files.js";
import { fixFindings, readFindings } from "../findings.js";
import { changedFiles, headSha, jobPaths, mainSha, repoRoot, worktreeBase } from "../repo.js";
import { filesSince, laneReviews, roundHead, touchedLanes } from "../review-rounds.js";
import { verdictOf } from "../review-files.js";
import { targetFiles } from "../review-target.js";
import { codexRole, startedPreset } from "../presets.js";
import { jobMeta } from "../job-meta.js";
import { releaseWaiters } from "./go.js";

const USAGE = "factory reviewers <job> <round|audit>";

/** @typedef {import("../affected.js").Choice} Choice */

/**
 * What rounds and the audit share, so the two don't drift: SKIPPED files in `dir` (only where
 * none is, a reviewer's own file stays) and the `## Reviewers (<name>)` block of integration.md
 * (replaced on a rerun). `lines`: the block's lines before picked, `after`: right after it.
 * @param {string} jobDir @param {string} dir @param {string} name @param {string[]} lines @param {Choice} choice @param {string[]} lanes
 * @param {string[]} [after]
 */
async function writeChoice(jobDir, dir, name, lines, choice, lanes, after = []) {
  await mkdir(dir, { recursive: true });
  for (const { key, why } of choice.skipped) {
    const file = join(dir, `review-${key}.md`);
    if (!(await exists(file))) await writeTextAtomic(file, `VERDICT: SKIPPED – ${why}\n`);
  }
  const heading = `## Reviewers (${name})`;
  const block = [heading, ...lines, `- picked: ${choice.picked.join(", ") || "none"}`, ...after,
    ...(lanes.length ? [`- extra lanes: ${lanes.join(", ")}`] : []),
    ...choice.skipped.map((s) => `- skipped: ${s.key} – ${s.why}`), ""].join("\n");
  const integration = join(jobDir, "integration.md");
  const old = (await readText(integration)) ?? "";
  const at = old.indexOf(`${heading}\n`);
  const end = at < 0 ? -1 : old.indexOf("\n## ", at + 1);
  await writeTextAtomic(integration, at < 0 ? `${old.replace(/\n*$/, old ? "\n\n" : "")}${block}`
    : `${old.slice(0, at)}${block}${end < 0 ? "" : old.slice(end + 1)}`);
}

/** The choice with `key` picked and no longer skipped (unchanged when it is picked already).
 *  @param {Choice} choice @param {string} key @returns {Choice} */
const pick = (choice, key) => choice.picked.includes(key) ? choice
  : { picked: [...choice.picked, key], skipped: choice.skipped.filter((s) => s.key !== key) };

/** The text lines after the first: extra lanes and skips. @param {Choice} choice @param {string[]} lanes */
const tail = (choice, lanes) => [
  ...(lanes.length ? [`  extra lanes: ${lanes.join(", ")} – name them in every reviewer's message as "extra lanes: ${lanes.join(", ")} (in addition to your own lane)"`] : []),
  ...choice.skipped.map((s) => `  skipped ${s.key}: ${s.why}`)];

/**
 * The picked reviewers as the command returns them, and the lines that say how each one starts: with a
 * codex block in the preset, `factory agent start` for its roles there and subagents for the rest.
 * @param {import("../presets.js").Preset} preset @param {string} id @param {string[]} keys @param {string} flag "--round <n>" or "--audit"
 */
function starts(preset, id, keys, flag) {
  const picked = keys.map((key) => ({ key, agent: REVIEWER_AGENTS[key],
    ...(preset.codex ? { role: REVIEWER_ROLES[key], codex: codexRole(preset, REVIEWER_ROLES[key]) !== null } : {}) }));
  const codex = picked.filter((p) => p.codex);
  return { picked, lines: codex.length ? [`  codex: factory agent start ${id} ${codex.map((p) => p.role).join(" ")} ${flag}`,
    `  subagents: ${picked.filter((p) => !p.codex).map((p) => p.agent).join(", ") || "none"}`] : [] };
}

/**
 * A review job's audit: reviewers from the target files (no size S rule, no carry-over), the
 * file list in JOB/audit/targets.md. The picks go on the board too (key "audit"), for factory agent start.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {import("../presets.js").Preset} preset @param {string} id @param {string[]|null|undefined} targets
 * @param {{dir: string, worktree: string}} jp
 */
async function audit(ctx, repo, preset, id, targets, jp) {
  if (!targets?.length)
    throw new FactoryError(`${id} is not a review job (no review targets): run factory reviewers ${id} <round> for a review round`, 3);
  const config = await loadJobConfig(repo, jp.worktree);
  const files = await targetFiles(ctx, jp.worktree, config.mainBranch, targets);
  if (!files.length)
    throw new FactoryError(`the targets of ${id} (${targets.join(", ")}) match no file on ${config.mainBranch}: `
      + "nothing to audit – tell the manager, the human names other targets", 3, { targets });
  const { choice, lanes } = diffChoice(config, files);
  const dir = join(jp.dir, "audit");
  await mkdir(dir, { recursive: true });
  await writeTextAtomic(join(dir, "targets.md"),
    `# Review targets – ${id}\n\nTargets: ${targets.join(", ")}\n\n## Files\n${files.map((f) => `- ${f}\n`).join("")}`);
  await writeChoice(jp.dir, dir, "audit", [`- targets: ${targets.join(", ")} (${files.length} files, list in JOB/audit/targets.md)`], choice, lanes);
  await updateBoard(repo, (b) => {
    const j = findJob(b, id);
    j.reviewerPicks = { ...j.reviewerPicks, audit: choice.picked };
    j.reviewerNotes = { ...j.reviewerNotes, audit: { lanes, fix: [], design: false } };
  });
  const { picked, lines } = starts(preset, id, choice.picked, "--audit");
  return { data: { round: "audit", targets, files, picked, skipped: choice.skipped, lanes },
    text: [`audit: start ${picked.map((p) => p.agent).join(", ") || "nobody"} – give each "audit" and the targets (JOB/audit/targets.md)`,
      ...tail(choice, lanes), ...lines].join("\n") };
}

/**
 * Round n >= 2 with round n-1's head: the code reviewer, the lanes that said CHANGES in round
 * n-1, the lanes the commits since its head touch (`since`, touchedLanes), and every lane the
 * whole diff needs whose last review no longer holds (laneReviews: what factory gate asks for).
 * The others get a SKIPPED file that names the round they passed.
 * @param {import("../ctx.js").Ctx} ctx
 * @param {{worktree: string, jobDir: string, config: import("../config.js").ProjectConfig, size: string,
 *   job: import("../board.js").Job, round: number, diff: Choice, since: string[], main: string}} o
 * @returns {Promise<Choice>}
 */
async function laterRoundChoice(ctx, { worktree, jobDir, config, size, job, round, diff, since, main }) {
  const keys = REVIEWER_KEYS.filter((key) => config.reviewers[key]);
  const reviews = await laneReviews(ctx, { worktree, jobDir, config, size, job, keys, upTo: round - 1, main });
  const needed = reviews.filter((r) => diff.picked.includes(r.key));
  const passed = new Map(needed.filter((r) => r.state === "ok").map((r) => [r.key, r.round]));
  /** @type {Choice} */
  let choice = { picked: [], skipped: REVIEWER_KEYS.map((key) => ({ key, why: passed.has(key)
    ? `PASS in round ${passed.get(key)}; the commits since do not touch it`
    : diff.skipped.find((s) => s.key === key)?.why ?? "the commits since do not touch it" })) };
  const again = new Set([...touchedLanes(config, since, size), ...needed.filter((r) => r.state !== "ok").map((r) => r.key)]);
  for (const r of reviews) {
    // A lane round n-1 picked whose file is missing or not PASS runs again: else the gate would
    // ask for it in every later round.
    const failed = r.round === round - 1 && r.state === "verdict";
    // A CHANGES file in round n-1 of a lane that round did not pick (a reviewer run anyway) counts too.
    const unpicked = r.round !== round - 1
      && verdictOf((await readText(join(jobDir, `round-${round - 1}`, `review-${r.key}.md`))) ?? "") === "CHANGES";
    if (r.key === "code" || again.has(r.key) || failed || unpicked) choice = pick(choice, r.key);
  }
  return choice;
}

register("reviewers", {
  summary: "Pick a review round's reviewers from the diff (or a review job's audit reviewers from its targets); SKIPPED files for the others",
  usage: USAGE,
  async run(ctx, { positionals: [id, roundArg] }) {
    const round = Number(roundArg);
    const isAudit = roundArg === "audit";
    if (!id || (!isAudit && (!Number.isInteger(round) || round < 1))) throw new FactoryError(`usage: ${USAGE}`, 2);
    const repo = await repoRoot(ctx);
    const job = findJob(await readBoard(repo), id);
    const jp = jobPaths(repo, await worktreeBase(ctx, repo), id);
    const preset = await startedPreset(ctx, job);
    if (isAudit) return audit(ctx, repo, preset, id, job.review, jp);
    await assertReviewable(repo, id);
    const config = await loadJobConfig(repo, jp.worktree);
    const dir = join(jp.dir, `round-${round}`);

    // The head first: the round reviews this commit, and round n+1 reruns what changed after it.
    // A rerun of the round keeps the head it stored first (see the board write below).
    const head = await headSha(ctx, jp.worktree);
    // REPO's main by its full name, as factory gate: both must see the same diff.
    const main = await mainSha(ctx, repo, (await loadConfig(repo)).mainBranch);
    const { size } = await jobMeta(repo, id);
    const diff = diffChoice(config, await changedFiles(ctx, jp.worktree, main), size);
    const lanes = diff.lanes;
    const prev = round > 1 ? roundHead(job, round - 1) : null;
    const since = prev ? await filesSince(ctx, jp.worktree, prev, main) : null;
    let choice = since ? await laterRoundChoice(ctx, { worktree: jp.worktree, jobDir: jp.dir, config, size, job, round, diff: diff.choice, since, main })
      : diff.choice;
    // Without round n-1's head (a round from before the update, a rewritten branch): round 2+
    // also runs everyone round 1 picked, so they check their own CHANGES items. The picks come
    // from the board: any agent can rewrite a round-1 file to SKIPPED.
    const first = round > 1 && !since ? roundPicks(job, 1) ?? [] : [];
    for (const key of REVIEWER_KEYS) if (first.includes(key)) choice = pick(choice, key);
    // A review job's fix findings: their lanes and the code reviewer confirm them, whatever the diff touches.
    const fix = job.review?.length ? fixFindings((await readFindings(jp.dir)) ?? []) : [];
    const fixLanes = new Set(["code", ...fix.flatMap((f) => f.lanes)]);
    if (fix.length) for (const key of REVIEWER_KEYS)
      if (fixLanes.has(key) && config.reviewers[key]) choice = pick(choice, key);
    const fixIds = fix.map((f) => `F${f.n}`);
    const ids = fixIds.join(", ");
    // A real pick binds the build to the artboard: ui compares the screenshots with it, whatever the diff.
    const design = pickState(job);
    const compare = design === "picked";
    if (compare) choice = pick(choice, "ui");
    choice = inOrder(choice);
    await writeChoice(jp.dir, dir, `round ${round}`, fix.length ? [`- fix findings: ${ids}`] : [], choice, lanes,
      compare ? ["- design: ui compares JOB/screenshots/ with JOB/design/chosen.png"] : []);
    // From here on a job that waits for this one can build on this commit (src/based-on.js).
    const built = await greenCheckAt(jp.dir, head);
    // The board last, as with designPick: a lock error leaves the round without picks, and the
    // gate then names this command to rerun.
    await updateBoard(repo, (b) => {
      const j = findJob(b, id);
      j.reviewerPicks = { ...j.reviewerPicks, [String(round)]: choice.picked };
      j.reviewerNotes = { ...j.reviewerNotes, [String(round)]: { lanes, fix: fixIds, design: compare } };
      // A rerun keeps the round's head: its review files stay, and a new head would clear the
      // gate's check of the commits after the review without any review.
      if (!j.reviewerHeads || !(String(round) in j.reviewerHeads)) j.reviewerHeads = { ...j.reviewerHeads, [String(round)]: head };
      if (built) j.built = head;
    });
    const { released, warnings } = built ? await releaseWaiters(ctx, repo, id) : { released: [], warnings: [] };
    const { picked, lines } = starts(preset, id, choice.picked, `--round ${round}`);
    return { data: { round, picked, skipped: choice.skipped, lanes, design, ...(fix.length ? { fix: fixIds } : {}),
      ...(released.length ? { released } : {}), ...(warnings.length ? { warnings } : {}) },
      text: [`round ${round}: start ${picked.map((p) => p.agent).join(", ") || "nobody"}`,
        ...(fix.length ? [`  fix findings: ${ids} – name them in every reviewer's message as "fix findings: ${ids} (JOB/findings.md)"`] : []),
        ...(compare ? ["  ui: design job – the factory-ui-reviewer compares JOB/screenshots/ with JOB/design/chosen.png"] : []),
        ...tail(choice, lanes), ...lines, ...released.map((r) => `${r}: go`), ...warnings.map((w) => `warning: ${w}`)].join("\n") };
  },
});
