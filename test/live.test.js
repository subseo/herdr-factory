import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCtx } from "../src/ctx.js";
import { main } from "../src/cli.js";
import { startedJob, lastJson } from "./helpers/job-setup.js";

const alive = (/** @type {number} */ pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("live runs the command and writes its result", async () => {
  const s = await startedJob();
  const c = s.ctx();
  assert.equal(await main(["live", "001-export", "--json", "--", "echo hi"], c), 0);
  const r = JSON.parse(readFileSync(join(s.jobDir, "live-1.json"), "utf8"));
  assert.equal(r.ok, true);
  assert.equal(r.n, 1);
  assert.equal(r.code, 0);
  assert.equal(r.command, "echo hi");
  assert.equal(r.head, JSON.parse(c.output.at(-1) ?? "{}").head);
  assert.match(readFileSync(join(s.jobDir, "live-1.log"), "utf8"), /^hi$/m);
  assert.equal(lastJson(c).ok, true);
});

test("live: a new file in a component's paths is no output, it can be source somebody wrote; one elsewhere is", async () => {
  const s = await startedJob();
  const c = s.ctx();
  assert.equal(await main(["live", "001-export", "--json", "--", "mkdir -p src && echo x > src/new-fixture.ts && echo x > report.txt"], c), 0);
  assert.deepEqual(lastJson(c).left, ["report.txt"]);
});

test("live kills what the command left running", async () => {
  const s = await startedJob();
  assert.equal(await main(["live", "001-export", "--", "sleep 300 & echo $! > pid.txt"], s.ctx()), 0);
  const pid = Number(readFileSync(join(s.jobWt, "pid.txt"), "utf8"));
  assert.ok(pid > 0);
  assert.equal(alive(pid), false);
});

test("a red live run exits 1", async () => {
  const s = await startedJob();
  assert.equal(await main(["live", "001-export", "--", "false"], s.ctx()), 1);
  assert.equal(JSON.parse(readFileSync(join(s.jobDir, "live-1.json"), "utf8")).ok, false);
});

test("live keeps --json after -- as part of the command", async () => {
  const s = await startedJob();
  const c = s.ctx();
  assert.equal(await main(["live", "001-export", "--", "echo", "--json"], c), 0);
  assert.equal(JSON.parse(readFileSync(join(s.jobDir, "live-1.json"), "utf8")).command, "echo --json");
  assert.match(c.output.at(-1) ?? "", /^live-1: green/);
});

test("sh with group resolves when the command cannot start", async () => {
  const r = await createCtx().sh("true", { cwd: "/nonexistent-xyz", group: true });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /ENOENT/);
});

test("--task runs in the task worktree with its own file names", async () => {
  const s = await startedJob();
  await main(["task", "start", "001-export", "t1-contract"], s.ctx());
  const c = s.ctx();
  assert.equal(await main(["live", "001-export", "--task", "t1-contract", "--", "pwd"], c), 0);
  const r = JSON.parse(readFileSync(join(s.jobDir, "live-t1-contract-1.json"), "utf8"));
  assert.equal(r.task, "t1-contract");
  assert.equal(r.ok, true);
  assert.equal(r.dir, s.taskWt("t1-contract"));
  assert.ok(readFileSync(join(s.jobDir, "live-t1-contract-1.log"), "utf8").includes(s.taskWt("t1-contract")));
  assert.equal(existsSync(join(s.jobDir, "live-1.json")), false);
});

test("--task on an S job runs in the job worktree", async () => {
  const s = await startedJob();
  mkdirSync(join(s.jobDir, "status"), { recursive: true });
  writeFileSync(join(s.jobDir, "status/lead.json"), JSON.stringify({ size: "S" }));
  assert.equal(await main(["live", "001-export", "--task", "t1-contract", "--", "true"], s.ctx()), 0);
  const r = JSON.parse(readFileSync(join(s.jobDir, "live-t1-contract-1.json"), "utf8"));
  assert.equal(r.dir, s.jobWt);
});

test("--task without a worktree exits 3", async () => {
  const s = await startedJob();
  const c = s.ctx();
  assert.equal(await main(["live", "001-export", "--task", "t2-api", "--", "true"], c), 3);
  assert.match([...c.errors, ...c.output].join("\n"), /t2-api: no worktree at .* – factory task start 001-export t2-api/);
});

test("live: several words are an argv (quotes kept), one word is shell text", async () => {
  const s = await startedJob();
  writeFileSync(join(s.jobWt, "my script.sh"), "echo ran-with-space\n");
  assert.equal(await main(["live", "001-export", "--", "sh", "my script.sh"], s.ctx()), 0);
  assert.match(readFileSync(join(s.jobDir, "live-1.log"), "utf8"), /^ran-with-space$/m);
  assert.equal(JSON.parse(readFileSync(join(s.jobDir, "live-1.json"), "utf8")).command, "sh 'my script.sh'");
  assert.equal(await main(["live", "001-export", "--", "echo a && echo b"], s.ctx()), 0);
  assert.match(readFileSync(join(s.jobDir, "live-2.log"), "utf8"), /^a\nb$/m);
});

