// The UI steps of a check that are one Playwright run (last-failed.js knows which). Before the check: which of its tests a task's check runs
// (chooseTests), and with staging the job's own. While it runs: Playwright's lists, the recorder's file and the list of the red tests, and what is kept of them (uiRuns). A
// --full check always runs the whole step; it, the job's own check and factory task merge keep the list of the tests that are red.
import { createHash } from "node:crypto";
import { lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { componentsFor, stepKey } from "./affected.js";
import { exists, oneLine, readPlainText, someOf, writeTextAtomic } from "./files.js";
import { redOnly, TRACE } from "./last-failed.js";
import { fewSpecs, pickSpecs, skipLines, specsOf, strangeSpecs } from "./pick-tests.js";
import { leftOut, nextRed, readRed, RED_TESTS, updateRed } from "./red-tests.js";
import { git } from "./repo.js";
import { specImports } from "./spec-imports.js";
import { readLeadTasks } from "./status-file.js";
import { mergedTask } from "./task-changes.js";
import { numbers, readResult } from "./check-partial.js";
import { jobMap, makeRecording, onceRed, recordingFile, repoMap, stepRecordings } from "./test-map.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./affected.js").Step} Step */
/** @typedef {import("./last-failed.js").Player} Player */
/** What a task's check runs of a step. `list`, `skip`: the lines of Playwright's lists; `skipSpecs`: the specs `skip` takes tests from; `expects`: it must find a test; `lines`: for the check's text.
 *  @typedef {{list: string[]|null, skip: string[], skipSpecs: string[], expects: boolean, lines: string[]}} Choice */
/** How a run ended. @typedef {{code: number, timedOut?: true, tooMuch?: true}} Ended */

const LIST = '--test-list "$FACTORY_TEST_LIST"', SKIP = '--test-list-invert "$FACTORY_TEST_LIST_INVERT"';
/** @param {Pick<Choice, "list"|"skip">} choice */
const listOptions = ({ list, skip }) => [list ? LIST : "", skip.length ? SKIP : ""].filter(Boolean).join(" ");
/** @param {number} n @param {string} what */
const count = (n, what) => `${n} ${what}${n === 1 ? "" : "s"}`;

/**
 * The steps of a task's check, or of a job's with `needs`, those of its UI steps that run only a part with `picked`, `leftOut`, `cut` and a `rerun` for that part.
 * @param {Ctx} ctx
 * @param {{repo: string, dir: string, jobDir: string, config: import("./config.js").ProjectConfig, steps: Step[], players: Map<string, Player>,
 *   changed: string[], base: () => Promise<string>, needs?: Map<string, import("./needs.js").Needed>,
 *   task: {id: string, files: () => Promise<string[]>}|null}} check `base`: the commit the task's work starts from;
 *   `files`: those of its line in plan.md; `needs`: of a job's check, by stepKey. That one goes only by REPO's recording, which no agent of the job has written, and leaves no red test out
 * @returns {Promise<{steps: Step[], choices: Map<string, Choice>, fewer: Map<string, (share: number, why?: string) => Step|null>}>} by stepKey: `choices`, and in `fewer`
 *   what makes the choice of a step smaller when it does not fit the check's budget: up to this share of its specs (fewSpecs), null when there is no such choice
 */
