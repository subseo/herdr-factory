// factory checks: what runs and waits in the slots of this machine, over all projects, and what finished runs left running.
// For the human and the panel. It needs no repo, and it ends and changes nothing.
import { register } from "../cli.js";
import { cut, oneLine } from "../files.js";
import { endText, leftovers, processText } from "../leftovers.js";
import { checksLine, machineChecks, stepText, timeText } from "../running-checks.js";
import { holderLabel } from "../slots.js";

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

register("checks", {
  summary: "What runs and waits in the slots of this machine (check steps, test runs, live runs), across projects, and what finished runs left running; it changes nothing",
  usage: "factory checks",
  async run(ctx) {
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