for (const [fields, want] of /** @type {const} */ ([[{ stage: "merging" }, 1], [{ stage: "build", fill: true, night: "n" }, 3]])) test(`live registers rank ${want} for ${JSON.stringify(fields)}`, async () => {
  const s = await startedJob();
  const b = s.board();
  Object.assign(b.jobs[0], fields);
  b.night = { run: "n", cap: null, titles: [], decide: false, jobs: ["001-export"], started: "2026-12-10T10:00:00Z", until: null, ended: null, why: null,
    autoBefore: { on: false, left: null }, linesBefore: [], accepted: null, decisions: [], reported: false };
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
  const pool = join(s.home, ".cache/factory/slots/app");
  mkdirSync(join(pool, "0"), { recursive: true });
  writeFileSync(join(pool, "0/owner.json"), JSON.stringify({ pid: process.pid, job: "051-x", task: null, project: "/p", since: "" }));
  const c = s.ctx();
  const run = main(["live", "001-export", "--", "true"], c);
  while (!c.errors.some((e) => /waiting for the app slot/.test(e))) await new Promise((r) => setTimeout(r, 5));
  const [entry] = readdirSync(join(pool, ".wait")).filter((f) => /^[0-9a-f]/.test(f));
  const { rank } = JSON.parse(readFileSync(join(pool, ".wait", entry), "utf8"));
  rmSync(join(pool, "0"), { recursive: true });
  assert.equal(await run, 0);
  assert.equal(rank, want);
});

test("live holds the app slot for its project and names the holder's project while it waits", async () => {
  const s = await startedJob();
  const slot0 = join(s.home, ".cache/factory/slots/app/0");
  mkdirSync(slot0, { recursive: true });
  writeFileSync(join(slot0, "owner.json"), JSON.stringify({ pid: process.pid, job: "051-x", task: null, project: "/somewhere/demo-vault", since: new Date().toISOString() }));
  const c = s.ctx();
  const releaser = (async () => {
    while (!c.errors.some((e) => /waiting for the app slot/.test(e))) await new Promise((r) => setTimeout(r, 5));
    (await import("node:fs")).rmSync(slot0, { recursive: true });
  })();
  assert.equal(await main(["live", "001-export", "--", `cat '${join(slot0, "owner.json")}' > owner.txt`], c), 0);
  await releaser;
  assert.match(c.errors.join("\n"), /waiting for the app slot \(busy: demo-vault 051-x\)/);
  assert.equal(JSON.parse(readFileSync(join(s.jobWt, "owner.txt"), "utf8")).project, realpathSync(s.repo));
});

test("the app slot says which script of which run it is for, and the script knows its run; nothing sets CI", async (t) => {
  const s = await startedJob();
  const ci = process.env.CI;
  delete process.env.CI; // the suite itself may run under CI
  t.after(() => { if (ci !== undefined) process.env.CI = ci; });
  const command = `cp '${join(s.home, ".cache/factory/slots/app/0/owner.json")}' owner.json; echo "$FACTORY_RUN|\${CI-not set}" > run.txt`;
  assert.equal(await main(["live", "001-export", "--", command], s.ctx()), 0);
  assert.deepEqual(JSON.parse(readFileSync(join(s.jobWt, "owner.json"), "utf8")).work,
    { run: join(s.jobDir, "live-1"), step: { component: null, kind: "live", command }, minutes: null });
  assert.equal(readFileSync(join(s.jobWt, "run.txt"), "utf8"), `${join(s.jobDir, "live-1")}|not set\n`);
});

test("the app slot says which task the script is for", async () => {
  const s = await startedJob();
  await main(["task", "start", "001-export", "t1-contract"], s.ctx());
  const command = `cp '${join(s.home, ".cache/factory/slots/app/0/owner.json")}' owner.json`;
  assert.equal(await main(["live", "001-export", "--task", "t1-contract", "--", command], s.ctx()), 0);
  const { job, task } = JSON.parse(readFileSync(join(s.taskWt("t1-contract"), "owner.json"), "utf8"));
  assert.deepEqual([job, task], ["001-export", "t1-contract"]);
});

test("a live run that waits has its number and its log already: two of one job never share them", async (t) => {
  const s = await startedJob();
  const pool = join(s.home, ".cache/factory/slots/app"), slot0 = join(pool, "0");
  mkdirSync(slot0, { recursive: true });
  const free = () => { rmSync(slot0, { recursive: true, force: true }); };
  t.after(free);
  writeFileSync(join(slot0, "owner.json"), JSON.stringify({ pid: process.pid, job: "051-x", task: null, project: "/p", since: "" }));
  let ended = false;
  const runs = [1, 2].map(async (n) => {
    const c = s.ctx();
    const done = main(["live", "001-export", "--", `echo ${n}`], c).finally(() => { ended = true; });
    while (!c.errors.some((e) => /waiting for the app slot/.test(e))) {
      if (ended) throw new Error("a live run ended although the slot is taken");
      await new Promise((r) => setTimeout(r, 5));
    }
    return { done };
  });
  const waiting = await Promise.all(runs);
  const entries = readdirSync(join(pool, ".wait")).filter((f) => /^[0-9a-f]/.test(f)).map((f) => JSON.parse(readFileSync(join(pool, ".wait", f), "utf8")));
  const logs = readdirSync(s.jobDir).filter((f) => f.startsWith("live-")).sort();
  free();
  assert.deepEqual(await Promise.all(waiting.map((w) => w.done)), [0, 0]);
  assert.deepEqual(logs, ["live-1.log", "live-2.log"]);
  assert.deepEqual(entries.map((e) => [e.job, e.task, e.work.run, e.work.minutes]).sort(),
    [1, 2].map((n) => ["001-export", null, join(s.jobDir, `live-${n}`), null]));
  for (const { work } of entries) {
    assert.deepEqual([work.step.component, work.step.kind], [null, "live"]);
    assert.equal(JSON.parse(readFileSync(`${work.run}.json`, "utf8")).command, work.step.command);
  }
});
