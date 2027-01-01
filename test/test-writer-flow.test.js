// The test-writer's task from start to merge: its own worktree without the developers' code, its files
// closed to everyone else (factory task start | task merge | check | live).
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { ROLES } from "../src/presets.js";
import { programOf } from "./helpers/fixtures.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { lastJson, setPicks, startedJob, useMixed } from "./helpers/job-setup.js";

const AGENTS = Object.fromEntries([...ROLES, "test-writer"].map((r) => [`.claude/agents/factory-${r}.md`,
  `---\nname: factory-${r}\ndescription: the ${r}\nmodel: opus\ntools: Read\n---\nYou are the ${r}.\n`]));
const CONFIG = { version: 1, components: { core: { paths: ["src/**", "tests/**"], test: "pwd >> ran.txt" }, ui: { paths: ["ui/**"], test: "true" } } };
const CONTRACT = "- t1-contract | core | after: - | src/types.ts\n";
const API = "- t2-api | core | after: - | src/api/*\n";
const ACCEPT = "- t3-accept | core | after: - | tests/accept.test.js, tests/ac/* | by: test-writer\n";
const SPEC = "- **AC1** [unit] x\n- **AC2** [review] y\n";
const T3 = "tests/accept.test.js";
/** @param {any} s @param {...string} args */
async function run(s, ...args) {
  const c = s.ctx();
  const at = args.includes("--") ? args.indexOf("--") : args.length;
  const code = await main([...args.slice(0, at), "--json", ...args.slice(at)], c);
  return { code, c, data: lastJson(c), text: [...c.output, ...c.errors].join("\n") };
}
/** @param {any} s @param {...string} args */
async function ok(s, ...args) {
  const r = await run(s, ...args);
  assert.equal(r.code, 0, `${args.join(" ")}: ${r.text}`);
  return r;
}
/** @param {any} s @param {RegExp} message @param {...string} args */
async function no(s, message, ...args) {
  const r = await run(s, ...args);
  assert.equal(r.code, 3, `${args.join(" ")}: ${r.text}`);
  assert.match(r.text, message);
  return r;
}
/** @param {{plan?: string, spec?: string, size?: string, config?: object, files?: Record<string, string>}} [opts] */
async function job({ plan = API + ACCEPT, spec = SPEC, size = "M", config = CONFIG, files = {} } = {}) {
  const s = await startedJob({ config, plan, files: { ...AGENTS, ...files } });
  useMixed(s);
  writeFiles(s.jobDir, { "spec.md": spec, "status/lead.json": JSON.stringify({ size }) });
  await ok(s, "go", "001-export", "--self");
  return s;
}
const start = (/** @type {any} */ s, /** @type {string} */ t) => ok(s, "task", "start", "001-export", t);
const merge = (/** @type {any} */ s, /** @type {string} */ t) => ok(s, "task", "merge", "001-export", t);
/** @param {any} s @param {(job: any) => void} fn */
function patchJob(s, fn) {
  const b = s.board();
  fn(b.jobs[0]);
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b, null, 2));
}
const theJob = (/** @type {any} */ s) => s.board().jobs[0];
const sha = (/** @type {string} */ dir, ref = "HEAD") => git(dir, "rev-parse", ref).trim();

test("size M: the test-writer starts on Codex in its own worktree from the job branch; the board has the base", async () => {
  const s = await job();
  const base = sha(s.jobWt);
  const { c, data } = await start(s, "t3-accept");
  const args = c.calls.find((/** @type {any} */ x) => x.cmd === "hc" && x.args[0] === "run")?.args ?? [];
  const argv = programOf(args);
  assert.deepEqual(argv.slice(0, 6), ["codex", "--no-daemon", "--model", "gpt-6.3-astra", "-c", 'model_reasoning_effort="medium"']);
  assert.ok(argv.some((/** @type {string} */ x) => x.startsWith("developer_instructions=") && x.includes("You are the test-writer.")));
  assert.equal(args[args.indexOf("--name") + 1], "dev-mr001-t3-accept");
  assert.equal(data.worktree, s.taskWt("t3-accept"));
  assert.match(argv.at(-1) ?? "", /^Job 001-export, task t3-accept, component core\./);
  assert.match(argv.at(-1) ?? "", /write the tests/);
  assert.equal(theJob(s).testTasks["t3-accept"].base, base);
  // A developer still runs on Claude, and hears whose files the tests are.
  const dev = (await start(s, "t2-api")).c.calls.find((/** @type {any} */ x) => x.cmd === "hc" && x.args[0] === "run")?.args ?? [];
  assert.equal(programOf(dev)[0], "claude");
  assert.match(dev.at(-1), /Test-writer: t3-accept writes the acceptance tests \(tests\/accept\.test\.js, tests\/ac\/\*\)/);
});

