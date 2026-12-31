// Which `rerun` factory offers for an e2e step, and why it offers none (queue settings spec, AC 7).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stepsFor, stepKey } from "../src/affected.js";
import { validateConfig } from "../src/config.js";
import { lastFailed, playwrightRun, withReruns } from "../src/last-failed.js";
import { writeFiles } from "./helpers/git-repo.js";

const DEPS = { devDependencies: { "@playwright/test": "^1.66.0" } };
/** package.json with these scripts. @param {Record<string, string>|string} scripts a string: the script e2e @param {object} [deps] */
const pkg = (scripts, deps = DEPS) => JSON.stringify({ name: "x", scripts: typeof scripts === "string" ? { e2e: scripts } : scripts, ...deps });
/** A folder with these files. @param {Record<string, string>} files */
function folderWith(files) {
  const dir = mkdtempSync(join(tmpdir(), "fx-rerun-"));
  writeFiles(dir, files);
  return dir;
}
/** As demo-vault's app/scripts/e2e.sh. */
const E2E_SH = `#!/usr/bin/env bash
# \`pnpm --dir app e2e\`: playwright test in its own network namespace.
set -euo pipefail
readonly setup='set -e
ip link set lo up
exec setpriv --inh-caps=-all --ambient-caps=-all -- "$@"'
readonly isolated=(unshare --net --map-current-user -- bash -c "$setup" e2e)
if reason="$("\${isolated[@]}" true 2>&1)"; then
  exec "\${isolated[@]}" playwright test "$@"
fi
echo "e2e: no own network namespace" >&2
exec playwright test "$@"
`;

test("queue AC7 the step's own command with --last-failed, in the form the package manager hands on", async () => {
  for (const [e2e, files, want] of /** @type {[string, Record<string, string>, string][]} */ ([
    ["pnpm --dir ui e2e", { "ui/package.json": pkg("playwright test"), "ui/playwright.config.ts": "export default { retries: 0 };\n" }, "pnpm --dir ui e2e --last-failed"],
    ["pnpm --dir app e2e", { "app/package.json": pkg("bash scripts/e2e.sh"), "app/scripts/e2e.sh": E2E_SH }, "pnpm --dir app e2e --last-failed"],
    ["pnpm -C ui run e2e --project=chromium", { "ui/package.json": pkg("playwright test") }, "pnpm -C ui run e2e --project=chromium --last-failed"],
    ["pnpm --dir=ui e2e", { "ui/package.json": pkg("vite build && NODE_ENV=test playwright test --workers 2") }, "pnpm --dir=ui e2e --last-failed"],
    ["pnpm e2e", { "package.json": pkg("./e2e.sh"), "e2e.sh": 'exec playwright test "$@"\n' }, "pnpm e2e --last-failed"],
    ["cd ui && npm run e2e", { "ui/package.json": pkg("playwright test") }, "cd ui && npm run e2e -- --last-failed"],
    ["npm --prefix ui run e2e -- --project=chromium", { "ui/package.json": pkg("playwright test") }, "npm --prefix ui run e2e -- --project=chromium --last-failed"],
    ["npm exec playwright test", { "package.json": pkg({}) }, "npm exec playwright test -- --last-failed"],
    ["npm exec -- playwright test e2e/a", { "package.json": pkg({}) }, "npm exec -- playwright test e2e/a --last-failed"],
    ["npx playwright test", { "package.json": pkg({}, { dependencies: DEPS.devDependencies }) }, "npx playwright test --last-failed"],
    ["pnpm playwright test", { "package.json": pkg({}) }, "pnpm playwright test --last-failed"],
    ["pnpm e2e --project a --workers=2 -g @fast", { "package.json": pkg("vite build && NODE_ENV=test pnpm exec playwright test --retries=1") }, "pnpm e2e --project a --workers=2 -g @fast --last-failed"],
    ["pnpm e2e", { "package.json": pkg({ build: "vite build", pree2e: "playwright install && pnpm build", e2e: "pnpm build && playwright test" }) }, "pnpm e2e --last-failed"],
    ["pnpm e2e", { "package.json": pkg("playwright test"), "playwright.config.ts": 'import { a } from "node:path";\nimport {\n  defineConfig,\n} from "@playwright/test";\nimport { port } from "./e2e/port";\nimport base from "./base.js";\nimport type { Reporter } from "@playwright/test/reporter";\nimport { devices } from "playwright";\nexport default defineConfig({ ...base });\n',
      "e2e/port.ts": 'import { x } from "../lib";\n', "lib/index.ts": "export const x = 1;\n", "base.ts": "export default { retries: 0 };\n" }, "pnpm e2e --last-failed"],
    ["pnpm e2e", { "package.json": pkg("playwright test", { devDependencies: { "@playwright/test": "catalog:" } }), "node_modules/@playwright/test/package.json": '{ "version": "1.63.0" }' }, "pnpm e2e --last-failed"],
    ["pnpm --dir ui exec playwright test ", { "ui/package.json": pkg({}) }, "pnpm --dir ui exec playwright test --last-failed"],
  ])) assert.deepEqual(await lastFailed(folderWith(files), e2e), { command: want }, e2e);
});

