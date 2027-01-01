// factory release: what stops one, the check from nothing, the pull request, and what follows the human's merge. GitHub is a bare repo here and gh a fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { releaseText, plain, MAX_TEXT } from "../src/release-report.js";
import { startRelease } from "../src/release.js";
import { ownId } from "../src/process-id.js";
import { addBareRemote, branches, commit, git, writeFiles } from "./helpers/git-repo.js";
import { CONFIG, lastJson } from "./helpers/job-setup.js";
import { IGNORED, patchBoard, sent, shaOf, stagingJob, started } from "./helpers/staging-setup.js";

const OK = (/** @type {unknown} */ out = "") => ({ code: 0, stdout: typeof out === "string" ? out : JSON.stringify(out), stderr: "" });
const PR = "https://github.com/me/app/pull/7";

/** staging is one commit ahead of main on GitHub. @param {{config?: object, files?: Record<string, string>, releaseBranch?: string}} [opts] */
async function project({ config = {}, files = {}, releaseBranch = "main" } = {}) {
  const s = await stagingJob({ config: { releaseBranch, ...config }, files: { ...IGNORED, ...files } });
  if (releaseBranch !== "main") git(s.repo, "branch", releaseBranch, "main");
  const bare = addBareRemote(s.repo);
  git(s.repo, "push", "-q", "origin", `${releaseBranch}:${releaseBranch}`);
  commit(s.repo, { "src/types.ts": "new\n" });
  /** What GitHub knows, and what gh was asked. @type {{open: boolean, view: any, created: string[]|null, closed: string[]|null, loggedIn: boolean, foreign: any[], body: string, during: (() => Promise<unknown>)|null}} */
  const hub = { open: false, view: { state: "OPEN", mergeCommit: null }, created: null, closed: null, loggedIn: true, foreign: [], body: "", during: null };
  const gh = { auth: () => hub.loggedIn ? OK() : { code: 1, stdout: "", stderr: "no" }, api: OK({ protected: false }), pr: (/** @type {string[]} */ a) => {
    if (a[1] === "list") return OK([...hub.foreign, ...hub.open ? [{ url: PR, headRefOid: git(bare, "rev-parse", branches(bare).filter((b) => b.startsWith("release/")).at(-1) ?? ""), isCrossRepository: false }] : []]);
    if (a[1] === "view") return OK(hub.view);
    if (a[1] === "close") { hub.closed = a; return OK(); }
    hub.created = a; hub.open = true;
    return (hub.during?.() ?? Promise.resolve()).then(() => OK(`Creating…\n${PR}\n`));
  } };
  /** @param {Record<string, any>} [over] */
  const ctx = (over = {}) => {
    const c = s.ctx(over), hc = s.ctx().run, real = c.run;
    c.run = async (cmd, args, opts) => {
      if (cmd === "gh") { c.calls.push({ cmd, args }); if (args[1] === "create") hub.body = opts?.input ?? ""; return /** @type {any} */ (gh)[args[0]] instanceof Function ? /** @type {any} */ (gh)[args[0]](args) : /** @type {any} */ (gh)[args[0]]; }
      const r = await real(cmd, args, opts);
      return cmd === "git" && args[0] === "remote" && args[1] === "get-url" && r.stdout.trim() === bare ? OK("git@github.com:me/app.git\n") : r;
    };
    void hc;
    return c;
  };
  /** @param {string[]} args @returns {Promise<{code: number, data: any, c: any}>} */
  const run = async (...args) => { const c = ctx(), code = await main([...args, "--json"], c); return { code, data: lastJson(c), c }; };
  /** The human merges on GitHub. @param {"merge"|"squash"} how @param {Record<string, string>} [files] */
  const mergeThere = (how, files = {}) => {
    const clone = join(s.home, `clone-${how}`);
    execFileSync("git", ["clone", "-q", "-b", releaseBranch, bare, clone]);
    git(clone, "config", "user.email", "h@example.com"); git(clone, "config", "user.name", "H");
    const head = branches(bare).find((b) => b.startsWith("release/"));
    if (how === "merge") git(clone, "merge", "-q", "--no-ff", "-m", "Release", `origin/${head}`);
    else { git(clone, "merge", "-q", "--squash", `origin/${head}`); git(clone, "commit", "-qm", "Release"); }
    if (Object.keys(files).length) { writeFiles(clone, files); git(clone, "add", "-A"); git(clone, "commit", "-q", "--amend", "--no-edit"); }
    git(clone, "push", "-q", "origin", `HEAD:${releaseBranch}`);
    const oid = git(clone, "rev-parse", "HEAD");
    hub.view = { state: "MERGED", mergeCommit: { oid } };
    return oid;
  };
  return { ...s, bare, hub, ctx, run, mergeThere, release: () => s.board().release };
}
const pushes = (/** @type {any} */ c) => c.calls.filter((/** @type {any} */ x) => x.cmd === "git" && x.args.includes("push")).map((/** @type {any} */ x) => x.args.join(" "));