test("size S: the test task has its own worktree from where the job left main, without the developer's commits", async () => {
  const s = await job({ size: "S" });
  const left = sha(s.jobWt);
  assert.equal((await start(s, "t2-api")).data.worktree, s.jobWt);
  commit(s.jobWt, { "src/api/a.js": "1\n" });
  // main goes on: the base stays the commit the job started from.
  commit(s.repo, { "src/other.js": "main\n" });
  assert.equal((await start(s, "t3-accept")).data.worktree, s.taskWt("t3-accept"));
  assert.ok(!existsSync(join(s.taskWt("t3-accept"), "src/api/a.js")));
  assert.deepEqual([sha(s.taskWt("t3-accept")), theJob(s).testTasks["t3-accept"].base], [left, left]);
  // Its checks and live scripts run there, the developer's in the job worktree.
  await ok(s, "check", "001-export", "--task", "t3-accept", "--full");
  assert.match(readFileSync(join(s.taskWt("t3-accept"), "ran.txt"), "utf8"), /t3-accept\n$/);
  assert.equal((await ok(s, "live", "001-export", "--task", "t3-accept", "--", "true")).data.dir, s.taskWt("t3-accept"));
  assert.equal((await ok(s, "live", "001-export", "--task", "t2-api", "--", "true")).data.dir, s.jobWt);
});

test("size S on the branch of a job in review: the test-writer starts from the merge of that job's commit, without the developer's", async () => {
  const s = await job({ size: "S" });
  // main is newer than the other job's branch: the test-writer gets both.
  git(s.jobWt, "checkout", "-q", "-b", "other");
  commit(s.jobWt, { "src/base.js": "1\n" });
  const other = sha(s.jobWt);
  git(s.jobWt, "checkout", "-q", "factory/001-export");
  commit(s.repo, { "src/newer.js": "1\n" });
  git(s.jobWt, "merge", "-q", "main");
  git(s.jobWt, "merge", "-q", "--no-ff", "-m", "Merge 002-import (in review)", other);
  const base = sha(s.jobWt);
  patchJob(s, (j) => { j.basedOn = { job: "002-import", sha: other }; });
  await start(s, "t2-api");
  commit(s.jobWt, { "src/api/a.js": "1\n" });
  await start(s, "t3-accept");
  assert.deepEqual([sha(s.taskWt("t3-accept")), theJob(s).testTasks["t3-accept"].base], [base, base]);
});

test("size S: one developer task beside test tasks; two stay refused", async () => {
  const s = await job({ size: "S" });
  writeFiles(s.jobDir, { "plan.md": API + CONTRACT + ACCEPT });
  assert.equal((await run(s, "task", "start", "001-export", "t2-api")).code, 2);
});

test("a developer's task is merged only after every test task started, but the one it waits for is", async () => {
  const s = await job({ plan: CONTRACT + API + "- t3-accept | core | after: t1 | tests/accept.test.js | by: test-writer\n" });
  await start(s, "t1-contract");
  await start(s, "t2-api");
  commit(s.taskWt("t1-contract"), { "src/types.ts": "b\n" });
  commit(s.taskWt("t2-api"), { "src/api/a.js": "1\n" });
  await no(s, /factory task start 001-export t3-accept/, "task", "merge", "001-export", "t2-api");
  await merge(s, "t1-contract");
  // Dropping the line from plan.md does not help: the board has the task.
  const plan = readFileSync(join(s.jobDir, "plan.md"), "utf8");
  writeFiles(s.jobDir, { "plan.md": CONTRACT + API });
  await no(s, /t3-accept/, "task", "merge", "001-export", "t2-api");
  writeFiles(s.jobDir, { "plan.md": plan });
  await start(s, "t3-accept");
  assert.equal(readFileSync(join(s.taskWt("t3-accept"), "src/types.ts"), "utf8"), "b\n");
  await merge(s, "t2-api");
});

