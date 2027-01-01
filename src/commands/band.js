// factory band --json: everything the Claude Code band above the manager's prompt draws, in one
// cheap read call. The plugin polls it in EVERY Claude Code session of the project (leads and
// developers too), so it never exits non-zero for a runtime problem and says {manager: false}
// to anyone but the board's managerAddress.
import { join } from "node:path";
import { register, registry } from "../cli.js";
import { readBoard } from "../board.js";
import { loadConfig } from "../config.js";
import { lastFailed } from "../last-failed.js";
import { MANAGER_COMMANDS } from "../manager-commands.js";
import { readText } from "../files.js";
import { parseBacklog } from "../backlog.js";
import { activeNight, scopeLines } from "../night.js";
import { newJobPreset, readPresetsSafe } from "../presets.js";
import { openQuestions } from "../questions.js";
import { repoRoot } from "../repo.js";
import { autoState } from "../mode.js";
import { duration, measuredSteps, MIN_RUNS } from "../step-queue.js";
import { isChecking, isStaging, stagingNote, stagingOf } from "../staging.js";
import { readUserSettings } from "../user-settings.js";
import { vmPage } from "../vm-page.js";

const NOT_MANAGER = { data: { manager: false }, text: "" };

/** @typedef {{id: string, stage: string, waitingFor?: string|null, paused?: boolean, doing?: string|null, tasks: {state: unknown}[]}} StatusJob */

/**
 * The board's managerAddress without trusting the file: a broken board.json cannot be parsed, so
 * a regex reads the field. Only the manager's own terminal then gets {manager: true, error}.
 * @param {string} repo @returns {Promise<{address: string|null, board: import("../board.js").Board|null, error: string|null}>}
 */
async function boardOf(repo) {
  const text = await readText(join(repo, "factory/board.json"));
  if (text === null) return { address: null, board: null, error: null };
  try {
    // readBoard goes on with the last copy for broken JSON, so parse here to notice it.
    const raw = JSON.parse(text);
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("factory/board.json is not a JSON object");
    const board = await readBoard(repo);
    return { address: typeof board.managerAddress === "string" ? board.managerAddress : null, board, error: null };
  } catch (e) {
    return { address: /"managerAddress"\s*:\s*"([^"\\]*)"/.exec(text)?.[1] ?? null, board: null, error: `factory/board.json is broken: ${msg(e)}` };
  }
}

/** @param {unknown} e */
const msg = (e) => (e instanceof Error ? e.message : String(e));

/** The night run's merged lines of all its lines, or null without one. @param {string} repo @param {import("../board.js").Board} board @param {Date} now */
async function nightOf(repo, board, now) {
  const night = activeNight(board, now);
  if (!night) return null;
  const lines = scopeLines(night, parseBacklog((await readText(join(repo, "factory/backlog.md"))) ?? "")).filter((l) => l.mark !== "-");
  const merged = new Set(board.jobs.filter((j) => j.stage === "merged").map((j) => j.id));
  return { merged: lines.filter((l) => l.jobId && merged.has(l.jobId)).length, total: lines.length };
}

/** `<id> <stage>[ t<done>/<all>]`; needs-human reads "needs you", queued "queue". @param {StatusJob} j */
function summaryOf(j) {
  const done = j.tasks.filter((t) => t.state === "merged" || t.state === "done").length;
  const stage = j.stage === "needs-human" ? "needs you" : j.stage === "queued" ? "queue" : j.stage;
  return `${j.id} ${stage}${j.tasks.length && !["needs-human", "queued"].includes(j.stage) ? ` t${done}/${j.tasks.length}` : ""}`;
}