export async function chooseTests(ctx, { repo, dir, jobDir, config, steps, players, changed, base, needs, task }) {
  /** @type {Map<string, Choice>} */
  const choices = new Map();
  /** @type {Map<string, (share: number, why?: string) => Step|null>} */
  const fewer = new Map();
  /** @type {Step[]} */
  const out = [];
  for (const step of steps) {
    const { component } = step, player = players.get(stepKey(step)), merged = task ? await mergedTasks(jobDir) : [], of = needs?.get(stepKey(step));
    const level = of?.need === "smoke" || of?.need === "targeted" ? of.need : null, must = [...of?.red?.specs ?? []];
    const ui = { component: component ?? "", command: step.command }, wanted = player && component !== null && (task ? config.components[component].pick.e2e : level);
    const map = !wanted ? null : task ? await jobMap(repo, jobDir, ui, merged) : await repoMap(repo, ui);
    if (!map || !player || component === null) {
      out.push(step);
      continue;
    }
    const name = `${oneLine(component)} ${step.kind}`;
    /** @type {string[]} */
    let planFiles = [];
    try { planFiles = await task?.files() ?? []; } catch (e) {
      // Another task's line may be the broken one: that is the lead's to repair, and no reason to check less.
      choices.set(stepKey(step), { list: null, skip: [], skipSpecs: [], expects: false, lines: [`${name}: all specs (${oneLine(e instanceof Error ? e.message : String(e))})`] });
      out.push(step);
      continue;
    }
    const own = changed.filter((f) => componentsFor(config, [f]).includes(component));
    const files = async (/** @type {string[]} */ ...args) => (await git(ctx, [...args, "-z"], dir)).split("\0").filter(Boolean);
    const gone = new Set(await files("ls-files", "--deleted"));
    const onDisk = [...new Set(await files("ls-files", "--cached", "--others", "--exclude-standard"))]
      .filter((f) => !gone.has(f) && (map.uses.has(f) || [...map.dirs].some((d) => d === "." || f.startsWith(`${d}/`))));
    const before = new Set(await files("ls-tree", "-r", "--name-only", "--full-tree", await base()));
    const { users, unsure } = await specImports(dir, onDisk.filter(specsOf(map)), player.packages);
    // A job's check is the last one before staging: what the recording cannot name is no reason to leave it out.
    const unnamed = task ? [] : [...new Set([...own.filter(strangeSpecs(map, changed)), ...must.filter((f) => !onDisk.includes(f))])];
    const strange = (await Promise.all(unnamed.map(async (f) => await exists(join(dir, f)) ? f : null))).filter((f) => f !== null);
    const pick = strange.length ? { whole: `the recording does not know ${someOf(strange.map(oneLine), 2)}`, of: map.uses.size } : level === "smoke" ? fewSpecs({ map, changed: own, planFiles, onDisk, users, share: 0, must }) ?? { whole: "the changed specs cannot be written into Playwright's list", of: map.uses.size }
      : pickSpecs({ map, changed: own, added: new Set(own.filter((f) => !before.has(f))), planFiles, onDisk, users, unsure, ignore: config.ignore, must });
    const left = !task ? [] : skipLines(map.root, leftOut((await readRed(jobDir)).get(component) ?? [], { task: task.id, planFiles, changed: own, merged }), map.tests);
    const skipped = new Set(left.map((l) => l.test.id));
    /** Notes the choice and gives its step. @param {import("./pick-tests.js").Pick} pick @param {string} why */
    const chosen = (pick, why) => {
      const own = new Set(pick.specs);
      const choice = { list: pick.specs ? [...pick.specs, ...pick.also].map((f) => relative(map.root, f)) : null, skip: left.map((l) => l.line), skipSpecs: left.map((l) => l.test.spec),
        expects: [...map.tests].some(([id, t]) => own.has(t.spec) && map.uses.has(t.spec) && !skipped.has(id)) };
      const line = `${name}: ${pick.specs ? `${pick.picked} of ${pick.of} specs` : pick.of ? `all ${count(pick.of, "spec")}` : "all specs"} (${why})${left.length ? `, ${count(left.length, "test")} left out` : ""}`;
      choices.set(stepKey(step), { ...choice, lines: [line, ...left.length ? [`left out: ${count(left.length, "test")} red since ${oneLine([...new Set(left.map((l) => l.test.since))].sort().join(", "))} `
        + `(${relative(repo, join(jobDir, RED_TESTS))})`] : []] });
      return !choice.list && !left.length ? step : { ...step, ...(step.rerun === redOnly(player) ? { rerun: redOnly(player, listOptions(choice)) } : {}),
        ...(pick.specs ? { picked: { specs: pick.picked, of: pick.of, why } } : {}),
        ...(left.length ? { leftOut: left.map(({ test, line: name }) => ({ test: name, since: test.since })) } : {}),
        cut: { ...(task ? { task: task.id } : { level: /** @type {"smoke"|"targeted"} */ (level) }), key: createHash("sha256").update(JSON.stringify([choice.list, choice.skip])).digest("hex") } };
    };
    out.push(chosen(pick, !pick.specs ? oneLine(pick.whole) : level === "smoke" ? "only the changed ones" : count(own.length, "changed file")));
    if (task) fewer.set(stepKey(step), (share, why = "over the budget: only specs this task changed or names") => {
      const few = fewSpecs({ map, changed: own, planFiles, onDisk, users, share });
      return few && chosen(few, why);
    });
  }
  return { steps: out, choices, fewer };
}

/** The tasks that are in the job branch. @param {string} jobDir */
export const mergedTasks = async (jobDir) => Object.entries(await readLeadTasks(jobDir).catch(() => ({}))).filter(([, state]) => state === "merged").map(([id]) => id);

