import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { commit, git, writeFiles } from "./helpers/git-repo.js";
import { lastJson, startedJob } from "./helpers/job-setup.js";

const LATER = "# Later\n\n- src/types.ts – split it (from 000-a)\n- [bug] src/types.ts – maybe wrong (from 000-a)\n- README.md – typo (from 000-a)\n";
const FILES = { "src/types.ts": "a\n", "README.md": "r\n" };

test("AC4 factory later lists the waiting items of the plan's files, and changes nothing", async () => {
  const s = await startedJob({ files: { ...FILES, "factory/later.md": LATER } });
  writeFiles(s.jobDir, { "plan.md": "## Tasks\n- t1-a | core | after: - | src/*.ts\n" });
  const before = git(s.repo, "status", "--porcelain"), c = s.ctx({ cwd: s.jobWt });
  assert.equal(await main(["later", "001-export"], c), 0, c.errors.join());
  assert.match(c.output.join("\n"), /^2 follow-ups wait for a job that changes these files\. Take at most 3, .*## Taken along/);
  assert.deepEqual(c.output.join("\n").split("\n").filter((l) => l.startsWith("- ")), ["- src/types.ts – split it (from 000-a)", "- [bug] src/types.ts – maybe wrong (from 000-a)"]);
  assert.equal(git(s.repo, "status", "--porcelain"), before);
  assert.equal(readFileSync(join(s.repo, "factory/later.md"), "utf8"), LATER);
  const j = s.ctx();
  await main(["later", "001-export", "--json"], j);
  assert.deepEqual(lastJson(j).items[0], { text: "src/types.ts – split it", jobs: ["000-a"] });
});

test("AC4 nothing waits, also without a later.md; a plan without tasks is exit 3", async () => {
  const s = await startedJob({ files: FILES });
  writeFiles(s.jobDir, { "plan.md": "## Tasks\n- t1-a | core | after: - | src/new.ts\n" });
  const c = s.ctx();
  assert.equal(await main(["later", "001-export"], c), 0);
  assert.deepEqual(c.output, ["no follow-up waits for the files of this plan"]);
  for (const plan of ["# Plan\n", null]) {
    if (plan) writeFiles(s.jobDir, { "plan.md": plan }); else rmSync(join(s.jobDir, "plan.md"));
    const d = s.ctx();
    assert.equal(await main(["later", "001-export"], d), 3);
    assert.deepEqual(d.errors, ["001-export: plan.md has no task line yet: write its ## Tasks first"]);
  }
  assert.equal(await main(["later"], s.ctx()), 2);
});

const BACKLOG = `# Backlog

- [ ] Installation, Rest – Aus 171. (1) src/types.ts – a (2) README.md – b (from 171-x)
- [ ] Small – README.md – c
- [ ] Small Thing – README.md – d
- [ ] Next – src/types.ts – e (after: Small Thing)
- [ ] Cap One – src/types.ts – f (cap: cap-x)
- [~] Cap Two – src/types.ts – g (cap: cap-x)
- [ ] Brief – src/types.ts – h (brief: dark-mode)
- [ ] No File – the look
- [x] Done – src/types.ts – i → 001-export

## Triage

- [?] [bug] src/types.ts:3 – loops (proof: x) (review-code, round 1) (from 002-b)
- [?] Flaky: \`sh src/types.ts\` [ui e2e] failed once and passed on rerun, in 3 jobs (from 000-a, 001-b, 002-c)
- [?] F2 src/types.ts – z (finding F2, code audit) (from 003-c)
`;

/** @param {string|null} [later] */
async function triageRepo(later = null) {
  const s = await startedJob({ files: FILES });
  commit(s.repo, { "factory/backlog.md": BACKLOG, ...(later ? { "factory/later.md": later } : {}) }, "backlog");
  const read = (/** @type {string} */ f) => existsSync(join(s.repo, f)) ? readFileSync(join(s.repo, f), "utf8") : null;
  const move = async (/** @type {string} */ title, /** @type {Record<string, string>} */ env = {}) => {
    const c = s.ctx({ env });
    return { code: await main(["triage", "later", title], c), out: [...c.output, ...c.errors].join("\n") };
  };
  return { ...s, read, move };
}

test("AC7 factory triage later moves an open and an untriaged line, without a commit", async () => {
  const s = await triageRepo("# Later\n\n- README.md – typo (from 000-a)\n"), head = git(s.repo, "rev-parse", "HEAD");
  const r = await s.move("installation, rest");
  assert.equal(r.code, 0, r.out);
  assert.equal((await s.move("[bug] src/types.ts:3")).code, 0);
  assert.equal(s.read("factory/later.md"), "# Later\n\n- README.md – typo (from 000-a)\n"
    + "- Installation, Rest – Aus 171. (1) src/types.ts – a (2) README.md – b (from 171-x)\n- [bug] src/types.ts:3 – loops (proof: x) (from 002-b)\n");
  assert.equal(s.read("factory/backlog.md"), BACKLOG.split("\n").filter((l) => !/Installation|loops/.test(l)).join("\n"));
  assert.equal(git(s.repo, "rev-parse", "HEAD"), head);
});

test("AC7 it refuses what is no such line, and changes nothing", async () => {
  const s = await triageRepo();
  /** @type {[string, RegExp][]} */
  const cases = [
    ["Nothing Like It", /^no open line \(- \[ \]\) or line to triage \(- \[\?\]\) in factory\/backlog\.md begins with "Nothing Like It"$/],
    ["Done", /^no open line/],
    ["Cap Two", /^no open line/],
    ["Cap One", /belongs to a capability/],
    ["Brief", /has a brief/],
    ["Small Thing", /"Next" waits for it/],
    ["F2 src", /a finding the human sent to the backlog/],
    ["No File", /names no file git tracks: no job would ever find it/],
    ["Sma", /^2 lines begin with "Sma", name more of one: "Small – README\.md – c", "Small Thing – README\.md – d"$/],
    ["Flaky", /a flaky step waits by itself/],
  ];
  for (const [title, why] of cases) {
    const r = await s.move(title);
    assert.deepEqual([r.code, why.test(r.out)], [3, true], `${title}: ${r.out}`);
  }
  assert.deepEqual([s.read("factory/backlog.md"), s.read("factory/later.md")], [BACKLOG, null]);
  assert.equal((await s.move("Small")).code, 0, "the whole title wins over a longer one");
  assert.equal(await main(["triage", "later"], s.ctx()), 2);
  assert.equal(await main(["triage", "sooner", "x"], s.ctx()), 2);
});

test("AC7 only the manager moves a line", async () => {
  const s = await triageRepo();
  const r = await s.move("Small", { HC_TERMINAL_ID: "t-lead" });
  assert.equal(r.code, 3);
  assert.match(r.out, /factory triage later is for the manager/);
  assert.equal(s.read("factory/backlog.md"), BACKLOG);
});

test("AC9 what waits in later.md starts no job and stops none", async () => {
  const s = await startedJob({ files: { ...FILES, "factory/later.md": LATER, "factory/backlog.md": "# Backlog\n" } });
  const n = s.ctx();
  assert.equal(await main(["next"], n), 3);
  assert.match(n.errors.join(), /has no open line/);
  const t = s.ctx();
  await main(["triage"], t);
  assert.deepEqual(t.output, ["nothing to triage"]);
  const st = s.ctx();
  await main(["status"], st);
  assert.doesNotMatch(st.output.join("\n"), /triage/);
});