/** Both tasks started; the developer's commit `dev`, the test-writer's `tests`. @param {any} s @param {Record<string, string>} [dev] @param {Record<string, string>} [tests] */
async function built(s, dev = { "src/api/a.js": "1\n" }, tests = { [T3]: "AC1 v1\n" }) {
  await start(s, "t2-api");
  await start(s, "t3-accept");
  const small = JSON.parse(readFileSync(join(s.jobDir, "status/lead.json"), "utf8")).size === "S";
  const devWt = small ? s.jobWt : s.taskWt("t2-api");
  commit(devWt, dev);
  if (Object.keys(tests).length) commit(s.taskWt("t3-accept"), tests);
  return devWt;
}

for (const size of ["S", "M"]) {
  test(`size ${size}: the test merge comes last and puts its files' blobs on the board; a correction updates them`, async () => {
    const s = await job({ size });
    const devWt = await built(s);
    await no(s, /t2-api.*not merged/s, "task", "merge", "001-export", "t3-accept");
    await merge(s, "t2-api");
    writeFileSync(join(s.jobWt, "src/types.ts"), "dirty\n");
    await no(s, /uncommitted changes: src\/types\.ts/, "task", "merge", "001-export", "t3-accept");
    git(s.jobWt, "checkout", "-q", "src/types.ts");
    await merge(s, "t3-accept");
    assert.deepEqual(theJob(s).testFiles, { [T3]: sha(s.jobWt, `HEAD:${T3}`) });
    assert.equal(theJob(s).testTasks["t3-accept"].merged, sha(s.jobWt));

    // The developer fixes its code after the tests are in: they are no change of its own.
    if (size === "M") git(devWt, "merge", "-q", "factory/001-export");
    commit(devWt, { "src/api/a.js": "2\n" });
    await merge(s, "t2-api");
    // The test-writer corrects a test and deletes another file it adds first.
    commit(s.taskWt("t3-accept"), { [T3]: "AC1 v2\n", "tests/ac/b.js": "x\n" });
    await merge(s, "t3-accept");
    git(s.taskWt("t3-accept"), "rm", "-q", "tests/ac/b.js");
    git(s.taskWt("t3-accept"), "commit", "-q", "-m", "drop");
    await merge(s, "t3-accept");
    assert.deepEqual(theJob(s).testFiles, { [T3]: sha(s.jobWt, `HEAD:${T3}`), "tests/ac/b.js": null });
    assert.equal(readFileSync(join(s.jobWt, T3), "utf8"), "AC1 v2\n");

    // The developer's change to it is refused, also when its own line lists the file.
    if (size === "M") git(devWt, "merge", "-q", "factory/001-export");
    commit(devWt, { [T3]: "AC1 weaker\n" });
    writeFiles(s.jobDir, { "plan.md": `- t2-api | core | after: - | src/api/*, ${T3}\n${ACCEPT}` });
    await no(s, /tests\/accept\.test\.js.*only the test-writer changes.*test disputed/s, "task", "merge", "001-export", "t2-api");
    git(devWt, "revert", "--no-edit", "HEAD");
    git(devWt, "rm", "-q", T3);
    git(devWt, "commit", "-q", "-m", "delete");
    await no(s, /only the test-writer/, "task", "merge", "001-export", "t2-api");
  });
}

test("a developer may not take a file of a test task, of the list of earlier tests, or the list", async () => {
  const list = JSON.stringify({ files: ["tests/old.test.js"] });
  for (const file of ["tests/ac/new.js", "tests/old.test.js", "factory/acceptance-tests.json"]) {
    const s = await job({ files: { "factory/acceptance-tests.json": list, "tests/old.test.js": "old\n" } });
    await built(s, { "src/api/a.js": "1\n", [file]: "mine\n" });
    writeFiles(s.jobDir, { "plan.md": `- t2-api | core | after: - | src/api/*, ${file}\n${ACCEPT}` });
    await no(s, new RegExp(`${file.replaceAll(".", "\\.")}.*only the test-writer`, "s"), "task", "merge", "001-export", "t2-api");
  }
});

