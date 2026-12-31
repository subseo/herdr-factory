// The UI steps of a check that are one Playwright run (last-failed.js knows which). Before the check: which of its tests a task's check runs
// (chooseTests). While it runs: Playwright's lists, the recorder's file and the list of the red tests, and what is kept of them (uiRuns). A
// job's own check and a --full check always run the whole step; they and factory task merge keep the list of the tests that are red.
import { createHash } from "node:crypto";
import { lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { componentsFor, stepKey } from "./affected.js";
import { oneLine, readPlainText, someOf, writeTextAtomic } from "./files.js";
import { TRACE } from "./last-failed.js";
import { pickSpecs, skipLines, specsOf } from "./pick-tests.js";
import { leftOut, nextRed, readRed, RED_TESTS, updateRed } from "./red-tests.js";
import { git } from "./repo.js";
import { specImports } from "./spec-imports.js";
import { readLeadTasks } from "./status-file.js";
import { numbers, readResult } from "./check-partial.js";
import { jobMap, makeRecording, recordingFile, stepRecordings } from "./test-map.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {import("./affected.js").Step} Step */
/** @typedef {import("./last-failed.js").Plays} Plays */
/** What a task's check runs of a step. `list`, `skip`: the lines of Playwright's lists; `skipSpecs`: the specs `skip` takes tests from; `expects`: it must find a test; `line`: for the check's text.
 *  @typedef {{list: string[]|null, skip: string[], skipSpecs: string[], expects: boolean, line: string}} Choice */
/** How a run ended. @typedef {{code: number, timedOut?: true, tooMuch?: true}} Ended */

const LIST = '--test-list "$FACTORY_TEST_LIST"', SKIP = '--test-list-invert "$FACTORY_TEST_LIST_INVERT"';
/** @param {Pick<Choice, "list"|"skip">} choice */
const listOptions = ({ list, skip }) => [list ? LIST : "", skip.length ? SKIP : ""].filter(Boolean).join(" ");
/** @param {number} n @param {string} what */
const count = (n, what) => `${n} ${what}${n === 1 ? "" : "s"}`;

/**
 * The steps of a task's check, those of its UI steps that run only a part with `picked`, `leftOut`, `cut` and a `rerun` for that part.
 * @param {Ctx} ctx
 * @param {{repo: string, dir: string, jobDir: string, config: import("./config.js").ProjectConfig, steps: Step[], plays: Map<string, Plays>,
 *   changed: string[], base: () => Promise<string>, task: {id: string, files: string[]}}} check `base`: the commit the task's work starts from
 * @returns {Promise<{steps: Step[], choices: Map<string, Choice>}>} `choices` by stepKey
 */
export async function chooseTests(ctx, { repo, dir, jobDir, config, steps, plays, changed, base, task }) {
  /** @type {Map<string, Choice>} */
  const choices = new Map();
  /** @type {Step[]} */
  const out = [];
  for (const step of steps) {
    const { component } = step, plays1 = plays.get(stepKey(step));
    const map = plays1 && component !== null && config.components[component].pick.e2e
      ? await jobMap(repo, jobDir, { component, command: step.command }, await mergedTasks(jobDir)) : null;
    if (!map || !plays1 || component === null) {
      out.push(step);
      continue;
    }
    const own = changed.filter((f) => componentsFor(config, [f]).includes(component));
    const files = async (/** @type {string[]} */ ...args) => (await git(ctx, [...args, "-z"], dir)).split("\0").filter(Boolean);
    const gone = new Set(await files("ls-files", "--deleted"));
    const onDisk = [...new Set(await files("ls-files", "--cached", "--others", "--exclude-standard"))]
      .filter((f) => !gone.has(f) && (map.root === "." || f.startsWith(`${map.root}/`) || map.uses.has(f)));
    const before = new Set(await files("ls-tree", "-r", "--name-only", "--full-tree", await base()));
    const { users, unsure } = await specImports(dir, onDisk.filter(specsOf(map)), plays1.packages);
    const pick = pickSpecs({ map, changed: own, added: new Set(own.filter((f) => !before.has(f))), planFiles: task.files, onDisk, users, unsure, ignore: config.ignore });
    const left = skipLines(map.root, leftOut((await readRed(jobDir))[component] ?? [], { task: task.id, planFiles: task.files, changed: own }), map.tests);
    const skipped = new Set(left.map((l) => l.test.id)), sure = new Set((pick.specs ?? []).filter((s) => !own.includes(s)));
    const choice = { list: pick.specs?.map((s) => relative(map.root, s)) ?? null, skip: left.map((l) => l.line), skipSpecs: left.map((l) => l.test.spec),
      expects: [...map.tests].some(([id, t]) => sure.has(t.spec) && map.uses.has(t.spec) && !skipped.has(id)) };
    const why = pick.specs ? count(own.length, "changed file") : pick.whole;
    const line = `${component} ${step.kind}: ${pick.specs ? `${pick.picked} of ${pick.of} specs` : pick.of ? `all ${count(pick.of, "spec")}` : "all specs"} (${why})${left.length ? `, ${count(left.length, "test")} left out` : ""}`;
    choices.set(stepKey(step), { ...choice, line: [line, ...left.length ? [`left out: ${count(left.length, "test")} red since ${oneLine([...new Set(left.map((l) => l.test.since))].sort().join(", "))} `
      + `(${relative(repo, join(jobDir, RED_TESTS))})`] : []].join("\n  ") });
    if (!choice.list && !left.length) {
      out.push(step);
      continue;
    }
    out.push({ ...step, ...(step.rerun === plays1.add(`--last-failed ${TRACE}`) ? { rerun: plays1.add(`${listOptions(choice)} --last-failed ${TRACE}`) } : {}),
      ...(pick.specs ? { picked: { specs: pick.picked, of: pick.of, why } } : {}),
      ...(left.length ? { leftOut: left.map(({ test, line: name }) => ({ test: name, since: test.since })) } : {}),
      cut: { task: task.id, key: createHash("sha256").update(JSON.stringify([choice.list, choice.skip])).digest("hex") } });
  }
  return { steps: out, choices };
}

/** The tasks that are in the job branch. @param {string} jobDir */
export const mergedTasks = async (jobDir) => Object.entries(await readLeadTasks(jobDir).catch(() => ({}))).filter(([, state]) => state === "merged").map(([id]) => id);

/**
 * After the merge of a task: its last check at the merged commit says which UI tests are red in the job branch now. Without one the list stays.
 * @param {string} jobDir @param {string} task @param {string} head the merged commit of the task's branch @returns {Promise<string[]>} what the lead should know
 */
export async function redAfterMerge(jobDir, task, head) {
  const prefix = `check-${task}-`, before = await readRed(jobDir);
  let check = null;
  for (const n of (await numbers(jobDir, prefix)).reverse()) {
    const result = await readResult(join(jobDir, `${prefix}${n}.json`));
    if (result?.head !== head || result.clean !== true) continue;
    check = { name: `${prefix}${n}`, steps: result.steps };
    break;
  }
  if (!check) return Object.values(before).some((red) => red.length)
    ? [`${RED_TESTS} stays as it is: no check of ${task} at ${head.slice(0, 7)} without uncommitted changes`] : [];
  /** @type {string[]} */
  const fresh = [];
  for (const { component, green, recording } of await stepRecordings(jobDir, check.name, check.steps)) {
    if (!recording) continue;
    const old = new Set((before[component] ?? []).map((t) => t.id));
    await updateRed(jobDir, component, (list) => {
      const now = nextRed(list, { whole: !recording.cut, ran: Object.keys(recording.tests), red: green ? [] : recording.red, names: new Map(Object.entries(recording.tests)) }, task);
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
 * @param {{repo: string, jobDir: string, check: string, head: string, plays: Map<string, Plays>, choices: Map<string, Choice>, ofJob: boolean}} opts
 *   `check`: its name, "check-t1-a-2"; `ofJob`: the job's own check, not one of a task
 */
export function uiRuns({ repo, jobDir, check, head, plays, choices, ofJob }) {
  /** @type {string[]} */
  const folders = [];
  /** After a run of the whole step the list of red tests is what this run says. @param {string} component @param {string[]|null} red @param {Map<string, import("./test-map.js").TestName>} names */
  const keepRed = async (component, red, names) => {
    if (ofJob) await updateRed(jobDir, component, (old) => nextRed(old, { whole: true, ran: [], red, names }, check));
  };
  return {
    /** @param {Step} step @param {string} [ownList] where a step with `rerun` has the list of its red tests @returns the parts of its run; undefined: no Playwright step */
    of(step, ownList) {
      const plays1 = plays.get(stepKey(step)), { component } = step;
      if (!plays1 || component === null) return undefined;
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
        return options ? plays1.add(options) : step.command;
      };
      return {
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
          if (!cut) await keepRed(component, red, names);
        },
      };
    },
    /** A step that did not run, because a whole run of it was green on this code. @param {Step} step */
    reused: async (step) => { if (step.component !== null && plays.has(stepKey(step))) await keepRed(step.component, [], new Map()); },
    /** A folder that stays is no reason to lose the result. */
    async remove() { for (const folder of folders) await rm(folder, { recursive: true, force: true }).catch(() => {}); },
  };
}