test("the whole way: check, branch, pull request, the human's merge, tag, back into staging; two pushes, both by sha and full name", async () => {
  const s = await project(), sha = shaOf(s), base = shaOf(s, "main");
  const begun = await s.run("release", "1.2.0");
  assert.equal(begun.code, 0, begun.data.error);
  assert.deepEqual([s.release().state, s.release().sha, s.release().base, pushes(begun.c)], ["check", sha, base, []]);
  assert.match(started(begun.c).join(), /^release-\S+: factory release run$/);
  commit(s.repo, { "src/later.ts": "x" });
  const ran = await s.run("release", "run");
  assert.deepEqual([ran.code, s.release().state, s.release().pr.url, pushes(ran.c)], [0, "open", PR, [`push -q --no-follow-tags --recurse-submodules=no origin ${sha}:refs/heads/release/1.2.0`]]);
  assert.equal(git(s.bare, "rev-parse", "release/1.2.0"), sha);
  assert.equal(s.board().staging.green.sha, sha, "staging is green there too");
  assert.match(sent(ran.c).join(), /release 1\.2\.0 is checked and waits for the human: https:/);
  const file = join(s.repo, "factory/release/1.2.0/pull-request.md");
  assert.deepEqual(s.hub.created, ["pr", "create", "--repo", "me/app", "--base", "main", "--head", "release/1.2.0", "--title", "Release 1.2.0", "--body-file", "-"]);
  assert.equal(s.hub.body, readFileSync(file, "utf8"));
  const waits = await s.run("release");
  assert.deepEqual([waits.data.state, pushes(waits.c)], ["open", []]);
  const merge = s.mergeThere("merge"), tip = shaOf(s);
  writeFileSync(join(s.repo, "src/types.ts"), "an edit\n");
  const done = await s.run("release");
  assert.equal(done.code, 0, done.data.error);
  assert.deepEqual([done.data.state, pushes(done.c)], ["done", [`push -q --no-follow-tags --recurse-submodules=no origin ${merge}:refs/tags/v1.2.0`]]);
  assert.deepEqual([git(s.repo, "rev-parse", "main"), git(s.repo, "rev-parse", "v1.2.0"), git(s.bare, "rev-parse", "v1.2.0")], [merge, merge, merge]);
  assert.deepEqual([git(s.repo, "rev-parse", "staging^1"), git(s.repo, "rev-parse", "staging^2"), git(s.repo, "diff", "--name-only", tip, "staging")], [tip, merge, ""]);
  assert.equal(git(s.repo, "status", "--porcelain"), "M src/types.ts", "the human's edit is theirs");
  assert.deepEqual(pushes((await s.run("release")).c), [], "again: nothing to do");
  assert.equal((await s.run("release", "1.2.0")).code, 3, "the tag is there");
});