test("a list on main that is not valid stops the merge", async () => {
  const s = await job({ files: { "factory/acceptance-tests.json": "[1]" } });
  await built(s);
  const r = await run(s, "task", "merge", "001-export", "t2-api");
  assert.equal(r.code, 1);
  assert.match(r.text, /factory\/acceptance-tests\.json/);
});

test("the test-writer changes only the files of its line, never the list", async () => {
  const s = await job();
  await built(s, undefined, { [T3]: "AC1\n", "src/api/b.js": "x\n" });
  await merge(s, "t2-api");
  assert.deepEqual((await no(s, /src\/api\/b\.js/, "task", "merge", "001-export", "t3-accept")).data.foreign, ["src/api/b.js"]);
  // No exception for a file of its own component, as developers have one.
  const t = await job();
  await built(t, undefined, { [T3]: "AC1\n", "tests/helper.js": "x\n" });
  await merge(t, "t2-api");
  await no(t, /tests\/helper\.js/, "task", "merge", "001-export", "t3-accept");
});

test("the last test task is refused while no test file names an AC; an earlier one is not", async () => {
  const ui = "- t4-look | ui | after: - | ui/look.test.js | by: test-writer\n";
  const s = await job({ plan: API + ACCEPT + ui, spec: `${SPEC}- **AC3** [e2e] z\n- **AC4** [live] z\n` });
  await built(s);
  await start(s, "t4-look");
  await merge(s, "t2-api");
  await merge(s, "t3-accept");
  commit(s.taskWt("t4-look"), { "ui/look.test.js": "AC4\n" });
  const before = sha(s.jobWt);
  await no(s, /AC3\b/, "task", "merge", "001-export", "t4-look");
  assert.equal(sha(s.jobWt), before);
  commit(s.taskWt("t4-look"), { "ui/look.test.js": "AC4 ac3\n" });
  await merge(s, "t4-look");
  assert.deepEqual(Object.keys(theJob(s).testFiles).sort(), [T3, "ui/look.test.js"].sort());
});

test("a test file that someone else changed on the job branch is not taken for the test-writer's", async () => {
  const s = await job();
  await built(s, undefined, { [T3]: "AC1\na\nb\nc\nd\ne\nf\n" });
  await merge(s, "t2-api");
  await merge(s, "t3-accept");
  // Past factory task merge: a commit right on the job branch.
  commit(s.jobWt, { [T3]: "AC1\na\nb\nc\nd\ne\nweak\n" });
  commit(s.taskWt("t3-accept"), { [T3]: "AC1 fixed\na\nb\nc\nd\ne\nf\n" });
  const old = theJob(s).testFiles;
  await no(s, /tests\/accept\.test\.js.*git merge factory\/001-export/s, "task", "merge", "001-export", "t3-accept");
  assert.deepEqual(theJob(s).testFiles, old);
  assert.equal(git(s.jobWt, "status", "--porcelain"), "");
  // The test-writer takes the branch in, keeps its version and is merged.
  git(s.taskWt("t3-accept"), "merge", "-q", "-X", "ours", "factory/001-export");
  commit(s.taskWt("t3-accept"), { [T3]: "AC1 fixed\na\nb\nc\nd\ne\nf\n" });
  await merge(s, "t3-accept");
  assert.equal(theJob(s).testFiles[T3], sha(s.jobWt, `HEAD:${T3}`));
});

test("codex-off: no test task starts or merges, its lines do not count, developers may take the files", async () => {
  const s = await job();
  await built(s);
  patchJob(s, (j) => { j.codexOff = true; });
  await no(s, /Codex is off/, "task", "start", "001-export", "t3-accept");
  await no(s, /Codex is off/, "task", "merge", "001-export", "t3-accept");
  commit(s.taskWt("t2-api"), { [T3]: "AC1 mine\n" });
  await merge(s, "t2-api");
  const t = await job({ size: "S" });
  await built(t);
  await merge(t, "t2-api");
  await merge(t, "t3-accept");
  patchJob(t, (j) => { j.codexOff = true; });
  // Untouched tests of the test-writer in the job's diff are still not the developer's.
  await merge(t, "t2-api");
});

