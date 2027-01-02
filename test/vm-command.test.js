// factory vm: a project's checks move into VMs step by step (AC13, AC17), and what doctor and factory init say about it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { validateConfig } from "../src/config.js";
import { vmFor } from "../src/detect/vm.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { commit, git, makeRepo } from "./helpers/git-repo.js";
import { lastJson } from "./helpers/job-setup.js";
import { installMsb } from "./helpers/vm-setup.js";

const msb = installMsb();
/** @param {Record<string, string>} files @param {object} components @param {object} [more] */
async function project(files, components, more = {}) {
  const repo = await makeRepo("vm", { ".gitignore": "factory/jobs/\n", ...files, "factory/project.json": `${JSON.stringify({ version: 1, mainBranch: "main", components, ...more }, null, 2)}\n` });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const ctx = (/** @type {object} */ over = {}) => fakeCtx({ cwd: repo, home, env: {}, ...over });
  return { repo, home, ctx,
    /** @param {string[]} args @param {number} [code] */
    async run(args, code = 0) {
      const c = ctx();
      assert.equal(await main([...args, "--json"], c), code, [...c.output, ...c.errors].join("\n"));
      return lastJson(c);
    },
    /** What a person reads. @param {string[]} args @param {number} code */
    async text(args, code) {
      const c = ctx();
      assert.equal(await main(args, c), code);
      return c.output.join("\n");
    },
    vm: () => JSON.parse(readFileSync(join(repo, "factory/project.json"), "utf8")).vm,
    found: async () => (await vmFor(ctx(), repo, validateConfig({ version: 1, components }))) };
}
const all = (/** @type {{vm: {setup: string[]}}} */ { vm }) => vm.setup.join("\n");

test("AC17 a Rust repo gets its toolchain, the libraries of its crates and its linker", async () => {
  const s = await project({ "Cargo.toml": "[workspace]\n", "Cargo.lock": '[[package]]\nname = "openssl-sys"\n\n[[package]]\nname = "webkit2gtk-sys"\n', "tests/a.rs": 'Command::new("shellcheck")', "scripts/x.sh": "cat a | jq .b\n# a gawk\n", "rust-toolchain.toml": '[toolchain]\nchannel = "1.90.0"\n', ".cargo/config.toml": 'rustflags = ["-C", "link-arg=-fuse-ld=mold"]\n' },
    { core: { paths: ["**"], test: "cargo test --workspace" } });
  const found = await s.found();
  assert.equal(found.vm.on, false);
  assert.match(all(found), /apt-get install .*git .* jq shellcheck libssl-dev libwebkit2gtk-4\.1-dev mold/);
  assert.match(all(found), /rustup\.rs .*--default-toolchain 1\.90\.0 -c rustfmt -c clippy/);
  assert.doesNotMatch(all(found), /node|podman|gawk/);
});

test("AC17 a Node repo with Playwright gets its Node, its package manager and the browsers of the locked version", async () => {
  const s = await project({ ".nvmrc": "v24.8.0\n", "package.json": JSON.stringify({ packageManager: "pnpm@10.28.2+sha512.abc" }), "ui/package.json": JSON.stringify({ devDependencies: { "@playwright/test": "^1.50.0" } }),
    "pnpm-lock.yaml": "  '@playwright/test@1.57.0':\n", "ui/playwright.config.ts": "projects: [{ use: devices['Desktop Firefox'], name: 'firefox' }]" },
  { ui: { paths: ["ui/**"], setup: "pnpm install", e2e: "cd ui && pnpm exec playwright test" } });
  const found = await s.found();
  assert.match(all(found), /latest-v24\.x/);
  assert.match(all(found), /^npm install -g pnpm@10\.28\.2$/m);
  assert.match(all(found), /^npx -y playwright@1\.57\.0 install --with-deps chromium firefox$/m);
  assert.deepEqual(found.notes, []);
});

test("AC17 Python, Go and containers; nothing of a version file gets into a command as it is", async () => {
  const py = await (await project({ "pyproject.toml": "[project]\n", "uv.lock": "x\n" }, { app: { paths: ["**"], setup: "uv sync", test: "uv run pytest" } })).found();
  assert.match(all(py), /python3-venv/);
  assert.match(all(py), /astral\.sh\/uv/);
  const go = await (await project({ "go.mod": "module x\n\ngo 1.24\n\nrequire github.com/testcontainers/testcontainers-go v0.40\n" }, { app: { paths: ["**"], test: "go test ./..." } })).found();
  assert.match(all(go), /go1\.24\.0\.linux/);
  assert.match(all(go), /apt-get install .* podman/);
  assert.match(all(go), /apt-get install .* podman nftables aardvark-dns/);
  // Podman with CONTAINER_HOST is a client and starts no service; what a saved disk still has in /run is of a service that ended.
  assert.match(go.vm.start?.[0] ?? "", /^rm -rf \/run\/podman\.sock .*env -u CONTAINER_HOST podman system service .* info .*chmod 666/);
  assert.match(go.notes.join("\n"), /env -u CONTAINER_HOST podman pull <image>/);
  const bad = await (await project({ "rust-toolchain": "x;reboot\n", "Cargo.toml": "[package]\n", "package.json": JSON.stringify({ packageManager: "pnpm@1;reboot" }) }, { a: { paths: ["**"], test: "pnpm test" } })).found();
  assert.doesNotMatch(all(bad), /reboot/);
  validateConfig({ version: 1, vm: bad.vm });
});

