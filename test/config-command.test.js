// factory config: --max-parallel (factory band spec, D; AC8), --queue and --rerun (queue settings spec, AC 4-6, 8)
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { validateConfig } from "../src/config.js";
import { commitProjectChange } from "../src/project-file.js";
import "../src/commands/index.js";
import { git } from "./helpers/git-repo.js";
import { CONFIG, lastJson, startedJob } from "./helpers/job-setup.js";

const FULL = { version: 1, mainBranch: "main", components: { core: CONFIG.components.core, ui: { ...CONFIG.components.ui, e2e: "pnpm --dir ui e2e" } }, maxParallel: 3, ignore: ["**/*.md"] };
const UI = { "ui/package.json": JSON.stringify({ scripts: { e2e: "playwright test" }, devDependencies: { "@playwright/test": "^1.66.0" } }) };

/** A repo whose project.json has `text`. @param {string} [text] */
async function repoWith(text = JSON.stringify(FULL, null, 2) + "\n") {
  const s = await startedJob({ files: { ...UI, "factory/project.json": text } });
  return s;
}
/** @param {Awaited<ReturnType<typeof repoWith>>} s @param {string[]} args @param {object} [over] */
async function run(s, args, over = {}) {
  const c = s.ctx(over);
  const code = await main(["config", ...args, "--json"], c);
  return { code, data: lastJson(c) };
}
const head = (/** @type {string} */ repo) => git(repo, "rev-parse", "HEAD").toString().trim();

test("AC8 config --max-parallel 4 commits only project.json with every other field kept", async () => {
  const s = await repoWith();
  const before = head(s.repo);
  writeFileSync(join(s.repo, "other.txt"), "x\n");
  const r = await run(s, ["--max-parallel", "4"]);
  assert.equal(r.code, 0);
  assert.equal(r.data.maxParallel, 4);
  const text = readFileSync(join(s.repo, "factory/project.json"), "utf8");
  assert.deepEqual(JSON.parse(text), { ...FULL, maxParallel: 4 });
  assert.deepEqual(Object.keys(JSON.parse(text)), Object.keys(FULL));
  assert.ok(text.endsWith("}\n"));
  assert.notEqual(head(s.repo), before);
  assert.equal(git(s.repo, "log", "-1", "--format=%s").toString().trim(), "chore(factory): maxParallel 4");
  assert.equal(git(s.repo, "show", "--name-only", "--format=", "HEAD").toString().trim(), "factory/project.json");
});

test("config keeps a 4-space indent", async () => {
  const s = await repoWith(JSON.stringify(FULL, null, 4) + "\n");
  assert.equal((await run(s, ["--max-parallel", "5"])).code, 0);
  assert.equal(readFileSync(join(s.repo, "factory/project.json"), "utf8"), JSON.stringify({ ...FULL, maxParallel: 5 }, null, 4) + "\n");
});

test("config with the value already set changes nothing", async () => {
  const s = await repoWith();
  const before = head(s.repo);
  const r = await run(s, ["--max-parallel", "3"]);
  assert.equal(r.code, 0);
  assert.equal(r.data.commit, null);
  assert.equal(head(s.repo), before);
});

/** Every option refuses the same way: asserts exit 3, the message, the file's bytes and HEAD unchanged. @param {Awaited<ReturnType<typeof repoWith>>} s @param {RegExp} message @param {object} [over] */
async function refused(s, message, over = {}) {
  const f = join(s.repo, "factory/project.json");
  const bytes = readFileSync(f);
  const before = head(s.repo);
  for (const args of [["--max-parallel", "4"], ["--queue", "core.test=short"], ["--rerun", "ui.e2e=off"]]) {
    const r = await run(s, args, over);
    assert.equal(r.code, 3, args.join(" "));
    assert.match(r.data.error, message);
    assert.deepEqual(readFileSync(f), bytes);
    assert.equal(head(s.repo), before);
    assert.equal(existsSync(`${f}.lock`), false);
  }
}

test("config refuses staged files, nothing committed", async () => {
  const s = await repoWith();
  writeFileSync(join(s.repo, "other.txt"), "x\n");
  git(s.repo, "add", "other.txt");
  await refused(s, /staged/);
});

test("config refuses an edited project.json", async () => {
  const s = await repoWith();
  const f = join(s.repo, "factory/project.json");
  writeFileSync(f, readFileSync(f, "utf8").replace("**/*.md", "**/*.txt"));
  const edited = readFileSync(f);
  const before = head(s.repo);
  const r = await run(s, ["--max-parallel", "4"]);
  assert.equal(r.code, 3);
  assert.match(r.data.error, /differs from HEAD/);
  assert.deepEqual(readFileSync(f), edited);
  assert.equal(head(s.repo), before);
});