test("a test task needs a job with a test-writer and a preset that still has one", async () => {
  const s = await job();
  patchJob(s, (j) => { delete j.testWriter; });
  await no(s, /no test-writer/, "task", "start", "001-export", "t3-accept");
  patchJob(s, (j) => { j.testWriter = true; j.preset = "Claude Code"; });
  await no(s, /Claude Code.*test-writer/s, "task", "start", "001-export", "t3-accept");
  assert.ok(!existsSync(s.taskWt("t3-accept")));
  patchJob(s, (j) => { j.preset = "Claude + Codex"; });
  await no(s, /factory task start 001-export t3-accept/, "task", "merge", "001-export", "t3-accept");
});

// ---------- gate and merge ----------

const LANES = { security: "SKIPPED – no match", ux: "PASS", ui: "PASS", code: "PASS", architecture: "PASS" };
/** Everything the gate asks for beside the tests: a green full check at HEAD, a clean round 1, follow-ups. @param {any} s */
async function reviewed(s) {
  await ok(s, "check", "001-export", "--full");
  writeFiles(s.jobDir, { "follow-ups.md": "None.\n", ...Object.fromEntries(Object.entries(LANES).map(([k, v]) =>
    [`round-1/review-${k}.md`, `VERDICT: ${v}\n${k === "code" ? "\n## Spot check\n- AC1: broke it, test failed\n" : ""}`])) });
  setPicks(s.repo, "001-export", 1, ["ux", "ui", "code", "architecture"]);
}
const gate = (/** @type {any} */ s) => run(s, "gate", "001-export");
/** Built, merged and reviewed. @param {Parameters<typeof job>[0]} [opts] @param {Record<string, string>} [tests] */
async function done(opts, tests) {
  const s = await job({ ...opts, config: { ...CONFIG, components: { ...CONFIG.components, core: { ...CONFIG.components.core, test: "true" } } },
    files: { "factory/.gitignore": "jobs/\nboard.json\nlog/\n*.lock\n", ...opts?.files } });
  await built(s, undefined, tests);
  await merge(s, "t2-api");
  await merge(s, "t3-accept");
  await reviewed(s);
  return s;
}

test("gate and merge pass a job whose tests are the test-writer's; main gets the list", async () => {
  const s = await done();
  const g = await gate(s);
  assert.equal(g.code, 0, g.text);
  patchJob(s, (j) => { j.stage = "merge-queue"; });
  await ok(s, "merge", "001-export");
  assert.deepEqual(JSON.parse(git(s.repo, "show", "HEAD:factory/acceptance-tests.json")), { files: [T3] });
  assert.equal(git(s.repo, "status", "--porcelain"), "");
});

test("gate: a job that needs tests and has none, also when plan and lead.json say nothing", async () => {
  const s = await job();
  // Past every step: the task lines are gone, the board's entry too (a job whose lead skipped factory go).
  writeFiles(s.jobDir, { "plan.md": API });
  patchJob(s, (j) => { delete j.testTasks; });
  commit(s.jobWt, { "src/api/a.js": "1\n" });
  await reviewed(s);
  const g = await gate(s);
  assert.equal(g.code, 3);
  assert.match(g.text, /needs acceptance tests.*by: test-writer/s);
});

test("gate: a planned or started test task that is not merged, also after its line is gone", async () => {
  const s = await job();
  await built(s);
  await merge(s, "t2-api");
  await reviewed(s);
  writeFiles(s.jobDir, { "plan.md": API, "status/lead.json": JSON.stringify({ size: "M", tasks: { "t2-api": "merged", "t3-accept": "merged" } }) });
  const g = await gate(s);
  assert.equal(g.code, 3);
  assert.match(g.text, /factory task merge 001-export t3-accept/);
});

