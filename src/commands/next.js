// factory next (the first open backlog line becomes a job) and factory auto (the autopilot switch).
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { lockBacklog, parseBacklog, resolveBacklog } from "../backlog.js";
import { readBrief } from "../briefs.js";
import { capState } from "../capabilities.js";
import { register } from "../cli.js";
import { readBoard, updateBoard } from "../board.js";
import { loadConfig } from "../config.js";
import { FactoryError } from "../errors.js";
import { goneLine, letLooksGo } from "../look.js";
import { cut, readCommittedText, readText, writeTextAtomic } from "../files.js";
import { LATER, addLater, isFlaky, itemFiles, parseLater, toLater, trackedFiles, writeLater } from "../later.js";
import { assertManager } from "../manager.js";
import { AUTO_MODES, autoMode, autoState, modeNow } from "../mode.js";
import { activeNight, nextNightLine, scopeLines, waitingForHuman } from "../night.js";
import { closeNight, nightOver } from "../night-run.js";
import { repoRoot } from "../repo.js";
import { pausedJobs, pausedText } from "../restart.js";
import { stagingOf } from "../staging.js";
import { startWatch } from "../watch-start.js";
import { createJob, holdsSlot, isActive, repairMayStart, startJob } from "./job.js";

/** @typedef {import("../board.js").Board} Board */

export const NO_COMPONENTS = "no components yet: the walking skeleton job comes first";
const FILLS = "fills a free slot (not a line of the run): ";
const UNTRIAGED = /^- \[\?\] (.+?)[ \t\r]*$/gm;

/** Follow-ups that wait for the manager's triage. @param {string} text */
export const untriaged = (text) => [...text.matchAll(UNTRIAGED)].map((m) => m[1]);

/** @param {ReturnType<typeof autoState>} auto */
export const autoText = (auto) => !auto.on ? "autopilot off"
  : `autopilot on, ${auto.mode} (${auto.left === null ? "until the backlog is empty" : `${auto.left} job${auto.left === 1 ? "" : "s"} left`})`;

/** The walking skeleton job on its way, if any. @param {Board} board */
export const skeletonJob = (board) => board.jobs.find((j) => /^walking skeleton/i.test(j.feature) && !["merged", "split"].includes(j.stage));

/** The queued jobs that come before every backlog line; in a run its queued fill jobs do not (nextNightLine). @param {Board} board @param {import("../board.js").Night|null} night */
const runQueue = (board, night) => board.queue.filter((id) => !(night && board.jobs.some((j) => j.id === id && j.fill)));

/** Why the autopilot must not start a job now, or null. @param {Board} board @param {import("../config.js").ProjectConfig} config @param {string} backlog @param {import("../backlog.js").BacklogLine[]} lines @param {import("../board.js").Night|null} night the run that is on @param {string[]} paused the jobs a restart paused */
function autoBlocker(board, config, backlog, lines, night, paused) {
  if (!board.auto.on) return "autopilot off";
  // After a restart nothing starts until the human was there, not even another job.
  if (paused.length) return pausedText(paused);
  if (!Object.keys(config.components).length) return NO_COMPONENTS;
  // In a night run nobody can give that check: it blocks only the lines after: it (resolveBacklog).
  const check = night ? undefined : lines.find((l) => l.mark === "~" && !l.triage);
  if (check) return `capability ${check.cap ?? check.title} waits for the human check`;
  const waiting = untriaged(backlog).length;
  if (waiting) return `${waiting} follow-up${waiting === 1 ? "" : "s"} wait for triage: sort them in this turn (factory triage)`;
  // A job that waits for the human blocks only the lines after: it; up to maxParallel may wait at once.
  const human = waitingForHuman(board, night).map((j) => j.id);
  if (human.length && human.length >= config.maxParallel)
    return `${human.length} job${human.length === 1 ? " needs" : "s need"} the human: ${human.join(", ")}`;
  const queue = runQueue(board, night);
  if (queue.length) return `jobs are queued: ${queue.join(", ")}`;
  const running = board.jobs.filter((j) => holdsSlot(j.stage)).length;
  if (running >= config.maxParallel) return `no free slot (${running} of ${config.maxParallel} running)`;
  return null;
}

/**
 * The autopilot's step that only the manager can do now, or null: the human or a slot is next, or nothing is open.
 * Null too while a restart keeps a job paused: that waits for the human. For factory watch: `next --auto` runs only when the manager ends a turn, so a manager that stops before it stops all.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {Board} board @param {import("../config.js").ProjectConfig} config @returns {Promise<{why: string, run: string}|null>}
 */
