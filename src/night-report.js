// factory night report: what a night run did, from the board and the job files, without a model. The same board and
// files give the same text, but for what still runs on this machine. A file that cannot be read is named: a gap must not look like
// "nothing to report".
import { join } from "node:path";
import { parseBacklog } from "./backlog.js";
import { baseLine } from "./based-on.js";
import { builtCaps, builtText } from "./cap-done.js";
import { loadConfig } from "./config.js";
import { NOT_A_FOLDER } from "./design.js";
import { DIAGNOSIS_CHECK } from "./diagnosis.js";
import { exists, localTime, oneLine, readPlainText, readText } from "./files.js";
import { endText, processText, repoLeftovers } from "./leftovers.js";
import { isName } from "./names.js";
import { inScope, scopeLines } from "./night.js";
import { endedJob, manualLines } from "./questions.js";
import { irregularJobDir } from "./repo.js";
import { section } from "./review-files.js";
import { machineChecks } from "./running-checks.js";
import { parseSpecReview } from "./spec-review.js";
import { isStaging, stagingLines, stagingOf } from "./staging.js";
import { isChecking } from "./staging-check.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./board.js").Job} Job */
/** @typedef {import("./board.js").Night} Night */

/** The folder a job's files are in now, relative to the repo: the history once merged. @param {string} repo @param {Job} job */
async function filesOf(repo, job) {
  const kept = `factory/history/${job.id}`;
  return job.stage === "merged" && await exists(join(repo, kept)) ? kept : `factory/jobs/${job.id}`;
}

/** Where a job that is not merged stands. @param {Job} job @param {import("./board.js").Board} board */
function stateOf(job, board) {
  if (job.parked) return "parked";
  return job.stage === "needs-human" ? `waits in the ${job.waitingFor}` : [`in stage ${job.stage}`, baseLine(board, job)].filter(Boolean).join(", ");
}

/** Why a line of the scope is not merged. @param {import("./backlog.js").BacklogLine} l @param {Job|undefined} job @param {import("./board.js").Board} board */
function missing(l, job, board) {
  if (job) return stateOf(job, board);
  if (l.splitInto) return `split into ${l.splitInto}`;
  if (l.mark === "-") return "dropped";
  if (l.mark === "~") return `${l.cap ?? "its capability"} waits for your approval`;
  return l.after.length ? `not started, after ${l.after.join(" & ")}` : "not started";
}

/** What ended runs of this repo left running, also those of jobs outside the night run. The report is read hours later: so it has clock times,
 *  and no `kill`, because another process may have the pid by then. @param {Ctx} ctx @param {string} repo @returns {Promise<string[]>} */
async function stillRunning(ctx, repo) {
  try {
    const left = await repoLeftovers(ctx, await machineChecks(ctx, { usual: false }), repo);
    const now = ctx.now().getTime();
    return left.filter((l) => isName(l.job) && isName(l.name)).map((l) => `${l.job}: ${l.name} ${endText(l, localTime(now - (l.minutes ?? 0) * 60_000))}, still ran at ${localTime(now)}: `
      + `${processText(l.processes)}. Run: factory checks`);
  } catch (e) {
    return [`this could not be read (${oneLine(/** @type {Error} */ (e).message)}): factory checks shows what is left over`];
  }
}