test("a squash merge is as good: the trees are the same, and the next release begins from it", async () => {
  const s = await project();
  await s.run("release", "1.0.0");
  await s.run("release", "run");
  const merge = s.mergeThere("squash");
  assert.equal((await s.run("release")).data.state, "done");
  assert.equal(git(s.repo, "merge-base", merge, "staging"), merge);
  commit(s.repo, { "src/types.ts": "more\n" });
  s.hub.open = false;
  assert.equal((await s.run("release", "1.1.0")).code, 0);
});

test("another tree than the checked one: no tag, the files are named, and the release is over", async () => {
  const s = await project();
  await s.run("release", "1.0.0");
  await s.run("release", "run");
  s.mergeThere("merge", { "src/sneaked.ts": "x" });
  const r = await s.run("release");
  assert.equal(r.code, 3);
  assert.match(r.data.error, /main is not what was checked.*Different: src\/sneaked\.ts/);
  assert.deepEqual([git(s.repo, "tag"), pushes(r.c), s.release().state], ["", [], "stopped"]);
  git(s.repo, "fetch", "-q", "origin", "main"); git(s.repo, "merge", "-q", "--no-ff", "--no-edit", "origin/main");
  s.hub.open = false;
  assert.equal((await s.run("release", "1.0.1")).code, 0, "a new one goes on from there, although main has the same files: nobody has checked them");
});

test("a red check ends it: nothing was pushed, the manager hears the step, and the version is free", async () => {
  const s = await project({ config: { release: { steps: [{ name: "update test", command: "test -e src/fixed" }] } } });
  await s.run("release", "1.0.0");
  const r = await s.run("release", "run");
  assert.deepEqual([r.code, s.release().state, s.release().why, pushes(r.c), s.hub.created], [1, "red", "red: update test", [], null]);
  assert.match(sent(r.c).join(), /release 1\.0\.0 is over, its check is red: update test\. Log: .*factory\/release\/1\.0\.0\/check-1\.log\. Nothing was pushed/);
  assert.equal(s.board().staging?.red ?? null, null);
  commit(s.repo, { "src/fixed": "x" });
  assert.equal((await s.run("release", "1.0.0")).code, 0);
  assert.equal((await s.run("release", "run")).data.release.state, "open");
});

test("release.steps run last, with the version and the base; the check takes nothing over, leaves no worktree and no warm build", async () => {
  const s = await project({ config: { components: { core: { paths: ["src/**"], test: "test ! -e built && touch built" } }, release: { steps: [{ name: "vars", command: 'echo "v=$FACTORY_RELEASE_VERSION b=$FACTORY_RELEASE_BASE"' }] } }, files: { ".gitignore": "built\n" } });
  await s.run("release", "1.0.0");
  await s.run("release", "run");
  const res = JSON.parse(readFileSync(join(s.repo, "factory/release/1.0.0/check-1.json"), "utf8"));
  assert.deepEqual(res.steps.map((/** @type {any} */ st) => [st.component, st.command.slice(0, 6), st.reused]), [["core", "test !", undefined], [null, "echo \"", undefined]]);
  assert.match(readFileSync(res.log, "utf8"), new RegExp(`^v=1\\.0\\.0 b=${s.release().base}$`, "m"));
  assert.deepEqual(readdirSync(s.wt).filter((f) => f.startsWith("factory-release")), []);
  await s.run("release", "stop", "again");
  assert.match(s.hub.closed?.join(" ") ?? "", /^pr close 7 --repo me\/app --comment Release 1\.0\.0 is stopped: again$/);
  s.hub.open = false;
  await s.run("release", "1.0.0");
  const r = await s.run("release", "run");
  assert.equal(JSON.parse(readFileSync(join(s.repo, "factory/release/1.0.0/check-2.json"), "utf8")).steps[0].reused, undefined);
  assert.deepEqual([pushes(r.c), r.data.release.state], [[], "open"], "the branch of the first try has this very commit");
});