test("queue AC7 no offer, with the reason, when a list could miss tests or the flag would not arrive", async () => {
  const PLAYS = { "package.json": pkg("playwright test") };
  for (const [e2e, files, why] of /** @type {[string, Record<string, string>, RegExp][]} */ ([
    ["pnpm --dir ui build && pnpm --dir ui e2e", {}, /^the step is more than one plain command$/],
    ["pnpm e2e | tail -5", PLAYS, /^the step is more than one plain command$/],
    ["pnpm e2e --grep 'a b'", PLAYS, /^the step is more than one plain command$/],
    ["CI=1 $PM e2e", PLAYS, /^the step is more than one plain command$/],
    ["pnpm e2e\nrm x", PLAYS, /^the step is more than one plain command$/],
    ["yarn e2e", PLAYS, /^only pnpm, npm and npx are known here$/],
    ["make e2e", PLAYS, /^only pnpm, npm and npx are known here$/],
    ["npm e2e", PLAYS, /^"e2e" is not known here$/],
    ["pnpm --filter ui e2e", PLAYS, /^"--filter" is not known here$/],
    ["npx cypress run", PLAYS, /^"cypress" is not known here$/],
    ["pnpm run", PLAYS, /^the step names no script$/],
    ["pnpm e2e -- --project=x", PLAYS, /^with -- a rerun could miss tests$/],
    ["pnpm e2e", { "package.json": pkg("playwright test a && playwright test b") }, /^the script e2e starts Playwright more than once$/],
    ["pnpm e2e", { "package.json": pkg({ e2e: "playwright test", poste2e: "playwright test smoke" }) }, /^the script e2e starts Playwright more than once$/],
    ["pnpm e2e", { "package.json": pkg("playwright test && node report.js") }, /^Playwright is not the last command of the script e2e$/],
    ["pnpm e2e", { "package.json": pkg("playwright test || true") }, /^Playwright is not the last command of the script e2e$/],
    ["pnpm e2e", { "package.json": pkg("start-server-and-test dev 3000 'playwright test'") }, /^Playwright is not the last command of the script e2e$/],
    ["pnpm e2e", { "package.json": pkg("pnpm run e2e:all") }, /^the script e2e does not start "playwright test" itself$/],
    ["pnpm e2e", { "package.json": pkg("bash run.sh"), "run.sh": "exec playwright test\n" }, /^run\.sh must start Playwright with exec, plain options and "\$@" on every line that does$/],
    ["pnpm e2e", { "package.json": pkg("bash run.sh"), "run.sh": 'playwright test "$@"\nplaywright test "$@"\n' }, /^run\.sh must start Playwright with exec/],
    ["pnpm e2e", { "package.json": pkg("bash run.sh"), "run.sh": 'exec playwright test "$@" || true\n' }, /^run\.sh must start Playwright with exec/],
    ["pnpm e2e", { "package.json": pkg("bash run.sh"), "run.sh": "# exec playwright test\nmake\n" }, /^run\.sh does not start "playwright test" itself$/],
    ["pnpm e2e", { "package.json": pkg("bash run.sh") }, /^run\.sh cannot be read$/],
    ["pnpm e2e", { "package.json": pkg("bash ../run.sh") }, /^\.\.\/run\.sh is outside the repo$/],
    ["pnpm e2e -x", PLAYS, /^with -x a rerun could miss tests$/],
    ["pnpm e2e", { "package.json": pkg("playwright test --max-failures=3") }, /^with --max-failures a rerun could miss tests$/],
    ["pnpm e2e", { "package.json": pkg("bash run.sh"), "run.sh": 'exec playwright test -x "$@"\n' }, /^with -x a rerun could miss tests$/],
    ["pnpm e2e", { ...PLAYS, "playwright.config.mjs": "export default { maxFailures: process.env.CI ? 5 : 0 };\n" }, /^playwright\.config\.mjs has maxFailures: a rerun could miss tests$/],
    ...['exec playwright test "--max-failures=1" "$@"', "exec playwright test '-x' \"$@\"", 'FLAGS="-x"\nexec playwright test $FLAGS "$@"', 'args=(--workers=2 --max-failures=1)\nexec playwright test "${args[@]}" "$@"',
      'run() {\n  exec playwright test "$@"\n}\nrun -x "$@"', 'set -- -x "$@"\nexec playwright test "$@"', 'shift\nexec playwright test "$@"']
      .map((sh) => /** @type {[string, Record<string, string>, RegExp]} */ (["pnpm e2e", { "package.json": pkg("bash run.sh"), "run.sh": `${sh}\n` }, /^run\.sh (must start Playwright with exec, plain options and "\$@" on every line that does|changes its arguments or its folder before Playwright starts, or runs another shell file)$/])),
    ["pnpm e2e -xj2", PLAYS, /^with -xj2 a rerun could miss tests$/],
    ["pnpm e2e", { "package.json": pkg("playwright test -cother.config.ts") }, /^with -cother\.config\.ts a rerun could miss tests$/],
    ["pnpm e2e", { "package.json": pkg("cd e2e && playwright test"), "e2e/playwright.config.ts": "export default { maxFailures: 1 };\n" }, /^the script e2e changes its folder before Playwright starts$/],
    ["pnpm e2e", { "package.json": pkg("pnpm --dir e2e exec playwright test") }, /^what stands before "playwright test" in the script e2e is not known here$/],
    ["pnpm e2e", { "package.json": pkg("make x; playwright test") }, /^what stands before "playwright test" in the script e2e is not known here$/],
    ["pnpm e2e", { "package.json": pkg("bash run.sh"), "run.sh": 'cd "$(dirname "$0")/.."\nexec playwright test "$@"\n' }, /^run\.sh changes its arguments or its folder before Playwright starts, or runs another shell file$/],
    ["pnpm e2e", { "package.json": pkg({ smoke: "playwright test smoke", e2e: "pnpm smoke && playwright test" }) }, /^the script e2e starts Playwright more than once$/],
    ["pnpm e2e", { "package.json": pkg({ smoke: "playwright test smoke", all: "pnpm smoke", pree2e: "npm run all", e2e: "playwright test" }) }, /^the script e2e starts Playwright more than once$/],
    ...["maxFailures: 1", "globalTimeout: 60_000", "shard: { total: 2, current: 1 }"].map((line) => /** @type {[string, Record<string, string>, RegExp]} */ (["pnpm e2e", { ...PLAYS,
      "playwright.config.ts": 'import base from "./cfg/base";\nexport default { ...base };\n', "cfg/base.ts": `export default { ${line} };\n` }, new RegExp(`^cfg/base\\.ts has ${line.split(":")[0]}: a rerun could miss tests$`)])),
    ["pnpm e2e", { ...PLAYS, "playwright.config.ts": 'export { default } from "@acme/playwright";\n' }, /^playwright\.config\.ts imports "@acme\/playwright", which is not read here$/],
    ["pnpm e2e", { ...PLAYS, "playwright.config.ts": 'const base = require("./gone");\n' }, /^playwright\.config\.ts imports "\.\/gone", which is not read here$/],
    ["pnpm e2e", { ...PLAYS, "playwright.config.ts": 'import x from "../../x";\n' }, /^\.\.\/\.\.\/x is outside the repo$/],
    ...["^1.62.1", "1.60.0", "latest", "^1.66.0 || ^1.50.0", "1"].map((v) => /** @type {[string, Record<string, string>, RegExp]} */ (["pnpm e2e", { "package.json": pkg("playwright test", { devDependencies: { "@playwright/test": v } }) },
      /^Playwright 1\.63 or newer is needed: an older one does not list tests that never ran$/])),
    ["pnpm e2e", { "package.json": pkg("playwright test", { devDependencies: { "@playwright/test": "^1.60.0" } }), "node_modules/@playwright/test/package.json": '{ "version": "1.62.1" }' }, /^Playwright 1\.63 or newer/],
    ...['exec pnpm --dir e2e exec playwright test "$@"', 'exec env -C e2e playwright test "$@"', 'exec "$RUNNER" playwright test "$@"']
      .map((sh) => /** @type {[string, Record<string, string>, RegExp]} */ (["pnpm e2e", { "package.json": pkg("bash run.sh"), "run.sh": `${sh}\n` }, /^run\.sh must start Playwright with exec, plain options/])),
    ...["source ./common.sh", ". ./common.sh", 'set -e -- -x "$@"', "set a b", "if true; then set -- -x; fi", "x=(env -C e2e)", "bash smoke.sh", "./smoke.sh || true", "("]
      .map((line) => /** @type {[string, Record<string, string>, RegExp]} */ (["pnpm e2e", { "package.json": pkg("bash run.sh"), "run.sh": `${line}\nexec playwright test "$@"\n` },
        /^run\.sh changes its arguments or its folder before Playwright starts, or runs another shell file$/])),
    ["pnpm e2e", { "package.json": pkg({ smoke: "playwright test smoke", e2e: "bash run.sh" }), "run.sh": 'pnpm smoke\nexec playwright test "$@"\n' }, /^the script e2e starts Playwright more than once$/],
    ...["const base = require(`./cfg/${process.env.TARGET}`);", "const base = require(file);", 'const base = await import("./cfg/" + name);']
      .map((line) => /** @type {[string, Record<string, string>, RegExp]} */ (["pnpm e2e", { ...PLAYS, "playwright.config.ts": `${line}\nexport default base;\n` }, /^playwright\.config\.ts imports a file whose name is not written there$/])),
    ["pnpm e2e", { ...PLAYS, "playwright.config.ts": "export default {\n  /* stop early */ maxFailures: 1,\n};\n" }, /^playwright\.config\.ts has maxFailures/],
    ["pnpm e2e", { ...PLAYS, "playwright.config.ts": 'export default JSON.parse(readFileSync("e2e.json", "utf8"));\n' }, /^playwright\.config\.ts has readFileSync/],
    ["pnpm e2e", { ...PLAYS, "playwright.config.ts": 'import base from "./base";\nexport default base;\n', "base.ts": "export default {};\n", "base.js": "module.exports = { maxFailures: 1 };\n" }, /^base\.js has maxFailures/],
    ["npm --prefix ui exec playwright test", { "ui/package.json": pkg({}), "playwright.config.ts": "export default { maxFailures: 1 };\n" }, /^npm exec does not run in "ui"$/],
    ["pnpm playwright test", { "package.json": pkg({ playwright: "playwright test -x" }) }, /^package\.json has a script called playwright$/],
    ["npm run e2e -w ui", { ...PLAYS, "ui/package.json": pkg("playwright test -x") }, /^npm takes "-w" for itself there$/],
    ["npm run e2e --prefix ui -- --project=a", { ...PLAYS, "ui/package.json": pkg("playwright test -x") }, /^npm takes "--prefix" for itself there$/],
    ["npm exec playwright test --project=a", PLAYS, /^npm takes "--project=a" for itself there$/],
    ["pnpm e2e --config=ci.config.ts", PLAYS, /^with --config a rerun could miss tests$/],
    ["pnpm e2e", { "package.json": pkg("playwright test -c ci.config.ts") }, /^with -c a rerun could miss tests$/],
    ...["--pass-with-no-tests", "--global-timeout=9", "--shard=1/2", "--only-changed=main", "--test-list=a.txt", "--test-list-invert=a.txt", "--debug", "--ui"]
      .map((o) => /** @type {[string, Record<string, string>, RegExp]} */ ([`pnpm e2e ${o}`, PLAYS, new RegExp(`^with ${o.split("=")[0]} a rerun could miss tests$`)])),
    ["pnpm e2e --last-failed", PLAYS, /^with --last-failed a rerun could miss tests$/],
    ["pnpm --dir web e2e", {}, /^web\/package\.json cannot be read$/],
    ["pnpm e2e", { "package.json": "{ // broken" }, /^package\.json cannot be read$/],
    ["pnpm e2e", { "package.json": "[]" }, /^package\.json has no @playwright\/test$/],
    ["pnpm e2e", { "package.json": pkg("vitest run", { devDependencies: { vitest: "4" } }) }, /^package\.json has no @playwright\/test$/],
    ["pnpm e2e:ci", PLAYS, /^package\.json has no script "e2e:ci"$/],
    ["pnpm toString", PLAYS, /^package\.json has no script "toString"$/],
    ["pnpm --dir ../other e2e", PLAYS, /^\.\.\/other is outside the repo$/],
    ["cd /srv/ui && pnpm e2e", PLAYS, /^\/srv\/ui is outside the repo$/],
  ])) {
    const r = await lastFailed(folderWith(files), e2e);
    assert.equal(r.command, undefined, `${e2e}: ${r.command}`);
    assert.match(r.why ?? "", why, e2e);
  }
});

