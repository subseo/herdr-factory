// The lines of factory watch about this repo's checks: a step that runs far longer than usual, a check that waits long for one slot, and
// what an ended run left running. Pure functions: src/commands/watch.js reads, sends and remembers what it told.
import { basename } from "node:path";
import { stepKey } from "./affected.js";
import { endText, namedProcesses, processText } from "./leftovers.js";
import { isName } from "./names.js";
import { stepText, timeText } from "./running-checks.js";

/** @typedef {import("./running-checks.js").Entry} Entry */
/** What machineChecks and repoLeftovers give. @typedef {{running: Entry[], waiting: Entry[], left: import("./leftovers.js").Leftover[]}} Checks */

/** A slow step is this much over its usual time, and over twice that time: a short one may well take three times as long. */
const SLOW_S = 5 * 60;
const LONG_WAIT_S = 30 * 60;

/** `since` tells the runs of one step apart, and its waits. @param {"slow"|"waits"} kind @param {Entry} entry */
const entryKey = (kind, { work, since }) => JSON.stringify([kind, work?.run, work && stepKey(work.step), since]);
/** @param {Checks["left"][number]} leftover */
const leftKey = ({ run }) => JSON.stringify(["left over", run]);

/**
 * The keys of all that runs, waits or is left over, whether there is a line about it or not: a key that is not among them is over. The lines
 * alone do not say that: a step is no longer slow when its usual time rises meanwhile, and would be told again when it falls.
 * @param {Checks} checks @returns {Set<string>}
 */
export const caseKeys = ({ running, waiting, left }) =>
  new Set([...running.map((e) => entryKey("slow", e)), ...waiting.map((e) => entryKey("waits", e)), ...left.map(leftKey)]);

/** @param {Entry} entry */
const isSlow = ({ seconds, usual }) => usual !== null && seconds > 2 * usual && seconds > usual + SLOW_S;
/** A fill job waits until nobody else wants the slot: that is what it is for. @param {Entry} entry */
const waitsLong = ({ seconds, fill }) => !fill && seconds > LONG_WAIT_S;

/** The run's file name in JOB. @param {Entry} entry */
const runName = ({ work }) => basename(work?.run ?? "");
/** Is it an entry the factory wrote? An older one does not say what it runs, and in a wait entry not even for which job. @param {Entry} entry */
function isKnown(entry) {
  const { job, task, work } = entry;
  return work !== null && [job, task ?? job, runName(entry)].every(isName) && (isName(work.step.kind) || work.step.kind === "factory test");
}

/** @param {Entry} entry */
const jobLabel = ({ job, task }) => task === null ? job : `${job}/${task}`;

/** The step as `ui e2e`. project.json may name a component as it likes: an odd name is left out, so that it does not cost the line.
 *  @param {Entry} entry */
const stepLabel = ({ work }) => work && !isName(work.step.component ?? "repo") ? work.step.kind : stepText({ work });

/** What the manager runs about a slow step; "" without a lead. @param {Entry} entry @param {string|null} lead */
const askLead = (entry, lead) => lead === null || !isName(lead) ? ""
  : `. Run: hc send ${lead} '${runName(entry)} is slow: read the end of its log, and end it if it hangs'`;

/** What waits, and for which slot: factory test and factory live take slots too. @param {Entry} entry */
function waitText({ work, queue, seconds }) {
  const kind = work?.step.kind;
  const what = kind === "factory test" ? "test run" : kind === "live" ? "live run" : "check";
  return `its ${what} waits ${timeText(seconds)} for ${queue === "vm" ? "a VM" : `${queue === "app" ? "an" : "a"} ${queue} slot`}`;
}

/** What a run left running, and the command that ends what the text names. With a condition: FACTORY_RUN is inherited, so a build daemon this run
 *  started may serve another check by now. @param {Checks["left"][number]} leftover */
function leftText(leftover) {
  const pids = namedProcesses(leftover.processes).map((p) => p.pid), it = pids.length > 1 ? "them" : "it";
  return `${leftover.name} ${endText(leftover)}, still running: ${processText(leftover.processes)}. `
    + `Tell the human: kill ${pids.join(" ")} ends ${it}, if nothing else uses ${it} (a build daemon may serve other checks)`;
}

/**
 * The lines about this repo's checks that were not told yet.
 * @param {Set<string>} told keys
 * @param {Checks} checks `running` and `waiting` may be the whole machine's: another project's are for its own watch
 * @param {{repo: string, leadOf: (job: string) => string|null}} opts `repo`: its real path, as in the checks; `leadOf`: the lead's terminal name,
 *   null when the job has none
 * @returns {{key: string, id: string, text: string}[]} `id`: the job
 */
export function checkLines(told, { running, waiting, left }, { repo, leadOf }) {
  const own = (/** @type {Entry} */ e) => e.project === repo && isKnown(e);
  return [
    ...running.filter((e) => own(e) && isSlow(e)).map((e) => ({ key: entryKey("slow", e), id: e.job,
      text: `slow: ${jobLabel(e)} – ${stepLabel(e)} runs ${timeText(e.seconds)}, usually ${timeText(e.usual ?? 0)}${askLead(e, leadOf(e.job))}` })),
    ...waiting.filter((e) => own(e) && waitsLong(e)).map((e) => ({ key: entryKey("waits", e), id: e.job,
      text: `waits: ${jobLabel(e)} – ${waitText(e)}. Run: factory checks` })),
    ...left.filter((l) => l.repo === repo && isName(l.job) && isName(l.name)).map((l) => ({ key: leftKey(l), id: l.job,
      text: `left over: ${l.job} – ${leftText(l)}` })),
  ].filter((line) => !told.has(line.key));
}
