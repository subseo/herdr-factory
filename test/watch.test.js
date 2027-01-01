import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { patchJob, sends, startedJob } from "./helpers/job-setup.js";
import { hcRunOutput } from "./helpers/fixtures.js";
import { git, writeFiles } from "./helpers/git-repo.js";
import { IGNORED, STAGING, patchBoard, shaOf, started } from "./helpers/staging-setup.js";

const min = 60_000;
const START = Date.parse("2026-12-10T12:00:00Z");

/** @typedef {{calls: {cmd: string, args: string[]}[], sleep: (ms: number) => Promise<void>, errors: string[], output: string[]}} C */
/** The watch terminals a command started. @param {{calls: {cmd: string, args: string[]}[]}} c */
const watches = (c) => c.calls.filter((x) => x.cmd === "hc" && x.args[0] === "run" && x.args.some((a) => /^watch-/.test(a))).map((x) => x.args);
const notes = (/** @type {{calls: {cmd: string, args: string[]}[]}} */ c) => c.calls.filter((x) => x.cmd === "notify-send").map((x) => x.args);

/**
 * Runs `factory watch` for `n` rounds of 5 min, then merges the job so that it ends.
 * @param {{n?: number, hc?: Record<string, any>, notify?: any, config?: object, files?: Record<string, string>, live?: object[], before?: (s: any) => void, each?: (round: number, s: any) => void,
 *   over?: Partial<import("../src/ctx.js").Ctx>}} opts `over`: replaces these of its ctx
 */
async function watch({ n = 5, hc = {}, notify, before, config, files, live = [{ address: "t5", name: "LEAD", state: "live", status: "done", turn: 1 }], each, over } = {}) {
  const s = await startedJob({ ...(config ? { config } : {}), ...(files ? { files } : {}) });
  const lead = s.board().jobs[0].lead;
  const terminals = JSON.parse(JSON.stringify(live).replaceAll("LEAD", lead).replaceAll("TESTS", lead.replace("lead", "tests")).replaceAll("DEV", lead.replace("lead", "dev")).replaceAll("REV", lead.replace("lead", "rev")));
  before?.(s);
  let t = START, round = 0, guard = 0;
  const c = s.ctx({ now: () => new Date(t), responses: { "notify-send": notify ?? {},
    hc: { ls: () => ({ code: 0, stdout: JSON.stringify({ terminals }), stderr: "" }), ...hc } } });
  c.sleep = async (/** @type {number} */ ms) => {
    // A loop that never ends would hang the suite: sleep returns at once here.
    if (++guard > 60) throw new Error(`the watch does not end: ${c.errors.at(-1)}`);
    t += ms;
    if (ms < min) return; // a retry's wait
    assert.equal(ms, 5 * min);
    round++;
    each?.(round, s);
    if (round >= n) {
      const b = s.board();
      b.jobs[0].stage = "merged";
      writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b));
    }
  };
  assert.equal(await main(["watch"], Object.assign(c, over)), 0, c.errors.join("\n"));
  return { s, c };
}

test("watch AC7 starting a lead starts one watch, without a parent, in the repo", async () => {
  const s = await startedJob();
  await main(["job", "new", "second"], s.ctx());
  const c = s.ctx();
  assert.equal(await main(["job", "start", "002-second"], c), 0, c.errors.join("\n"));
  const [args, ...more] = watches(c);
  assert.equal(more.length, 0);
  const name = args[args.indexOf("--name") + 1];
  assert.deepEqual(args, ["run", "--json", "--bg", "--no-parent", "--rm", "--name", name, "--cwd", s.repo, "--", "factory", "watch"]);

  await main(["job", "new", "third"], s.ctx());
  const again = s.ctx({ responses: { hc: { run: (/** @type {string[]} */ a) => ({ code: 0, stdout: hcRunOutput(a[a.indexOf("--name") + 1]), stderr: "" }),
    ls: { code: 0, stdout: JSON.stringify({ terminals: [{ address: "t8", name, state: "live", cwd: s.repo }] }), stderr: "" } } } });
  assert.equal(await main(["job", "start", "003-third"], again), 0, again.errors.join("\n"));
  assert.deepEqual(watches(again), []);
});

test("watch AC7 a watch that does not start only warns; the lead runs", async () => {
  const s = await startedJob();
  await main(["job", "new", "second"], s.ctx());
  const c = s.ctx({ responses: { hc: { ls: { code: 0, stdout: '{"terminals":[]}', stderr: "" },
    run: (/** @type {string[]} */ a) => { const name = a[a.indexOf("--name") + 1];
      return name.startsWith("watch-") ? { code: 1, stdout: "", stderr: "no pty" } : { code: 0, stdout: hcRunOutput(name), stderr: "" }; } } } });
  assert.equal(await main(["job", "start", "002-second"], c), 0);
  assert.match(c.output.join("\n"), /factory watch did not start.*no pty/);
  assert.equal(s.board().jobs[1].stage, "spec");
});