test("queue AC7 a linked package.json, script or Playwright config is not read", async () => {
  for (const [name, text, why] of [["package.json", pkg("playwright test"), "package.json cannot be read"], ["run.sh", 'exec playwright test "$@"\n', "run.sh cannot be read"],
    ["playwright.config.ts", "export default {};\n", "playwright.config.ts cannot be read"]]) {
    const repo = folderWith({ "package.json": pkg("bash run.sh"), "run.sh": 'exec playwright test "$@"\n' });
    assert.equal((await lastFailed(repo, "pnpm e2e")).command, "pnpm e2e --last-failed");
    writeFiles(repo, { "real.txt": text });
    rmSync(join(repo, name), { force: true });
    symlinkSync(join(repo, "real.txt"), join(repo, name));
    assert.deepEqual(await lastFailed(repo, "pnpm e2e"), { why });
  }
});

const FULL = "a --full check repeats everything";
/** What repeats the test and the e2e step of the component ui: [rerun, why] each. @param {unknown} rerun @param {boolean} full @param {string} [dir] @param {string} [e2e] */
async function repeats(rerun, full, dir = folderWith({ "package.json": pkg("playwright test") }), e2e = "pnpm e2e") {
  const config = validateConfig({ version: 1, gate: ["g"], components: { ui: { paths: ["ui/**"], setup: "s", gate: ["g"], test: "t", e2e, rerun } } });
  const before = stepsFor(config, ["ui"], { full }), { steps, why } = await withReruns(dir, config, before, full);
  assert.deepEqual(steps.map(({ rerun: _, ...st }) => st), before.map(({ rerun: _, ...st }) => st));
  for (const st of steps.slice(0, 3)) assert.deepEqual(["rerun" in st, why.has(stepKey(st))], [false, false], st.kind);
  const at = (/** @type {number} */ i) => [steps[i].rerun, why.get(stepKey(steps[i]))];
  assert.equal(steps.length, 5);
  return { test: at(3), e2e: at(4) };
}

