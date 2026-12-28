// factory status set: how an agent changes its JOB/status/<agent>.json. Agents used to edit the
// file with sed or echo; one slip made it unparsable. The CLI sets only the named fields, under a
// lock, and keeps the others (tasks, pendingReport, terminal). The job's size also goes to the
// board: only the lead sets it, and it only grows (S < M < L < XL), so an agent cannot make a job
// smaller to skip its checks.
import { join } from "node:path";
import { register } from "../cli.js";
import { findJob, readBoard, updateBoard } from "../board.js";
import { FactoryError } from "../errors.js";
import { SIZE_ORDER } from "../job-meta.js";
import { repoRoot } from "../repo.js";
import { keepMark } from "../restart.js";
import { AGENT_STATES, STAGES, STATUS_KEYS, assertStatusReadable, readStatus, writeStatus } from "../status-file.js";

const USAGE = "factory status set <job> <agent> [--reset] <key>=<value>…";
const AGENT = /^(lead|developer-[a-z0-9-]+|factory-[a-z0-9-]+)$/;

/** @param {string} key @param {string} value @returns {string|number} */
function checked(key, value) {
  const bad = (/** @type {string} */ want) => new FactoryError(`${key}=${value}: ${key} must be ${want}`, 2);
  if (key === "round") { if (!/^\d+$/.test(value)) throw bad("a whole number"); return Number(value); }
  if (key === "size" && !SIZE_ORDER.includes(value)) throw bad("S, M, L or XL");
  if (key === "state" && !AGENT_STATES.includes(value)) throw bad(AGENT_STATES.join(", "));
  if (key === "stage" && !STAGES.includes(value)) throw bad(`one of ${STAGES.join(", ")}`);
  return value;
}

register("status set", {
  summary: "Set fields in an agent's status file (keeps the others); --reset repairs a broken file",
  usage: USAGE,
  options: { reset: { type: "boolean" } },
  async run(ctx, { positionals: [id, agent, ...pairs], values }) {
    if (!id || !agent || !pairs.length) throw new FactoryError(`usage: ${USAGE}`, 2);
    if (!AGENT.test(agent)) throw new FactoryError(`agent must be lead, developer-<task> or factory-<name>, not ${agent}`, 2);
    if (agent !== "lead" && pairs.some((p) => p.startsWith("size="))) throw new FactoryError("only the lead sets size", 2);
    /** @type {Record<string, string|number>} */
    const fields = {};
    for (const pair of pairs) {
      const at = pair.indexOf("=");
      const key = at < 0 ? pair : pair.slice(0, at);
      if (at < 0 || !STATUS_KEYS.includes(key))
        throw new FactoryError(`${at < 0 ? pair : key}: set only ${STATUS_KEYS.join(", ")} as <key>=<value>`, 2);
      fields[key] = checked(key, pair.slice(at + 1));
    }
    const repo = await repoRoot(ctx);
    findJob(await readBoard(repo), id);
    const jobDir = join(repo, "factory/jobs", id);
    const reset = values.reset === true;
    // Both refusals come before the board is touched: a size must not stay fixed with no status written.
    if (!reset) await assertStatusReadable(jobDir, id, agent);
    else if (!(await readStatus(jobDir, agent)).broken)
      throw new FactoryError(`JOB/status/${agent}.json of ${id} is not broken: run factory status set ${id} ${agent} <key>=<value>… without --reset`, 2);
    if (typeof fields.size === "string") {
      const size = fields.size;
      await updateBoard(repo, (b) => {
        const j = findJob(b, id);
        if (j.size && SIZE_ORDER.indexOf(size) < SIZE_ORDER.indexOf(j.size))
          throw new FactoryError(`size is ${j.size}: a job never gets smaller – keep ${j.size} (a bigger size only adds checks)`, 3);
        j.size = /** @type {"S"|"M"|"L"|"XL"} */ (size);
      });
    }
    if (agent === "lead") await keepMark(ctx, repo, id);
    await writeStatus(ctx, jobDir, agent, fields, { onBroken: reset ? "move" : "throw" });
    return { data: { job: id, agent, set: fields, reset }, text: `${agent}: set ${Object.keys(fields).join(", ")}${reset ? " (broken file kept as .broken)" : ""}` };
  },
});
