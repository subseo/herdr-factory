// factory app: opens the app of a job for a manual check (factory band spec C; AC7).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { dirname } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { CONFIG, lastJson, startedJob } from "./helpers/job-setup.js";

const ID = "001-export";
const WITH_APP = { ...CONFIG, app: { start: "node server.js --data {dataDir}/db --seed {dataDir}" } };

/** The hc run calls' argv. @param {{calls: {cmd: string, args: string[]}[]}} c */
const runs = (c) => c.calls.filter((x) => x.cmd === "hc" && x.args[0] === "run").map((x) => x.args);

test("AC7 app opens a terminal in the job worktree with the start command and FACTORY_DATA_DIR set to a new empty folder", async () => {
  const s = await startedJob({ config: WITH_APP });
  const c = s.ctx();
  assert.equal(await main(["app", ID, "--json"], c), 0);
  const data = lastJson(c);
  const [args] = runs(c).slice(-1);
  const rest = args.slice(args.indexOf("--") + 1);
  assert.equal(args[args.indexOf("--cwd") + 1], s.jobWt);
  assert.equal(args[args.indexOf("--name") + 1], `app-${ID}`);
  assert.deepEqual(rest, ["env", `FACTORY_DATA_DIR=${data.dataDir}`, "sh", "-c",
    "node server.js --data ${FACTORY_DATA_DIR}/db --seed ${FACTORY_DATA_DIR}"]);
  assert.ok(!rest[4].includes(data.dataDir), "the folder is never in the command text");
  assert.ok(existsSync(data.dataDir));
  assert.deepEqual(readdirSync(data.dataDir), []);
  assert.match(data.dataDir, /fx-app-/);
  assert.equal(data.job, ID);
  assert.equal(data.terminal, "t50");
  assert.equal(data.command, WITH_APP.app.start);
});

test("app: a second run gets another empty folder", async () => {
  const s = await startedJob({ config: WITH_APP });
  const a = s.ctx(), b = s.ctx();
  await main(["app", ID, "--json"], a);
  await main(["app", ID, "--json"], b);
  assert.notEqual(lastJson(a).dataDir, lastJson(b).dataDir);
  assert.equal(dirname(lastJson(a).dataDir), dirname(lastJson(b).dataDir));
});

test("app without app.start in main's project.json exits 3 with the hint", async () => {
  const s = await startedJob();
  const c = s.ctx();
  assert.equal(await main(["app", ID, "--json"], c), 3);
  assert.match(lastJson(c).error, /factory\/project\.json has no app\.start: add \{"app": \{"start": "<command>"\}\} \(use \{dataDir\} for the data folder\)/);
  assert.equal(runs(c).length, 0);
});

test("app from a lead terminal exits 3", async () => {
  const s = await startedJob({ config: WITH_APP });
  const c = s.ctx({ env: { HC_TERMINAL_ID: "t9l" } });
  assert.equal(await main(["app", ID, "--json"], c), 3);
  assert.match(lastJson(c).error, /factory app is for the manager/);
  assert.equal(runs(c).length, 0);
});

test("app with a missing job worktree exits 3", async () => {
  const s = await startedJob({ config: WITH_APP });
  const c = s.ctx();
  assert.equal(await main(["app", "009-none", "--json"], c), 2);
  const { rmSync } = await import("node:fs");
  rmSync(s.jobWt, { recursive: true, force: true });
  const d = s.ctx();
  assert.equal(await main(["app", ID, "--json"], d), 3);
  assert.match(lastJson(d).error, /worktree/);
  assert.equal(runs(d).length, 0);
});

test("app without a job is a usage error", async () => {
  const s = await startedJob({ config: WITH_APP });
  assert.equal(await main(["app", "--json"], s.ctx()), 2);
});
