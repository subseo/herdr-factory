// The backlog's (spec check) tag: a line that factory next starts with a spec check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { parseBacklog, resolveBacklog, withTags } from "../src/backlog.js";
import { makeRepo } from "./helpers/git-repo.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { hcRunOutput } from "./helpers/fixtures.js";
import { lastJson } from "./helpers/job-setup.js";

const NOTHING = { merged: () => false, capDone: () => false };
/** @param {string} line */
const one = (line) => parseBacklog(`# Backlog\n\n${line}\n`)[0];

test("parseBacklog reads spec check as the last key, alone or after cap, after and design", () => {
  const forms = /** @type {[string, string|null, string[], boolean][]} */ ([
    ["(spec check)", null, [], false],
    ["(design, spec check)", null, [], true],
    ["(after: Login, spec check)", null, ["Login"], false],
    ["(cap: cap-ui, after: A & B, design, spec check)", "cap-ui", ["A", "B"], true],
  ]);
  for (const [bracket, cap, after, design] of forms) {
    const l = one(`- [ ] Clocks – nicer clocks ${bracket}`);
    assert.deepEqual([l.specCheck, l.design, l.cap, l.after, l.feature, l.badTag], [true, design, cap, after, "Clocks – nicer clocks", null], bracket);
  }
  assert.equal(one("- [ ] Clocks – nicer clocks (design)").specCheck, false);
  assert.equal(one("- [ ] Clocks – nicer clocks").specCheck, false);
});

test("a spec check bracket in another form is an error; text that only mentions it stays text", () => {
  for (const bracket of ["(spec-check)", "(Spec check)", "(spec check, design)", "(spec check: yes)"]) {
    const r = resolveBacklog(parseBacklog(`# Backlog\n\n- [ ] Clocks – x ${bracket}\n`), NOTHING);
    assert.deepEqual(r.errors, [`line 3: tag bracket not understood: ${bracket}`], bracket);
  }
  const l = one("- [ ] Docs – x (start it with --spec-check)");
  assert.deepEqual([l.specCheck, l.badTag], [false, null]);
});

test("withTags writes spec check last, and parsing gives it back", () => {
  for (const [tags, text] of /** @type {[Parameters<typeof withTags>[1], string][]} */ ([
    [{ specCheck: true }, "T – x (spec check)"],
    [{ cap: "cap-ui", after: ["A"], design: true, specCheck: true }, "T – x (cap: cap-ui, after: A, design, spec check)"],
  ])) {
    assert.equal(withTags("T – x", tags), text);
    assert.equal(one(`- [ ] ${text}`).specCheck, true);
  }
});

test("factory next queues a (spec check) line with specCheck on the board", async () => {
  const config = { version: 1, components: { app: { paths: ["**"], test: "true" } } };
  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify(config),
    "factory/backlog.md": "# Backlog\n\n- [ ] Export – CSV export (spec check)\n" });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  const c = fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" },
    responses: { hc: { run: (/** @type {string[]} */ a) => ({ code: 0, stdout: hcRunOutput(a[a.indexOf("--name") + 1]), stderr: "" }),
      ls: { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" } } } });
  assert.equal(await main(["next", "--json"], c), 0, JSON.stringify(lastJson(c)));
  const job = JSON.parse(readFileSync(join(repo, "factory/board.json"), "utf8")).jobs[0];
  assert.equal(job.specCheck, true);
  assert.match(readFileSync(join(repo, "factory/backlog.md"), "utf8"), /- \[x\] Export – CSV export \(spec check\) → 001-export/);
});