test("the same version again with other code takes a second branch", async () => {
  const s = await project();
  await s.run("release", "1.0.0");
  await s.run("release", "run");
  await s.run("release", "block", "the migration loses a table");
  assert.deepEqual([s.release().state, s.release().why], ["stopped", "the migration loses a table"]);
  commit(s.repo, { "src/types.ts": "better\n" });
  assert.match((await s.run("release", "1.0.0")).data.error, /no release while something blocks it: 1\. the migration/);
  assert.equal((await s.run("release", "unblock", "2")).code, 3);
  await s.run("release", "unblock", "1");
  s.hub.open = false;
  await s.run("release", "1.0.0");
  const r = await s.run("release", "run");
  assert.deepEqual([pushes(r.c), s.hub.created?.[7]], [[`push -q --no-follow-tags --recurse-submodules=no origin ${shaOf(s)}:refs/heads/release/1.0.0-2`], "release/1.0.0-2"]);
});

const RED = { sha: "b".repeat(40), at: "2026-12-10T12:00:00Z", check: "check-2", steps: [] };
/** @type {[string, (s: any) => void, RegExp, string?][]} */
const REFUSALS = [
  ["no version", () => {}, /is no version/, "next"], ["a version that is an option", () => {}, /is no version|usage|Unknown/, "1.0"],
  ["staging is red", (s) => patchBoard(s, (b) => { b.staging = { red: RED }; }), /staging is red at bbbbbbb/],
  ["a night is on", (s) => patchBoard(s, (b) => { b.night = { run: "2026-12-10", until: null, jobs: [], titles: [] }; }), /a night run is on/],
  ["gh is not logged in", (s) => { s.hub.loggedIn = false; }, /gh is missing or not logged in/],
  ["the tag is here", (s) => git(s.repo, "tag", "v1.0.0"), /v1\.0\.0 is there already/],
  ["the tag is on GitHub", (s) => { git(s.repo, "push", "-q", "origin", "main:refs/tags/v1.0.0"); }, /v1\.0\.0 is there already/],
  ["main has more", (s) => { const c = join(s.home, "c"); execFileSync("git", ["clone", "-q", "-b", "main", s.bare, c]); git(c, "config", "user.email", "h@example.com"); git(c, "config", "user.name", "H"); commit(c, { "hot.ts": "x" }); git(c, "push", "-q"); }, /main on GitHub has commits that staging does not have/],
  ["nothing is new", (s) => git(s.repo, "reset", "-q", "--hard", "main"), /staging has nothing that main does not have/],
  ["GitHub is not the remote", (s) => git(s.repo, "remote", "set-url", "origin", `${s.bare}/.`), /a release is a pull request on GitHub/],
];
for (const [what, spoil, why, version = "1.0.0"] of REFUSALS) test(`no release begins: ${what}`, async () => {
  const s = await project();
  spoil(s);
  const r = await s.run("release", version);
  assert.ok(r.code === 3 || r.code === 2, String(r.code));
  assert.match(r.data.error, why);
  assert.deepEqual([s.release(), pushes(r.c)], [undefined, []]);
});

test("only the manager, one at a time, and only with staging", async () => {
  const s = await project(), other = () => s.ctx({ env: { HC_TERMINAL_ID: "t9" } });
  for (const args of [["release", "1.0.0"], ["release"], ["release", "stop", "x"], ["release", "block", "x"], ["release", "unblock", "1"]]) assert.equal(await main([...args, "--json"], other()), 3, args.join(" "));
  await s.run("release", "1.0.0");
  assert.match((await s.run("release", "1.1.0")).data.error, /release 1\.0\.0 is open \(check\)/);
  const off = await stagingJob({ config: { mainBranch: "main", releaseBranch: undefined } }), c = off.ctx();
  assert.equal(await main(["release", "1.0.0", "--json"], c), 2);
  assert.match(lastJson(c).error, /factory staging on/);
});