/** Is all of the job branch in a task's branch; if not, which tasks are? @typedef {{all: boolean, tasks: string[]}} Seen */

/**
 * What a task's check could see of the others' work, asked before the task is merged: tasks that ran at the same time do not have each other's.
 * @param {Ctx} ctx @param {string} dir the job worktree @param {string} job its id @param {string} tip the task's commit @returns {Promise<Seen>}
 */
export async function seenBy(ctx, dir, job, tip) {
  const { code } = await ctx.run("git", ["merge-base", "--is-ancestor", "HEAD", tip], { cwd: dir });
  if (code === 0) return { all: true, tasks: [] };
  // main has the merges of other jobs, whose tasks may be called the same.
  const subjects = (await git(ctx, ["log", "--merges", "--format=%s", tip], dir)).split("\n");
  return { all: false, tasks: subjects.flatMap((s) => mergedTask(s, job) ?? []) };
}

/**
 * After the merge of a task: its last check at the merged commit says which UI tests are red in the job branch now. Without one the list stays.
 * Did the job branch have work the check did not see, it counts only for what that work cannot have changed: a test somebody it saw left red
 * goes from the list, and one that was red nowhere else comes onto it.
 * @param {string} jobDir @param {string} task @param {string} head the merged commit of the task's branch @param {Seen} seen
 * @returns {Promise<string[]>} what the lead should know
 */
export async function redAfterMerge(jobDir, task, head, seen) {
  const prefix = `check-${task}-`, before = await readRed(jobDir);
  let check = null;
  for (const n of (await numbers(jobDir, prefix)).reverse()) {
    const result = await readResult(join(jobDir, `${prefix}${n}.json`));
    if (result?.head !== head || result.clean !== true) continue;
    check = { name: `${prefix}${n}`, steps: result.steps };
    break;
  }
  if (!check) return [...before.values()].some((red) => red.length)
    ? [`${RED_TESTS} stays as it is: no check of ${task} at ${head.slice(0, 7)} without uncommitted changes`] : [];
  /** @type {string[]} */
  const fresh = [];
  const others = (await mergedTasks(jobDir)).filter((t) => t !== task);
  for (const { component, command, green, recording } of await stepRecordings(jobDir, check.name, check.steps)) {
    if (!recording) continue;
    const old = new Set((before.get(component) ?? []).map((t) => t.id));
    const repaired = seen.all ? new Set() : await onceRed(jobDir, { component, command }, others);
    await updateRed(jobDir, component, (list) => {
      const next = nextRed(list, { whole: !recording.cut, ran: Object.keys(recording.tests), red: green ? [] : recording.red, names: new Map(Object.entries(recording.tests)) }, task);
      const stay = seen.all ? [] : list.filter((t) => t.since !== task && !seen.tasks.includes(t.since) && !next.some((n) => n.id === t.id));
      const now = [...stay, ...next.filter((t) => list.some((l) => l.id === t.id) || !repaired.has(t.id))].sort((a, b) => a.id < b.id ? -1 : 1);
      fresh.push(...now.filter((t) => t.since === task && !old.has(t.id)).map((t) => t.title.join(" › ")));
      return now;
    });
  }
  return fresh.length ? [`${task} leaves ${count(fresh.length, "UI test")} red: ${oneLine(someOf(fresh, 5))}. The checks of other tasks leave ${fresh.length === 1 ? "it" : "them"} out, `
    + `the job's own check runs ${fresh.length === 1 ? "it" : "them"}`] : [];
}

/** Which tests did not pass, by Playwright's own list; null when nobody knows. @param {Ended} ended @param {string} file */
async function redTests({ code, timedOut, tooMuch }, file) {
  if (code === 0) return [];
  // Playwright writes the list at its end: after a signal or the time limit there is none, or that of the run before.
  if (timedOut || tooMuch || code >= 124) return null;
  try {
    const { failedTests } = JSON.parse(await readPlainText(file) ?? "");
    // Red without a red test: it failed outside its tests.
    return Array.isArray(failedTests) && failedTests.length && failedTests.every((id) => typeof id === "string") ? /** @type {string[]} */ (failedTests) : null;
  } catch { return null; }
}

/**
 * What a check's UI steps need while they run.
 * @param {{repo: string, jobDir: string, check: string, head: string, players: Map<string, Player>, choices: Map<string, Choice>, ofJob: boolean}} opts
 *   `check`: its name, "check-t1-a-2"; `ofJob`: the job's own check, not one of a task
 */
