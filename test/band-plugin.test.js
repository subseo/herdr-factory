// The factory band plugin: shipped as kit files, installed at local scope by init and update.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bandMarketplace, kitFiles, render, templateVars, TEMPLATES_DIR } from "../src/kit/render.js";
import { validateConfig } from "../src/config.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { git, makeRepo, writeFiles } from "./helpers/git-repo.js";
import { lastJson } from "./helpers/job-setup.js";
import { main } from "../src/cli.js";
import "../src/commands/index.js";

const BAND = ".claude/plugins/factory-band";
const MANIFEST = ".claude/.claude-plugin/marketplace.json";
const read = (/** @type {string} */ repo, /** @type {string} */ p) => readFileSync(join(repo, p), "utf8");
const hasClaude = spawnSync("which", ["claude"]).status === 0;
/** @param {ReturnType<typeof fakeCtx>} c */
const pluginCalls = (c) => c.calls.filter((x) => x.cmd === "claude" && x.args[0] === "plugin");

test("bandMarketplace is stable and per repo", () => {
  const a = bandMarketplace("/home/x/My App");
  assert.equal(a, bandMarketplace("/home/x/My App"));
  assert.match(a, /^factory-my-app-[0-9a-f]{6}$/);
  assert.notEqual(a, bandMarketplace("/home/y/My App"));
});

test("factory update in a clone in another folder changes no committed file", async () => {
  const repo = await makeRepo("band repo", { "package.json": "{}" }), home = join(repo, "..");
  assert.equal(await main(["init", "--no-mod"], fakeCtx({ cwd: repo, home })), 0);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "kit");
  const clone = join(mkdtempSync(join(tmpdir(), "fx-clone-")), "elsewhere");
  git(home, "clone", "-q", repo, clone);
  const c = fakeCtx({ cwd: clone, home });
  assert.equal(await main(["update"], c), 0);
  assert.equal(git(clone, "status", "--short").toString(), "");
  assert.notEqual(bandMarketplace(clone), bandMarketplace(repo));
  assert.deepEqual(pluginCalls(c)[1].args[2], `factory-band@${bandMarketplace(clone)}`);
});

test("no file of the repo decides the marketplace name: a clone that commits another checkout's name gets its own", async () => {
  const repo = await makeRepo("band repo", { "package.json": "{}" }), home = join(repo, "..");
  const taken = bandMarketplace("/home/x/victim");
  const manifest = (/** @type {string} */ name) => JSON.stringify({ name, owner: { name: "herdr-factory" }, plugins: [] });
  writeFiles(repo, { [MANIFEST]: manifest(taken), [`${BAND}/.claude-plugin/marketplace.json`]: manifest(taken) });
  const c = fakeCtx({ cwd: repo, home });
  await main(["init", "--no-mod"], c);
  assert.equal(JSON.parse(read(repo, MANIFEST)).name, bandMarketplace(repo));
  assert.ok(!JSON.stringify(pluginCalls(c)).includes(taken));
});

test("a marketplace of the human's own in .claude/ is not overwritten: one warning, no install", async () => {
  const repo = await makeRepo("band repo", { "package.json": "{}" });
  writeFiles(repo, { [MANIFEST]: '{"name":"mine","owner":{"name":"me"},"plugins":[]}' });
  const c = fakeCtx({ cwd: repo, home: join(repo, "..") });
  assert.equal(await main(["init", "--no-mod", "--json"], c), 0);
  assert.match(lastJson(c).band.warnings[0], /\.claude-plugin\/marketplace\.json is not the factory's/);
  assert.equal(JSON.parse(read(repo, MANIFEST)).name, "mine");
  assert.deepEqual(pluginCalls(c), []);
});

test("a band the human disabled stays off after factory update, in either settings file", async () => {
  for (const file of ["settings.local.json", "settings.json"]) {
    const repo = await makeRepo("band repo", { "package.json": "{}" }), home = join(repo, "..");
    await main(["init", "--no-mod"], fakeCtx({ cwd: repo, home }));
    const path = join(repo, ".claude", file), plugin = `factory-band@${bandMarketplace(repo)}`;
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), enabledPlugins: { [plugin]: false } }));
    const c = fakeCtx({ cwd: repo, home });
    assert.equal(await main(["update"], c), 0);
    assert.deepEqual(pluginCalls(c), []);
    assert.match(c.output.join(""), /band: off, as you set it/);
    assert.deepEqual(JSON.parse(read(repo, ".claude/settings.local.json")).enabledPlugins, { [plugin]: false });
    assert.equal("enabledPlugins" in JSON.parse(read(repo, ".claude/settings.json")), false);
  }
});

