// factory staging on: the branch, the settings, the kit's texts, the local release branch and the hook against pushes (src/staging-on.js, src/main-hook.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.js";
import "../src/commands/index.js";
import { githubName } from "../src/git-remote.js";
import { addBareRemote, branches, commit, git, makeRepo, writeFiles } from "./helpers/git-repo.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { hcRunOutput } from "./helpers/fixtures.js";
import { CONFIG, lastJson, setManager } from "./helpers/job-setup.js";
import { started } from "./helpers/staging-setup.js";

/** A project with its kit in git, one commit ahead of its remote. */
async function project() {
  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify(CONFIG, null, 2), "README.md": "x\n" }), home = mkdtempSync(join(tmpdir(), "fx-home-"));
  /** @param {Record<string, any>} [over] */
  const ctx = (over = {}) => fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" }, responses: { hc: {
    run: (/** @type {string[]} */ args) => ({ code: 0, stdout: hcRunOutput(args[args.indexOf("--name") + 1]), stderr: "" }), ls: { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" } } }, ...over });
  await main(["update"], ctx());
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "kit");
  const bare = addBareRemote(repo);
  git(repo, "push", "-q", "origin", "main");
  const theirs = git(repo, "rev-parse", "main");
  commit(repo, { "src/a.ts": "a\n" }, "not on the remote yet");
  setManager(repo);
  return { repo, home, ctx, bare, theirs, ours: git(repo, "rev-parse", "main") };
}
/** @param {any} s @param {any} [c] */
async function on(s, c = s.ctx()) {
  const code = await main(["staging", "on", "--json"], c);
  return { code, data: lastJson(c), c };
}
const board = (/** @type {any} */ s) => JSON.parse(readFileSync(join(s.repo, "factory/board.json"), "utf8"));
/** @param {any} s @param {string[]} args @returns {string|null} what git said when it refused */
const refused = (s, ...args) => { try { execFileSync("git", args, { cwd: s.repo, stdio: "pipe" }); return null; } catch (e) { return String(/** @type {any} */ (e).stderr); } };

test("staging on: one commit with settings and kit on the new branch, main back at its remote, nothing pushed, a check starts", async () => {
  const s = await project(), r = await on(s);
  assert.equal(r.code, 0, r.data.error);
  assert.deepEqual([git(s.repo, "branch", "--show-current"), git(s.repo, "rev-parse", "main"), git(s.repo, "rev-parse", "refs/factory/before-staging"), git(s.repo, "rev-parse", "staging~1")], ["staging", s.theirs, s.ours, s.ours]);
  const files = git(s.repo, "show", "--name-only", "--format=%s", "HEAD").split("\n");
  assert.equal(files[0], "chore(factory): jobs merge into staging, only a release changes main");
  assert.ok(files.includes("factory/project.json") && files.includes("factory/kit.lock.json") && files.some((f) => f.endsWith("factory-lead.md")), files.join());
  const cfg = JSON.parse(git(s.repo, "show", "HEAD:factory/project.json"));
  assert.deepEqual([cfg.mainBranch, cfg.releaseBranch, cfg.components], ["staging", "main", CONFIG.components]);
  assert.match(git(s.repo, "show", "HEAD:.claude/agents/factory-code-reviewer.md"), /git diff staging\.\.\.HEAD/);
  assert.equal(git(s.repo, "status", "--porcelain"), "");
  assert.deepEqual([branches(s.bare), git(s.bare, "rev-parse", "main")], [["main"], s.theirs]);
  assert.deepEqual([board(s).staging.wanted.why, board(s).stagingSetup, started(r.c).filter((t) => /: factory staging run$/.test(t)).length], ["staging is new", undefined, 1]);
});

test("the hook refuses every push to main from REPO, and no other", async () => {
  const s = await project();
  await on(s);
  for (const spec of [["staging:main"], ["HEAD:main"], ["staging:refs/heads/main"], [":main"], ["--force", "HEAD:main"]])
    assert.match(refused(s, "push", "origin", ...spec) ?? "", /Nobody pushes to the release branch/, spec.join(" "));
  assert.equal(git(s.bare, "rev-parse", "main"), s.theirs);
  assert.equal(refused(s, "push", "-q", "origin", "staging", "staging:refs/heads/main-2"), null);
  assert.deepEqual(branches(s.bare), ["main", "main-2", "staging"]);
});