test("nothing goes on in a night: the check may end, the pull request waits for the morning", async () => {
  const s = await project();
  await s.run("release", "1.0.0");
  const night = { run: "2026-12-10", until: null, jobs: [], titles: [] };
  patchBoard(s, (b) => { b.night = night; });
  const c = s.ctx();
  await startRelease(c, s.repo);
  assert.deepEqual(started(c), []);
  const r = await s.run("release", "run");
  assert.deepEqual([s.release().state, pushes(r.c)], ["checked", []]);
  patchBoard(s, (b) => { b.night.ended = "2026-12-10T12:00:00Z"; });
  const claim = s.ctx();
  await main(["manager", "claim"], claim);
  assert.ok(started(claim).some((t) => /factory release run$/.test(t)));
  assert.equal((await s.run("release", "run")).data.release.state, "open");
});

test("cut off anywhere it goes on: after the check, after the push, after the pull request, and after each step behind the merge", async () => {
  const s = await project();
  await s.run("release", "1.0.0");
  patchBoard(s, (b) => { b.release.running = { ...ownId(), pid: 999999999 }; });
  /** Dies at the first call that fits. @param {string[]} args @param {(cmd: string, args: string[]) => boolean} at */
  const cut = async (args, at) => {
    const c = s.ctx(), real = c.run;
    let dead = false;
    c.run = async (cmd, a, o) => { if (dead || at(cmd, a)) { dead = true; throw new Error("killed"); } return real(cmd, a, o); };
    await main([...args, "--json"], c).catch(() => {});
    assert.ok(dead, args.join(" "));
  };
  await cut(["release", "run"], (cmd, a) => cmd === "git" && a[0] === "push");
  assert.equal(s.release().state, "checked");
  await cut(["release", "run"], (cmd, a) => cmd === "gh" && a[1] === "list");
  await cut(["release", "run"], (cmd, a) => cmd === "gh" && a[1] === "create");
  s.hub.open = true;
  const r = await s.run("release", "run");
  assert.deepEqual([r.data.release.state, s.hub.created, existsSync(join(s.repo, "factory/release/1.0.0/check-2.json"))], ["open", null, false], "it found the one that is there, and checked once");
  const merge = s.mergeThere("merge");
  for (const verb of ["commit-tree", "update-ref", "push"]) await cut(["release"], (cmd, a) => cmd === "git" && a[0] === verb);
  const tip = shaOf(s, "staging");
  assert.equal((await s.run("release")).data.state, "done");
  assert.deepEqual([git(s.repo, "rev-parse", "v1.0.0"), shaOf(s, "staging"), git(s.bare, "rev-parse", "v1.0.0")], [merge, tip, merge]);
});

test("a red check of staging at its commit stops it; a stopped release pushes nothing any more", async () => {
  const s = await project({ config: { components: { core: { paths: ["src/**"], test: "test ! -e /dev/null" } } } });
  await s.run("release", "1.0.0");
  patchBoard(s, (b) => { b.staging = { wanted: { why: "x", n: 1 }, asked: 1 }; });
  await s.run("staging", "run");
  assert.deepEqual([s.release().state, /staging is red at its commit/.test(s.release().why)], ["stopped", true]);
  const r = await s.run("release", "run");
  assert.deepEqual([r.data.release, pushes(r.c)], [null, []]);
});

test("a release branch with a slash in its name", async () => {
  const s = await project({ releaseBranch: "live/main" });
  await s.run("release", "1.0.0");
  await s.run("release", "run");
  const merge = s.mergeThere("merge");
  assert.equal((await s.run("release")).data.state, "done");
  assert.equal(git(s.repo, "rev-parse", "live/main"), merge);
});

