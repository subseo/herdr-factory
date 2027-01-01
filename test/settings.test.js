import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { listsPiCode, PI_CODE_SPEC, PI_CODE_VERSION, piCodeVersion } from "../src/pi.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { lastJson } from "./helpers/job-setup.js";
import { DEEPSEEK, GPT, writePresets } from "./helpers/presets.js";

/** @typedef {import("./helpers/fake-ctx.js").Response} Response */

const NO_PACKAGES = { code: 0, stdout: "No packages installed.\n", stderr: "" };
const WITH_PI_CODE = { code: 0, stdout: "User packages:\n  npm:pi-code@0.4.1\n", stderr: "" };
const WITH_PINNED = { code: 0, stdout: "User packages:\n  npm:pi-code@1.10.3\n", stderr: "" };

/**
 * A temp home (optionally with a settings file) and a folder that is not a git repo.
 * @param {{settings?: object|string, pi?: Record<string, Response>, answers?: (string|null)[], presets?: object|string}} [opts]
 */
function setup({ settings, pi = {}, answers, presets } = {}) {
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  if (presets !== undefined) writePresets(home, presets);
  const cwd = mkdtempSync(join(tmpdir(), "fx-plain-"));
  const file = join(home, ".config/factory/settings.json");
  if (settings !== undefined) {
    mkdirSync(join(home, ".config/factory"), { recursive: true });
    writeFileSync(file, typeof settings === "string" ? settings : JSON.stringify(settings));
  }
  const c = fakeCtx({ cwd, home, answers,
    responses: { pi: { "--version": { code: 0, stdout: "1.8.0\n", stderr: "" }, list: NO_PACKAGES, ...pi } } });
  const piCalls = () => c.calls.filter((x) => x.cmd === "pi").map((x) => x.args.join(" "));
  const saved = () => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
  const raw = () => existsSync(file) ? readFileSync(file, "utf8") : undefined;
  return { c, home, file, piCalls, saved, raw, all: () => [...c.output, ...c.errors].join("\n") };
}

// AC1
test("AC1 --pi on installs pi-code and remembers it", async () => {
  const s = setup();
  assert.equal(await main(["settings", "--pi", "on", "--json"], s.c), 0);
  assert.deepEqual(s.piCalls().filter((a) => a.startsWith("install")), ["install npm:pi-code@1.10.3"]);
  assert.deepEqual(s.saved(), { pi: true, piCodeByFactory: true });
  const data = lastJson(s.c);
  assert.equal(data.path, s.file);
  assert.equal(data.pi, true);
  assert.equal(data.piCodeByFactory, true);
  assert.equal(data.changed, true);
  assert.deepEqual(data.ran, ["pi install npm:pi-code@1.10.3"]);
  assert.ok(s.c.calls.filter((x) => x.cmd === "pi").every((x) => x.cwd === s.home), "pi runs in the home folder");
});

test("AC1 --pi on prints what it did", async () => {
  const s = setup();
  assert.equal(await main(["settings", "--pi", "on"], s.c), 0);
  assert.match(s.c.output.join("\n"), /Pi is on: installed pi-code into pi\./);
});

test("AC1 a failing pi install changes nothing", async () => {
  const s = setup({ pi: { install: { code: 1, stdout: "", stderr: "network error\n" } } });
  assert.equal(await main(["settings", "--pi", "on"], s.c), 1);
  assert.match(s.all(), /pi install npm:pi-code@1\.10\.3 failed: network error\. Nothing changed\./);
  assert.equal(s.saved(), undefined);
});

// AC2
test("AC2 --pi on without pi says how to install it", async () => {
  const s = setup({ pi: { "--version": { code: 127, stdout: "", stderr: "spawn pi ENOENT" } } });
  assert.equal(await main(["settings", "--pi", "on"], s.c), 3);
  assert.match(s.all(), /pi is not installed/);
  assert.ok(s.all().includes("curl -fsSL https://pi.dev/install.sh | sh"));
  assert.match(s.all(), /then run factory settings --pi on/);
  assert.deepEqual(s.piCalls().filter((a) => a.startsWith("install")), []);
  assert.equal(s.saved(), undefined);
});

// AC3
test("AC3 an existing pi-code is not taken over", async () => {
  const s = setup({ pi: { list: WITH_PI_CODE } });
  assert.equal(await main(["settings", "--pi", "on"], s.c), 0);
  assert.deepEqual(s.piCalls().filter((a) => a.startsWith("install")), []);
  assert.deepEqual(s.saved(), { pi: true, piCodeByFactory: false });
  assert.match(s.c.output.join("\n"), /Pi is on \(pi-code was already installed\)\./);
});

