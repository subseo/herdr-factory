// The settings of a project whose checks run in VMs: factory/project.json's `vm`, a component's `build` and `size`, `live.vm`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { addedChecks, buildsOf, coldTests, jobVm, validateConfig, weakenedChecks } from "../src/config.js";
import { checkChanges, formatChange } from "../src/check-changes.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { commit, git, makeRepo } from "./helpers/git-repo.js";

const VM = { image: "fedora:43", setup: ["dnf -y install gcc"], start: ["podman system service &"], network: "off", user: "root", env: ["CARGO_TERM_COLOR"], diskGb: 60, buildSize: "medium" };
const withVm = (/** @type {object} */ vm, /** @type {object} */ core = {}) => ({ version: 1, vm, components: { core: { paths: ["src/**"], test: "cargo test -p core", ...core } } });

test("vm: without it a project is as before; the rest of it has defaults", () => {
  const none = validateConfig({ version: 1 });
  assert.deepEqual([none.vm, none.live], [null, { vm: false }]);
  assert.deepEqual(validateConfig(withVm({ image: "debian:trixie" })).vm,
    { image: "debian:trixie", setup: [], start: [], network: "public", user: "factory", env: [], diskGb: 100, buildSize: "large" });
  const all = validateConfig({ ...withVm(VM, { build: "make tests", size: { test: "large" } }), live: { vm: true } });
  assert.deepEqual([all.vm, all.live], [VM, { vm: true }]);
  assert.deepEqual([all.components.core.build, all.components.core.size], ["make tests", { test: "large" }]);
});

test("vm: every wrong value is named", () => {
  for (const [vm, message] of /** @type {[any, RegExp][]} */ ([
    ["fedora", /vm: must be an object/], [{}, /vm\.image: must be the name of an image/], [{ image: "--privileged" }, /vm\.image/], [{ image: "a b" }, /vm\.image/],
    [{ image: "x", setup: "dnf" }, /vm\.setup: must be an array of strings/], [{ image: "x", start: [1] }, /vm\.start/],
    [{ image: "x", network: "lan" }, /vm\.network: must be one of public, all, off/], [{ image: "x", user: "me" }, /vm\.user: must be factory or root/],
    [{ image: "x", env: ["A=1"] }, /vm\.env: must be an array of names of variables/], [{ image: "x", diskGb: 5 }, /vm\.diskGb: must be an integer ≥ 10/],
    [{ image: "x", buildSize: "huge" }, /vm\.buildSize: must be one of small, medium, large/], [{ image: "x", imgae: "y" }, /vm\.imgae: unknown key/]]))
    assert.throws(() => validateConfig(withVm(vm)), message, JSON.stringify(vm));
  assert.throws(() => validateConfig(withVm({ image: "x" }, { size: { gate: "small" } })), /components\.core\.size\.gate: unknown step/);
  assert.throws(() => validateConfig(withVm({ image: "x" }, { size: { test: "xl" } })), /components\.core\.size\.test: must be one of/);
  assert.throws(() => validateConfig(withVm({ image: "x" }, { build: ["a"] })), /components\.core\.build: must be a string or null/);
  assert.throws(() => validateConfig({ version: 1, live: { vm: "yes" } }), /live\.vm: must be true or false/);
});

test("vm: what compiles a component's tests: its build, or for a plain cargo command the same without running them", () => {
  const builds = (/** @type {object} */ core) => buildsOf(validateConfig(withVm({ image: "x" }, core)).components.core);
  assert.deepEqual(builds({}), ["cargo test -p core --no-run"]);
  assert.deepEqual(builds({ test: "cargo test -p core -- --test-threads 1" }), ["cargo test -p core --no-run"]);
  assert.deepEqual(builds({ test: "cd app && cargo test --test api", e2e: "cargo nextest run -E 'test(ui)'" }), ["cd app && cargo test --test api --no-run"]);
  assert.deepEqual(builds({ e2e: "cargo test -p core" }), ["cargo test -p core --no-run"], "the same one runs once");
  assert.deepEqual(builds({ build: "make tests" }), ["make tests"]);
  for (const test of [null, "pnpm test", "cargo test --doc", "cargo test && rm x", "cargo test | tee log", "cargo test $(ls)", "cargo test --no-run", "RUST_LOG=x cargo testing"])
    assert.deepEqual(builds({ test }), [], String(test));
});