test("somebody else's hook stays as it is: the lines are printed, doctor names it until they are there, and the hook still gets its input", async () => {
  const s = await project(), hook = join(s.repo, ".git/hooks/pre-push"), out = join(s.home, "seen"), own = `#!/bin/sh\ncat > '${out}'\n`;
  writeFileSync(hook, own);
  chmodSync(hook, 0o755);
  const r = await on(s), note = r.data.notes.find((/** @type {string} */ n) => n.includes("pre-push"));
  assert.equal(readFileSync(hook, "utf8"), own);
  const line = async () => { const c = s.ctx(); await main(["doctor", "--json"], c); return lastJson(c).checks.find((/** @type {any} */ x) => x.name === "release branch"); };
  assert.equal((await line()).ok, false);
  writeFileSync(hook, own.replace("#!/bin/sh\n", `#!/bin/sh\n${note.slice(note.indexOf("# factory:"))}`));
  assert.equal((await line()).ok, true);
  assert.match(refused(s, "push", "origin", "HEAD:main") ?? "", /Nobody pushes/);
  assert.equal(refused(s, "push", "-q", "origin", "staging"), null);
  assert.match(readFileSync(out, "utf8"), /^refs\/heads\/staging [0-9a-f]{40} refs\/heads\/staging 0{40}\n$/);
});

test("a hooks folder outside of .git is not written to", async () => {
  const s = await project();
  mkdirSync(join(s.home, "hooks"));
  git(s.repo, "config", "core.hooksPath", join(s.home, "hooks"));
  const r = await on(s);
  assert.ok(r.data.notes.some((/** @type {string} */ n) => n.includes("hooks/pre-push is not the factory's")));
  assert.equal(existsSync(join(s.home, "hooks/pre-push")), false);
});

/** @type {[string, (s: any) => void, RegExp][]} */
const REFUSALS = [
  ["an open job", (s) => { const b = board(s); b.jobs = [{ id: "001-a", feature: "a", branch: "factory/001-a", stage: "build", waitingFor: null, lead: null, space: null }]; writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b)); }, /001-a is not merged/],
  ["another branch", (s) => { git(s.repo, "checkout", "-q", "-b", "x"); }, /REPO is on x, not main/],
  ["a changed file", (s) => { writeFiles(s.repo, { "src/a.ts": "edit" }); }, /changes nobody committed \(src\/a\.ts\)/],
  ["a staged file", (s) => { writeFiles(s.repo, { "new.ts": "x" }); git(s.repo, "add", "new.ts"); }, /changes nobody committed \(new\.ts\)/],
  ["a branch of that name", (s) => { git(s.repo, "branch", "staging"); }, /there is a branch staging already/],
  ["a night", (s) => { const b = board(s); b.night = { run: "2026-12-10", until: null, jobs: [], titles: [] }; writeFileSync(join(s.repo, "factory/board.json"), JSON.stringify(b)); }, /a night run is on/],
  ["commits only the remote has", (s) => { const other = join(s.home, "clone"); execFileSync("git", ["clone", "-q", s.bare, other]); git(other, "config", "user.email", "a@example.com"); git(other, "config", "user.name", "A"); commit(other, { "b.ts": "b" }); git(other, "push", "-q", "origin", "HEAD:main"); }, /main on origin has commits this machine does not have/],
  ["a kit file changed by hand", (s) => { const f = join(s.repo, ".claude/agents/factory-code-reviewer.md"); writeFileSync(f, `${readFileSync(f, "utf8")}\nmy rule\n`); git(s.repo, "commit", "-qam", "mine"); }, /factory-code-reviewer\.md was changed by hand/],
  ["a remote nobody reaches", (s) => { git(s.repo, "remote", "set-url", "origin", join(s.home, "nowhere")); }, /git could not reach origin/],
];
for (const [what, spoil, why] of REFUSALS) test(`staging on is refused, and nothing changes: ${what}`, async () => {
  const s = await project();
  spoil(s);
  const before = git(s.repo, "show-ref"), r = await on(s);
  assert.equal(r.code, 3);
  assert.match(r.data.error, why);
  assert.deepEqual([git(s.repo, "show-ref").replace(/.*refs\/remotes.*\n?/g, ""), board(s).stagingSetup, existsSync(join(s.repo, ".git/hooks/pre-push"))], [before.replace(/.*refs\/remotes.*\n?/g, ""), undefined, false]);
});