/** One English sentence from the same data: who works, who waits for what, what is next. @param {StatusJob[]} all */
function nowOf(all) {
  const paused = all.filter((j) => j.paused), jobs = all.filter((j) => !j.paused);
  const working = jobs.filter((j) => !["needs-human", "queued", "merge-queue", "merging", "waiting"].includes(j.stage));
  const waiting = jobs.filter((j) => j.stage === "needs-human" || j.stage === "waiting");
  const queued = jobs.filter((j) => j.stage === "queued");
  const parts = [];
  if (paused.length) parts.push(`${paused.map((j) => j.id).join(", ")} ${paused.length === 1 ? "is" : "are"} paused since the restart`);
  if (working.length) parts.push(`${working.map((j) => `${j.id} (${j.stage})`).join(", ")} ${working.length === 1 ? "works" : "work"}`);
  if (waiting.length) parts.push(`${waiting.map((j) => `${j.id} waits for ${j.waitingFor ?? "you"}`).join(", ")}`);
  const merging = jobs.filter((j) => j.stage === "merge-queue" || j.stage === "merging");
  if (merging.length) parts.push(`${merging.map((j) => j.id).join(", ")} ${merging.length === 1 ? "is" : "are"} merging`);
  if (queued.length) parts.push(`next in the queue: ${queued[0].id}`);
  return parts.length ? `${parts.join("; ")}.`.replace(/^./, (c) => c.toUpperCase()) : "No active jobs.";
}

/**
 * What the Settings tab shows of the check steps: each test and e2e step with its queue, its usual time and the queue that fits (both
 * null while it has too few runs), and the rerun of each e2e step that has one or could have one: on unless project.json turns it off.
 * @param {string} repo @param {import("../config.js").ProjectConfig} config
 */
async function stepSettings(repo, config) {
  const steps = (await measuredSteps(repo, config)).filter((s) => s.kind !== "gate").map((s) => ({ component: s.component, kind: s.kind, queue: s.queue,
    time: s.median === null || s.runs < MIN_RUNS ? null : duration(s.median), fits: s.fits }));
  const reruns = [];
  for (const [component, { e2e, rerun }] of Object.entries(config.components)) {
    if (!e2e) continue;
    const now = rerun?.e2e, offer = (await lastFailed(repo, e2e)).command;
    const command = now ?? offer;
    if (command !== undefined) reruns.push({ component, command, on: now !== null, own: now != null && now !== offer });
  }
  return { steps, reruns };
}

register("band", {
  summary: "Everything the factory band draws (for the Claude Code plugin; use --json)",
  usage: "factory band [--steps] [--vms] [--json]",
  options: { steps: { type: "boolean" }, vms: { type: "boolean" } },
  async run(ctx, { values }) {
    const terminal = ctx.env.HC_TERMINAL_ID;
    if (!terminal) return NOT_MANAGER;
    try {
      const repo = await repoRoot(ctx).catch(() => null);
      if (!repo) return NOT_MANAGER;
      const { address, board, error } = await boardOf(repo);
      if (!address || address !== terminal) return NOT_MANAGER;
      if (!board) return { data: { manager: true, error }, text: `factory band: ${error}` };
      const now = ctx.now();
      const config = await loadConfig(repo);
      const status = /** @type {{data: {idle: unknown, jobs: StatusJob[], undelivered: string[]}}} */ (await /** @type {NonNullable<ReturnType<typeof registry.get>>} */ (registry.get("status")).run(ctx, { positionals: [], values: {}, json: true })).data;
      /** @type {import("../user-settings.js").UserSettings} */
      const settings = await readUserSettings(ctx).catch(() => ({}));
      const presets = (await readPresetsSafe(ctx)).presets.map((p) => p.name);
      const preset = newJobPreset(board, settings);
      const jobs = status.jobs;
      const data = { manager: true,
        summary: jobs.map(summaryOf).join(" · "), now: nowOf(jobs), idle: status.idle, ...(isStaging(config) ? { staging: stagingNote(board, config, isChecking(stagingOf(board))) } : {}),
        settings: { auto: autoState(board, now), night: await nightOf(repo, board, now), maxParallel: config.maxParallel, preset: preset.name, presetSource: preset.source, presets, resume: settings.resume === true,
          // Reads the results of every check: only while the Settings tab is open.
          ...(values.steps ? await stepSettings(repo, config) : {}) },
        questions: await openQuestions(ctx, repo, board, now),
        // As the steps: only while its tab is open.
        ...(values.vms ? { vms: await vmPage(ctx, repo, config) } : {}),
        undelivered: status.undelivered, commands: MANAGER_COMMANDS };
      return { data, text: data.summary || "no active jobs" };
    } catch (e) {
      return { data: { manager: true, error: msg(e) }, text: `factory band: ${msg(e)}` };
    }
  },
});