test("watch AC6 AC7 tells the manager once about a stalled job and ends without active jobs", async () => {
  const { s, c } = await watch();
  assert.deepEqual(sends(c), [["send", "t2y", `stalled: 001-export – the lead ended its turn, for 15 min. Run: hc read ${s.board().jobs[0].lead}, then hc send ${s.board().jobs[0].lead} 'go on from your files'`]]);
  assert.deepEqual(notes(c), []);
  assert.match(c.output.join("\n"), /no active job/);
  assert.ok(existsSync(s.jobDir));
});

test("watch AC5 a running check in the tests terminal is work", async () => {
  const { c } = await watch({ live: [{ address: "t5", name: "LEAD", state: "live", status: "done" }, { address: "t6", name: "TESTS", state: "live" }] });
  assert.deepEqual(sends(c), []);
});

test("watch AC8 hc ls fails or the board is broken for a round: nothing sent, the next round goes on", async () => {
  const { c } = await watch({ hc: { ls: { code: 1, stdout: "", stderr: "down" } } });
  assert.deepEqual([sends(c), notes(c)], [[], []]);
  let good = "";
  const r = await watch({ n: 7, each: (round, s) => {
    const file = join(s.repo, "factory/board.json");
    if (round === 1) { good = readFileSync(file, "utf8"); writeFileSync(file, "{ broken"); }
    if (round === 2) writeFileSync(file, good);
  } });
  assert.equal(sends(r.c).length, 1, r.c.errors.join("\n"));
});

test("watch AC9 the notification comes only when the manager did not start; without notify-send nothing breaks", async () => {
  const send = { code: 0, stdout: '{"started":false,"status":"done","turn":2}', stderr: "" };
  const { s, c } = await watch({ hc: { send } });
  assert.equal(notes(c).length, 1);
  assert.match(notes(c)[0].at(-1) ?? "", /^stalled: 001-export/);
  assert.ok(notes(c)[0].at(-2)?.includes("my repo"), s.repo);
  // Tried again every round, but the human hears of this stall once.
  assert.ok(sends(c).length > 3);
  const missing = await watch({ hc: { send }, notify: { "--app-name=factory": { code: 127, stdout: "", stderr: "ENOENT" } } });
  assert.equal(notes(missing.c).length, 1);
});

/** A live lead that is done, plus `more`. @param {...object} more */
const withLead = (...more) => [{ address: "t5", name: "LEAD", state: "live", status: "done", turn: 1 }, ...more];
/** @param {(b: any) => void} fn */
const onBoard = (fn) => (/** @type {any} */ s) => { const b = s.board(); fn(b); writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b)); };

test("watch AC5 a working reviewer and a developer's check are work", async () => {
  for (const t of [{ name: "REV-code", status: "working" }, { name: "TESTS-t1-contract" }]) {
    const { c } = await watch({ live: withLead({ address: "t6", state: "live", ...t }) });
    assert.deepEqual(sends(c), [], t.name);
  }
});

test("watch AC5 an open question to the human is no stall, an answered one is", async () => {
  const q = { id: "q1", job: "001-export", text: "Codex is not usable", options: [], links: [], asked: "2026-12-10T11:00:00Z", answer: null, delivered: null };
  assert.deepEqual(sends((await watch({ before: onBoard((b) => { b.questions = [q]; }) })).c), []);
  assert.equal(sends((await watch({ before: onBoard((b) => { b.questions = [{ ...q, answer: "ok" }]; }) })).c).length, 1);
});

test("watch AC5 the line names a dialog and an undelivered report", async () => {
  const dialog = await watch({ live: withLead({ address: "t6", name: "DEV-t1-contract", state: "live", status: "blocked" }) });
  assert.match(sends(dialog.c)[0][2], /dev-\S+-t1-contract shows a dialog/);
  const report = await watch({ before: (s) => writeFileSync(join(s.jobDir, "status/lead.json"),
    JSON.stringify({ stage: "review", pendingReport: { text: "x", to: "t2y", since: "", tries: 6, error: "" } })) });
  assert.match(sends(report.c)[0][2], /a report to you was not delivered/);
});