test("the text: what to look at first, jobs, capabilities, steps, what was not checked; nothing in it acts on GitHub", async () => {
  const s = await project(), base = shaOf(s, "main");
  commit(s.repo, { "factory/history/001-export/spec.md": "# Export\n- **AC1** [unit] x\n- **AC2** [manual] look at the list\n", "factory/history/001-export/decision.md": "APPROVE\n\n## Manual check\n1. Open @everyone <script>\n",
    "factory/capabilities/cap-x.md": "# X\n\nStatus: done\n", "factory/decisions.md": "## 2026-12-10 use y\n" });
  const release = /** @type {any} */ ({ version: "1.0.0", try: 1, sha: shaOf(s), base, state: "checked", at: "", check: "check-1" });
  const job = { id: "001-export", feature: "Export – fixes #3 for @me", approvedCheckChanges: ["core test"] };
  const text = await releaseText(s.ctx(), s.repo, /** @type {any} */ ({ jobs: [job] }), { ...release, steps: [{ name: "core test", code: 0, seconds: 300 }], place: "vm" });
  assert.deepEqual([...text.matchAll(/^## (.+)$/gm)].map((m) => m[1]), ["Look at by hand", "Not checked", "Jobs", "Capabilities done", "Checked", "Changes of the checks that were approved", "Decisions"]);
  for (const part of [/001-export: AC2\\\*\\\* \\\[manual\\\] look at the list/, /cap-x: X/, /core test: green, 5 min/, /installation, update from the last release/, /2026-12-10 use y/, /001-export: core test/]) assert.match(text, part);
  assert.doesNotMatch(text, /@\w|#\d|<script/);
  const many = await releaseText(s.ctx(), s.repo, /** @type {any} */ ({ jobs: [] }), { ...release, steps: Array.from({ length: 5000 }, (_, i) => ({ name: `core k${i}`, code: 0 })) });
  assert.ok(many.length <= MAX_TEXT && /… and \d+ more lines/.test(many), String(many.length));
  assert.equal(plain("a\u0000b\nc\u001b[31m"), "a b c \\[31m");
  assert.doesNotMatch(plain("Closes GH-3, www.x.example ftp://x a\u202eb"), /GH-3|www\.|:\/\/|\u202e/);
});

test("a pull request from a fork with the same branch name, or of another commit, is not the release", async () => {
  const s = await project();
  s.hub.foreign = [{ url: "https://github.com/me/app/pull/3", headRefOid: shaOf(s), isCrossRepository: true }, { url: "https://github.com/me/app/pull/4", headRefOid: shaOf(s, "main"), isCrossRepository: false }];
  await s.run("release", "1.0.0");
  assert.equal((await s.run("release", "run")).data.release.pr.url, PR);
  assert.ok(s.hub.created);
});

test("a push goes only where the release was begun for, and only its branch leaves", async () => {
  const s = await project(), other = addBareRemote(s.repo, "other");
  git(s.repo, "config", "push.followTags", "true");
  git(s.repo, "tag", "-a", "-m", "x", "private-note");
  await s.run("release", "1.0.0");
  assert.equal(s.release().github, "me/app");
  git(s.repo, "config", "remote.origin.pushurl", other);
  const r = await s.run("release", "run");
  assert.deepEqual([s.release().state, pushes(r.c), branches(other)], ["checked", [], []]);
  assert.match(s.release().why, /a push to origin would not go to me\/app alone/);
  git(s.repo, "config", "unset", "remote.origin.pushurl");
  patchBoard(s, (b) => { b.release.github = "me/before"; });
  assert.match((await s.run("release", "run")).data.release.why, /origin is me\/app now, and the release was begun for me\/before/);
  patchBoard(s, (b) => { b.release.github = "me/app"; });
  assert.equal((await s.run("release", "run")).data.release.state, "open");
  assert.equal(git(s.bare, "tag"), "", "no tag went along");
});

test("stopped while GitHub makes the pull request, or killed right after: it is closed all the same", async () => {
  const s = await project();
  await s.run("release", "1.0.0");
  s.hub.during = async () => { patchBoard(s, (b) => { b.release.state = "stopped"; b.release.why = "x"; }); };
  await s.run("release", "run");
  assert.match(String(s.hub.closed), /^pr,close,7/);
  s.hub.during = null; s.hub.closed = null; s.hub.open = false;
  await s.run("release", "1.0.0");
  const c = s.ctx(), real = c.run;
  c.run = async (cmd, a, o) => { if (cmd === "gh" && a[1] === "create") { await real(cmd, a, o); throw new Error("killed"); } return real(cmd, a, o); };
  await main(["release", "run"], c);
  assert.equal(s.release().state, "checked");
  await s.run("release", "stop", "no");
  assert.match(String(s.hub.closed), /^pr,close,7/);
});

test("what the human has merged on GitHub is finished, not stopped", async () => {
  const s = await project();
  await s.run("release", "1.0.0");
  await s.run("release", "run");
  s.mergeThere("merge");
  const b = await s.run("release", "block", "a hole");
  assert.deepEqual([b.code, b.data.stopped, s.release().state, s.hub.closed], [0, null, "open", null]);
  const r = await s.run("release", "stop", "x");
  assert.deepEqual([r.code, r.data.stopped, s.release().state], [0, false, "done"], r.data.error);
});

test("a merged release that cannot be finished is ended by stop, and the next version can go on", async () => {
  const s = await project();
  await s.run("release", "1.0.0");
  await s.run("release", "run");
  s.mergeThere("merge");
  git(s.repo, "push", "-q", "origin", `${shaOf(s, "main")}:refs/tags/v1.0.0`);
  assert.match((await s.run("release")).data.error, /refs\/tags\/v1\.0\.0 is on origin already/);
  const r = await s.run("release", "stop", "x");
  assert.deepEqual([r.code, r.data.stopped, s.release().state, s.hub.closed], [0, true, "stopped", null], r.data.error);
  assert.match(r.data.warnings.join(), /is merged on GitHub and could not be finished: refs\/tags\/v1\.0\.0 is on origin/);
});

test("a tag with a message that the human made on the merge is the release's own", async () => {
  const s = await project();
  await s.run("release", "1.0.0");
  await s.run("release", "run");
  s.mergeThere("merge");
  git(s.bare, "-c", "user.name=h", "-c", "user.email=h@example.com", "tag", "-a", "-m", "out", "v1.0.0", "main");
  assert.equal((await s.run("release")).data.state, "done");
});

test("while GitHub does not answer a red staging leaves the release open, and only the human's word ends it", async () => {
  const s = await project();
  await s.run("release", "1.0.0");
  await s.run("release", "run");
  s.hub.view = () => { throw new Error("away"); };
  const b = await s.run("release", "block", "a hole");
  assert.deepEqual([b.data.stopped, s.release().state], [null, "open"]);
  const r = await s.run("release", "stop", "x");
  assert.deepEqual([r.code, s.release().state], [0, "stopped"]);
  assert.match(r.data.warnings.join(), /does not say whether it is merged/);
});

test("after a stopped one another version is checked: nothing of the first is in the way", async () => {
  const s = await project();
  await s.run("release", "1.0.0");
  // Killed in its check: the folder for temp files is still there.
  const dead = s.ctx(), { sh } = dead;
  dead.sh = async (...a) => { await sh(...a); throw new Error("killed"); };
  await main(["release", "run"], dead).catch(() => {});
  const temp = join(s.home, ".cache/factory/tmp");
  mkdirSync(temp, { recursive: true });
  patchBoard(s, (b) => { b.release.state = "stopped"; b.release.why = "x"; });
  const name = join(temp, `${/^release-(\S+)$/.exec(started((await s.run("release", "1.1.0")).c)[0].split(":")[0])?.[1]}release`);
  mkdirSync(name, { recursive: true });
  writeFileSync(join(name, "owner.json"), JSON.stringify({ repo: s.repo, job: "release-1.0.0" }));
  assert.equal((await s.run("release", "run")).data.release.state, "open", s.release().why);
});
