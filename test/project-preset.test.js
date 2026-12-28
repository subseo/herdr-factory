// factory settings --preset <name> --project: one preset for a repo's new jobs, before the machine's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { makeRepo } from "./helpers/git-repo.js";
import { lastJson } from "./helpers/job-setup.js";
import { DEEPSEEK, GPT, MIXED, writePresets, writeSettingsFile } from "./helpers/presets.js";

const NAME = "Claude + Codex";

/** A factory repo with an empty board, a home with presets; the machine's active preset is GPT. */
async function setup() {
  const repo = await makeRepo("app", { "factory/project.json": '{"version":1}', "factory/.gitignore": "board.json\njobs/\nlog/\n", "CLAUDE.md": "x\n" });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  writePresets(home, { presets: { ...GPT.presets, ...DEEPSEEK.presets, ...MIXED.presets } });
  writeSettingsFile(home, { pi: false, preset: "GPT" });
  const file = join(repo, "factory/board.json");
  const board = () => JSON.parse(readFileSync(file, "utf8"));
  const run = async (/** @type {string[]} */ args, /** @type {object} */ opts = {}) => {
    const c = fakeCtx({ cwd: repo, home, ...opts });
    const code = await main([...args, "--json"], c);
    return { c, code, data: code === 0 || c.output.length ? lastJson(c) : null, text: [...c.output, ...c.errors].join("\n") };
  };
  return { repo, home, file, board, run };
}
const set = (/** @type {Awaited<ReturnType<typeof setup>>} */ s, name = NAME) => s.run(["settings", "--preset", name, "--project"]);

test("--project stores the preset on the board, default removes it; the machine's stays", async () => {
  const s = await setup();
  const machine = readFileSync(join(s.home, ".config/factory/settings.json"), "utf8");
  const r = await set(s);
  assert.equal(r.code, 0, r.text);
  assert.deepEqual([r.data.changed, r.data.preset, r.data.projectPreset], [true, "GPT", NAME]);
  assert.equal(s.board().preset, NAME);
  assert.equal((await set(s)).data.changed, false);
  assert.equal((await s.run(["settings"])).data.projectPreset, NAME);
  assert.equal((await set(s, "default")).data.projectPreset, null);
  assert.ok(!("preset" in s.board()));
  assert.equal(readFileSync(join(s.home, ".config/factory/settings.json"), "utf8"), machine);
});

test("--project refuses and changes nothing: unknown name, pi off, no --preset, no factory repo, not the manager", async () => {
  const s = await setup();
  assert.equal((await set(s, "Nope")).code, 2);
  assert.equal((await set(s, "DeepSeek")).code, 3);
  assert.equal((await s.run(["settings", "--project"])).code, 2);
  assert.equal((await s.run(["settings", "--resume", "on", "--project"])).code, 2);
  assert.ok(!existsSync(s.file));
  const plain = await makeRepo("plain", { "a.txt": "x" });
  assert.equal(await main(["settings", "--preset", NAME, "--project"], fakeCtx({ cwd: plain, home: s.home })), 2);
  assert.ok(!existsSync(join(plain, "factory")));
  writeFileSync(s.file, JSON.stringify({ managerAddress: "tm" }));
  const lead = await s.run(["settings", "--preset", NAME, "--project"], { env: { HC_TERMINAL_ID: "tx" } });
  assert.equal(lead.code, 3);
  assert.match(lead.text, /for the manager/);
  assert.ok(!("preset" in s.board()));
  assert.equal((await s.run(["settings", "--preset", NAME, "--project"], { env: { HC_TERMINAL_ID: "tm" } })).code, 0);
});