/** @param {Ctx} ctx @param {string} repo @param {import("./board.js").Board} board @param {Night} night @returns {Promise<string>} */
export async function nightReport(ctx, repo, board, night) {
  const lines = parseBacklog((await readText(join(repo, "factory/backlog.md"))) ?? "");
  const jobs = board.jobs.filter((j) => inScope(night, j));
  const title = (/** @type {Job} */ j) => j.feature.split(" – ")[0];
  /** @type {string[]} */ const merged = [];
  /** @type {string[]} */ const also = [];
  /** @type {string[]} */ const waits = [];
  /** @type {string[]} */ const reversible = [];
  /** @type {string[]} */ const byHand = [];
  /** @type {string[]} */ const notProven = [];
  /** @type {Map<string, string>} */ const folders = new Map();

  for (const j of jobs) {
    const dir = await filesOf(repo, j);
    folders.set(j.id, dir);
    const linked = dir.startsWith("factory/jobs/") ? await irregularJobDir(repo, j.id) : null;
    const isMerged = j.stage === "merged";
    /** A file of the job; once it merged a missing one is a line of the report. @param {string} name @param {string[]} into */
    const read = async (name, into) => {
      const text = linked ? null : await readPlainText(join(repo, dir, name));
      if (text === null && isMerged) into.push(`${j.id}: no readable ${name}${linked ? ` (${linked} ${NOT_A_FOLDER})` : ""}`);
      return text;
    };
    if (isMerged) {
      const r = await ctx.run("git", ["log", "-1", "--format=%h", "--", `factory/history/${j.id}`], { cwd: repo });
      (j.fill ? also : merged).push(`${j.id} (${r.code === 0 && r.stdout.trim() ? r.stdout.trim() : "no merge commit found"}): ${title(j)}`);
    }
    else if (j.fill) also.push(`${j.id}: ${title(j)}, ${stateOf(j, board)}`);
    if (j.parked) waits.push(`${j.id} (${j.parked.waitingFor ?? `parked in stage ${j.parked.stage}`}): ${j.parked.why}`);
    else if (j.stage === "needs-human") waits.push(`${j.id} waits in the ${j.waitingFor}: factory questions shows it`);
    byHand.push(...manualLines(await read("decision.md", byHand) ?? "").map((step) => `${j.id}: ${step}`));
    if (j.specReview && j.size !== "S") {
      const text = await read("spec-review.md", reversible);
      const review = parseSpecReview(text ?? "");
      reversible.push(...review.assumptions.filter((a) => a.kind === "reversible").map((a) => `${j.id}: ${a.text}`));
      if (isMerged) notProven.push(...text === null ? [`${j.id}: no readable spec-review.md`] : review.notProven.map((n) => `${j.id}: ${n}`));
    } else if (j.night && j.size === "S") {
      // No review at size S: what its spec assumed is shown as it stands.
      const spec = await read("spec.md", reversible) ?? "";
      reversible.push(...["Assumptions", "Open questions", "Beyond the brief"].flatMap((h) => section(spec, h)).map((a) => `${j.id} (size S, no spec review): ${a}`));
    }
  }
  for (const q of board.questions) {
    // A job of the run may merge while its question is open: the human still learns what nobody answered.
    const ended = endedJob(board, q.job);
    if (q.answer !== null || (ended && !night.jobs.includes(ended.id))) continue;
    waits.push(`${q.id}${q.job ? ` of ${q.job}` : ""}${ended ? ` (${ended.stage} without an answer)` : ""}: ${q.text.split("\n")[0]}`);
  }
  for (const p of board.pendingSetups) waits.push(`setup of ${p.component} was not run: factory prepare --component ${p.component}`);

  const open = scopeLines(night, lines).map((l) => ({ l, job: board.jobs.find((j) => j.id === l.jobId) }))
    .filter(({ job }) => job?.stage !== "merged").map(({ l, job }) => `${l.title}: ${missing(l, job, board)}`);
  const file = (/** @type {string} */ id, /** @type {string} */ check) => {
    const name = check === "spec check" ? "spec.md" : check === "design check" ? "design/" : check === DIAGNOSIS_CHECK ? "diagnosis.md" : check === "escalate" || check === "manual check" ? "decision.md" : null;
    return name && folders.has(id) ? ` (${folders.get(id)}/${name})` : "";
  };
  const decided = night.decisions.map((d) => `${localTime(d.at)} ${d.job === "-" ? "" : `${d.job}, `}${d.check}: ${d.choice} – ${d.why}${file(d.job, d.check)}`);
  const accepted = night.accepted ? night.accepted.points.map((p) => `accepted at the start ("${night.accepted?.words}"): ${p}`) : [];
  const known = new Set(night.linesBefore.map((t) => t.toLowerCase()));
  const fresh = lines.filter((l) => !known.has(l.title.toLowerCase())).map((l) => `${l.title}${l.jobId ? ` → ${l.jobId}` : ""}`);

  /** @param {string} head @param {string[]} items */
  const part = (head, items) => [`## ${head}`, ...(items.length ? items.map((i) => `- ${i}`) : ["None."]), ""];
  // A broken project.json costs this part, not the report.
  const config = await loadConfig(repo).catch(() => null);
  const staging = config && isStaging(config) ? part("Staging", [...stagingLines(board, config, isChecking(stagingOf(board))), ...(await builtCaps(repo)).map((c) => builtText(c, config.mainBranch))]) : [];
  return [`# Night run ${night.run}`, "",
    `Scope: ${night.cap ?? night.titles.join(", ")}. Started ${localTime(night.started)}, ${night.ended ? `ended ${localTime(night.ended)} (${night.why})` : "still on"}.`, "",
    ...part("Merged", merged), ...part("Also done", also), ...part("Not merged", open), ...part("Waits for you", waits), ...staging, ...part("Still running", await stillRunning(ctx, repo)),
    ...part("Decided for you", [...decided, ...accepted]),
    ...part("Assumptions you can still change", reversible), ...part("Check by hand", byHand), ...part("Not proven for real", notProven),
    ...part("New in the backlog", fresh)].join("\n").trimEnd() + "\n";
}
