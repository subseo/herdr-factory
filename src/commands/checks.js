// factory checks: what runs and waits in the slots of this machine, over all projects, and what finished runs left running.
// For the human and the panel. It needs no repo, and it ends and changes nothing. With --spent: where the check time of this repo went.
import { register } from "../cli.js";
import { FactoryError } from "../errors.js";
import { cut, oneLine } from "../files.js";
import { endText, leftovers, processText } from "../leftovers.js";
import { checksLine, machineChecks, stepText, timeText } from "../running-checks.js";
import { holderLabel } from "../slots.js";
import { repoRoot } from "../repo.js";
import { duration } from "../step-queue.js";
import { sameRuns, spentTime, stepName } from "../time-spent.js";

/** @typedef {import("../running-checks.js").Entry} Entry */

/** So wide may a column get: one absurd name must not push the others out of sight. */
const MAX_CELL = 60;

/** Rows as columns, as in the help. A row's last cell is as long as it likes. @param {string[][]} rows @returns {string[]} */
function columns(rows) {
  // Slot files and processes hold whatever somebody wrote.
  const clean = rows.map((row) => row.map((cell, i) => i < row.length - 1 ? cut(oneLine(cell), MAX_CELL) : oneLine(cell)));
  /** @type {number[]} */
  const widths = [];
  for (const row of clean) for (const [i, cell] of row.slice(0, -1).entries()) widths[i] = Math.max(widths[i] ?? 0, cell.length);
  return clean.map((row) => row.map((cell, i) => i < row.length - 1 ? cell.padEnd(widths[i]) : cell).join("  "));
}

/** How long it runs, beside what is usual and allowed: `3 min (usually 2, limit 20)`. @param {Entry} entry */
function runTime({ seconds, usual, work }) {
  const time = timeText(seconds);
  let before = time;
  /** @type {string[]} */
  const beside = [];
  for (const [name, value] of /** @type {const} */ ([["usually", usual], ["limit", work?.minutes ? work.minutes * 60 : null]])) {
    if (value === null) continue;
    const next = timeText(value);
    // The minutes say their unit once; behind seconds it is said again.
    beside.push(`${name} ${before.endsWith(" min") ? next.replace(" min", "") : next}`);
    before = next;
  }
  return `${time}${beside.length ? ` (${beside.join(", ")})` : ""}`;
}

/** An entry for --json, without the step's command: it may hold a password, and the slot file has it. @param {Entry} entry */
const withoutCommand = ({ work, ...entry }) =>
  ({ ...entry, work: work && { ...work, step: { component: work.step.component, kind: work.step.kind } } });

/** The days --spent looks at without a number, and the most it takes. */
const DAYS = 7, MAX_DAYS = 90;
/** So many steps get a line of their own. */
const MAX_STEPS = 15;

/** Minutes for the eye. @param {number} n */
const min = (n) => `${Math.round(n)} min`;
/** @param {number} n @param {string} what */
const some = (n, what) => n ? `${n} ${what}` : "";

/** @param {import("../time-spent.js").Spent} spent @returns {string[]} */
function spentLines({ days, checks, minutes, steps, again }) {
  const last = `the last ${days === 1 ? "day" : `${days} days`}`;
  if (!steps.length) return [`${last}: no check has a result`];
  const more = steps.slice(MAX_STEPS), anyLeft = steps.slice(0, MAX_STEPS).some((s) => s.later);
  return [`${last}: ${min(minutes)} in ${checks} check${checks === 1 ? "" : "s"}`,
    ...columns(steps.slice(0, MAX_STEPS).map((s) => [stepName(s), min(s.minutes), `${s.runs} run${s.runs === 1 ? "" : "s"}`, some(s.red, "red"), some(s.reused, "reused"), some(s.picked, "picked"),
      ...anyLeft ? [some(s.later, `left out${s.redLater ? `, ${s.redLater} red later` : ""}`)] : [],
      [s.median === null ? "" : `median ${duration(s.median)}`, s.tests ? `${s.tests} tests` : ""].filter(Boolean).join(", "), cut(oneLine(s.command), 2 * MAX_CELL)])),
    ...more.length ? [`and ${more.length} more step${more.length === 1 ? "" : "s"}: ${min(more.reduce((n, s) => n + s.minutes, 0))}`] : [],
    ...again.minutes >= 1 ? [`ran again unchanged: ${min(again.minutes)} on files that were green before${again.full >= 1 ? `, ${Math.round(again.full)} of them in --full checks, which repeat everything` : ""}`
      + ` (most: ${stepName(again.steps[0])} ${min(again.steps[0].minutes)})`] : []];
}

const USAGE = "factory checks [--spent [days] | --same [days]]";

/** @param {number} days @param {import("../time-spent.js").SameStep[]} same @returns {string[]} */
const sameLines = (days, same) => !same.length ? [`the last ${days === 1 ? "day" : `${days} days`}: no step ran twice in VMs of one size on the same files`]
  : ["steps that ran again on the same files, in the same size on the same machine:", ...columns(same.slice(0, MAX_STEPS).map((s) => [stepName(s), `${s.cores} cores, ${s.memoryGb} GB`, `${s.runs} runs`, some(s.disturbed, "disturbed"),
    `fastest ${duration(s.fastest)}`, `median ${duration(s.median)}`, `slowest ${duration(s.slowest)}`, cut(oneLine(s.command), 2 * MAX_CELL)]))];

register("checks", {
  summary: "What runs and waits in the slots of this machine (check steps, test runs, live runs), across projects, and what finished runs left running; --spent: where the check time of this project went in the last days (default 7); it changes nothing",
  usage: USAGE,
  options: { spent: { type: "boolean" }, same: { type: "boolean" } },
  async run(ctx, { positionals, values }) {
    if (positionals.length > (values.spent || values.same ? 1 : 0) || (values.spent && values.same)) throw new FactoryError(`usage: ${USAGE}`, 2);
    if (values.spent || values.same) {
      const days = positionals.length ? Number(positionals[0]) : DAYS;
      if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new FactoryError(`days must be a whole number from 1 to ${MAX_DAYS}, e.g. factory checks --spent 3`, 2);
      if (values.same) {
        const same = await sameRuns(await repoRoot(ctx), { days, now: ctx.now().getTime() });
        return { data: { days, steps: same }, text: sameLines(days, same).join("\n") };
      }
      const spent = await spentTime(await repoRoot(ctx), { days, now: ctx.now().getTime() });
      return { data: spent, text: spentLines(spent).join("\n") };
    }
    const checks = await machineChecks(ctx, { usual: true });
    const left = await leftovers(ctx, checks);
    const line = checksLine(checks);
    /** A wait entry of an older factory names no job. @param {Pick<Entry, "project"|"job"|"task">} e */
    const who = (e) => holderLabel(e).trim() || "?";
    const rows = [
      ...checks.running.map((e) => ["runs", who(e), stepText(e), e.queue, runTime(e)]),
      ...checks.waiting.map((e) => ["waits", who(e), stepText(e), e.queue, timeText(e.seconds)]),
      ...left.map((l) => ["left", who({ project: l.repo, job: l.job, task: null }), l.name,
        `${processText(l.processes)}, ${endText(l)}`]),
    ];
    return { data: { line, running: checks.running.map(withoutCommand), waiting: checks.waiting.map(withoutCommand), leftovers: left },
      text: [...columns(rows), line ?? "no check runs or waits"].join("\n") };
  },
});