test("gate and merge: a test file that is not the test-writer's version, or gone", async () => {
  for (const change of ["edit", "delete"]) {
    const s = await done();
    if (change === "edit") commit(s.jobWt, { [T3]: "AC1 weaker\n" });
    else { git(s.jobWt, "rm", "-q", T3); git(s.jobWt, "commit", "-q", "-m", "drop"); }
    await reviewed(s);
    const g = await gate(s);
    assert.equal(g.code, 3);
    assert.match(g.text, /tests\/accept\.test\.js.*factory task merge/s);
    patchJob(s, (j) => { j.stage = "merge-queue"; });
    const before = sha(s.repo);
    await no(s, /tests\/accept\.test\.js.*test-writer/s, "merge", "001-export");
    assert.equal(sha(s.repo), before);
  }
});

test("gate: a changed test of an earlier job, renamed or edited, and a changed list", async () => {
  const files = { "factory/acceptance-tests.json": JSON.stringify({ files: ["tests/old.test.js"] }), "tests/old.test.js": "old one\ntwo\nthree\n" };
  const edited = await done({ files });
  commit(edited.jobWt, { "tests/old.test.js": "weaker\n", "factory/acceptance-tests.json": '{"files":[]}' });
  await reviewed(edited);
  const g = await gate(edited);
  assert.match(g.text, /tests\/old\.test\.js/);
  assert.match(g.text, /factory\/acceptance-tests\.json/);
  const renamed = await done({ files });
  git(renamed.jobWt, "mv", "tests/old.test.js", "tests/moved.test.js");
  git(renamed.jobWt, "commit", "-q", "-m", "mv");
  await reviewed(renamed);
  assert.match((await gate(renamed)).text, /tests\/old\.test\.js/);
  patchJob(renamed, (j) => { j.stage = "merge-queue"; });
  await no(renamed, /tests\/old\.test\.js/, "merge", "001-export");
});

test("a later job's test-writer may change a listed test and delete one: the list follows", async () => {
  const s = await done({ plan: `${API}- t3-accept | core | after: - | tests/* | by: test-writer\n`,
    files: { "factory/acceptance-tests.json": JSON.stringify({ files: ["tests/gone.test.js", "tests/old.test.js"] }), "tests/old.test.js": "old\n", "tests/gone.test.js": "x\n" } },
  { [T3]: "AC1\n", "tests/old.test.js": "new behaviour\n" });
  git(s.taskWt("t3-accept"), "rm", "-q", "tests/gone.test.js");
  git(s.taskWt("t3-accept"), "commit", "-q", "-m", "drop");
  await merge(s, "t3-accept");
  await reviewed(s);
  const g = await gate(s);
  assert.equal(g.code, 0, g.text);
  patchJob(s, (j) => { j.stage = "merge-queue"; });
  await ok(s, "merge", "001-export");
  assert.deepEqual(JSON.parse(git(s.repo, "show", "HEAD:factory/acceptance-tests.json")), { files: [T3, "tests/old.test.js"] });
});

test("gate: an AC added to the spec after go must be named in a test and have a kind", async () => {
  const s = await done();
  writeFiles(s.jobDir, { "spec.md": `${SPEC}- **AC7** [unit] late\n- **AC8** no kind\n` });
  const g = await gate(s);
  assert.equal(g.code, 3);
  assert.match(g.text, /AC7/);
  assert.match(g.text, /AC8 .*test kind/);
});

test("codex-off: a wrong test does not block the job, decision.md names it, the list leaves it out", async () => {
  const s = await done(undefined, { [T3]: "AC1\n", "tests/ac/b.js": "x\n" });
  patchJob(s, (j) => { j.codexOff = true; });
  commit(s.jobWt, { [T3]: "AC1 repaired\n" });
  await reviewed(s);
  writeFiles(s.jobDir, { "spec.md": `${SPEC}- **AC7** late\n` });
  const g = await gate(s);
  assert.equal(g.code, 0, g.text);
  const decision = readFileSync(join(s.jobDir, "decision.md"), "utf8");
  assert.match(decision, /no second opinion/);
  assert.match(decision, /Note: .*tests\/accept\.test\.js/);
  assert.doesNotMatch(decision, /tests\/ac\/b\.js/);
  patchJob(s, (j) => { j.stage = "merge-queue"; });
  await ok(s, "merge", "001-export");
  assert.deepEqual(JSON.parse(git(s.repo, "show", "HEAD:factory/acceptance-tests.json")), { files: ["tests/ac/b.js"] });
});