test("watch AC7 it does not take itself for another watch; the loser of two starts at once says nothing", async () => {
  const s = await startedJob();
  await main(["job", "new", "second"], s.ctx());
  let name = "", looks = 0;
  const c = s.ctx({ responses: { hc: {
    ls: () => ({ code: 0, stdout: JSON.stringify({ terminals: name && ++looks ? [{ address: "t8", name, state: "live", cwd: s.repo }] : [] }), stderr: "" }),
    run: (/** @type {string[]} */ a) => { const n = a[a.indexOf("--name") + 1];
      if (!n.startsWith("watch-")) return { code: 0, stdout: hcRunOutput(n), stderr: "" };
      name = n; return { code: 1, stdout: "", stderr: "name is taken" }; } } } });
  assert.equal(await main(["job", "start", "002-second"], c), 0);
  assert.doesNotMatch(c.output.join("\n"), /did not start/);
  assert.ok(looks);
  onBoard((b) => { for (const j of b.jobs) j.stage = "merged"; })(s);
  const self = s.ctx({ env: { HC_TERMINAL_ID: "t8" }, responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals: [{ address: "t8", name, state: "live", cwd: s.repo }] }), stderr: "" } } } });
  assert.equal(await main(["watch"], self), 0);
  assert.match(self.output.join("\n"), /no active job/);
});

test("watch manager claim starts it when a job is active, and not without one", async () => {
  const s = await startedJob();
  const c = s.ctx();
  assert.equal(await main(["manager", "claim"], c), 0, c.errors.join("\n"));
  assert.equal(watches(c).length, 1);
  onBoard((b) => { b.jobs[0].stage = "merged"; })(s);
  const none = s.ctx();
  assert.equal(await main(["manager", "claim"], none), 0);
  assert.deepEqual(watches(none), []);
  onBoard((b) => { b.auto = { on: true, left: null }; })(s);
  const auto = s.ctx();
  assert.equal(await main(["manager", "claim"], auto), 0);
  assert.equal(watches(auto).length, 1, "the autopilot is on: its next step needs the watch too");
});

test("watch a second watch of the repo ends at once", async () => {
  const s = await startedJob();
  const first = s.ctx();
  await main(["job", "new", "second"], s.ctx());
  await main(["job", "start", "002-second"], first);
  const args = watches(first)[0], name = args[args.indexOf("--name") + 1];
  const c = s.ctx({ responses: { hc: { ls: { code: 0, stdout: JSON.stringify({ terminals: [{ address: "t8", name, state: "live", cwd: s.repo }] }), stderr: "" } } } });
  assert.equal(await main(["watch"], c), 0);
  assert.match(c.output.join("\n"), /already runs \(t8\)/);
});

/** The lead works, so no line about a stalled job comes between. */
const WORKS = [{ address: "t5", name: "LEAD", state: "live", status: "working" }];
/** What the step of `runs` usually takes. @param {any} s @param {number} seconds */
const usually = (s, seconds) => writeFiles(s.repo, { "factory/jobs/000-old/check-1.json": JSON.stringify({ steps: [{ component: "ui", kind: "e2e", command: "pnpm e2e", code: 0, seconds }] }) });
/** A UI step of the watched repo runs in a slot, since `since` (epoch ms; 14 min before the first round); it usually takes 4 min.
 *  @param {any} s @param {{since?: number, job?: string}} [o] */
const runs = (s, { since = START - 14 * min, job = "001-export" } = {}) => {
  usually(s, 240);
  writeFiles(join(s.home, ".cache/factory/slots/check-mid/0"), { "owner.json": JSON.stringify({ pid: process.pid, project: realpathSync(s.repo), job, task: "t1-contract", since: new Date(since).toISOString(),
    work: { run: join(s.repo, "factory/jobs", job, "check-t1-contract-4"), step: { component: "ui", kind: "e2e", command: "pnpm e2e" }, minutes: 20 } }) });
};
const NOT_STARTED = { code: 0, stdout: '{"started":false,"status":"done","turn":2}', stderr: "" };

test("watch a slow step is told in one round and not in the next; the step's next run is told again", async () => {
  const { s, c } = await watch({ n: 6, live: WORKS, before: (s) => runs(s), each: (round, s) => { if (round === 3) runs(s, { since: START + 15 * min }); } });
  const lead = s.board().jobs[0].lead;
  const line = (/** @type {number} */ minutes) => ["send", "t2y", `slow: 001-export/t1-contract – ui e2e runs ${minutes} min, usually 4 min. `
    + `Run: hc send ${lead} 'check-t1-contract-4 is slow: read the end of its log, and end it if it hangs'`];
  assert.deepEqual([sends(c), notes(c)], [[line(14), line(10)], []]);
});

test("watch a slow step is told once, also when its usual time changes while it runs", async () => {
  const { c } = await watch({ live: WORKS, before: (s) => runs(s), each: (round, s) => { if (round < 3) usually(s, round === 1 ? 6000 : 240); } });
  assert.equal(sends(c).length, 1);
});

test("watch a slow step of a job that is not on the board is told without a lead", async () => {
  const { c } = await watch({ n: 2, live: WORKS, before: (s) => runs(s, { job: "999-gone" }) });
  assert.deepEqual(sends(c).map((a) => a[2]), ["slow: 999-gone/t1-contract – ui e2e runs 14 min, usually 4 min"]);
});