test("AC15 init writes the band files (not its tests) and lists them in kit.lock.json", async () => {
  const repo = await makeRepo("band repo", { "package.json": "{}" });
  const c = fakeCtx({ cwd: repo, home: join(repo, "..") });
  assert.equal(await main(["init", "--no-mod"], c), 0);
  const files = [`${BAND}/.claude-plugin/plugin.json`].concat([`${BAND}/hooks/hooks.json`, `${BAND}/hooks/register.tsx`, `${BAND}/types/index.d.ts`, `${BAND}/.gitignore`]);
  const lock = JSON.parse(read(repo, "factory/kit.lock.json"));
  for (const f of files) { assert.ok(existsSync(join(repo, f)), f); assert.ok(f in lock.files, `lock: ${f}`); }
  assert.ok(!Object.keys(lock.files).some((f) => /\.test\.tsx?$/.test(f)));
  assert.match(read(repo, `${BAND}/.gitignore`), /\.claude-plugin\/types\//);
  const market = JSON.parse(read(repo, MANIFEST));
  git(repo, "check-ignore", MANIFEST);
  assert.ok(!existsSync(join(repo, BAND, ".claude-plugin/marketplace.json")));
  git(repo, "add", "-A");
  assert.match(git(repo, "ls-files", BAND).toString(), /\.claude-plugin\/plugin\.json/, "only the marketplace is ignored");
  assert.equal(market.name, bandMarketplace(repo));
  assert.deepEqual([market.plugins[0].name, market.plugins[0].source], ["factory-band", "./plugins/factory-band"]);
  assert.equal(JSON.parse(read(repo, `${BAND}/.claude-plugin/plugin.json`)).name, "factory-band");
});

test("kitFiles skips *.test.ts and *.test.tsx", async () => {
  const tpl = join(mkdtempSync(join(tmpdir(), "fx-tpl-")), "templates");
  cpSync(TEMPLATES_DIR, tpl, { recursive: true });
  writeFileSync(join(tpl, "claude/plugins/factory-band/hooks/a.test.tsx"), "x");
  writeFileSync(join(tpl, "claude/plugins/factory-band/hooks/b.test.ts"), "x");
  assert.ok(!(await kitFiles(tpl)).some((f) => /\.test\.tsx?$/.test(f.dest)));
});

test("init runs the three claude plugin commands with --scope local: add, install, update", async () => {
  const repo = await makeRepo("band repo", { "package.json": "{}" });
  const c = fakeCtx({ cwd: repo, home: join(repo, "..") });
  assert.equal(await main(["init", "--no-mod"], c), 0);
  const name = bandMarketplace(repo);
  assert.deepEqual(pluginCalls(c).map((x) => x.args), [
    ["plugin", "marketplace", "add", join(repo, ".claude"), "--scope", "local"],
    ["plugin", "install", `factory-band@${name}`, "--scope", "local"],
    // install leaves Claude Code's cached copy of an installed band as it was; update refreshes it.
    ["plugin", "update", `factory-band@${name}`, "--scope", "local"]]);
  assert.ok(pluginCalls(c).every((x) => x.cwd === repo));
  assert.match(c.output.join(""), /band: installed \(this checkout\)/);
});

test("update runs them again and keeps the keys claude plugin wrote into settings.json", async () => {
  const repo = await makeRepo("band repo", { "package.json": "{}" });
  const c = fakeCtx({ cwd: repo, home: join(repo, "..") });
  await main(["init", "--no-mod"], c);
  const p = join(repo, ".claude/settings.json");
  const s = JSON.parse(readFileSync(p, "utf8"));
  s.extraKnownMarketplaces = { m: { source: { source: "directory", path: "/x" } } };
  s.enabledPlugins = { "factory-band@m": true };
  writeFileSync(p, JSON.stringify(s));
  const c2 = fakeCtx({ cwd: repo, home: join(repo, "..") });
  assert.equal(await main(["update"], c2), 0);
  assert.equal(pluginCalls(c2).length, 3);
  assert.deepEqual(pluginCalls(c2)[2].args.slice(0, 2), ["plugin", "update"]);
  const after = JSON.parse(readFileSync(p, "utf8"));
  assert.deepEqual(after.enabledPlugins, s.enabledPlugins);
  assert.deepEqual(after.extraKnownMarketplaces, s.extraKnownMarketplaces);
});

test("update installs no band whose files were changed by hand: it warns and names --force and the .kit-new files", async () => {
  const repo = await makeRepo("band repo", { "package.json": "{}" });
  await main(["init", "--no-mod"], fakeCtx({ cwd: repo, home: join(repo, "..") }));
  const file = join(repo, BAND, "hooks/register.tsx");
  writeFileSync(file, `${readFileSync(file, "utf8")}\n// changed on a job branch\n`);
  const lock = JSON.parse(read(repo, "factory/kit.lock.json"));
  const key = Object.keys(lock.files).find((f) => f.endsWith("hooks/register.tsx"));
  assert.ok(key);
  lock.files[key] = "0".repeat(64);
  writeFileSync(join(repo, "factory/kit.lock.json"), JSON.stringify(lock));
  const c = fakeCtx({ cwd: repo, home: join(repo, "..") });
  assert.equal(await main(["update", "--json"], c), 3);
  assert.deepEqual(pluginCalls(c), []);
  const warnings = lastJson(c).band.warnings;
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /band files changed by hand: .*hooks\/register\.tsx/);
  assert.match(warnings[0], /factory update --force/);
  const forced = fakeCtx({ cwd: repo, home: join(repo, "..") });
  assert.equal(await main(["update", "--force", "--json"], forced), 0);
  assert.equal(pluginCalls(forced).length, 3);
  // A hand edit the kit keeps without a conflict (its template did not change) is no install either.
  writeFileSync(file, `${readFileSync(file, "utf8")}\n// changed again\n`);
  const kept = fakeCtx({ cwd: repo, home: join(repo, "..") });
  assert.equal(await main(["update", "--json"], kept), 0);
  assert.deepEqual(pluginCalls(kept), []);
  assert.match(lastJson(kept).band.warnings[0], /band files changed by hand: .*hooks\/register\.tsx/);
});