test("merge: an uncommitted edit of the list stops it, a failed commit puts it back", async () => {
  const s = await done({ files: { "factory/acceptance-tests.json": '{"files": []}\n' } });
  patchJob(s, (j) => { j.stage = "merge-queue"; });
  const list = join(s.repo, "factory/acceptance-tests.json");
  writeFileSync(list, '{"files": ["x"]}\n');
  await no(s, /factory\/acceptance-tests\.json.*uncommitted/s, "merge", "001-export");
  assert.equal(readFileSync(list, "utf8"), '{"files": ["x"]}\n');
  git(s.repo, "checkout", "-q", "factory/acceptance-tests.json");
  writeFiles(s.repo, { ".git/hooks/pre-merge-commit": "#!/bin/sh\nexit 1\n", ".git/hooks/pre-commit": "#!/bin/sh\nexit 1\n" });
  for (const h of ["pre-merge-commit", "pre-commit"]) chmodSync(join(s.repo, ".git/hooks", h), 0o755);
  assert.notEqual((await run(s, "merge", "001-export")).code, 0);
  assert.equal(readFileSync(list, "utf8"), '{"files": []}\n');
  assert.equal(git(s.repo, "status", "--porcelain"), "");
  // Without a list on main nothing is left behind either.
  const t = await done();
  patchJob(t, (j) => { j.stage = "merge-queue"; });
  writeFiles(t.repo, { ".git/hooks/pre-commit": "#!/bin/sh\nexit 1\n" });
  chmodSync(join(t.repo, ".git/hooks/pre-commit"), 0o755);
  assert.notEqual((await run(t, "merge", "001-export")).code, 0);
  assert.ok(!existsSync(join(t.repo, "factory/acceptance-tests.json")));
});

test("a job without a test-writer merges as before: no list, no test checks", async () => {
  const s = await startedJob({ files: { "factory/.gitignore": "jobs/\nboard.json\nlog/\n*.lock\n" } });
  writeFiles(s.jobDir, { "spec.md": SPEC });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  await reviewed(s);
  const g = await gate(s);
  assert.equal(g.code, 0, g.text);
  patchJob(s, (j) => { j.stage = "merge-queue"; });
  await ok(s, "merge", "001-export");
  assert.ok(!existsSync(join(s.repo, "factory/acceptance-tests.json")));
});

// ---------- ways out ----------

test("a file changed by mistake and taken back does not block the task: developer and test-writer", async () => {
  const s = await job();
  await built(s);
  const tests = s.taskWt("t3-accept"), dev = s.taskWt("t2-api");
  commit(tests, { "src/api/b.js": "1\n" });
  await merge(s, "t2-api");
  await no(s, /src\/api\/b\.js/, "task", "merge", "001-export", "t3-accept");
  git(tests, "rm", "-q", "src/api/b.js");
  git(tests, "commit", "-q", "-m", "back");
  await merge(s, "t3-accept");
  assert.deepEqual(Object.keys(theJob(s).testFiles), [T3]);

  git(dev, "merge", "-q", "factory/001-export");
  const before = readFileSync(join(dev, T3), "utf8");
  commit(dev, { [T3]: "weaker\n", "tests/ac/new.js": "x\n" });
  await no(s, /tests\/accept\.test\.js/, "task", "merge", "001-export", "t2-api");
  git(dev, "rm", "-q", "tests/ac/new.js");
  commit(dev, { [T3]: before, "src/api/a.js": "fixed\n" });
  await merge(s, "t2-api");
  // Renamed: gone under its own name.
  git(dev, "mv", T3, "src/api/moved.js");
  git(dev, "commit", "-q", "-m", "mv");
  await no(s, /tests\/accept\.test\.js/, "task", "merge", "001-export", "t2-api");
});