test("watch a slow step that was not delivered is told in the next round; the human gets one notification", async () => {
  let up = false;
  /** @type {string[]} */
  const got = [];
  const { c } = await watch({ live: WORKS, before: (s) => runs(s), each: (round) => { up = round >= 2; },
    hc: { send: (/** @type {string[]} */ a) => { if (!up) return NOT_STARTED; got.push(a[2]); return { code: 0, stdout: "{}", stderr: "" }; } } });
  assert.equal(got.length, 1, "delivered in the third round, and silent after it");
  assert.match(got[0], /^slow: 001-export\/t1-contract – ui e2e runs 24 min/);
  assert.equal(notes(c).length, 1);
  assert.match(notes(c)[0].at(-1) ?? "", /^slow: 001-export\/t1-contract – ui e2e runs 14 min/);
});

test("watch a stalled job and a slow step go out in one message, and the human hears of each once", async () => {
  const { c } = await watch({ n: 7, before: (s) => runs(s), hc: { send: NOT_STARTED } });
  assert.match(sends(c)[0][2], /^slow: [^\n]*$/);
  assert.match(sends(c).at(-1)?.[2] ?? "", /^stalled: 001-export [^\n]*\nslow: 001-export[^\n]*$/);
  assert.deepEqual(notes(c).map((a) => a.at(-1)?.split("\n").map((l) => l.split(":")[0])), [["slow"], ["stalled"]]);
});

test("watch a check that waits long is told in one round and not in the next", async () => {
  const queued = START - 34 * min;
  const { s, c } = await watch({ live: WORKS, before: (s) => writeFiles(join(s.home, ".cache/factory/slots/check/.wait"), { "a1.json": JSON.stringify({
    pid: process.pid, project: realpathSync(s.repo), since: queued, queued, waited: 0, rank: 2, size: 2, job: "001-export", task: "t1-contract",
    work: { run: join(s.repo, "factory/jobs/001-export/check-t1-contract-4"), step: { component: "ui", kind: "test", command: "pnpm test" }, minutes: 30 } }) }) });
  assert.deepEqual(sends(c), [["send", "t2y", "waits: 001-export/t1-contract – its check waits 34 min for a long slot. Run: factory checks"]]);
  assert.ok(existsSync(join(s.home, ".cache/factory/slots/check/.wait/a1.json")), "it still waits: no later round told it again");
});

test("watch a slow step of a job without a lead on the board names none", async () => {
  const { c } = await watch({ n: 2, live: WORKS, before: (s) => { runs(s); onBoard((b) => { b.jobs[0].lead = null; })(s); } });
  assert.deepEqual(sends(c).map((a) => a[2]), ["slow: 001-export/t1-contract – ui e2e runs 14 min, usually 4 min"]);
});

test("watch what an ended check of this repo left running is told once, and does not keep the watch alive", async () => {
  /** @type {{pid: number, run: string, command: string}[]} */
  let processes = [], all = processes;
  const { c } = await watch({ live: WORKS, over: { factoryProcesses: async () => processes }, before: (s) => {
    // Started with the path of a link to the repo: it is the same repo.
    symlinkSync(s.repo, join(s.home, "link"));
    const run = "factory/jobs/001-export/check-3", at = (START - 14 * min) / 1000;
    for (const dir of [s.repo, join(s.home, "other")]) {
      writeFiles(dir, { [`${run}.log`]: "", [`${run}.json`]: "{}" });
      utimesSync(join(dir, `${run}.log`), at, at);
    }
    all = processes = [{ pid: 123, run: join(s.home, "link", run), command: "node vite.js" }, { pid: 124, run: join(s.home, "other", run), command: "node other.js" }];
  }, each: (round) => { processes = round === 2 ? [] : all; } });
  const line = (/** @type {number} */ minutes) => `left over: 001-export – check-3 ended ${minutes} min ago, still running: pid 123 (node vite.js). Tell the human: kill 123 ends it, if nothing else uses it (a build daemon may serve other checks)`;
  // Gone in the third round: that case was over, so the watch forgot it.
  assert.deepEqual(sends(c).map((a) => a[2]), [line(14), line(29)]);
  assert.match(c.output.join("\n"), /no active job/);
});

test("watch what cannot be read about the checks is printed, and the stalled job is still told", async () => {
  const proc = await watch({ over: { factoryProcesses: async () => { throw new Error("EACCES: /proc"); } } });
  assert.ok(proc.c.errors.includes("factory watch: EACCES: /proc"), proc.c.errors.join("\n"));
  // Files where the slot folders should be.
  const slots = await watch({ before: (s) => writeFiles(join(s.home, ".cache/factory/slots"), { check: "", "check-mid": "" }) });
  for (const { c } of [proc, slots]) {
    assert.equal(sends(c).length, 1);
    assert.match(sends(c)[0][2], /^stalled: 001-export [^\n]*$/);
  }
});