export async function autopilotStep(ctx, repo, board, config) {
  if ((await pausedJobs(ctx, repo, board)).size) return null;
  const report = "factory night report, and show it to the human";
  const over = (await nightOver(ctx, repo))(board);
  if (over) return { why: `the night run is over (${over})`, run: `factory next --auto, then ${report}` };
  if (board.night?.ended && !board.night.reported) return { why: "the night run ended and nobody made its report", run: report };
  if (!board.auto.on || board.questions.some((q) => q.job === null && q.answer === null)) return null;
  const night = activeNight(board, ctx.now());
  // While staging is red nothing else merges: its repair takes no slot of theirs.
  const repair = board.jobs.find((j) => j.repair && j.stage === "queued" && repairMayStart(board, j));
  if (repair) return { why: `${repair.id} repairs the staging branch`, run: `factory job start ${repair.id}` };
  const { red } = stagingOf(board);
  if (red && !board.jobs.some((j) => j.repair && isActive(j.stage))) return { why: `staging is red (${red.check}) and no job repairs it`, run: 'factory job new --repair --diagnose "<what is red>", then factory job start <id>' };
  const human = waitingForHuman(board, night).length;
  if (Math.max(human, board.jobs.filter((j) => holdsSlot(j.stage)).length) >= config.maxParallel) return null;
  const text = (await readText(join(repo, "factory/backlog.md"))) ?? "";
  const r = await resolveFor(repo, text);
  const scope = night ? scopeLines(night, r.lines) : null;
  const queued = runQueue(board, night)[0];
  // A capability check or missing components stop only new backlog lines, not a queued job ("": triage is decided below).
  if (!queued && autoBlocker(board, config, "", r.lines, night, [])) return null;
  const start = queued ? `factory job start ${queued}` : "factory next --auto";
  const waiting = untriaged(text).length;
  if (waiting) return { why: `${waiting} follow-up${waiting === 1 ? " waits" : "s wait"} for triage`, run: `factory triage, sort them, then ${start}` };
  if (queued) return { why: `${queued} is queued and a slot is free`, run: start };
  if (r.errors.length) return { why: "the backlog has an error", run: "factory next --auto, and fix the line it names" };
  const next = night && scope ? nextNightLine(board, night, r.ready, scope, config.maxParallel, holdsSlot)
    : r.ready[0] ? { line: r.ready[0], fill: false, queued: undefined } : null;
  if (next?.queued) return { why: `${next.queued} is queued and can fill a free slot`, run: start };
  return next?.line ? { why: `${next.line.title} can ${next.fill ? "fill a free slot" : "start"}`, run: start } : null;
}

/** The blocked list in --json, only when there is something to say. @param {string[]} b */
const extra = (b) => (b.length ? { blocked: b } : {});

/** A text result with one `blocked:` line per blocked backlog line after it. @param {string} text @param {string[]} blocked */
const withBlocked = (text, blocked) => [text, ...blocked.map((b) => `blocked: ${b}`)].join("\n");

/** @param {string} reason @param {string[]} blocked */
const nothing = (reason, blocked) => ({ data: { id: null, started: false, reason, ...extra(blocked) }, text: withBlocked(`nothing started: ${reason}`, blocked) });

/** Sort the backlog into ready, waiting and blocked lines; merged means factory/history/<job>/ exists. @param {string} repo @param {string} text */
async function resolveFor(repo, text) {
  const done = new Set(await readdir(join(repo, "factory/history")).catch(() => /** @type {string[]} */ ([])));
  const lines = parseBacklog(text);
  const merged = (/** @type {string} */ id) => done.has(id);
  const r = resolveBacklog(lines, { merged, capDone: (id) => capState(lines, id, merged).done });
  return { lines, ...r, blockedText: r.blocked.map((b) => `${b.line.title} after dropped ${b.on}`) };
}