test("AC3 pi-code installed by the factory stays marked as the factory's", async () => {
  const s = setup({ settings: { pi: true, piCodeByFactory: true }, pi: { list: WITH_PINNED } });
  assert.equal(await main(["settings", "--pi", "on"], s.c), 0);
  assert.deepEqual(s.piCalls().filter((a) => a.startsWith("install")), []);
  assert.equal(s.saved().piCodeByFactory, true);
});

test("listsPiCode finds pi-code as a whole word only", () => {
  assert.equal(listsPiCode("  npm:pi-code\n"), true);
  assert.equal(listsPiCode("  npm:pi-code@0.4.1\n"), true);
  assert.equal(listsPiCode("pi-code 0.4.1"), true);
  assert.equal(listsPiCode("No packages installed."), false);
  assert.equal(listsPiCode("  npm:pi-code-extra\n"), false);
  assert.equal(listsPiCode("  npm:my-pi-code\n"), false);
});

// AC4
test("AC4 --pi off removes pi-code the factory installed", async () => {
  const s = setup({ settings: { pi: true, piCodeByFactory: true }, pi: { list: WITH_PINNED } });
  assert.equal(await main(["settings", "--pi", "off"], s.c), 0);
  assert.deepEqual(s.piCalls().filter((a) => a.startsWith("remove")), ["remove npm:pi-code@1.10.3"]);
  assert.deepEqual(s.saved(), { pi: false, piCodeByFactory: false });
  assert.match(s.c.output.join("\n"), /Claude only: removed pi-code from pi\./);
});

test("AC4 --pi off leaves a pi-code the factory did not install", async () => {
  const s = setup({ settings: { pi: true, piCodeByFactory: false } });
  assert.equal(await main(["settings", "--pi", "off"], s.c), 0);
  assert.deepEqual(s.piCalls(), []);
  assert.equal(s.saved().pi, false);
  assert.match(s.c.output.join("\n"), /Claude only\. pi-code stays: the factory did not install it\./);
});

test("AC4 a failing pi remove changes nothing", async () => {
  const s = setup({ settings: { pi: true, piCodeByFactory: true },
    pi: { list: WITH_PINNED, remove: { code: 1, stdout: "", stderr: "locked" } } });
  const before = s.raw();
  assert.equal(await main(["settings", "--pi", "off"], s.c), 1);
  assert.match(s.all(), /pi remove npm:pi-code@1\.10\.3 failed: locked\. Nothing changed\./);
  assert.equal(s.raw(), before);
});

test("AC4 --pi off when pi is gone saves Claude only without a remove", async () => {
  const s = setup({ settings: { pi: true, piCodeByFactory: true }, pi: { "--version": { code: 127, stdout: "", stderr: "" } } });
  assert.equal(await main(["settings", "--pi", "off"], s.c), 0);
  assert.deepEqual(s.piCalls().filter((a) => a.startsWith("remove")), []);
  assert.deepEqual(s.saved(), { pi: false, piCodeByFactory: false });
  assert.match(s.c.output.join("\n"), /Claude only \(pi is not installed, nothing to remove\)\./);
});

// AC5
test("AC5 Claude-only users get nothing installed", async () => {
  const s = setup();
  assert.equal(await main(["settings", "--pi", "off"], s.c), 0);
  assert.deepEqual(s.piCalls(), []);
  assert.equal(s.saved().pi, false);
  assert.ok(!s.saved().piCodeByFactory);
  assert.match(s.c.output.join("\n"), /^Claude only\.$/m);
});

test("--pi off keeps an active codex preset", async () => {
  const s = setup({ settings: { pi: true, preset: "GPT" }, presets: GPT });
  assert.equal(await main(["settings", "--pi", "off", "--json"], s.c), 0);
  assert.equal(s.saved().preset, "GPT");
  assert.equal(s.saved().pi, false);
});

// AC6
test("AC6 unknown fields in the settings file are kept", async () => {
  const s = setup({ settings: { pi: false, theme: "dark" } });
  assert.equal(await main(["settings", "--pi", "off"], s.c), 0);
  assert.equal(s.saved().theme, "dark");
});

test("AC6 a settings file that is not JSON is left as it is", async () => {
  const s = setup({ settings: "{not json" });
  assert.equal(await main(["settings", "--pi", "on"], s.c), 1);
  assert.match(s.all(), /~\/\.config\/factory\/settings\.json is not valid JSON \(.+\): fix or delete it, then run factory settings again/);
  assert.deepEqual(s.piCalls(), []);
  assert.equal(s.raw(), "{not json");
});

test("AC6 a settings file with a JSON array is refused too", async () => {
  const s = setup({ settings: "[1]" });
  assert.equal(await main(["settings", "--pi", "off"], s.c), 1);
  assert.match(s.all(), /is not valid JSON/);
  assert.equal(s.raw(), "[1]");
});