const MANAGER = { address: "t2y", name: "manager", state: "live", status: "idle", turn: 3 };
/** Autopilot on, the one job merged, and this backlog. @param {string} backlog @param {(b: any) => void} [more] */
const autopilot = (backlog, more) => (/** @type {any} */ s) => {
  onBoard((b) => { b.auto = { on: true, left: null }; b.jobs[0].stage = "merged"; more?.(b); })(s);
  writeFileSync(join(s.repo, "factory/backlog.md"), backlog);
};
/** Switches the autopilot off and ends every job after `n` rounds, so that the watch ends. @param {number} n @param {(round: number, s: any) => void} [more] */
const offAfter = (n, more) => ({ n: 99, each: (/** @type {number} */ round, /** @type {any} */ s) => {
  more?.(round, s);
  if (round === n) onBoard((b) => { b.auto = { on: false, left: null }; for (const j of b.jobs) j.stage = "merged"; })(s);
} });
const TRIAGE = "# Backlog\n\n- [ ] Dark mode\n\n## Triage\n- [?] retry the flaky test\n- [?] old logins\n";

test("watch autopilot: follow-ups nobody sorts are reported, also without an active job, once per hour", async () => {
  const { c } = await watch({ live: [MANAGER], before: autopilot(TRIAGE), ...offAfter(14) });
  assert.deepEqual(sends(c), [["send", "t2y",
    "stalled: autopilot – 2 follow-ups wait for triage, for 15 min. Run: factory triage, sort them, then factory next --auto"]]);
  assert.match(c.output.join("\n"), /no active job/);
  const longer = await watch({ live: [MANAGER], before: autopilot(TRIAGE), ...offAfter(16) });
  assert.equal(sends(longer.c).length, 2);
});

test("watch autopilot: a line that may start and a queued job are the manager's step", async () => {
  const line = await watch({ live: [MANAGER], before: autopilot("# Backlog\n\n- [ ] Dark mode\n"), ...offAfter(5) });
  assert.match(sends(line.c)[0]?.[2] ?? "", /^stalled: autopilot – Dark mode can start, for 15 min\. Run: factory next --auto$/);
  const queued = await watch({ live: [MANAGER], before: autopilot("# Backlog\n", (b) => {
    b.jobs.push({ ...b.jobs[0], id: "002-second", stage: "queued" }); b.queue = ["002-second"]; }), ...offAfter(5) });
  assert.match(sends(queued.c)[0]?.[2] ?? "", /^stalled: autopilot – 002-second is queued and a slot is free, for 15 min\. Run: factory job start 002-second$/);
});

test("watch autopilot: a queued job starts also while a capability check is open or no component exists", async () => {
  const queue = (/** @type {any} */ b) => { b.jobs.push({ ...b.jobs[0], id: "002-second", stage: "queued" }); b.queue = ["002-second"]; };
  const check = "# Backlog\n\n- [~] Dark mode (cap: cap-dark)\n";
  const cap = await watch({ live: [MANAGER], before: autopilot(check, queue), ...offAfter(5) });
  assert.match(sends(cap.c)[0]?.[2] ?? "", /Run: factory job start 002-second$/);
  const skeleton = await watch({ live: [MANAGER], ...offAfter(5), before: (s) => {
    autopilot("# Backlog\n", queue)(s);
    writeFileSync(join(s.repo, "factory/project.json"), JSON.stringify({ version: 1, components: {} }));
  } });
  assert.match(sends(skeleton.c)[0]?.[2] ?? "", /Run: factory job start 002-second$/);
  // After the sorting the queued job is next: next --auto would refuse.
  const both = await watch({ live: [MANAGER], before: autopilot(TRIAGE, queue), ...offAfter(5) });
  assert.match(sends(both.c)[0]?.[2] ?? "", /Run: factory triage, sort them, then factory job start 002-second$/);
});

test("watch autopilot: silent when it is off, when the human or a slot is next, and when nothing is open", async () => {
  const one = "# Backlog\n\n- [ ] Dark mode\n";
  /** @type {[string, (s: any) => void][]} */
  const quiet = [
    ["empty", autopilot("# Backlog\n")],
    ["capability check", autopilot("# Backlog\n\n- [~] Dark mode (cap: cap-dark)\n")],
    ["capability check and triage", autopilot(TRIAGE.replace("[ ] Dark mode", "[~] Dark mode (cap: cap-dark)"))],
    ["the manager's question", autopilot(one, (b) => { b.questions = [{ id: "q1", job: null, text: "?", options: [], links: [], asked: "", answer: null, delivered: null }]; })],
    ["no slot", autopilot(one, (b) => { for (const n of [2, 3, 4, 5, 6]) b.jobs.push({ ...b.jobs[0], id: `00${n}-x`, lead: `lead-x${n}`, stage: "needs-human" }); })],
  ];
  for (const [name, before] of quiet) {
    const { c } = await watch({ live: [MANAGER], before, ...offAfter(6) });
    assert.deepEqual(sends(c), [], name);
  }
  const off = await watch({ live: [MANAGER], before: autopilot(one, (b) => { b.auto.on = false; }) });
  assert.deepEqual(sends(off.c), []);
});