test("auto-rerun AC1 AC2 AC6 each step of a check gets its own command, the one that fits, or why the whole step runs again", async () => {
  const fits = "pnpm e2e --last-failed --trace retain-on-failure", none = [undefined, undefined];
  for (const [rerun, inJob, full] of /** @type {[unknown, object, object][]} */ ([
    [undefined, { test: none, e2e: [fits, undefined] }, { test: none, e2e: [undefined, FULL] }],
    [{ e2e: "mine" }, { test: none, e2e: ["mine", undefined] }, { test: none, e2e: ["mine", FULL] }],
    [{ e2e: null }, { test: none, e2e: none }, { test: none, e2e: none }],
    [{ test: "red" }, { test: ["red", undefined], e2e: [fits, undefined] }, { test: ["red", FULL], e2e: [undefined, FULL] }],
    [{ test: "red", e2e: null }, { test: ["red", undefined], e2e: none }, { test: ["red", FULL], e2e: none }],
  ])) {
    assert.deepEqual(await repeats(rerun, false), inJob, `${JSON.stringify(rerun)} during a job`);
    assert.deepEqual(await repeats(rerun, true), full, `${JSON.stringify(rerun)} --full`);
  }
});

test("auto-rerun AC6 no command fits, also with a broken or linked package.json: the reason, never an error", async () => {
  const linked = folderWith({ "real.json": pkg("playwright test") });
  symlinkSync("real.json", join(linked, "package.json"));
  for (const [dir, e2e, why] of /** @type {[string|undefined, string|undefined, RegExp][]} */ ([
    [undefined, "make e2e", /^only pnpm, npm and npx are known here$/],
    [folderWith({ "package.json": "{ broken" }), undefined, /^package\.json cannot be read$/],
    [linked, undefined, /^package\.json cannot be read$/],
    [join(tmpdir(), "fx-not-there"), undefined, /^package\.json cannot be read$/],
  ])) {
    const { e2e: [rerun, said] } = await repeats(undefined, false, dir, e2e);
    assert.equal(rerun, undefined);
    assert.match(String(said), why);
  }
});