export function uiRuns({ repo, jobDir, check, head, players, choices, ofJob }) {
  /** @type {string[]} */
  const folders = [];
  /** After a run of the job's check the list of red tests is what this run says, of the tests it `ran` (null: all of them).
   *  @param {string} component @param {string[]|null} red @param {Map<string, import("./test-map.js").TestName>} names @param {string[]|null} [ran] */
  const keepRed = async (component, red, names, ran = null) => {
    if (ofJob) await updateRed(jobDir, component, (old) => nextRed(old, { whole: ran === null, ran: ran ?? [], red, names }, check));
  };
  return {
    /** @param {Step} step @param {string} [ownList] where a step with `rerun` has the list of its red tests @returns the parts of its run; undefined: no Playwright step */
    of(step, ownList) {
      const player = players.get(stepKey(step)), { component } = step;
      if (!player || component === null) return undefined;
      const folder = join(jobDir, `ui-${check}-step${folders.length + 1}`);
      folders.push(folder);
      const lines = join(folder, "tests.jsonl"), last = join(folder, "last-run.json"), list = join(folder, "list.txt"), skip = join(folder, "left-out.txt");
      const chosen = choices.get(stepKey(step));
      const redList = ownList ?? last, written = () => lstat(redList).then((s) => s.mtimeMs, () => null);
      /** When the first run wrote its list: a second one that wrote none has said nothing. @type {number|null} */
      let firstWrote = null;
      let choice = { list: chosen?.list ?? null, skip: chosen?.skip ?? [] };
      const command = (/** @type {string} */ more) => {
        const options = [listOptions(choice), more].filter(Boolean).join(" ");
        return options ? player.add(options) : step.command;
      };
      return {
        folder,
        /** For all its runs. A step with `rerun` has a file of its own for the red tests, which wins. */
        env: { FACTORY_TEST_MAP: lines, PLAYWRIGHT_LAST_RUN_OUTPUT_FILE: last, ...(choice.list ? { FACTORY_TEST_LIST: list } : {}),
          ...(choice.skip.length ? { FACTORY_TEST_LIST_INVERT: skip } : {}) },
        /** The first run. */
        command: command(""),
        /** The second run, when it is the whole step again. */
        again: () => command(TRACE),
        /** Right before the first run. */
        async open() {
          await rm(folder, { recursive: true, force: true });
          await mkdir(folder);
          if (choice.list) await writeFile(list, `${choice.list.join("\n")}\n`);
          if (choice.skip.length) await writeFile(skip, `${choice.skip.join("\n")}\n`);
        },
        /** Right before the second run: the first one's list of red tests must not count for it, but `rerun` needs it. */
        async nextRun() {
          if (ownList === undefined) await rm(last, { recursive: true, force: true });
          firstWrote = await written();
        },
        /**
         * After a green first run: did the list find none of the tests it should? Playwright is green then too, so the step runs again without it.
         * @returns {Promise<boolean>} true: `again` is without the list now
         */
        async foundNothing() {
          if (!choice.list || !chosen?.expects || (await readPlainText(lines).catch(() => null))?.trim()) return false;
          choice = { ...choice, list: null };
          chosen.lines[0] = `${oneLine(component)} ${step.kind}: all specs (Playwright found none of the chosen ones)`;
          return true;
        },
        /** Keeps what the runs left. @param {Ended} ended */
        async done(ended) {
          const old = firstWrote !== null && await written() === firstWrote;
          const file = recordingFile(jobDir, check, component), red = ended.code !== 0 && old ? null : await redTests(ended, redList);
          const known = await jobMap(repo, jobDir, { component, command: step.command }, await mergedTasks(jobDir));
          const names = new Map(known?.tests), cut = choice.list !== null || choice.skip.length > 0;
          const recording = makeRecording(await readPlainText(lines).catch(() => null) ?? "",
            { component, command: step.command, head, cut, red, leftOut: chosen?.skipSpecs ?? [] }, names);
          if (recording && file) await writeTextAtomic(file, `${JSON.stringify(recording)}\n`);
          for (const [id, name] of Object.entries(recording?.tests ?? {})) names.set(id, name);
          await keepRed(component, red, names, cut ? Object.keys(recording?.tests ?? {}) : null);
        },
      };
    },
    /** A step that did not run, because a whole run of it was green on this code. @param {Step} step */
    reused: async (step) => { if (step.component !== null && players.has(stepKey(step))) await keepRed(step.component, [], new Map()); },
    /** A folder that stays is no reason to lose the result. */
    async remove() { for (const folder of folders) await rm(folder, { recursive: true, force: true }).catch(() => {}); },
  };
}
