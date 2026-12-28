// The temp folder an agent starts with: in its environment, before the program, as herdr passes no variables on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { agentCommand } from "../src/harness.js";
import { builtinPreset, readPresets, ROLES } from "../src/presets.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { makeRepo } from "./helpers/git-repo.js";
import { startedJob } from "./helpers/job-setup.js";
import { DEEPSEEK, GPT, writePresets } from "./helpers/presets.js";

const temp = (/** @type {string} */ home, /** @type {string} */ part) => join(home, ".cache/factory/tmp/mr001", part);
/** The words behind `--` of the first hc run: a second one is factory watch. @param {{calls: {cmd: string, args: string[]}[]}} c */
const started = (c) => { const { args } = /** @type {{args: string[]}} */ (c.calls.find((x) => x.cmd === "hc" && x.args[0] === "run")); return args.slice(args.indexOf("--") + 1); };
const claudeIn = (/** @type {string} */ dir) => ["env", `TMPDIR=${dir}`, `CLAUDE_CODE_TMPDIR=${dir}`, "claude"];

test("the lead starts in the job's temp folder, a developer in the task's", async () => {
  const s = await startedJob();
  const lead = s.ctx();
  assert.equal(await main(["job", "start", "001-export"], lead), 0);
  assert.deepEqual(started(lead).slice(0, 4), claudeIn(temp(s.home, "job")));
  const dev = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], dev), 0);
  assert.deepEqual(started(dev).slice(0, 4), claudeIn(temp(s.home, "t1")));
  assert.ok(existsSync(temp(s.home, "job")) && existsSync(temp(s.home, "t1")));
});

test("a small job's developer has the job's", async () => {
  const s = await startedJob({ plan: "## Tasks\n- t1-contract | core | after: - | src/types.ts\n" });
  assert.equal(await main(["status", "set", "001-export", "lead", "size=S"], s.ctx()), 0);
  const dev = s.ctx();
  assert.equal(await main(["task", "start", "001-export", "t1-contract"], dev), 0);
  assert.deepEqual(started(dev).slice(0, 4), claudeIn(temp(s.home, "job")));
});

test("without a folder the command is the program alone", async () => {
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  assert.equal((await agentCommand(fakeCtx({ cwd: home, home }), builtinPreset(), "lead", home, "m"))[0], "claude");
});

test("codex may write there, and pi gets only the variable every program knows", async () => {
  const paths = { repo: "/r", wtBase: "/w", temp: "/t" };
  for (const [preset, words] of /** @type {const} */ ([[GPT, ["env", "TMPDIR=/t", "codex"]], [DEEPSEEK, ["env", "TMPDIR=/t", "pi"]]])) {
    const home = mkdtempSync(join(tmpdir(), "fx-home-"));
    const repo = await makeRepo("my repo", Object.fromEntries(["lead", ...ROLES].map((role) =>
      [`.claude/agents/factory-${role}.md`, `---\nname: factory-${role}\ndescription: It works.\n---\nBody.\n`])));
    writePresets(home, preset);
    const ctx = fakeCtx({ cwd: repo, home });
    const presets = await readPresets(ctx);
    const argv = await agentCommand(ctx, presets[presets.length - 1], "developer", repo, "m", paths);
    assert.deepEqual(argv.slice(0, 3), words);
    assert.equal(argv.join(" ").includes("--add-dir /w --add-dir /t"), words[2] === "codex");
  }
});