test("AC6 --pi with another value is wrong usage", async () => {
  const s = setup();
  assert.equal(await main(["settings", "--pi", "maybe"], s.c), 2);
  assert.match(s.all(), /--pi on\|off/);
  assert.deepEqual(s.piCalls(), []);
});

// AC7
test("AC7 the menu: 2 turns Pi on", async () => {
  const s = setup({ answers: ["2"] });
  assert.equal(await main(["settings"], s.c), 0);
  const menu = s.c.output.join("\n");
  assert.match(menu, /Factory settings – ~\/\.config\/factory\/settings\.json/);
  assert.match(menu, /Agents: not chosen yet/);
  assert.match(menu, /1 {2}Claude only/);
  assert.match(menu, /2 {2}Claude \+ Pi/);
  assert.equal(s.c.asked.length, 1);
  assert.match(s.c.asked[0], /Choose 1, 2, 3 or 4, Enter keeps the current setting/);
  assert.deepEqual(s.piCalls().filter((a) => a.startsWith("install")), ["install npm:pi-code@1.10.3"]);
  assert.deepEqual(s.saved(), { pi: true, piCodeByFactory: true });
});

test("AC7 the menu asks again after an answer it does not know", async () => {
  const s = setup({ answers: ["x", "1"] });
  assert.equal(await main(["settings"], s.c), 0);
  assert.equal(s.c.asked.length, 2);
  assert.equal(s.saved().pi, false);
});

test("AC7 the menu shows the current setting", async () => {
  const s = setup({ settings: { pi: true, piCodeByFactory: true }, answers: [""] });
  await main(["settings"], s.c);
  assert.match(s.c.output.join("\n"), /Agents: Claude \+ Pi/);
});

for (const answer of ["", null]) {
  test(`AC7 the menu changes nothing on ${answer === null ? "end of input" : "Enter"}`, async () => {
    const s = setup({ settings: { pi: true, piCodeByFactory: true }, answers: [answer] });
    const before = s.raw();
    assert.equal(await main(["settings"], s.c), 0);
    assert.deepEqual(s.piCalls(), []);
    assert.equal(s.raw(), before);
  });
}

test("AC7 Enter without a choice writes no file", async () => {
  const s = setup({ answers: [""] });
  assert.equal(await main(["settings"], s.c), 0);
  assert.equal(s.saved(), undefined);
});

// AC8
test("AC8 no menu without a TTY", async () => {
  const s = setup({ settings: { pi: false } });
  assert.equal(s.c.ask, null);
  assert.equal(await main(["settings"], s.c), 0);
  const text = s.c.output.join("\n");
  assert.match(text, /Claude only/);
  assert.match(text, /run factory settings --pi on\|off or factory settings --preset "<name>" to change it/);
  assert.deepEqual(s.piCalls(), []);
});

test("AC8 no menu with --json", async () => {
  const s = setup({ settings: { pi: false }, answers: ["2"] });
  assert.equal(await main(["settings", "--json"], s.c), 0);
  assert.equal(s.c.asked.length, 0);
  assert.deepEqual(s.piCalls(), []);
  const data = lastJson(s.c);
  assert.equal(data.pi, false);
  assert.equal(data.path, s.file);
  assert.equal(data.changed, false);
  assert.deepEqual(data.ran, []);
});

test("AC8 --json without a settings file has pi null", async () => {
  const s = setup({ answers: ["2"] });
  assert.equal(await main(["settings", "--json"], s.c), 0);
  assert.equal(lastJson(s.c).pi, null);
  assert.equal(s.saved(), undefined);
});

// Presets (job 002): AC4 --preset, AC5 the menu and the no-TTY output, AC6 --pi off.
const PI_OFF = 'preset "DeepSeek" uses pi, but Pi is off in ~/.config/factory/settings.json: run factory settings --pi on, or choose a claude preset';

test("presets AC4 --preset sets the active preset and keeps other fields", async () => {
  const s = setup({ settings: { pi: true, theme: "dark" }, presets: DEEPSEEK });
  assert.equal(await main(["settings", "--preset", "DeepSeek"], s.c), 0);
  assert.deepEqual(s.saved(), { pi: true, theme: "dark", preset: "DeepSeek" });
  assert.match(s.c.output.join("\n"), /Preset: DeepSeek/);
  assert.deepEqual(s.piCalls(), []);
});

test("presets AC4 --preset with an unknown name is wrong usage", async () => {
  const s = setup({ settings: { pi: true, theme: "dark" }, presets: DEEPSEEK });
  const before = s.raw();
  assert.equal(await main(["settings", "--preset", "Nope"], s.c), 2);
  assert.ok(s.all().includes('no preset "Nope": use one of Claude Code low, Claude Code high, DeepSeek, or add it to ~/.config/factory/presets.json'), s.all());
  assert.equal(s.raw(), before);
});