test("only the manager turns it on; a second time it only puts the hook back", async () => {
  const s = await project();
  assert.equal((await on(s, s.ctx({ env: { HC_TERMINAL_ID: "t9" } }))).code, 3);
  await on(s);
  const head = git(s.repo, "rev-parse", "HEAD");
  writeFileSync(join(s.repo, ".git/hooks/pre-push"), readFileSync(join(s.repo, ".git/hooks/pre-push"), "utf8").replaceAll("heads/main", "heads/old"));
  assert.equal((await on(s)).code, 0);
  assert.match(refused(s, "push", "origin", "HEAD:main") ?? "", /Nobody pushes/);
  assert.equal(git(s.repo, "rev-parse", "HEAD"), head);
});

test("a run that was cut off anywhere goes on", async () => {
  // It dies at its n-th call of a program that changes something, for every n.
  const isChange = (/** @type {string} */ cmd, /** @type {string[]} */ args) => cmd === "git" && ["update-ref", "checkout", "add", "commit"].includes(args[0]);
  let steps = 0;
  for (let n = 1; ; n++) {
    const s = await project(), c = s.ctx(), real = c.run;
    let seen = 0;
    c.run = async (cmd, args, opts) => { if (isChange(cmd, args) && ++seen >= n) throw new Error("killed"); return real(cmd, args, opts); };
    const cut = await on(s, c).then(() => false, (e) => /killed/.test(e.message));
    if (seen < n) break;
    steps = n;
    assert.equal(cut, true, `call ${n}`);
    const r = await on(s);
    assert.equal(r.code, 0, r.data.error);
    assert.deepEqual([git(s.repo, "branch", "--show-current"), git(s.repo, "rev-parse", "main"), git(s.repo, "rev-parse", "staging~1"), git(s.repo, "status", "--porcelain"), board(s).stagingSetup],
      ["staging", s.theirs, s.ours, "", undefined], `cut at call ${n}`);
  }
  assert.ok(steps >= 5, String(steps));
});

test("without a remote it works, and says that there can be no release", async () => {
  const s = await project();
  git(s.repo, "remote", "remove", "origin");
  const r = await on(s);
  assert.equal(r.code, 0, r.data.error);
  assert.ok(r.data.notes.some((/** @type {string} */ n) => /main is on no remote/.test(n)));
  assert.equal(git(s.repo, "rev-parse", "main"), s.ours);
});

test("the GitHub name in a remote's address", () => {
  for (const url of ["git@github.com:me/my.repo.git", "https://github.com/me/my.repo", "https://x:y@github.com/me/my.repo.git", "ssh://git@github.com/me/my.repo.git\n"]) assert.equal(githubName(url), "me/my.repo", url);
  for (const url of ["/some/path", "https://gitlab.com/me/repo", "https://github.com.evil.org/me/repo", "git@github.com:me/a/b"]) assert.equal(githubName(url), null, url);
});

test("doctor names the two lists that say how much is tested before a merge into staging, until somebody has written them", async () => {
  const s = await project(), hints = async () => { const c = s.ctx(); await main(["doctor", "--json"], c); return lastJson(c).hints.filter((/** @type {string} */ h) => /--critical|--shared/.test(h)).length; };
  assert.equal(await hints(), 0, "without staging they say nothing");
  await on(s);
  const set = (/** @type {object} */ over) => commit(s.repo, { "factory/project.json": JSON.stringify({ ...JSON.parse(readFileSync(join(s.repo, "factory/project.json"), "utf8")), ...over }) }, "config");
  const both = (/** @type {object} */ ui) => ({ components: { core: { paths: ["src/**"], test: "true" }, ui: { paths: ["ui/**", "src/**"], test: "true", ...ui } } });
  set(both({}));
  assert.equal(await hints(), 2);
  set({ critical: [] });
  assert.equal(await hints(), 1);
  set(both({ shared: ["src/**"] }));
  assert.equal(await hints(), 0);
});