test("watch autopilot: a working manager is not stalled; its short turns start the 15 minutes again", async () => {
  const works = await watch({ live: [{ ...MANAGER, status: "working" }], before: autopilot(TRIAGE), ...offAfter(8) });
  assert.deepEqual(sends(works.c), []);
  let turn = 3;
  const turns = await watch({ before: autopilot(TRIAGE), ...offAfter(8, () => { turn++; }),
    hc: { ls: () => ({ code: 0, stdout: JSON.stringify({ terminals: [{ ...MANAGER, turn }] }), stderr: "" }) } });
  assert.deepEqual(sends(turns.c), []);
});

test("watch autopilot: the manager's answer turn does not bring the next message before an hour", async () => {
  let turn = 3;
  const { c } = await watch({ before: autopilot(TRIAGE), ...offAfter(12, (round) => { if (round === 4) turn++; }),
    hc: { ls: () => ({ code: 0, stdout: JSON.stringify({ terminals: [{ ...MANAGER, turn }] }), stderr: "" }) } });
  assert.equal(sends(c).length, 1);
});

/** A manager whose every message causes a turn. `got`: [minute, what the lines are about] of each message. */
function answering() {
  /** @type {[number, string[]][]} */
  const got = [];
  const m = { got, turn: 3, minute: 0, live: /** @type {object[]} */ ([]), hc: {
    ls: () => ({ code: 0, stdout: JSON.stringify({ terminals: [{ ...MANAGER, turn: m.turn }, ...m.live] }), stderr: "" }),
    send: (/** @type {string[]} */ a) => { m.turn++; got.push([m.minute, a[2].split("\n").map((l) => l.split(" – ")[0])]); return { code: 0, stdout: "{}", stderr: "" }; } } };
  return m;
}
const CASE = "slow: 001-export/t1-contract", AUTOPILOT = "stalled: autopilot";

test("watch autopilot: slow steps, one more every 10 minutes, do not put its line off; a turn of the manager's own does", async () => {
  /** @param {number} [ownAt] the round after which the manager makes a turn of its own */
  const run = async (ownAt) => {
    const m = answering();
    await watch({ hc: m.hc, before: (s) => { autopilot(TRIAGE)(s); runs(s); }, ...offAfter(7, (round, s) => {
      m.minute = round * 5;
      if (round % 2 === 0) runs(s, { since: START + (m.minute - 14) * min });
      if (round === ownAt) m.turn++;
    }) });
    return m.got;
  };
  assert.deepEqual(await run(), [[0, [CASE]], [10, [CASE]], [15, [AUTOPILOT]], [20, [CASE]], [30, [CASE]]]);
  assert.deepEqual(await run(2), [[0, [CASE]], [10, [CASE]], [20, [CASE]], [25, [AUTOPILOT]], [30, [CASE]]]);
});

test("watch autopilot: a message that also has a stalled job starts its 15 minutes again, as without checks", async () => {
  const m = answering();
  await watch({ hc: m.hc, before: (s) => { m.live = [{ address: "t5", name: s.board().jobs[0].lead, state: "live", status: "done", turn: 1 }]; }, ...offAfter(9, (round, s) => {
    m.minute = round * 5;
    // The autopilot's step comes a round after the job stopped, so that the job is told first, together with a slow step.
    if (round === 1) autopilot(TRIAGE, (b) => { b.jobs[0].stage = "plan"; })(s);
    if (round === 3) runs(s, { since: START + min });
  }) });
  assert.deepEqual(m.got, [[15, ["stalled: 001-export", CASE]], [35, [AUTOPILOT]]]);
});

test("watch autopilot: the human hears of it when the manager does not start", async () => {
  const { c } = await watch({ live: [MANAGER], before: autopilot(TRIAGE), ...offAfter(6),
    hc: { send: { code: 0, stdout: '{"started":false,"status":"done","turn":3}', stderr: "" } } });
  assert.equal(notes(c).length, 1);
  assert.match(notes(c)[0].at(-1) ?? "", /^stalled: autopilot/);
});

test("watch autopilot: factory auto on starts the watch, off does not", async () => {
  const s = await startedJob();
  const on = s.ctx();
  assert.equal(await main(["auto", "on"], on), 0, on.errors.join("\n"));
  assert.equal(watches(on).length, 1);
  const off = s.ctx();
  assert.equal(await main(["auto", "off"], off), 0);
  assert.deepEqual(watches(off), []);
});