test("config refuses off the main branch", async () => {
  const s = await repoWith();
  git(s.repo, "checkout", "-q", "-b", "side");
  await refused(s, /on side, not main/);
});

test("config rejects 0, 2.5, abc and a missing value with exit 2", async () => {
  const s = await repoWith();
  for (const v of ["0", "2.5", "abc", "-1"]) assert.equal((await run(s, ["--max-parallel", v])).code, 2, v);
  assert.equal((await run(s, [])).code, 2);
});

test("config from a lead terminal exits 3 with the manager-only text", async () => {
  const s = await repoWith();
  await refused(s, /factory config is for the manager/, { env: { HC_TERMINAL_ID: "t9l" } });
});

test("config restores the original bytes and says so when the commit fails", async () => {
  const s = await repoWith(JSON.stringify(FULL, null, 2) + "\r\n");
  const hook = join(s.repo, ".git/hooks/pre-commit");
  writeFileSync(hook, "#!/bin/sh\necho nope >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  await refused(s, /factory\/project\.json was restored; the commit failed: .*nope/s);
});

// ---- --queue

/** `n` green results of 001-export's steps. @param {string} repo @param {{component: string, kind: string, command: string, seconds: number}[]} steps */
function results(repo, steps, n = 3) {
  const dir = join(repo, "factory/jobs/009-old");
  mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= n; i++) writeFileSync(join(dir, `check-${i}.json`), JSON.stringify({ steps: steps.map((st) => ({ code: 0, ...st })) }));
}
const projectOf = (/** @type {string} */ repo) => JSON.parse(readFileSync(join(repo, "factory/project.json"), "utf8"));
const commits = (/** @type {string} */ repo) => Number(git(repo, "rev-list", "--count", "HEAD").toString());

test("queue AC4 config --queue sets one step's queue and commits only project.json", async () => {
  const s = await repoWith();
  const before = commits(s.repo);
  const c = s.ctx();
  assert.equal(await main(["config", "--queue", "core.test=short"], c), 0);
  assert.deepEqual(projectOf(s.repo), { ...FULL, components: { ...FULL.components, core: { ...CONFIG.components.core, queue: { test: "short" } } } });
  assert.equal(commits(s.repo), before + 1);
  assert.equal(git(s.repo, "log", "-1", "--format=%s").toString().trim(), "chore(factory): queue core test short");
  assert.equal(git(s.repo, "show", "--name-only", "--format=", "HEAD").toString().trim(), "factory/project.json");
  assert.equal(c.output.at(-1), `core test waits in the short queue now (${head(s.repo).slice(0, 7)})`);
  const again = s.ctx();
  assert.equal(await main(["config", "--queue", "core.test=short"], again), 0);
  assert.equal(again.output.at(-1), "core test is already in the short queue: nothing changed");
  assert.equal(commits(s.repo), before + 1);
});

test("queue AC4 a value that is only the default is written: from then on it is the human's", async () => {
  const s = await repoWith();
  assert.equal((await run(s, ["--queue", "core.test=long"])).code, 0);
  assert.deepEqual(projectOf(s.repo).components.core.queue, { test: "long" });
});

test("queue AC4 the component is everything before the last dot", async () => {
  const s = await repoWith(JSON.stringify({ ...FULL, components: { a: { paths: ["a/**"], test: "t" }, "a.b": { paths: ["b/**"], test: "t" }, "my ui": { paths: ["c/**"], e2e: "t" } } }, null, 2));
  assert.equal((await run(s, ["--queue", "a.b.test=short"])).code, 0);
  assert.equal((await run(s, ["--queue", "my ui.e2e=mid"])).code, 0);
  const { components } = projectOf(s.repo);
  assert.deepEqual([components.a.queue, components["a.b"].queue, components["my ui"].queue], [undefined, { test: "short" }, { e2e: "mid" }]);
});