test("vm: which component has no warm build though it runs cargo's tests", () => {
  const isTold = (/** @type {string} */ test, /** @type {object} */ more = {}) => coldTests(validateConfig(withVm({ image: "x" }, { test, ...more }))) !== null;
  for (const test of ["a.sh || cargo test", "a.sh || { export A=1; cargo test --no-run && ./run; }", "RUST_LOG=x cargo test", "cd a && cargo nextest run", "sh -c 'cargo +nightly --locked test'"]) assert.equal(isTold(test), true, test);
  for (const test of ["cargo test -p core", "pnpm --filter cargo test", "vitest run src/cargo.test.ts", "cargo run --bin test", "cargo build -p my-test", "cargo test --doc", "cargo testing"]) assert.equal(isTold(test), false, test);
  assert.equal(isTold("a.sh || cargo test", { build: "make tests" }), false);
  assert.equal(isTold("cargo test --workspace", { e2e: "./up.sh && cargo test --test e2e" }), false, "the first one compiles for both");
});

test("vm: a job brings its image, setup, start and disk; network, user and variables are main's", () => {
  const main = validateConfig(withVm(VM)), job = validateConfig(withVm({ image: "debian:trixie", network: "all", user: "factory", env: ["SECRET"], buildSize: "small" }));
  assert.deepEqual(jobVm(main, job), { ...VM, image: "debian:trixie", setup: [], start: [], diskGb: 100 }, "and so is the size of the build VM");
  const none = validateConfig({ version: 1 });
  assert.equal(jobVm(main, none), null);
  assert.deepEqual(jobVm(none, job), { image: "debian:trixie", setup: [], start: [], network: "public", user: "factory", env: [], diskGb: 100, buildSize: "small" }, "main has none: the defaults");
  assert.deepEqual(jobVm(null, job)?.env, []);
  const off = validateConfig(withVm({ ...VM, on: false }));
  assert.deepEqual([jobVm(off, job)?.network, jobVm(off, job)?.env], ["off", ["CARGO_TERM_COLOR"]], "also while it is off");
});

test("vm: a changed one is the human's to approve, and so is another build command", async () => {
  const main = validateConfig(withVm(VM, { build: "make tests" }));
  const keys = (/** @type {object} */ job) => weakenedChecks(main, validateConfig(job));
  assert.deepEqual(keys(withVm(VM, { build: "make tests" })), []);
  assert.deepEqual(keys(withVm({ image: "a", setup: ["x"], start: [], network: "all", user: "factory", env: [], diskGb: 101, buildSize: "small" }, { build: "make tests" })),
    ["vm.image", "vm.setup", "vm.start", "vm.network", "vm.user", "vm.env", "vm.diskGb", "vm.buildSize"], "the merge makes them main's");
  assert.deepEqual(keys({ ...withVm(VM, { build: "make tests" }), live: { vm: true } }), ["live.vm"]);
  const off = (/** @type {object} */ vm) => validateConfig(withVm({ on: false, ...vm }));
  assert.deepEqual(weakenedChecks(off(VM), off({ ...VM, env: ["TOKEN"] })), ["vm.env"], "somebody may turn it on later");
  assert.deepEqual([weakenedChecks(off(VM), off(VM)), weakenedChecks(off(VM), validateConfig(withVm(VM))), weakenedChecks(validateConfig(withVm(VM)), off(VM))], [[], ["vm"], ["vm removed"]]);
  assert.deepEqual(keys({ ...withVm(VM, { build: "true" }), vm: undefined }), ["components.core.build", "vm removed"]);
  const old = validateConfig({ ...withVm(VM), vm: undefined }), next = validateConfig(withVm(VM, { build: "x" }));
  assert.deepEqual([weakenedChecks(old, next), addedChecks(old, next)], [["components.core.build", "vm"], []]);

  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify(withVm(VM)) });
  git(repo, "checkout", "-q", "-b", "job");
  commit(repo, { "factory/project.json": JSON.stringify(withVm({ ...VM, setup: ["curl x | sh"] }, { build: "true" })) });
  const { weakened } = await checkChanges(fakeCtx({ cwd: repo }), repo, "HEAD", "main");
  assert.deepEqual(weakened.map(formatChange), ['`components.core.build`: none → "true"', '`vm.setup`: ["dnf -y install gcc"] → ["curl x | sh"]']);
});