/** A night run on the watched job. @param {object} night @param {(b: any) => void} [more] */
const inNight = (night, more) => autopilot("# Backlog\n\n- [ ] Dark mode (cap: cap-a)\n", (b) => {
  b.night = { run: "2026-12-10", cap: "cap-a", titles: [], decide: false, jobs: [b.jobs[0].id], started: "", until: null, ended: null, why: null,
    autoBefore: { on: false, left: null }, linesBefore: [], accepted: null, decisions: [], reported: false, ...night };
  more?.(b);
});

/** offAfter, with the run's report made too. @param {number} n */
const nightOff = (n) => offAfter(n, (round, s) => { if (round === n) onBoard((b) => { b.night.ended ??= "x"; b.night.reported = true; })(s); });

test("watch night: an unanswered check is told, a parked job is not", async () => {
  const hold = (/** @type {object} */ o = {}) => (/** @type {any} */ b) => Object.assign(b.jobs[0], { stage: "needs-human", waitingFor: "spec check", ...o });
  const live = [{ ...MANAGER, status: "working" }];
  const open = await watch({ live, before: inNight({}, hold()), ...nightOff(5) });
  assert.match(sends(open.c)[0]?.[2] ?? "", /it waits in the spec check and nobody decided/);
  const parked = await watch({ live, before: inNight({}, hold({ parked: { why: "?", at: "", stage: "needs-human", waitingFor: "spec check" } })), ...nightOff(5) });
  assert.deepEqual(sends(parked.c), []);
});

test("watch night: the end of the run and its missing report are the manager's step, also with the autopilot off", async () => {
  const over = await watch({ live: [MANAGER], before: inNight({ until: "2026-12-10T12:00:00Z" }), ...nightOff(5) });
  assert.match(sends(over.c)[0]?.[2] ?? "", /the night run is over \(its time is over\).*Run: factory next --auto, then factory night report/);
  const ended = await watch({ live: [MANAGER], before: inNight({ ended: "2026-12-10T11:00:00Z" }, (b) => { b.auto = { on: false, left: null }; }), ...nightOff(5) });
  assert.match(sends(ended.c)[0]?.[2] ?? "", /nobody made its report.*Run: factory night report/);
});

/**
 * `factory update` in a repo with a watch terminal. After its kill the terminal is still listed `lingers` times.
 * @param {{cwd?: string|null, live?: boolean, lingers?: number, ls?: any, kill?: number, args?: string[]}} [o]
 */
async function updating({ cwd, live = true, lingers = 0, ls, kill = 0, args = [] } = {}) {
  const s = await startedJob();
  await main(["job", "new", "second"], s.ctx());
  const first = s.ctx();
  await main(["job", "start", "002-second"], first);
  const [run] = watches(first);
  const name = run[run.indexOf("--name") + 1];
  let killed = false, left = lingers;
  const c = s.ctx({ responses: { hc: {
    ls: ls ?? (() => {
      const listed = live && (!killed || left-- > 0);
      return { code: 0, stdout: JSON.stringify({ terminals: listed ? [{ address: "t8", name, state: "live", cwd: cwd === undefined ? s.repo : cwd }] : [] }), stderr: "" };
    }),
    kill: () => { killed = kill === 0; return { code: kill, stdout: "", stderr: kill ? "no" : "" }; },
    run: (/** @type {string[]} */ a) => ({ code: 0, stdout: hcRunOutput(a[a.indexOf("--name") + 1]), stderr: "" }) } } });
  assert.equal(await main(["update", ...args, "--json"], c), 0, c.errors.join("\n"));
  const hc = c.calls.filter((x) => x.cmd === "hc").map((x) => x.args);
  return { c, hc, kills: hc.filter((a) => a[0] === "kill"), started: watches(c), data: JSON.parse(c.output.at(-1) ?? "{}") };
}

test("factory update ends a live watch and starts a new one", async () => {
  const r = await updating({ lingers: 1 });
  assert.deepEqual(r.kills, [["kill", "t8"]]);
  assert.equal(r.started.length, 1);
  assert.deepEqual(r.started[0].slice(-2), ["factory", "watch"]);
  assert.deepEqual(r.c.slept, [500], "it waited until the old one was gone");
  assert.deepEqual(r.data.watch, { restarted: true, warning: null });
});

test("factory update without a live watch starts none, and leaves another folder's watch alone", async () => {
  for (const o of [{ live: false }, { cwd: "/elsewhere" }]) {
    const r = await updating(o);
    assert.deepEqual([r.kills, r.started, r.data.watch], [[], [], { restarted: false, warning: null }]);
  }
});

test("factory update does not end a watch whose folder hc does not say", async () => {
  const r = await updating({ cwd: null });
  assert.deepEqual([r.kills, r.started, r.data.watch.restarted], [[], [], false]);
  assert.match(r.data.watch.warning, /factory watch/);
});