test("AC18 a job that adds a component: setup, contract after it, then the test task; no deadlock", async () => {
  const project = JSON.stringify({ ...CONFIG, components: { ...CONFIG.components, web: { paths: ["web/**"], test: "true" } } });
  const s = await job({ plan: "- t1-setup | core | after: - | web/package.json, factory/project.json\n- t2-contract | web | after: t1 | web/types.ts\n"
    + "- t3-page | web | after: t2 | web/src/*\n- t4-accept | web | after: t2 | web/tests/* | by: test-writer\n" });
  await start(s, "t1-setup");
  commit(s.taskWt("t1-setup"), { "web/package.json": "{}\n", "factory/project.json": project });
  await merge(s, "t1-setup");
  await start(s, "t2-contract");
  commit(s.taskWt("t2-contract"), { "web/types.ts": "t\n" });
  await merge(s, "t2-contract");
  await start(s, "t3-page");
  commit(s.taskWt("t3-page"), { "web/src/p.js": "p\n" });
  await no(s, /factory task start 001-export t4-accept/, "task", "merge", "001-export", "t3-page");
  await start(s, "t4-accept");
  commit(s.taskWt("t4-accept"), { "web/tests/p.js": "AC1\n" });
  await merge(s, "t3-page");
  await merge(s, "t4-accept");
});

test("a test task that left the plan before it started: the message names the way out", async () => {
  const s = await job();
  patchJob(s, (j) => { j.testTasks["t8-gone"] = {}; });
  await start(s, "t3-accept");
  await start(s, "t2-api");
  commit(s.taskWt("t2-api"), { "src/api/a.js": "1\n" });
  await no(s, /t8-gone.*factory go 001-export --self/s, "task", "merge", "001-export", "t2-api");
  assert.match((await gate(s)).text, /t8-gone.*factory go 001-export --self/s);
  await ok(s, "go", "001-export", "--self");
  await merge(s, "t2-api");
});

test("gate: a spec without any AC line needs them", async () => {
  const s = await done();
  writeFiles(s.jobDir, { "spec.md": "1. [unit] exports a file\n" });
  assert.match((await gate(s)).text, /spec\.md has no acceptance criteria/);
});

for (const size of ["S", "M"])
  test(`size ${size}: main changed a command: a test-writer that works blind is not told to merge the job branch, once its tests are merged it is`, async () => {
    const s = await job({ size, files: { "factory/.gitignore": "jobs/\nboard.json\nlog/\n*.lock\n" } });
    await built(s);
    const changed = { ...CONFIG.components, core: { ...CONFIG.components.core, test: "true" } };
    commit(s.repo, { "factory/project.json": JSON.stringify({ ...CONFIG, components: changed }) });
    const check = async () => {
      const r = await run(s, "check", "001-export", "--task", "t3-accept");
      return [r.code, r.data.error];
    };
    const blind = [3, "main changed the command of core test: no check is asked of you before your tests are merged: commit and report"];
    assert.deepEqual(await check(), blind);
    // Also when the job branch has main's command already: there is the developers' code too.
    await ok(s, "job", "rebase", "001-export");
    assert.deepEqual(await check(), blind);
    // Its line is gone from the plan: the board still knows it.
    const plan = readFileSync(join(s.jobDir, "plan.md"), "utf8");
    if (size === "M") {
      writeFiles(s.jobDir, { "plan.md": plan.replace(ACCEPT, "") });
      assert.deepEqual(await check(), blind);
      writeFiles(s.jobDir, { "plan.md": plan });
    }
    await merge(s, "t2-api");
    await merge(s, "t3-accept");
    assert.deepEqual(await check(), [3, "main changed the command of core test: commit, run git merge factory/001-export, then factory check 001-export --task t3-accept"]);
  });

test("size S grown to M: the test-writer still starts without the code of the developer in the job worktree", async () => {
  const s = await job({ size: "S" });
  const left = sha(s.jobWt);
  await start(s, "t2-api");
  commit(s.jobWt, { "src/api/a.js": "1\n" });
  await ok(s, "status", "set", "001-export", "lead", "size=M");
  assert.equal((await start(s, "t3-accept")).data.worktree, s.taskWt("t3-accept"));
  assert.deepEqual([sha(s.taskWt("t3-accept")), theJob(s).testTasks["t3-accept"].base], [left, left]);
});
