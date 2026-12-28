// factory codex-off: the human switches Codex off for one job; Claude takes over its codex roles.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { commit } from "./helpers/git-repo.js";
import { hcRunOutput } from "./helpers/fixtures.js";
import { REVIEW_CONFIG, lastJson, sends, startedJob, useMixed } from "./helpers/job-setup.js";

/** @param {{repo: string}} s @param {Record<string, unknown>} fields */
function patchJob(s, fields) {
  const file = join(s.repo, "factory/board.json");
  const b = JSON.parse(readFileSync(file, "utf8"));
  Object.assign(b.jobs[0], fields);
  writeFileSync(file, JSON.stringify(b, null, 2));
}

test("codex-off marks the job, tells the lead, and the next round names only subagents", async () => {
  const s = await startedJob({ config: REVIEW_CONFIG });
  useMixed(s);
  const c = s.ctx();
  assert.equal(await main(["codex-off", "001-export"], c), 0, c.errors.join("\n"));
  assert.equal(s.board().jobs[0].codexOff, true);
  assert.match(sends(c)[0].join(" "), /lead-mr001 .*codex off – Claude reviews this job, developers write the AC tests$/);
  assert.match(c.output.at(-1) ?? "", /^001-export: codex off/);
  commit(s.jobWt, { "src/types.ts": "b\n" });
  const r = s.ctx();
  assert.equal(await main(["reviewers", "001-export", "1"], r), 0);
  assert.doesNotMatch(r.output.at(-1) ?? "", /codex/);
  // A second time changes nothing and sends nothing.
  const again = s.ctx();
  assert.equal(await main(["codex-off", "001-export", "--json"], again), 0);
  assert.equal(lastJson(again).already, true);
  assert.deepEqual(sends(again), []);
});

test("codex-off on a queued job stores the field and sends nothing", async () => {
  const s = await startedJob();
  useMixed(s);
  patchJob(s, { stage: "queued", lead: null });
  const c = s.ctx();
  assert.equal(await main(["codex-off", "001-export"], c), 0, c.errors.join("\n"));
  assert.equal(s.board().jobs[0].codexOff, true);
  assert.deepEqual(sends(c), []);
});

test("codex-off refuses a job without a codex block, a merged job and wrong usage", async () => {
  const s = await startedJob();
  const c = s.ctx();
  assert.equal(await main(["codex-off", "001-export"], c), 3);
  assert.match(c.errors.join("\n"), /preset "Claude Code low" runs no role on Codex beside Claude/);
  useMixed(s);
  patchJob(s, { stage: "merged" });
  const m = s.ctx();
  assert.equal(await main(["codex-off", "001-export"], m), 3);
  assert.match(m.errors.join("\n"), /001-export is merged/);
  assert.equal(await main(["codex-off"], s.ctx()), 2);
  assert.equal(s.board().jobs[0].codexOff, undefined);
});

test("codex-off ends the job's codex reviewers, so none writes over Claude's review", async () => {
  const s = await startedJob({ config: REVIEW_CONFIG });
  useMixed(s);
  const live = [{ address: "t5", name: "rev-mr001-code", cwd: s.jobWt, state: "live", status: "working" },
    { address: "t6", name: "lead-mr001", cwd: s.jobWt, state: "live", status: "idle" },
    { address: "t7", name: "rev-mr001-ui", cwd: "/elsewhere", state: "live", status: "working" }];
  const c = s.ctx({ responses: { hc: { run: { code: 0, stdout: hcRunOutput("x"), stderr: "" }, ls: { code: 0, stdout: JSON.stringify({ terminals: live }), stderr: "" } } } });
  assert.equal(await main(["codex-off", "001-export"], c), 0, c.errors.join("\n"));
  assert.deepEqual(c.calls.filter((x) => x.cmd === "hc" && ["kill", "rm"].includes(x.args[0])).map((x) => x.args), [["kill", "rev-mr001-code"], ["rm", "rev-mr001-code"]]);
});