test("queue AC4 an unknown component, step or queue and two options at once are exit 2 and change nothing", async () => {
  const s = await repoWith();
  const before = head(s.repo);
  for (const [args, message] of /** @type {[string[], RegExp][]} */ ([
    [["--queue", "x.test=short"], /factory\/project\.json has no component "x" \(use core, ui\)/],
    [["--queue", "constructor.test=short"], /has no component "constructor"/],
    [["--queue", "core.e2e=mid"], /core has no e2e command/],
    [["--queue", "core.gate=short"], /usage: factory config/],
    [["--queue", "core.test=fast"], /usage: factory config/],
    [["--queue", ""], /usage: factory config/],
    [["--queue", "auto", "--max-parallel", "4"], /usage: factory config/],
    [["--rerun", "ui.test=on"], /usage: factory config/],
    [["--rerun", "ui.e2e"], /usage: factory config/],
    [["--rerun", "core.e2e=on"], /core has no e2e command/],
  ])) {
    const r = await run(s, args);
    assert.equal(r.code, 2, args.join(" "));
    assert.match(r.data.error, message);
  }
  assert.equal(head(s.repo), before);
});

test("queue AC5 config --queue auto fills only what is missing and measured, once", async () => {
  const s = await repoWith(JSON.stringify({ ...FULL, components: { core: { ...CONFIG.components.core, e2e: "e", queue: { e2e: "short" } }, ui: CONFIG.components.ui } }, null, 2));
  results(s.repo, [{ component: "core", kind: "test", command: "true", seconds: 48 }, { component: "core", kind: "e2e", command: "e", seconds: 500 }]);
  const c = s.ctx();
  assert.equal(await main(["config", "--queue", "auto"], c), 0);
  assert.equal(c.output.at(-1), `queues written to factory/project.json (${head(s.repo).slice(0, 7)}): core test mid (48 s)`);
  assert.equal(git(s.repo, "log", "-1", "--format=%s").toString().trim(), "chore(factory): queues from measured times");
  const { components } = projectOf(s.repo);
  assert.deepEqual([components.core.queue, components.ui.queue], [{ e2e: "short", test: "mid" }, undefined]);
  const before = head(s.repo);
  const again = s.ctx();
  assert.equal(await main(["config", "--queue", "auto"], again), 0);
  assert.equal(again.output.at(-1), "no step without a queue has 3 measured runs: nothing changed");
  assert.deepEqual((await run(s, ["--queue", "auto"])).data, { queues: [], commit: null });
  assert.equal(head(s.repo), before);
});

test("queue AC6 calls at the same moment all end up in the file and in git", async () => {
  const s = await repoWith();
  const before = commits(s.repo);
  const all = await Promise.all([run(s, ["--queue", "core.test=mid"]), run(s, ["--max-parallel", "4"]), run(s, ["--queue", "ui.test=short"])]);
  assert.deepEqual(all.map((r) => r.code), [0, 0, 0], JSON.stringify(all));
  const now = projectOf(s.repo);
  assert.deepEqual([now.components.core.queue, now.components.ui.queue, now.maxParallel], [{ test: "mid" }, { test: "short" }, 4]);
  assert.equal(commits(s.repo), before + 3);
  assert.equal(git(s.repo, "status", "--porcelain", "--", "factory/project.json").toString(), "");
});

test("queue a change while a merge is open in REPO is refused and the file stays", async () => {
  const s = await repoWith();
  git(s.repo, "checkout", "-q", "-b", "side");
  git(s.repo, "commit", "-q", "--allow-empty", "-m", "side");
  git(s.repo, "checkout", "-q", "main");
  git(s.repo, "merge", "-q", "--no-ff", "--no-commit", "side");
  assert.ok(existsSync(join(s.repo, ".git/MERGE_HEAD")));
  await refused(s, /factory\/project\.json was restored; the commit failed: /);
});

test("queue a commit hook may take a while: the lock of an older CLI is not left over after 20 s", async () => {
  const s = await repoWith();
  const lock = join(s.repo, "factory/project.json.lock"), old = new Date(Date.now() - 20_000);
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), "0123456789abcdef");
  utimesSync(lock, old, old);
  let isFree = false;
  setTimeout(() => { isFree = true; rmSync(lock, { recursive: true }); }, 100);
  assert.equal((await run(s, ["--queue", "core.test=short"])).code, 0);
  assert.ok(isFree, "waited for the one that held it");
});

test("queue a project.json that changes while the times are read (a merge, an edit) stays as it is", async () => {
  const s = await repoWith();
  const path = join(s.repo, "factory/project.json"), other = JSON.stringify({ ...FULL, maxLive: 2 }, null, 2), before = head(s.repo);
  await assert.rejects(commitProjectChange(s.ctx(), s.repo, async (raw) => { writeFileSync(path, other); raw.maxParallel = 9; return "x"; }),
    /** @param {any} e a FactoryError */ (e) => e.code === 3 && e.message === "factory/project.json has changed while this command ran: run it again");
  assert.equal(readFileSync(path, "utf8"), other);
  assert.equal(head(s.repo), before);
});