for (const settings of [{ pi: false }, undefined]) {
  test(`presets AC4 --preset with a pi preset is refused while Pi is off (${settings ? "pi false" : "no file"})`, async () => {
    const s = setup({ settings, presets: DEEPSEEK });
    const before = s.raw();
    assert.equal(await main(["settings", "--preset", "DeepSeek"], s.c), 3);
    assert.ok(s.all().includes(PI_OFF), s.all());
    assert.equal(s.raw(), before);
    assert.deepEqual(s.piCalls(), []);
  });
}

test("presets AC4 --json shows the active preset and the list", async () => {
  const s = setup({ settings: { pi: true, preset: "DeepSeek" }, presets: DEEPSEEK });
  assert.equal(await main(["settings", "--json"], s.c), 0);
  const data = lastJson(s.c);
  assert.equal(data.preset, "DeepSeek");
  assert.deepEqual(data.presets, [{ name: "Claude Code low", harness: "claude" }, { name: "Claude Code high", harness: "claude" }, { name: "DeepSeek", harness: "pi" }]);
  assert.equal("presetsError" in data, false);
});

test("presets AC4 a broken presets.json stops --preset, even for Claude Code low", async () => {
  const s = setup({ settings: { pi: true }, presets: '{"presets":' });
  const before = s.raw();
  assert.equal(await main(["settings", "--preset", "Claude Code low"], s.c), 1);
  assert.match(s.all(), /^~\/\.config\/factory\/presets\.json is not valid JSON \(/m);
  assert.equal(s.raw(), before);
});

test("presets AC4 --preset Claude Code low from DeepSeek goes back to the built-in", async () => {
  const s = setup({ settings: { pi: true, preset: "DeepSeek" }, presets: DEEPSEEK });
  assert.equal(await main(["settings", "--preset", "Claude Code low", "--json"], s.c), 0);
  assert.equal(s.saved().preset, "Claude Code low");
  assert.equal(lastJson(s.c).changed, true);
});

test("--preset takes the old name Claude Code and stores Claude Code low; high is there without a file", async () => {
  const s = setup({ settings: { preset: "Claude Code high" } });
  assert.equal(await main(["settings", "--preset", "Claude Code", "--json"], s.c), 0);
  assert.deepEqual([s.saved().preset, lastJson(s.c).preset], ["Claude Code low", "Claude Code low"]);
  assert.equal(await main(["settings", "--preset", "Claude Code high", "--json"], s.c), 0);
  assert.equal(s.saved().preset, "Claude Code high");
});

test("the old name in settings.json counts as Claude Code low and is not rewritten for nothing", async () => {
  const s = setup({ settings: { pi: false, preset: "Claude Code" } });
  const before = s.raw();
  assert.equal(await main(["settings", "--json"], s.c), 0);
  assert.equal(lastJson(s.c).preset, "Claude Code low");
  for (const args of [["--preset", "Claude Code low"], ["--pi", "off"]]) {
    assert.equal(await main(["settings", ...args, "--json"], s.c), 0);
    assert.equal(lastJson(s.c).changed, false);
  }
  assert.equal(s.raw(), before);
});

test("presets AC4 --preset with the active name writes nothing", async () => {
  const s = setup({ settings: { pi: true }, presets: DEEPSEEK });
  const before = s.raw();
  assert.equal(await main(["settings", "--preset", "Claude Code low", "--json"], s.c), 0);
  assert.equal(s.raw(), before);
  assert.equal(lastJson(s.c).changed, false);
});

test("presets AC4 --pi and --preset together is wrong usage", async () => {
  const s = setup({ settings: { pi: true }, presets: DEEPSEEK });
  assert.equal(await main(["settings", "--pi", "on", "--preset", "DeepSeek"], s.c), 2);
  assert.match(s.all(), /give only one of --pi, --preset, --resume, --design-canvas and --vm-…/);
  assert.ok(s.all().includes("factory settings [--pi on|off] [--preset <name> [--project]]"));
  assert.deepEqual(s.piCalls(), []);
});

test("presets AC5 the menu chooses a preset with 3", async () => {
  const s = setup({ settings: { pi: true }, presets: DEEPSEEK, answers: ["3", "3"] });
  assert.equal(await main(["settings"], s.c), 0);
  const text = s.c.output.join("\n");
  for (const line of ["Preset: Claude Code low", "3  Choose the preset", "1  Claude Code low (claude)", "2  Claude Code high (claude)", "3  DeepSeek (pi)"])
    assert.ok(text.includes(line), line);
  assert.match(s.c.asked[1], /Choose a preset by number, Enter keeps Claude Code low/);
  assert.deepEqual(s.saved(), { pi: true, preset: "DeepSeek" });
  assert.deepEqual(s.piCalls(), []);
});

test("presets AC5 Enter in the preset list changes nothing", async () => {
  const s = setup({ settings: { pi: true }, presets: DEEPSEEK, answers: ["3", ""] });
  const before = s.raw();
  assert.equal(await main(["settings"], s.c), 0);
  assert.equal(s.raw(), before);
  assert.match(s.c.output.join("\n"), /Nothing changed\. Preset: Claude Code low\./);
});

test("presets AC5 a number that is not in the list asks again", async () => {
  const s = setup({ settings: { pi: true }, presets: DEEPSEEK, answers: ["3", "7", "3"] });
  assert.equal(await main(["settings"], s.c), 0);
  assert.equal(s.c.asked.length, 3);
  assert.equal(s.saved().preset, "DeepSeek");
});

test("presets AC5 the menu refuses a pi preset while Pi is off, exit 0", async () => {
  const s = setup({ settings: { pi: false }, presets: DEEPSEEK, answers: ["3", "3"] });
  const before = s.raw();
  assert.equal(await main(["settings"], s.c), 0);
  assert.ok(s.c.output.join("\n").includes(PI_OFF));
  assert.equal(s.raw(), before);
});

test("presets AC5 without a TTY: the active preset and how to change it", async () => {
  const s = setup({ settings: { pi: true, preset: "DeepSeek" }, presets: DEEPSEEK });
  assert.equal(s.c.ask, null);
  assert.equal(await main(["settings"], s.c), 0);
  const text = s.c.output.join("\n");
  assert.match(text, /Preset: DeepSeek/);
  assert.ok(text.includes('factory settings --preset "<name>"'));
  assert.ok(text.includes("3  DeepSeek (pi)"));
});

test("presets AC5 a broken presets.json shows its message and offers only the built-in ones", async () => {
  const s = setup({ settings: { pi: true }, presets: '{"presets":', answers: ["3", "1"] });
  assert.equal(await main(["settings"], s.c), 0);
  const text = s.c.output.join("\n");
  assert.match(text, /presets\.json is not valid JSON/);
  assert.ok(text.includes("1  Claude Code low (claude)"));
  assert.ok(!text.includes("DeepSeek"));
});

test("presets AC5 a broken presets.json is in --json as presetsError", async () => {
  const s = setup({ settings: { pi: true }, presets: '{"presets":' });
  assert.equal(await main(["settings", "--json"], s.c), 0);
  const data = lastJson(s.c);
  assert.match(data.presetsError, /is not valid JSON/);
  assert.deepEqual(data.presets, [{ name: "Claude Code low", harness: "claude" }, { name: "Claude Code high", harness: "claude" }]);
});

test("presets AC6 --pi off moves a pi preset back to Claude Code low", async () => {
  const s = setup({ settings: { pi: true, piCodeByFactory: false, preset: "DeepSeek" }, presets: DEEPSEEK });
  assert.equal(await main(["settings", "--pi", "off"], s.c), 0);
  assert.equal(s.saved().pi, false);
  assert.equal(s.saved().preset, "Claude Code low");
  assert.match(s.c.output.join("\n"), /preset is now Claude Code low/);
});

test("presets AC6 --pi off moves an unknown preset back to Claude Code low too", async () => {
  const s = setup({ settings: { pi: true, piCodeByFactory: false, preset: "DeepSeek" } });
  assert.equal(await main(["settings", "--pi", "off"], s.c), 0);
  assert.equal(s.saved().preset, "Claude Code low");
});

test("presets AC6 --pi off keeps Claude Code low without saying so", async () => {
  const s = setup({ settings: { pi: true, preset: "Claude Code low" }, presets: DEEPSEEK });
  assert.equal(await main(["settings", "--pi", "off"], s.c), 0);
  assert.equal(s.saved().preset, "Claude Code low");
  assert.doesNotMatch(s.c.output.join("\n"), /preset is now/);
});

test("presets AC6 --pi off keeps a claude preset from presets.json", async () => {
  const presets = { presets: { ...DEEPSEEK.presets, Mine: { harness: "claude" } } };
  const s = setup({ settings: { pi: true, preset: "Mine" }, presets });
  assert.equal(await main(["settings", "--pi", "off"], s.c), 0);
  assert.equal(s.saved().preset, "Mine");
  assert.doesNotMatch(s.c.output.join("\n"), /preset is now/);
});

test("--pi off with a broken presets.json keeps Claude Code high, a preset from the file goes back", async () => {
  for (const [preset, after] of [["Claude Code high", "Claude Code high"], ["DeepSeek", "Claude Code low"]]) {
    const s = setup({ settings: { pi: true, preset }, presets: '{"presets":' });
    assert.equal(await main(["settings", "--pi", "off"], s.c), 0);
    assert.equal(s.saved().preset, after);
    assert.equal(/preset is now/.test(s.c.output.join("\n")), preset !== after);
  }
});

test("presets AC6 --pi on never touches the preset", async () => {
  const s = setup({ settings: { pi: false, preset: "Gone" }, pi: { list: WITH_PI_CODE } });
  assert.equal(await main(["settings", "--pi", "on"], s.c), 0);
  assert.equal(s.saved().preset, "Gone");
});

// Job 003: pinned pi-code
test("pinned AC1 PI_CODE_VERSION and PI_CODE_SPEC name the pinned pi-code", () => {
  assert.equal(PI_CODE_VERSION, "1.10.3");
  assert.equal(PI_CODE_SPEC, "npm:pi-code@1.10.3");
});

test("pinned AC1 --pi on installs the pinned pi-code", async () => {
  const s = setup();
  assert.equal(await main(["settings", "--pi", "on"], s.c), 0);
  assert.deepEqual(s.piCalls().filter((a) => a.startsWith("install")), ["install npm:pi-code@1.10.3"]);
});

test("pinned AC2 piCodeVersion reads the version from pi list", () => {
  assert.equal(piCodeVersion("User packages:\n  npm:pi-code@1.9.0\n"), "1.9.0");
  assert.equal(piCodeVersion("  npm:pi-code@1.10.3 (user)\n"), "1.10.3");
  assert.equal(piCodeVersion("  npm:pi-code\n"), null);
  assert.equal(piCodeVersion("No packages installed."), null);
  assert.equal(piCodeVersion("  npm:pi-code-extra@2.0.0\n"), null);
  assert.equal(piCodeVersion("  npm:other@1.0.0\n  npm:pi-code@1.9.0\n"), "1.9.0");
});

test("pinned AC4 --pi off with pi-code gone from pi list runs no remove", async () => {
  const s = setup({ settings: { pi: true, piCodeByFactory: true }, pi: { list: NO_PACKAGES } });
  assert.equal(await main(["settings", "--pi", "off"], s.c), 0);
  assert.deepEqual(s.piCalls().filter((a) => a.startsWith("remove")), []);
  assert.deepEqual(s.saved(), { pi: false, piCodeByFactory: false });
  assert.match(s.c.output.join("\n"), /nothing to remove/);
});

test("pinned AC4 --pi off removes pi-code with the source as listed", async () => {
  const s = setup({ settings: { pi: true, piCodeByFactory: true }, pi: { list: WITH_PI_CODE } });
  assert.equal(await main(["settings", "--pi", "off"], s.c), 0);
  assert.deepEqual(s.piCalls().filter((a) => a.startsWith("remove")), ["remove npm:pi-code@0.4.1"]);
});

test("pinned AC4 --pi off removes an unversioned pi-code as listed", async () => {
  const s = setup({ settings: { pi: true, piCodeByFactory: true },
    pi: { list: { code: 0, stdout: "User packages:\n  npm:pi-code\n", stderr: "" } } });
  assert.equal(await main(["settings", "--pi", "off"], s.c), 0);
  assert.deepEqual(s.piCalls().filter((a) => a.startsWith("remove")), ["remove npm:pi-code"]);
});

test("pinned AC4 --pi off falls back to PI_CODE_SPEC when the listing has no npm source", async () => {
  const s = setup({ settings: { pi: true, piCodeByFactory: true },
    pi: { list: { code: 0, stdout: "pi-code 1.10.3\n", stderr: "" } } });
  assert.equal(await main(["settings", "--pi", "off"], s.c), 0);
  assert.deepEqual(s.piCalls().filter((a) => a.startsWith("remove")), [`remove ${PI_CODE_SPEC}`]);
});

test("pinned AC2 --pi on updates a factory-installed pi-code at another version", async () => {
  const s = setup({ settings: { pi: true, piCodeByFactory: true }, pi: { list: WITH_PI_CODE } });
  assert.equal(await main(["settings", "--pi", "on"], s.c), 0);
  assert.deepEqual(s.piCalls().filter((a) => a.startsWith("install")), ["install npm:pi-code@1.10.3"]);
  assert.deepEqual(s.saved(), { pi: true, piCodeByFactory: true });
  assert.match(s.c.output.join("\n"), /Pi is on: updated pi-code 0\.4\.1 to 1\.10\.3\./);
});

test("pinned AC2 --pi on updates a factory-installed pi-code without a version", async () => {
  const s = setup({ settings: { pi: true, piCodeByFactory: true },
    pi: { list: { code: 0, stdout: "User packages:\n  npm:pi-code\n", stderr: "" } } });
  assert.equal(await main(["settings", "--pi", "on"], s.c), 0);
  assert.deepEqual(s.piCalls().filter((a) => a.startsWith("install")), ["install npm:pi-code@1.10.3"]);
});

test("pinned AC2 --pi on leaves a self-installed pi-code at another version", async () => {
  const s = setup({ settings: { pi: true, piCodeByFactory: false }, pi: { list: WITH_PI_CODE } });
  assert.equal(await main(["settings", "--pi", "on"], s.c), 0);
  assert.deepEqual(s.piCalls().filter((a) => a.startsWith("install")), []);
  assert.deepEqual(s.saved(), { pi: true, piCodeByFactory: false });
});

test("pinned AC2 --pi on with the pinned pi-code installs nothing", async () => {
  const s = setup({ settings: { pi: true, piCodeByFactory: true }, pi: { list: WITH_PINNED } });
  assert.equal(await main(["settings", "--pi", "on"], s.c), 0);
  assert.deepEqual(s.piCalls().filter((a) => a.startsWith("install")), []);
});

const LIST_FAILS = { code: 1, stdout: "", stderr: "registry offline" };

test("a failing pi list stops --pi on with exit 1: nothing installed or saved", async () => {
  const s = setup({ settings: { pi: false }, pi: { list: LIST_FAILS } });
  assert.equal(await main(["settings", "--pi", "on"], s.c), 1);
  assert.match(s.c.errors.join("\n"), /pi list failed: registry offline\. Nothing changed\./);
  assert.deepEqual(s.piCalls().filter((a) => a.startsWith("install") || a.startsWith("remove")), []);
  assert.deepEqual(s.saved(), { pi: false });
});

test("a failing pi list does not block --pi off: Claude only, the factory keeps its pi-code claim", async () => {
  const s = setup({ settings: { pi: true, piCodeByFactory: true }, pi: { list: LIST_FAILS } });
  assert.equal(await main(["settings", "--pi", "off"], s.c), 0);
  assert.deepEqual(s.piCalls().filter((a) => a.startsWith("remove")), []);
  assert.deepEqual(s.saved(), { pi: false, piCodeByFactory: true });
  assert.match(s.c.output.join("\n"), /pi list failed \(registry offline\): pi-code not removed – run factory settings --pi off again once pi works/);
});

// Resume (spec 2026-12-17-resume-hook, AC7)
test("resume AC7 --resume on and off write only resume and keep other fields", async () => {
  const s = setup({ settings: { pi: false, x: 1 } });
  assert.equal(await main(["settings", "--resume", "on", "--json"], s.c), 0);
  assert.deepEqual(s.saved(), { pi: false, x: 1, resume: true });
  assert.equal(lastJson(s.c).resume, true);
  assert.equal(lastJson(s.c).changed, true);
  assert.deepEqual(s.piCalls(), []);
  const again = setup({ settings: { pi: false, x: 1, resume: true } });
  const before = again.raw();
  assert.equal(await main(["settings", "--resume", "on", "--json"], again.c), 0);
  assert.equal(again.raw(), before);
  assert.equal(lastJson(again.c).changed, false);
  const off = setup({ settings: { pi: false, resume: true } });
  assert.equal(await main(["settings", "--resume", "off"], off.c), 0);
  assert.deepEqual(off.saved(), { pi: false, resume: false });
  assert.match(off.all(), /Resume after reboot: off\./);
});

test("resume AC7 --resume on prints what it did", async () => {
  const s = setup({ settings: { pi: false } });
  assert.equal(await main(["settings", "--resume", "on"], s.c), 0);
  assert.match(s.all(), /Resume after reboot: on\./);
});

test("resume AC7 --resume takes on or off", async () => {
  const s = setup({ settings: { pi: false } });
  assert.equal(await main(["settings", "--resume", "maybe"], s.c), 2);
  assert.match(s.all(), /--resume takes on or off/);
  assert.equal(s.raw(), JSON.stringify({ pi: false }));
});

test("resume AC7 --resume with --pi or --preset is wrong usage", async () => {
  for (const args of [["--resume", "on", "--pi", "on"], ["--resume", "on", "--preset", "x"]]) {
    const s = setup({ settings: { pi: false } });
    assert.equal(await main(["settings", ...args], s.c), 2, args.join(" "));
    assert.match(s.all(), /give only one of --pi, --preset, --resume, --design-canvas and --vm-…/);
    assert.ok(s.all().includes("factory settings [--pi on|off] [--preset <name> [--project]] [--resume on|off] [--design-canvas on|off]"));
    assert.deepEqual(s.piCalls(), []);
  }
});

test("resume AC7 the menu toggles resume with 4", async () => {
  const s = setup({ settings: { pi: false }, answers: ["4"] });
  assert.equal(await main(["settings"], s.c), 0);
  const menu = s.c.output.join("\n");
  assert.ok(menu.includes("Resume after reboot: off"));
  assert.ok(menu.includes("  4  Resume Claude sessions after a reboot: on/off"));
  assert.deepEqual(s.saved(), { pi: false, resume: true });
  const back = setup({ settings: { pi: false, resume: true }, answers: ["4"] });
  assert.equal(await main(["settings"], back.c), 0);
  assert.ok(back.c.output.join("\n").includes("Resume after reboot: on"));
  assert.deepEqual(back.saved(), { pi: false, resume: false });
});

test("resume AC7 without a TTY: resume and how to change it", async () => {
  const s = setup({ settings: { pi: false } });
  assert.equal(await main(["settings", "--json"], s.c), 0);
  assert.equal(lastJson(s.c).resume, false);
  const t = setup({ settings: { pi: false } });
  assert.equal(await main(["settings"], t.c), 0);
  assert.ok(t.all().includes("Resume after reboot: off"));
  assert.ok(t.all().includes("run factory settings --resume on|off to change it"));
});

// Design canvas (codex run fixes, P8)
test("design canvas: --design-canvas on stores true and shows it in text and JSON", async () => {
  const s = setup({ settings: { pi: false, x: 1 } });
  assert.equal(await main(["settings", "--design-canvas", "on", "--json"], s.c), 0);
  assert.deepEqual(s.saved(), { pi: false, x: 1, designCanvas: true });
  assert.equal(lastJson(s.c).designCanvas, true);
  const t = setup({ settings: { pi: false } });
  assert.equal(await main(["settings", "--design-canvas", "on"], t.c), 0);
  assert.match(t.all(), /Design canvas: on\./);
});

test("design canvas: --design-canvas takes on or off; one flag at a time", async () => {
  const s = setup({ settings: { pi: false } });
  assert.equal(await main(["settings", "--design-canvas", "maybe"], s.c), 2);
  assert.match(s.all(), /--design-canvas takes on or off/);
  const t = setup({ settings: { pi: false } });
  assert.equal(await main(["settings", "--design-canvas", "on", "--pi", "on"], t.c), 2);
  assert.match(t.all(), /give only one of/);
});

test("design canvas: without flags the output has a Design canvas: off line", async () => {
  const s = setup({ settings: { pi: false } });
  assert.equal(await main(["settings"], s.c), 0);
  assert.match(s.all(), /Design canvas: off/);
});

test("AC1 --vm-cores, --vm-memory and --vm-free-disk write what the VMs may use, default takes it away again", async () => {
  const s = setup({ settings: { resume: true, other: 1 } });
  assert.equal(await main(["settings", "--vm-cores", "20", "--json"], s.c), 0);
  assert.deepEqual([s.saved(), lastJson(s.c).vm], [{ resume: true, other: 1, vm: { cores: 20 } }, { cores: 20, memoryGb: 31, minFreeDiskGb: 20 }]);
  await main(["settings", "--vm-memory", "40"], s.c);
  await main(["settings", "--vm-free-disk", "50"], s.c);
  assert.deepEqual(s.saved().vm, { cores: 20, memoryGb: 40, minFreeDiskGb: 50 });
  assert.match(s.all(), /20 of 24 cores.*40 of 62 GB.*50 GB/);
  for (const flag of ["--vm-cores", "--vm-memory", "--vm-free-disk"]) assert.equal(await main(["settings", flag, "default"], s.c), 0);
  assert.deepEqual(s.saved(), { resume: true, other: 1 });
});

test("AC1 a setting that is made while pi-code installs is kept", async () => {
  const s = setup({ settings: { other: 1 }, pi: { install: () => {
    writeFileSync(s.file, JSON.stringify({ other: 1, vm: { cores: 10 } }));
    return { code: 0, stdout: "", stderr: "" };
  } } });
  assert.equal(await main(["settings", "--pi", "on"], s.c), 0);
  assert.deepEqual(s.saved(), { other: 1, vm: { cores: 10 }, pi: true, piCodeByFactory: true });
});

test("AC1 --vm-…: what the machine does not have, or is too little for a small VM, is exit 2 and writes nothing", async () => {
  const s = setup();
  for (const args of [["--vm-cores", "1"], ["--vm-cores", "25"], ["--vm-cores", "x"], ["--vm-memory", "3"], ["--vm-memory", "63"], ["--vm-free-disk", "9"], ["--vm-cores", "4", "--resume", "on"], ["--vm-cores", "4", "--vm-memory", "8"]])
    assert.equal(await main(["settings", ...args], s.c), 2, args.join(" "));
  assert.equal(s.saved(), undefined);
});

test("AC1 settings without flags says what the VMs may use; a broken vm says what is wrong", async () => {
  const s = setup();
  await main(["settings"], s.c);
  assert.match(s.all(), /VMs of this machine: 16 of 24 cores, 31 of 62 GB/);
  const broken = setup({ settings: { vm: { memory: 8 } } });
  assert.equal(await main(["settings"], broken.c), 0);
  assert.match(broken.all(), /vm has no "memory"/);
  assert.equal(await main(["settings", "--vm-cores", "8"], broken.c), 1);
  assert.deepEqual(broken.saved(), { vm: { memory: 8 } });
});