register("next", {
  summary: "Turn the first open backlog line into a job and start it (--auto: only if the autopilot allows it)",
  usage: "factory next [--auto]",
  options: { auto: { type: "boolean" } },
  async run(ctx, { values }) {
    const repo = await repoRoot(ctx);
    const auto = !!values.auto;
    const over = auto ? await closeNight(ctx, repo) : null;
    if (over) return nothing(`night run over (${over}): factory night report, and show it to the human`, []);
    const config = await loadConfig(repo);
    const path = join(repo, "factory/backlog.md");
    /** Nothing to start. @param {string} why @param {string[]} blockedText */
    const stop = (why, blockedText) => ({ result: nothing(why, blockedText) });
    // The start comes after the lock: it takes a while, and another command may want the backlog.
    const taken = await lockBacklog(repo, async () => {
      const text = (await readCommittedText(path, "factory/backlog.md")) ?? "";
      const r = await resolveFor(repo, text);
      // In a night run the autopilot starts only its lines; the human's own factory next starts any.
      const night = activeNight(await readBoard(repo), ctx.now());
      const scope = night ? scopeLines(night, r.lines) : null;
      if (auto) {
        const board = await readBoard(repo);
        const blocker = autoBlocker(board, config, text, r.lines, night, [...await pausedJobs(ctx, repo, board)]);
        if (blocker) return stop(blocker, r.blockedText);
      } else if (!Object.keys(config.components).length) {
        const skeleton = skeletonJob(await readBoard(repo));
        if (skeleton) throw new FactoryError(skeleton.stage === "queued"
          ? `the walking skeleton job ${skeleton.id} is queued: start it with factory job start ${skeleton.id}`
          : `the walking skeleton job ${skeleton.id} runs: wait for its merge`, 3);
        throw new FactoryError(`${NO_COMPONENTS}: start it with factory job new "Walking skeleton: …" (see /factory setup)`, 3);
      }
      if (r.errors.length) throw new FactoryError(r.errors.join("\n"), 3);
      // A line of the run now comes after a fill job's line: that job is the run's own from here on.
      const own = (/** @type {import("../board.js").Job} */ j) => !!j.fill && !!scope?.some((l) => l.jobId === j.id);
      if (auto && (await readBoard(repo)).jobs.some(own)) await updateBoard(repo, (b) => { for (const j of b.jobs) if (own(j)) delete j.fill; });
      const inNight = auto && night && scope ? nextNightLine(await readBoard(repo), night, r.ready, scope, config.maxParallel, holdsSlot) : null;
      const line = auto && scope ? inNight?.line : r.ready[0];
      const fill = !!inNight?.fill;
      if (inNight?.queued) return { id: inNight.queued, fill: true, blockedText: r.blockedText, queued: true };
      if (!line && auto && scope) return stop("no line of the night run can start", r.blockedText);
      if (!line) {
        const wait = `all open lines wait: ${r.waiting.map((w) => `${w.line.title} after ${w.on}`).join(", ")}`;
        if (auto) return stop(r.waiting.length ? wait : "backlog empty", r.blockedText);
        if (!r.waiting.length && r.blockedText.length) throw new FactoryError(`all open lines are blocked: ${r.blockedText.join(", ")}`, 3);
        throw new FactoryError(r.waiting.length ? wait : "factory/backlog.md has no open line (- [ ] …)", 3);
      }
      const feature = line.feature;
      // Before anything changes: a refused line leaves the board, backlog, slots and worktrees as they were.
      if (line.brief) await readBrief(repo, line.brief).catch((e) => {
        throw e instanceof FactoryError ? new FactoryError(`${line.title}: ${e.message}`, 3) : e; });
      const id = await createJob(repo, feature, { capability: line.cap, design: line.design, brief: line.brief, specCheck: line.specCheck, diagnose: line.diagnose ? "fix" : null,
        night: fill || scope?.includes(line) ? night?.run : null, fill, ...(auto ? { mode: modeNow(await readBoard(repo), ctx.now()) } : {}) });
      await writeTextAtomic(path, `${text.slice(0, line.start)}${text.slice(line.start, line.end).trimEnd().replace("- [ ]", "- [x]")} → ${id}${text.slice(line.end)}`);
      if (auto) await updateBoard(repo, (b) => {
        if (b.auto.left === null) return;
        b.auto.left -= 1;
        if (b.auto.left <= 0) b.auto = { ...b.auto, on: false, left: null };
      });
      return { id, fill, blockedText: r.blockedText, queued: false };
    });
    if ("result" in taken) return taken.result;
    const { id, fill, blockedText, queued } = taken;
    const filling = fill ? { fill: true } : {}, says = fill ? FILLS : "";
    try {
      const started = await startJob(ctx, id);
      return { data: { id, started: true, ...started.data, ...filling, ...extra(blockedText) }, text: withBlocked(`${says}${started.text}`, blockedText) };
    } catch (e) {
      if (queued || !(e instanceof FactoryError) || e.code !== 3 || !e.message.startsWith("no free slot")) throw e;
      return { data: { id, started: false, reason: e.message, ...filling, ...extra(blockedText) }, text: withBlocked(`${says}queued ${id}: ${e.message}`, blockedText) };
    }
  },
});

const AUTO_USAGE = "factory auto [supervised | standard | on] [--jobs <n>] | off";