test("auto-rerun two components, one off: each e2e step is decided alone", async () => {
  const ui = { paths: ["ui/**"], e2e: "pnpm e2e" };
  const config = validateConfig({ version: 1, components: { ui, web: { ...ui, paths: ["web/**"], rerun: { e2e: null } } } });
  const { steps } = await withReruns(folderWith({ "package.json": pkg("playwright test") }), config, stepsFor(config, ["ui", "web"], { full: false }), false);
  assert.deepEqual(steps.map((st) => [st.component, st.rerun]), [["ui", "pnpm e2e --last-failed --trace retain-on-failure"], ["web", undefined]]);
});

test("pick options reach Playwright as the package manager hands them on; without a command that is known there is no way", async () => {
  for (const [e2e, files, want] of /** @type {[string, Record<string, string>, string][]} */ ([
    ["pnpm --dir ui e2e", { "ui/package.json": pkg("playwright test") }, "pnpm --dir ui e2e --a b"],
    ["cd ui && npm run e2e", { "ui/package.json": pkg("playwright test") }, "cd ui && npm run e2e -- --a b"],
    ["npm exec -- playwright test e2e/a", { "package.json": pkg({}) }, "npm exec -- playwright test e2e/a --a b"],
  ])) {
    const run = await playwrightRun(folderWith(files), e2e);
    assert.equal(run.add?.("--a b"), want);
    assert.deepEqual(run.packages, ["@playwright/test"]);
  }
  // A package of the workspace is this repo's own code: a spec that imports it must not count as one that does not.
  const deps = { "@playwright/test": "^1.66.0", "@my/shared": "workspace:*", kit: "link:../kit", axe: "^4.0.0" };
  assert.deepEqual((await playwrightRun(folderWith({ "package.json": JSON.stringify({ devDependencies: deps }) }), "pnpm exec playwright test")).packages, ["@playwright/test", "axe"]);
  assert.deepEqual(await playwrightRun(folderWith({}), "make e2e"), { why: "only pnpm, npm and npx are known here" });
});

test("pick each Playwright step of a check is known, also in a --full check and with a rerun of its own or none", async () => {
  const dir = folderWith({ "package.json": pkg("playwright test") }), ui = { paths: ["ui/**"], e2e: "pnpm e2e", test: "pnpm e2e" };
  const config = validateConfig({ version: 1, components: { ui, web: { ...ui, rerun: { e2e: null } }, own: { ...ui, rerun: { e2e: "mine" } }, app: { ...ui, e2e: "make e2e" } } });
  for (const full of [false, true]) {
    const { players } = await withReruns(dir, config, stepsFor(config, ["ui", "web", "own", "app"], { full }), full);
    assert.deepEqual([...players.keys()], ["ui", "web", "own"].map((component) => stepKey({ component, kind: "e2e", command: "pnpm e2e" })));
    assert.equal([...players.values()][0].add("--trace on"), "pnpm e2e --trace on");
  }
});