test("a test step with cargo test inside a longer command has no warm build: init, try and doctor say what to set", async () => {
  const wrapped = { paths: ["**"], test: "true || { cargo test --workspace; }" }, told = /core: .*components\.<name>\.build/;
  const s = await project({ "src/a.ts": "a\n" }, { core: wrapped, simple: { paths: ["x/**"], test: "cargo test -p x" }, ready: { ...wrapped, build: "true" }, web: { paths: ["y/**"], test: "pnpm test" } });
  assert.match((await s.found()).notes.join("\n"), told);
  assert.doesNotMatch((await s.found()).notes.join("\n"), /simple|ready|web/);
  const t = await project({ "src/a.ts": "a\n" }, { core: wrapped }, { vm: { image: "debian:trixie" } });
  assert.match(await t.text(["vm", "try"], 0), told);
  assert.match((await t.run(["doctor"], 3)).hints.join("\n"), told);
  const plain = await project({ "src/a.ts": "a\n" }, { core: { paths: ["**"], test: "true" } }, { vm: { image: "debian:trixie" } });
  assert.doesNotMatch((await plain.run(["doctor"], 3)).hints.join("\n"), /warm build/);
});

const SMALL = { core: { paths: ["src/**"], gate: ["true"], test: "test -f src/a.ts" }, ui: { paths: ["ui/**"], setup: "true", test: "test -f ui/tool" } };

test("AC13 AC17 init writes vm that is off, try runs every step of main in VMs, on lets the checks use them", async () => {
  const s = await project({ "src/a.ts": "a\n" }, SMALL);
  assert.equal((await s.run(["vm", "try"], 2)).error.includes("factory vm init"), true);
  await s.run(["vm", "init"]);
  assert.equal(s.vm().on, false);
  assert.equal(git(s.repo, "status", "--porcelain"), "");
  await s.run(["vm", "init"], 3);
  // What installs tools is never run by a test: the fake runs commands on this machine.
  commit(s.repo, { "factory/project.json": `${JSON.stringify({ version: 1, mainBranch: "main", components: SMALL, vm: { on: false, image: "debian:trixie", setup: ["true"] } }, null, 2)}\n` });
  const red = await s.run(["vm", "try"], 1);
  assert.deepEqual(red.steps.filter((/** @type {any} */ st) => st.code !== 0).map((/** @type {any} */ st) => st.component), ["ui"]);
  assert.match(readFileSync(red.log, "utf8"), /test -f ui\/tool/);
  assert.match(await s.text(["vm", "try"], 1), /a tool that is missing or has another version than on this machine goes into vm\.setup/);
  commit(s.repo, { "ui/tool": "x\n" });
  assert.equal((await s.run(["vm", "try"])).ok, true);
  assert.deepEqual(msb.vms(), []);
  assert.deepEqual((await s.run(["vm"])).layers.map((/** @type {any} */ l) => l.kind), ["tools", "base"]);
  const shown = s.ctx();
  await main(["vm"], shown);
  assert.match(shown.output.join("\n"), /layer tools: a disk of .*\nlayer base [0-9a-f]{7}: a disk of /);
  await s.run(["vm", "on"]);
  assert.equal(s.vm().on, undefined);
  assert.equal((await s.run(["vm", "on"])).commit, null);
  await s.run(["vm", "off"]);
  assert.equal(validateConfig(JSON.parse(readFileSync(join(s.repo, "factory/project.json"), "utf8"))).vm, null);
  assert.equal((await s.run(["vm", "clean"])).inUse, 0);
  assert.deepEqual((await s.run(["vm"])).layers, []);
  await s.run(["vm", "fly"], 2);
});

test("AC13 without msb: on, try and build stop with the command that helps, and doctor says it", async () => {
  const s = await project({ "src/a.ts": "a\n" }, SMALL, { vm: { on: false, image: "debian:trixie" }, minFreeGb: 4, tempInRam: true, queues: { long: { slots: 3 }, mid: { slots: 2 } } });
  process.env.FAKE_MSB_VERSION = "0.7.1";
  try {
    for (const sub of ["on", "try", "build", "clean"]) assert.match((await s.run(["vm", sub], 3)).error, /msb 0\.7\.1 is not microsandbox 0\.8/);
    const doctor = await s.run(["doctor"], 3);
    assert.match(doctor.hints.join("\n"), /vm in factory\/project\.json is off.*msb 0\.7\.1/);
  } finally { delete process.env.FAKE_MSB_VERSION; }
  await s.run(["vm", "on"]);
  const doctor = await s.run(["doctor"], 3), vm = doctor.checks.find((/** @type {any} */ c) => c.name.startsWith("microVMs"));
  assert.deepEqual(vm, { name: "microVMs (16 cores, 31 GB)", ok: true, hint: "" });
  assert.match(doctor.hints.join("\n"), /minFreeGb, queues\.long\.slots in factory\/project\.json have no effect on checks in VMs/);
});

test("AC13 factory init writes vm, still off, only where VMs can run", async () => {
  const repo = await makeRepo("fresh", { "package.json": JSON.stringify({ scripts: { test: "true" } }) }), home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const init = async (/** @type {string} */ at, /** @type {object} */ over) => {
    const c = fakeCtx({ cwd: at, home, env: {}, ...over });
    await main(["init", "--no-mod", "--json"], c);
    return { r: lastJson(c), raw: JSON.parse(readFileSync(join(at, "factory/project.json"), "utf8")) };
  };
  const { r, raw } = await init(repo, {});
  assert.deepEqual([raw.vm.on, raw.vm.image, "vmOff" in raw], [false, "debian:trixie", false]);
  assert.match(r.notes.join("\n"), /factory vm try, then factory vm on/);
  const other = await makeRepo("no-kvm", { "package.json": JSON.stringify({ scripts: { test: "true" } }) });
  assert.equal((await init(other, { machine: { kvm: false } })).raw.vm, undefined);
});