const GOES_BY_MAIN = {
  "scripts/skip.sh": "#!/bin/sh\nbase=$(git merge-base --all refs/heads/main HEAD)\n",
  "scripts/since.mjs": 'const { stdout } = await run("git", ["log", "--format=%H", "main..HEAD"]);\n',
  "scripts/last.py": 'subprocess.run("git -C repo diff origin/main -- app", shell=True)\n',
};
const DOES_NOT = {
  "scripts/other.sh": "#!/bin/sh\n# compared with git diff main before\ngit diff main-2 -- x\ngit log -- src/main.rs main.ts\ngit show feature/main\ngit checkout -q -b main\nmain \"$@\"\n",
  "scripts/tests/skip.test.sh": "git merge-base main HEAD\n", "test/fixtures/a.sh": "git diff main\n", "ui/a.test.ts": 'git("diff", "main");\n',
  "scripts/live/own_repo.py": 'project.git("log", "--merges", "main")\nproject.git("show", "main:a.md")\nif "refs/heads/main" in moves: pass\n',
  "docs/git.md": "git diff main\n", ".github/workflows/ci.yml": "run: git diff origin/main\n", ".claude/hooks/own.mjs": "git diff main\n",
};

test("staging on names the scripts that compare with the release branch; doctor only those the steps of factory/project.json run, until they are gone", async () => {
  const s = await project(), config = { ...CONFIG, gate: ["bash scripts/skip.sh 'src/**' || true"] };
  const doctor = async () => { const c = s.ctx(); await main(["doctor", "--json"], c); return lastJson(c).hints.filter((/** @type {string} */ h) => / go(es)? by main/.test(h)); };
  commit(s.repo, { ...GOES_BY_MAIN, ...DOES_NOT, "factory/project.json": JSON.stringify(config) });
  assert.deepEqual(await doctor(), [], "without a staging branch main is what they think it is");
  const r = await on(s), notes = r.data.notes.filter((/** @type {string} */ n) => n.includes("go by main"));
  assert.equal(notes.length, 1);
  assert.match(notes[0], /^scripts\/last\.py, scripts\/since\.mjs, scripts\/skip\.sh go by main: that is the last release now, and in a VM there is no such branch/);
  assert.match(notes[0], /factory check chooses the steps itself/);
  const [hint, ...more] = await doctor();
  assert.match(hint, /^hint: scripts\/skip\.sh goes by main: /);
  assert.deepEqual(more, []);
  commit(s.repo, { "scripts/skip.sh": "#!/bin/sh\nexit 1\n" });
  assert.deepEqual(await doctor(), []);
  commit(s.repo, { "factory/project.json": JSON.stringify({ ...JSON.parse(readFileSync(join(s.repo, "factory/project.json"), "utf8")), gate: ["git diff --quiet main...HEAD -- src || true"] }) });
  assert.match((await doctor())[0], /^hint: factory\/project\.json goes by main: /);
});

test("doctor names a script by its path in a command: not one that only stands in paths, nor part of a longer name; the human's git settings change nothing", async () => {
  const s = await project(), uses = "git diff --quiet main...HEAD\n";
  commit(s.repo, { "package.json": `{"scripts":{\n"changelog":"git log origin/main..HEAD"}}\n`, "a.sh": uses, "tools/b.sh": uses, "scripts/long.sh": `${"git diff ".repeat(4000)}mainly\n`,
    "factory/project.json": JSON.stringify({ ...CONFIG, gate: ["bash scripts/a.sh && ./tools/b.sh"], components: { ...CONFIG.components, root: { paths: ["package.json"], test: "true" } } }) });
  for (const [key, value] of [["grep.lineNumber", "true"], ["grep.column", "true"], ["color.grep", "always"]]) git(s.repo, "config", key, value);
  const start = Date.now(), { notes } = (await on(s)).data;
  assert.match(notes.find((/** @type {string} */ n) => n.includes("go by main")), /^a\.sh, package\.json, tools\/b\.sh go by main/);
  assert.ok(Date.now() - start < 20_000, "a long line is not read");
  const c = s.ctx();
  await main(["doctor", "--json"], c);
  assert.deepEqual(lastJson(c).hints.filter((/** @type {string} */ h) => / go(es)? by main/.test(h)).map((/** @type {string} */ h) => h.split(" go")[0]), ["hint: tools/b.sh"]);
});

test("staging on without such a script says nothing of it", async () => {
  const s = await project();
  commit(s.repo, DOES_NOT);
  assert.ok(!(await on(s)).data.notes.some((/** @type {string} */ n) => n.includes("by main")));
});