test("status, settings, doctor and the band name the preset for new jobs and where it comes from", async () => {
  const s = await setup();
  assert.deepEqual((await s.run(["status"])).data.preset, { name: "GPT", source: "machine" });
  await set(s);
  assert.deepEqual((await s.run(["status"])).data.preset, { name: NAME, source: "project" });
  const text = async (/** @type {string} */ cmd) => {
    const c = fakeCtx({ cwd: s.repo, home: s.home });
    await main([cmd], c);
    return c.output.join("\n");
  };
  assert.match(await text("status"), /^preset for new jobs: Claude \+ Codex \(this project\)$/m);
  assert.match(await text("settings"), /^Preset: GPT$/m);
  assert.match(await text("settings"), /^Preset of this project: Claude \+ Codex .*--preset default --project/m);
  writeFileSync(s.file, JSON.stringify({ ...s.board(), managerAddress: "tm" }));
  const band = await s.run(["band"], { env: { HC_TERMINAL_ID: "tm" } });
  assert.deepEqual([band.data.settings.preset, band.data.settings.presetSource], [NAME, "project"]);
  // The menu shows it too, and a choice for the machine says that this repo keeps its own.
  const menu = fakeCtx({ cwd: s.repo, home: s.home, answers: ["3", "1"] });
  assert.equal(await main(["settings"], menu), 0);
  assert.match(menu.output.join("\n"), /^Preset of this project: Claude \+ Codex /m);
  assert.match(menu.output.join("\n"), /^Preset: Claude Code low\. This project keeps its own preset Claude \+ Codex: add --project to change it\.$/m);
  // The project's preset is gone from presets.json: doctor says how to leave it.
  writePresets(s.home, GPT);
  assert.match(await text("doctor"), /FAIL preset – this project's preset "Claude \+ Codex" is not in .*--preset default --project/);
});

test("the old name Claude Code on the board counts as low; --project takes it and stores the new name", async () => {
  const s = await setup();
  await set(s, "Claude Code");
  assert.equal(s.board().preset, "Claude Code low");
  writeFileSync(s.file, JSON.stringify({ ...s.board(), preset: "Claude Code", managerAddress: "tm" }));
  assert.deepEqual((await s.run(["status"])).data.preset, { name: "Claude Code low", source: "project" });
  assert.equal((await s.run(["settings"])).data.projectPreset, "Claude Code low");
  const { preset, presets } = (await s.run(["band"], { env: { HC_TERMINAL_ID: "tm" } })).data.settings;
  assert.equal(presets.indexOf(preset), 0);
  const high = await s.run(["settings", "--preset", "Claude Code high", "--project"], { env: { HC_TERMINAL_ID: "tm" } });
  assert.equal(high.data.projectPreset, "Claude Code high");
});

test("codex-off on a queued job reads the project's preset", async () => {
  const s = await setup();
  const id = (await s.run(["job", "new", "export"])).data.id;
  assert.equal((await s.run(["codex-off", id])).code, 3);
  await set(s);
  const r = await s.run(["codex-off", id]);
  assert.equal(r.code, 0, r.text);
});

test("a project's pi preset while Pi is off, or one that is gone: job start, --pi off and doctor name the way out", async () => {
  const s = await setup();
  writeSettingsFile(s.home, { pi: true, preset: "DeepSeek" });
  assert.equal((await set(s, "DeepSeek")).code, 0);
  const off = fakeCtx({ cwd: s.repo, home: s.home });
  assert.equal(await main(["settings", "--pi", "off"], off), 0);
  assert.match(off.output.join("\n"), /This project's preset DeepSeek uses pi.*--preset default --project/);
  const id = (await s.run(["job", "new", "export"])).data.id;
  const start = await s.run(["job", "start", id]);
  assert.equal(start.code, 3);
  assert.match(start.text, /uses pi, but Pi is off.*--preset default --project/);
  const d = fakeCtx({ cwd: s.repo, home: s.home });
  await main(["doctor"], d);
  assert.match(d.output.join("\n"), /FAIL preset – preset "DeepSeek" uses pi.*--preset default --project/);
  writePresets(s.home, GPT);
  const gone = await s.run(["job", "start", id]);
  assert.equal(gone.code, 3);
  assert.match(gone.text, /not in .*--preset default --project/);
});
