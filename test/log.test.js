import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { mergeSettings } from "../src/kit/settings.js";
import { writeFiles } from "./helpers/git-repo.js";
import { lastJson, startedJob } from "./helpers/job-setup.js";

const GITIGNORE = readFileSync(new URL("../templates/factory/gitignore", import.meta.url), "utf8");

/** A started job (its worktree has no hook script) in a repo with the kit's ignore rules and hooks. */
/** @param {{gitignore?: string, settings?: object}} [opts] */
async function setup({ gitignore = GITIGNORE, settings = mergeSettings({}, { repo: "/r", wtBase: "/w" }) } = {}) {
  const s = await startedJob();
  writeFiles(s.repo, { "factory/.gitignore": gitignore, ".claude/settings.json": JSON.stringify(settings) });
  return s;
}

test("on writes the switch with since, off removes it, on twice keeps since", async () => {
  const s = await setup();
  const c = s.ctx();
  assert.equal(await main(["log", "on", "--json"], c), 0);
  assert.equal(lastJson(c).since, "2026-12-10T12:00:00.000Z");
  const sw = join(s.repo, "factory/log.on");
  assert.deepEqual(JSON.parse(readFileSync(sw, "utf8")), { since: "2026-12-10T12:00:00.000Z" });
  const later = s.ctx({ now: () => new Date("2026-12-11T08:00:00Z") });
  assert.equal(await main(["log", "on", "--json"], later), 0);
  assert.equal(lastJson(later).since, "2026-12-10T12:00:00.000Z");
  assert.equal(await main(["log", "off", "--json"], c), 0);
  assert.deepEqual(lastJson(c), { on: false });
  assert.ok(!existsSync(sw));
  assert.equal(await main(["log", "off"], c), 0, "off when already off is fine");
});

test("on refuses when the logs are not ignored", async () => {
  const s = await setup({ gitignore: "jobs/\n" });
  const c = s.ctx();
  assert.equal(await main(["log", "on", "--json"], c), 3);
  assert.ok(lastJson(c).notIgnored.includes("factory/log/manager/x.jsonl"));
  assert.ok(!existsSync(join(s.repo, "factory/log.on")));
});

test("AC2 on refuses when the hook's dot files are not ignored", async () => {
  const s = await setup({ gitignore: "*.jsonl\n" });
  const c = s.ctx();
  assert.equal(await main(["log", "on", "--json"], c), 3);
  const { notIgnored } = lastJson(c);
  assert.ok(notIgnored.includes("factory/jobs/x/log/.x.json"), notIgnored.join(", "));
  assert.ok(notIgnored.includes("factory/log/manager/.x.json"), notIgnored.join(", "));
  assert.ok(!notIgnored.includes("factory/jobs/x/log/x.jsonl"), notIgnored.join(", "));
  assert.ok(!existsSync(join(s.repo, "factory/log.on")));
});

test("on warns about missing hooks and old job worktrees", async () => {
  const s = await setup({ settings: {} });
  const c = s.ctx();
  assert.equal(await main(["log", "on", "--json"], c), 0);
  const warnings = lastJson(c).warnings;
  assert.ok(warnings.some((/** @type {string} */ w) => /not in \.claude\/settings\.json: run factory update/.test(w)), warnings.join("\n"));
  assert.ok(warnings.some((/** @type {string} */ w) => w.startsWith("001-export:")), warnings.join("\n"));
  const board = s.board();
  board.jobs[0].stage = "merged";
  writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(board));
  assert.equal(await main(["log", "on", "--json"], c), 0);
  assert.ok(!lastJson(c).warnings.some((/** @type {string} */ w) => w.startsWith("001-export:")));
});

test("log shows state and sizes", async () => {
  const s = await setup();
  writeFiles(s.repo, { "factory/jobs/001-export/log/lead-s.jsonl": "0123456789", "factory/log/manager/m.jsonl": "01234" });
  const c = s.ctx();
  assert.equal(await main(["log", "--json"], c), 0);
  assert.deepEqual(lastJson(c), { on: false, since: null, bytes: { "001-export": 10, manager: 5 } });
  assert.equal(await main(["log"], c), 0);
  assert.match(c.output.at(-1) ?? "", /log: off/);
});

test("init with logging already on prints its warnings as warning: lines", async () => {
  const s = await setup();
  assert.equal(await main(["init", "--no-mod"], s.ctx()), 0);
  assert.equal(await main(["log", "on"], s.ctx()), 0);
  const c = s.ctx();
  await main(["init", "--no-mod"], c);
  assert.match(c.output.join("\n"), /^warning: 001-export: started before the update, not logged until main is merged into it$/m);
});