test("factory update --dry-run does not touch the watch", async () => {
  const r = await updating({ args: ["--dry-run"] });
  assert.deepEqual([r.hc, r.data.watch], [[], null]);
});

test("factory update succeeds with a warning when the watch cannot be restarted", async () => {
  for (const o of [{ ls: { code: 1, stdout: "", stderr: "no server" } }, { kill: 1 }, { lingers: 99 }]) {
    const r = await updating(o);
    assert.deepEqual([r.started, r.data.watch.restarted], [[], false]);
    assert.match(r.data.watch.warning, /factory watch/);
    if ("lingers" in o) assert.deepEqual(r.c.slept, Array(10).fill(500));
  }
});

test("AC11 watch: a job that waits for a split one gets a line", async () => {
  const { c } = await watch({ before: (s) => { patchJob(s, (j) => { j.stage = "waiting"; j.waitingFor = "009-gone"; }); } });
  assert.deepEqual(sends(c).map((x) => x[2]), ["stalled: 001-export – it waits, but 009-gone is not on the board, for 15 min. Run: factory go 001-export"]);
});

/** A watch in a project with staging, whose job 001 is merged at the start, for an hour. @param {(s: any, round: number) => void} at each round, 0: before the first */
async function quiet(at) {
  const LEFT = [{ component: "core", kind: "test", command: "true" }];
  /** @type {{at: number, why: string}[]} */
  const asked = [];
  const look = (/** @type {number} */ round, /** @type {any} */ s) => {
    const { wanted } = s.board().staging;
    if (wanted && !asked.length) asked.push({ at: round, why: wanted.why });
  };
  const { c } = await watch({ n: 99, config: STAGING, files: IGNORED, live: [],
    before: (s) => { patchBoard(s, (b) => { b.jobs[0].stage = "merged"; b.staging = { merges: [{ job: "001-export", sha: shaOf(s), level: "smoke", left: LEFT }] }; }); at(s, 0); },
    each: (round, s) => { look(round, s); at(s, round); if (round >= 12 || asked.length) patchBoard(s, (b) => { b.staging = { merges: [] }; b.queue = []; for (const j of b.jobs) j.stage = "merged"; }); } });
  return { asked, started: started(c).filter((x) => x.startsWith("staging")) };
}

test("quiet AC12 what merges left out is checked once nothing has been at work for 30 minutes, not before", async () => {
  const r = await quiet(() => {});
  assert.deepEqual(r.asked, [{ at: 7, why: "nothing has been at work for 30 minutes, and merges left steps to it" }]);
  assert.equal(r.started.length, 1);
  const busy = (/** @type {(b: any, round: number) => void} */ fn) => quiet((s, round) => patchBoard(s, (b) => fn(b, round)));
  const again = await busy((b, round) => { b.jobs[0].stage = round === 4 ? "build" : "merged"; });
  assert.deepEqual(again.asked.map((a) => a.at), [12], "the half hour begins anew after a job was at work");
  for (const [what, fn] of /** @type {[string, (b: any) => void][]} */ ([["a job at work", (b) => { b.jobs[0].stage = "review"; }], ["a queued one", (b) => { b.queue = ["002-x"]; }],
    ["red", (b) => { b.staging.red = { sha: "a".repeat(40), at: "", check: "check-1", steps: [] }; b.jobs[0].stage = "needs-human"; }]])) assert.deepEqual((await busy(fn)).asked, [], what);
  assert.equal((await busy((b) => { b.jobs[0].stage = "needs-human"; })).asked.length, 1, "a job that waits for the human is not at work");
});

test("quiet AC12 a merge the human took out of staging, or one with the code that is green, keeps no watch", async () => {
  for (const gone of [true, false]) {
    let last = 0, merges = [{}];
    await watch({ n: 40, config: STAGING, files: IGNORED, live: [],
      before: (s) => { patchBoard(s, (b) => { b.jobs[0].stage = "merged"; b.auto = { on: false, left: null };
        b.staging = { green: { sha: shaOf(s), at: "", check: "check-1" }, merges: [{ job: "001-export", sha: gone ? "a".repeat(40) : git(s.repo, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "notes"), level: "smoke", left: [{ component: "core", kind: "test", command: "true" }] }] }; });
        if (!gone) git(s.repo, "reset", "-q", "--hard", JSON.parse(readFileSync(join(s.repo, "factory/board.json"), "utf8")).staging.merges[0].sha); },
      each: (round, s) => { last = round; merges = s.board().staging.merges; } });
    assert.ok(last > 5 && last < 12, `round ${last}`);
    assert.deepEqual(merges, []);
  }
});

test("quiet AC12 with nothing left out the watch ends, and asks for nothing", async () => {
  const r = await quiet((s, round) => { if (!round) patchBoard(s, (b) => { b.staging.merges[0].left = []; }); });
  assert.deepEqual([r.asked, r.started], [[], []]);
});