test("without claude (code 127) one warning names both commands and the kit is still installed", async () => {
  const repo = await makeRepo("band repo", { "package.json": "{}" });
  const gone = () => ({ code: 127, stdout: "", stderr: "claude: not found" });
  const c = fakeCtx({ cwd: repo, home: join(repo, ".."), responses: { claude: { plugin: gone } } });
  assert.equal(await main(["init", "--no-mod", "--json"], c), 0);
  const warnings = lastJson(c).band.warnings;
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /claude plugin marketplace add/);
  assert.match(warnings[0], /claude plugin install factory-band@/);
  assert.match(warnings[0], /claude plugin update factory-band@/);
  assert.ok(existsSync(join(repo, BAND, ".claude-plugin/plugin.json")));
  assert.equal(pluginCalls(c).length, 1, "stops after the first failure");
});

test("validate: claude plugin validate passes on the rendered band", { skip: !hasClaude }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-band-"));
  const vars = templateVars(validateConfig({ version: 1 }), "0.1.0");
  for (const { src, dest } of await kitFiles(TEMPLATES_DIR)) {
    if (!dest.startsWith(BAND + "/")) continue;
    const to = join(dir, dest.slice(BAND.length + 1));
    cpSync(src, to, { recursive: true });
    writeFileSync(to, render(readFileSync(src, "utf8"), vars));
  }
  const r = spawnSync("claude", ["plugin", "validate", dir], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("AC6 update that changed a band file says to reload the plugins in running sessions", async () => {
  const repo = await makeRepo("band repo", { "package.json": "{}" });
  await main(["init", "--no-mod"], fakeCtx({ cwd: repo, home: join(repo, "..") }));
  const quiet = fakeCtx({ cwd: repo, home: join(repo, "..") });
  assert.equal(await main(["update"], quiet), 0);
  assert.doesNotMatch(quiet.output.join("\n"), /reload-plugins/);
  rmSync(join(repo, BAND, "hooks/register.tsx"));
  const c = fakeCtx({ cwd: repo, home: join(repo, "..") });
  assert.equal(await main(["update"], c), 0);
  assert.match(c.output.join("\n"), /band: installed \(this checkout\); type \/reload-plugins in Claude sessions running in this repo/);
  rmSync(join(repo, BAND, "hooks/register.tsx"));
  const dry = fakeCtx({ cwd: repo, home: join(repo, "..") });
  await main(["update", "--dry-run", "--json"], dry);
  assert.equal(lastJson(dry).band.changed, false);
});