test("queue control characters of a component's name stay out of the terminal", async () => {
  const name = "a\u001b[2Jb";
  const s = await repoWith(JSON.stringify({ ...FULL, components: { [name]: { ...FULL.components.ui, rerun: { e2e: "x\u001b[2J" } } } }, null, 2));
  for (const args of [[`${name}.test=short`], [`${name}.test=short`]]) {
    const c = s.ctx();
    assert.equal(await main(["config", "--queue", ...args], c), 0);
    assert.match(c.output.join("\n"), /^a \[2Jb test (waits|is already) in the short queue/);
  }
  for (const flag of [["--rerun", `${name}.e2e=on`], ["--queue", `${name}.e2e=x`], ["--queue", "nope.test=short"]]) {
    const c = s.ctx();
    assert.notEqual(await main(["config", ...flag], c), 0);
    assert.doesNotMatch([...c.output, ...c.errors].join("\n"), /\u001b/);
  }
});

// ---- --rerun

test("auto-rerun AC7 config --rerun off writes null, on takes it away again, and a second time changes nothing", async () => {
  const s = await repoWith();
  const before = readFileSync(join(s.repo, "factory/project.json"));
  const said = async (/** @type {string} */ value) => {
    const c = s.ctx();
    assert.equal(await main(["config", "--rerun", `ui.e2e=${value}`], c), 0, c.errors.join("\n"));
    return c.output.at(-1);
  };
  const changed = () => [git(s.repo, "log", "-1", "--format=%s").toString().trim(), git(s.repo, "show", "--name-only", "--format=", "HEAD").toString().trim()];
  assert.equal(await said("on"), "rerun of ui e2e is already on: nothing changed");
  assert.equal(await said("off"), `rerun of ui e2e is off (${head(s.repo).slice(0, 7)}): a red run repeats the whole step. Open jobs use it once they have merged main`);
  assert.deepEqual(changed(), ["chore(factory): rerun ui e2e off", "factory/project.json"]);
  assert.deepEqual(projectOf(s.repo).components, { ...FULL.components, ui: { ...FULL.components.ui, rerun: { e2e: null } } });
  assert.equal(validateConfig(projectOf(s.repo)).components.ui.rerun?.e2e, null);
  const off = head(s.repo);
  assert.equal(await said("off"), "rerun of ui e2e is already off: nothing changed");
  assert.equal(head(s.repo), off);
  assert.equal(await said("on"), `rerun of ui e2e is on (${head(s.repo).slice(0, 7)}): after a red run a check during a job repeats only the red tests. Open jobs use it once they have merged main`);
  assert.deepEqual(changed(), ["chore(factory): rerun ui e2e on", "factory/project.json"]);
  assert.deepEqual(readFileSync(join(s.repo, "factory/project.json")), before);
  assert.deepEqual((await run(s, ["--rerun", "ui.e2e=on"])).data, { component: "ui", rerun: "pnpm --dir ui e2e --last-failed", commit: null });
  assert.deepEqual((await run(s, ["--rerun", "ui.e2e=off"])).data, { component: "ui", rerun: null, commit: head(s.repo) });
});
test("auto-rerun AC7 the command that fits, written by 0.35.0, is on already; off replaces it", async () => {
  const s = await repoWith(JSON.stringify({ ...FULL, components: { ui: { ...FULL.components.ui, rerun: { e2e: "pnpm --dir ui e2e --last-failed" } } } }, null, 2));
  assert.equal((await run(s, ["--rerun", "ui.e2e=on"])).data.commit, null);
  assert.equal((await run(s, ["--rerun", "ui.e2e=off"])).code, 0);
  assert.deepEqual(projectOf(s.repo).components.ui.rerun, { e2e: null });
});
test("auto-rerun AC7 --rerun off and on keep a rerun of the test step", async () => {
  const rerun = { test: "vitest --failed", e2e: "mine" };
  const s = await repoWith(JSON.stringify({ ...FULL, components: { ui: { ...FULL.components.ui, rerun } } }, null, 2));
  assert.equal((await run(s, ["--rerun", "ui.e2e=off"])).code, 0);
  assert.deepEqual(projectOf(s.repo).components.ui.rerun, { test: "vitest --failed", e2e: null });
  assert.equal((await run(s, ["--rerun", "ui.e2e=on"])).code, 0);
  assert.deepEqual(projectOf(s.repo).components.ui.rerun, { test: "vitest --failed" });
});
test("queue AC8 --rerun on without an offer, or over a command of the project's own, is exit 3 and changes nothing", async () => {
  for (const [e2e, more, message] of /** @type {[string, object, string][]} */ ([
    ["make e2e", {}, 'no rerun for ui e2e: only pnpm, npm and npx are known here. "Rerun only what failed" in docs/manual.md of herdr-factory says how to write your own'],
    ["make e2e", { rerun: { e2e: null } }, 'no rerun for ui e2e: only pnpm, npm and npx are known here. "Rerun only what failed" in docs/manual.md of herdr-factory says how to write your own'],
    ["pnpm --dir ui e2e", { rerun: { e2e: "pnpm --dir ui e2e --last-failed --workers 1" } }, "ui e2e has a rerun of its own: pnpm --dir ui e2e --last-failed --workers 1. Turn it off first"],
  ])) {
    const s = await repoWith(JSON.stringify({ ...FULL, components: { ui: { ...FULL.components.ui, e2e, ...more } } }, null, 2));
    const before = head(s.repo);
    const r = await run(s, ["--rerun", "ui.e2e=on"]);
    assert.equal(r.code, 3);
    assert.equal(r.data.error, message);
    assert.equal(head(s.repo), before);
  }
});

test("AC4 config --vm changes the network and the size of the build VM, one commit each, also while vm is off", async () => {
  const s = await repoWith(JSON.stringify({ ...FULL, vm: { on: false, image: "debian:trixie" } }, null, 2) + "\n"), before = head(s.repo);
  const r = await run(s, ["--vm", "network=off"]);
  assert.deepEqual([r.code, r.data.network], [0, "off"]);
  assert.equal(git(s.repo, "log", "-1", "--format=%s").toString().trim(), "chore(factory): vm network off");
  assert.equal((await run(s, ["--vm", "build=medium"])).code, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(s.repo, "factory/project.json"), "utf8")).vm, { on: false, image: "debian:trixie", network: "off", buildSize: "medium" });
  assert.equal(git(s.repo, "rev-list", "--count", `${before}..HEAD`).toString().trim(), "2");
  assert.equal((await run(s, ["--vm", "build=medium"])).data.commit, null);
  for (const bad of ["network=x", "build=huge", "on=true", "network"]) assert.equal((await run(s, ["--vm", bad])).code, 2, bad);
  assert.equal((await run(await repoWith(), ["--vm", "network=off"])).code, 2, "no vm");
});