register("auto", {
  summary: "Show or switch the autopilot: the manager starts the next backlog line whenever a slot is free. supervised: the human looks at what is built, so less is tested before a merge into staging; standard: nobody does; on: the last of them",
  usage: AUTO_USAGE,
  options: { jobs: { type: "string" } },
  async run(ctx, { positionals: [mode], values }) {
    const repo = await repoRoot(ctx);
    const usage = `usage: ${AUTO_USAGE}`, named = AUTO_MODES.find((m) => m === mode);
    if (mode === undefined) {
      const b = await readBoard(repo);
      const state = autoState(b, ctx.now());
      return { data: state, text: autoText(state) };
    }
    if (!named && mode !== "on" && mode !== "off") throw new FactoryError(usage, 2);
    if (values.jobs !== undefined && (mode === "off" || !/^[1-9]\d*$/.test(values.jobs)))
      throw new FactoryError(`--jobs takes a whole number from 1 (not with off)\n${usage}`, 2);
    // It says how much is checked: the human's decision.
    await assertManager(ctx, repo, "factory auto");
    const left = values.jobs === undefined ? null : Number(values.jobs);
    // The human's word outlives a night run: its end gives back what they said last.
    await closeNight(ctx, repo);
    const b = await updateBoard(repo, (b) => {
      const last = b.night && !b.night.ended ? b.night.autoBefore : b.auto;
      b.auto = mode === "off" ? { ...last, on: false, left: null } : { on: true, left, mode: named ?? autoMode(last) };
      if (b.night && !b.night.ended) b.night.autoBefore = b.auto;
    });
    // It also reminds the manager of the autopilot's next step, so it must run before the first job does.
    const noWatch = b.auto.on ? await startWatch(ctx, repo) : null, { gone, warnings } = await letLooksGo(ctx, repo);
    if (noWatch) warnings.unshift(noWatch);
    const state = autoState(b, ctx.now());
    return { data: { ...state, ...(gone.length ? { gone } : {}), ...(warnings.length ? { warnings } : {}) }, text: [autoText(state), ...goneLine(gone), ...warnings].join("\n") };
  },
});

/**
 * factory triage later: a line that is no bug and no security problem leaves the backlog and waits in factory/later.md. The file goes
 * first: an interrupted move leaves the line twice, never nowhere. Both go into the next factory merge's commit.
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {string} title the line's title, or how it begins
 */
async function moveToLater(ctx, repo, title) {
  await assertManager(ctx, repo, "factory triage later");
  const tracked = await trackedFiles(ctx, repo);
  return lockBacklog(repo, async () => {
    const path = join(repo, "factory/backlog.md"), laterPath = join(repo, LATER);
    const text = (await readCommittedText(path, "factory/backlog.md")) ?? "", later = await readCommittedText(laterPath, LATER);
    const all = parseBacklog(text), want = title.trim().toLowerCase();
    const lines = all.filter((l) => l.triage ? l.mark === "?" : l.mark === " ");
    const exact = lines.filter((l) => l.title.toLowerCase() === want);
    const hits = exact.length ? exact : lines.filter((l) => l.feature.toLowerCase().startsWith(want));
    if (!want || !hits.length) throw new FactoryError(`no open line (- [ ]) or line to triage (- [?]) in factory/backlog.md begins with "${title}"`, 3);
    if (hits.length > 1) throw new FactoryError(`${hits.length} lines begin with "${title}", name more of one: `
      + hits.map((l) => `"${cut(l.feature, 80)}"`).join(", "), 3);
    const [line] = hits;
    const waits = all.find((l) => l !== line && [" ", "~"].includes(l.mark) && l.after.some((a) => a.toLowerCase() === line.title.toLowerCase()));
    const no = line.cap ? "it belongs to a capability" : line.brief ? "it has a brief, the human wants it built"
      : line.diagnose ? "it is a bug somebody reported (diagnose)"
      : /\(finding F\d+, /.test(line.feature) ? "it is a finding the human sent to the backlog" : waits ? `"${waits.title}" waits for it (after:)`
      : isFlaky(line.feature) ? "a flaky step waits by itself, make it a job or drop it" : !itemFiles(line.feature, tracked).length ? "it names no file git tracks: no job would ever find it" : null;
    if (no) throw new FactoryError(`"${line.title}" stays in the backlog: ${no}`, 3);
    const items = parseLater(later ?? ""), item = toLater(line.feature);
    addLater(items, item);
    await writeTextAtomic(laterPath, writeLater(later, items));
    await writeTextAtomic(path, text.slice(0, line.start) + text.slice(line.end).replace(/^\r?\n/, ""));
    return { data: { moved: item }, text: `moved to ${LATER}: ${line.title}` };
  });
}

register("triage", {
  summary: "List the follow-ups that wait for triage (- [?] lines below ## Triage in the backlog), or move a line to factory/later.md",
  usage: "factory triage [later \"<title>\"]",
  async run(ctx, { positionals: [word, title, more] }) {
    if (word !== undefined && (word !== "later" || !title || more !== undefined)) throw new FactoryError('usage: factory triage [later "<title>"]', 2);
    const repo = await repoRoot(ctx);
    if (word) return moveToLater(ctx, repo, title);
    const list = untriaged((await readText(join(repo, "factory/backlog.md"))) ?? "");
    return { data: { items: list },
      text: list.length ? [`${list.length} to triage in factory/backlog.md:`, ...list.map((l) => `  - ${l}`)].join("\n") : "nothing to triage" };
  },
});
