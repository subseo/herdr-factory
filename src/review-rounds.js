// Which lanes a review round must run again, from the HEAD factory reviewers stored per round
// (reviewerHeads on the board). One place for factory reviewers (rounds 2+) and factory gate, so
// the gate never asks for a lane the next round would not pick.
import { join } from "node:path";
import { diffChoice } from "./affected.js";
import { roundPicks } from "./board.js";
import { readText } from "./files.js";
import { changedFiles } from "./repo.js";
import { verdictOf } from "./review-files.js";

/** @typedef {import("./board.js").Job} Job */
/** @typedef {import("./config.js").ProjectConfig} ProjectConfig */

const SHA = /^[0-9a-f]{40,64}$/;

/** The HEAD factory reviewers stored for `round`, or null when there is none or it is not a sha.
 *  @param {Job} job @param {number} round @returns {string|null} */
export function roundHead(job, round) {
  const head = job.reviewerHeads?.[String(round)];
  return typeof head === "string" && SHA.test(head) ? head : null;
}

/** Whether the board has any round head: then factory gate reasons per lane. @param {Job} job */
export const hasRoundHeads = (job) => Object.keys(job.reviewerHeads ?? {}).length > 0;

/**
 * The files the commits from `head` to HEAD change that are also in the job's own diff against
 * `main`, or null when `head` is not an ancestor of HEAD (unknown, or the branch was rewritten
 * since): the caller counts every lane as touched. After factory job rebase the commits since
 * `head` hold main's changes too; a file the job leaves as main has it adds nothing to review.
 * @param {import("./ctx.js").Ctx} ctx @param {string} dir @param {string} head a sha (roundHead)
 * @param {string} main REPO's main sha (mainSha)
 * @returns {Promise<string[]|null>}
 */
export async function filesSince(ctx, dir, head, main) {
  const r = await ctx.run("git", ["merge-base", "--is-ancestor", head, "HEAD"], { cwd: dir });
  if (r.code !== 0) return null;
  const own = new Set(await changedFiles(ctx, dir, main));
  return (await changedFiles(ctx, dir, head)).filter((f) => own.has(f));
}

/** An `always` lane without `paths`: it reviews every diff, so once is enough unless it said
 *  CHANGES; commits after its round never call it back. @param {ProjectConfig} config @param {string} key */
const alwaysOnly = (config, key) => config.reviewers[key]?.always === true && !config.reviewers[key]?.paths?.length;

/**
 * The lanes `files` touch for a later round: what diffChoice picks for them, with `always` taken
 * off every lane that also has `paths` (its paths decide) and without the `always`-only lanes.
 * @param {ProjectConfig} config @param {string[]} files @param {string} size @returns {string[]}
 */
export function touchedLanes(config, files, size) {
  const reviewers = Object.fromEntries(Object.entries(config.reviewers).map(([k, rule]) =>
    [k, rule?.always === true && rule.paths?.length ? { ...rule, always: false } : rule]));
  return diffChoice({ ...config, reviewers }, files, size).choice.picked.filter((k) => !alwaysOnly(config, k));
}

/**
 * @typedef {object} LaneReview
 * @property {string} key
 * @property {number|null} round the last round up to `upTo` whose board picks contain the lane
 * @property {"ok"|"never"|"verdict"|"code"|"touched"} state ok: PASS there and not touched since;
 *   never: no round picked it; verdict: that round's file is not PASS; code: the code reviewer
 *   is not in round `upTo`; touched: the commits since that round's head touch the lane (or the
 *   head is unknown); an `always` lane without `paths` is never touched
 * @property {string|null} verdict that round's verdict
 */

/**
 * Where each of `keys` was last reviewed, rounds 1..upTo, and whether that review still holds at
 * HEAD. The picks and heads come only from the board; the verdicts from the round files.
 * @param {import("./ctx.js").Ctx} ctx
 * @param {{worktree: string, jobDir: string, config: ProjectConfig, size: string, job: Job, keys: string[], upTo: number, main: string}} o
 *   main: REPO's main sha (filesSince)
 * @returns {Promise<LaneReview[]>}
 */
export async function laneReviews(ctx, { worktree, jobDir, config, size, job, keys, upTo, main }) {
  /** @type {Map<number, string[]|null>} */
  const touched = new Map();
  /** @param {number} r */
  const touchedSince = async (r) => {
    if (!touched.has(r)) {
      const head = roundHead(job, r);
      const files = head ? await filesSince(ctx, worktree, head, main) : null;
      touched.set(r, files && touchedLanes(config, files, size));
    }
    return touched.get(r) ?? null;
  };
  /** @type {LaneReview[]} */
  const out = [];
  for (const key of keys) {
    let round = null;
    for (let r = upTo; r >= 1 && round === null; r--) if (roundPicks(job, r)?.includes(key)) round = r;
    if (round === null) { out.push({ key, round, state: "never", verdict: null }); continue; }
    const verdict = verdictOf((await readText(join(jobDir, `round-${round}`, `review-${key}.md`))) ?? "");
    /** @type {LaneReview["state"]} */
    let state = "ok";
    if (verdict !== "PASS") state = "verdict";
    else if (key === "code" && round !== upTo) state = "code";
    else if (!alwaysOnly(config, key)) {
      const lanes = await touchedSince(round);
      if (!lanes || lanes.includes(key)) state = "touched";
    }
    out.push({ key, round, state, verdict });
  }
  return out;
}