test("AC4 config --size also sets a size while vm is off, as the band offers it", async () => {
  const s = await repoWith(JSON.stringify({ ...FULL, vm: { on: false, image: "debian:trixie" } }, null, 2) + "\n"), [name, c] = Object.entries(FULL.components).find(([, c]) => /** @type {any} */ (c).test) ?? [];
  assert.ok(name && c);
  const { code } = await run(s, ["--size", `${name}.test=large`]);
  assert.equal(code, 0);
  assert.equal(JSON.parse(readFileSync(join(s.repo, "factory/project.json"), "utf8")).components[name].size.test, "large");
});

test("config --critical and --shared write the two lists, name a glob nothing fits, and only the manager runs them", async () => {
  const s = await repoWith();
  const r = await run(s, ["--critical", "src/types.ts, secrets/**"]);
  assert.deepEqual([r.code, r.data.critical, r.data.unused], [0, ["src/types.ts", "secrets/**"], ["secrets/**"]]);
  assert.equal((await run(s, ["--critical", "src/types.ts,secrets/**"])).data.commit, null, "the same list: nothing to commit");
  assert.deepEqual((await run(s, ["--critical", "none"])).data.critical, []);
  assert.deepEqual((await run(s, ["--shared", "ui=src/types.ts"])).data.shared, ["src/types.ts"]);
  const raw = JSON.parse(readFileSync(join(s.repo, "factory/project.json"), "utf8"));
  assert.deepEqual([raw.critical, raw.components.ui.shared, raw.components.core.shared], [[], ["src/types.ts"], undefined]);
  assert.deepEqual((await run(s, ["--shared", "ui=none"])).data.shared, []);
  assert.match((await run(s, ["--shared", "web=src/**"])).data.error, /no component "web" \(use core, ui\)/);
  for (const args of [["--critical", " , "], ["--shared", "ui"], ["--shared", "ui= ,"], ["--critical", "a", "--max-parallel", "2"]]) assert.equal((await run(s, args)).code, 2, args.join(" "));
  assert.equal((await run(s, ["--critical", "a"], { env: { HC_TERMINAL_ID: "t9" } })).code, 3);
});
