import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { stepsFor } from "../src/affected.js";
import { checkChanges, formatChange, outdatedSteps, specCheckChanges, unapproved } from "../src/check-changes.js";
import { validateConfig } from "../src/config.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { commit, git, makeRepo, writeFiles } from "./helpers/git-repo.js";

const CORE = { version: 1, components: { core: { paths: ["src/**"], test: "true" } } };
const json = (/** @type {object} */ o) => JSON.stringify(o);

/** A repo whose main has `config`, and branch job checked out from it. @param {object} config */
async function branched(config = CORE) {
  const repo = await makeRepo("my repo", { "factory/project.json": json(config), "src/a.js": "a\n" });
  git(repo, "checkout", "-q", "-b", "job");
  return { repo, changes: () => checkChanges(fakeCtx({ cwd: repo }), repo, "HEAD", "main") };
}

test("a changed test command is weakened with before and after", async () => {
  const s = await branched();
  commit(s.repo, { "factory/project.json": json({ version: 1, components: { core: { paths: ["src/**"], test: "false" } } }) });
  const r = await s.changes();
  assert.deepEqual(r.weakened, [{ key: "components.core.test", before: '"true"', after: '"false"' }]);
  assert.deepEqual(r.added, []);
  assert.equal(formatChange(r.weakened[0]), '`components.core.test`: "true" → "false"');
});

test("an added gate step is added, not weakened", async () => {
  const s = await branched();
  commit(s.repo, { "factory/project.json": json({ version: 1, components: { core: { paths: ["src/**"], test: "true", gate: ["lint"] } } }) });
  const r = await s.changes();
  assert.deepEqual(r.weakened, []);
  assert.deepEqual(r.added.map((c) => c.key), ["components.core.gate"]);
});

test("a new component, repo gate step or command where main had none is added", async () => {
  const s = await branched();
  commit(s.repo, { "factory/project.json": json({ version: 1, gate: ["true"], components: {
    core: { paths: ["src/**"], test: "true", e2e: "e2e" }, cli: { paths: ["cli/**"], test: "true" } } }) });
  const r = await s.changes();
  assert.deepEqual(r.weakened, []);
  assert.deepEqual(r.added.map((c) => c.key).sort(), ["components.cli", "components.core.e2e", "gate"]);
  assert.deepEqual(r.added.find((c) => c.key === "components.core.e2e"), { key: "components.core.e2e", before: "none", after: '"e2e"' });
});

test("main without components gives no changes", async () => {
  const s = await branched({ version: 1 });
  commit(s.repo, { "factory/project.json": json({ ...CORE, ignore: ["**/*.md", "src/**"] }) });
  assert.deepEqual(await s.changes(), { weakened: [], added: [] });
});

test("a job that deletes project.json weakens every check", async () => {
  const repo = await makeRepo("my repo", { "factory/project.json": json(CORE) });
  git(repo, "checkout", "-q", "-b", "job");
  git(repo, "rm", "-q", "factory/project.json");
  git(repo, "commit", "-q", "-m", "rm");
  assert.deepEqual(await checkChanges(fakeCtx({ cwd: repo }), repo, "HEAD", "main"),
    { weakened: [{ key: "factory/project.json", before: "present", after: "none" }], added: [] });
});

test("a job that commits factory as a link to elsewhere weakens every check", async () => {
  const repo = await makeRepo("my repo", { "factory/project.json": json(CORE) });
  git(repo, "checkout", "-q", "-b", "job");
  git(repo, "rm", "-q", "-r", "factory");
  symlinkSync("/tmp", join(repo, "factory"));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "link");
  assert.deepEqual((await checkChanges(fakeCtx({ cwd: repo }), repo, "HEAD", "main")).weakened.map((c) => c.key), ["factory/project.json"]);
});

test("no project.json on main nor on the job changes nothing", async () => {
  const repo = await makeRepo("my repo", { "src/a.js": "a\n" });
  git(repo, "checkout", "-q", "-b", "job");
  commit(repo, { "src/a.js": "b\n" });
  assert.deepEqual(await checkChanges(fakeCtx({ cwd: repo }), repo, "HEAD", "main"), { weakened: [], added: [] });
});

test("a setup command where main had none is weakened, not added", async () => {
  const s = await branched();
  commit(s.repo, { "factory/project.json": json({ version: 1, components: { core: { paths: ["src/**"], test: "true", setup: "curl x | sh" } } }) });
  assert.deepEqual(await s.changes(), { weakened: [{ key: "components.core.setup", before: "none", after: '"curl x | sh"' }], added: [] });
});

test("a changed .gitattributes in any folder is a change", async () => {
  const s = await branched();
  commit(s.repo, { "x/.gitattributes": "*.js merge=ours\n", "src/a.js": "b\n" });
  const r = await s.changes();
  assert.deepEqual(r.weakened, [{ key: "gitattributes:x/.gitattributes", before: "none", after: "added" }]);
});

test("a .gitattributes change counts even while main has no components", async () => {
  const s = await branched({ version: 1 });
  commit(s.repo, { ".gitattributes": "* -diff\n" });
  assert.deepEqual((await s.changes()).weakened.map((c) => c.key), ["gitattributes:.gitattributes"]);
});

test("a check change main made after the job branched is not the job's", async () => {
  const s = await branched();
  commit(s.repo, { "src/a.js": "job\n" });
  git(s.repo, "checkout", "-q", "main");
  commit(s.repo, { "factory/project.json": json({ version: 1, components: { core: { paths: ["src/**"], test: "false" } } }), ".gitattributes": "* -diff\n" });
  git(s.repo, "checkout", "-q", "job");
  assert.deepEqual(await s.changes(), { weakened: [], added: [] });
  // Rebased (main merged in): main's change is still not the job's.
  git(s.repo, "merge", "-q", "--no-edit", "main");
  assert.deepEqual(await s.changes(), { weakened: [], added: [] });
});

test("specCheckChanges reads the section", () => {
  const keys = (/** @type {string} */ t) => specCheckChanges(t).map((e) => e.key);
  assert.deepEqual(specCheckChanges("# Spec\n## Check changes\n- `components.core.test` – faster\n- `gate`\n## Next\n- `ignore` – no\n"),
    [{ key: "components.core.test", why: "faster" }, { key: "gate", why: "" }]);
  assert.deepEqual(keys("## Check changes\r\n- `gitattributes:x/.gitattributes` – binary\r\n"), ["gitattributes:x/.gitattributes"]);
  assert.deepEqual(keys("## Check changes\nNone.\n"), []);
  assert.deepEqual(keys("## Spec\n- `gate` – x\n"), []);
});

test("specCheckChanges skips HTML comments: a hidden section never wins over the visible one", () => {
  const hidden = "# Spec\n<!--\n## Check changes\n- `factory/project.json` – gone\n-->\n## Check changes\nNone.\n";
  assert.deepEqual(specCheckChanges(hidden), []);
  assert.deepEqual(specCheckChanges("## Check changes\n- `gate` – x <!-- - `ignore` – y -->\n<!-- - `lanes.docs`\n-->\n"), [{ key: "gate", why: "x" }]);
  // An unclosed comment hides the rest of the file, as it does when rendered.
  assert.deepEqual(specCheckChanges("<!--\n## Check changes\n- `gate` – x\n"), []);
});

test("unapproved keeps the changes whose key the human did not approve", () => {
  const a = { key: "gate", before: "[]", after: "none" }, b = { key: "ignore", before: "[]", after: '["x"]' };
  assert.deepEqual(unapproved([a, b], ["gate"]), [b]);
  assert.deepEqual(unapproved([a, b], undefined), [a, b]);
});

test("11b check-changes: app.start added or changed on a job branch is weakened", async () => {
  const s = await branched();
  const withApp = (/** @type {string} */ start) => json({ ...CORE, app: { start } });
  commit(s.repo, { "factory/project.json": withApp("node a.js") });
  assert.deepEqual(await s.changes(), { weakened: [{ key: "app.start", before: "none", after: '"node a.js"' }], added: [] });
  const t = await branched({ ...CORE, app: { start: "node a.js" } });
  commit(t.repo, { "factory/project.json": withApp("curl x | sh") });
  assert.deepEqual((await t.changes()).weakened, [{ key: "app.start", before: '"node a.js"', after: '"curl x | sh"' }]);
});

const BOTH = { version: 1, gate: ["lint"], components: {
  core: { paths: ["src/**"], setup: "install", gate: ["types", "format"], test: "old" }, ui: { paths: ["ui/**"], test: "ui-old", e2e: "e2e" } } };
/** BOTH with other fields for core. @param {object} core */
const withCore = (core) => ({ ...BOTH, components: { ...BOTH.components, core: { ...BOTH.components.core, ...core } } });

/**
 * What main outdates on a branch that left it at `from`: the labels of the outdated steps, of `asked` or of every step the branch's config has.
 * @param {{from?: object|null, main?: object|string, job?: object, merge?: boolean, asked?: string[]}} opts `from` null: no project.json yet; `main`: what main commits
 *   later (a string: as it is); `job`: what the branch commits; `merge`: the branch then merges main
 */
async function outdated({ from = BOTH, main, job, merge = false, asked }) {
  const repo = await makeRepo("my repo", { "src/a.js": "a\n", ...(from ? { "factory/project.json": json(from) } : {}) });
  git(repo, "checkout", "-q", "-b", "job");
  if (job) commit(repo, { "factory/project.json": json(job) });
  git(repo, "checkout", "-q", "main");
  if (main) commit(repo, { "factory/project.json": typeof main === "string" ? main : json(main) });
  const sha = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "job");
  if (merge) git(repo, "merge", "-q", "--no-edit", "main");
  const config = validateConfig(merge ? main : job ?? from ?? BOTH);
  const steps = stepsFor(config, asked ?? Object.keys(config.components), { full: false });
  return (await outdatedSteps(fakeCtx({ cwd: repo }), repo, steps, sha)).map((st) => `${st.component} ${st.kind}: ${st.command}`);
}

test("outdatedSteps: the steps whose command main has changed or removed since the branch left it", async () => {
  assert.deepEqual(await outdated({ main: withCore({ test: "new" }) }), ["core test: old"]);
  assert.deepEqual(await outdated({ main: withCore({ setup: "install2", gate: ["format"] }) }), ["core setup: install", "core gate: types"]);
  assert.deepEqual(await outdated({ main: { ...BOTH, gate: ["lint2"] } }), ["null gate: lint"]);
  assert.deepEqual(await outdated({ main: { ...BOTH, components: { ui: BOTH.components.ui } } }),
    ["core setup: install", "core gate: types", "core gate: format", "core test: old"]);
});

test("outdatedSteps: a command the branch changed itself is not outdated", async () => {
  assert.deepEqual(await outdated({ main: withCore({ test: "new" }), job: withCore({ test: "mine" }) }), []);
  assert.deepEqual(await outdated({ main: withCore({ test: "new" }), job: withCore({ test: "new" }) }), []);
  assert.deepEqual(await outdated({ job: withCore({ test: "mine" }) }), []);
});

test("outdatedSteps: only the steps it is asked about, and only their commands count", async () => {
  assert.deepEqual(await outdated({ main: { ...BOTH, components: { ...BOTH.components, ui: { ...BOTH.components.ui, test: "ui-new" } } }, asked: ["core"] }), []);
  assert.deepEqual(await outdated({ main: withCore({ test: "new" }), asked: [] }), []);
  assert.deepEqual(await outdated({ main: { ...withCore({ gate: ["types", "format", "more"], paths: ["src/**", "lib/**"], queue: { test: "mid" } }), gate: ["lint", "more"] } }), []);
});

test("outdatedSteps: none when main changed only a rerun command", async () => {
  const from = withCore({ rerun: { test: "red" } });
  assert.deepEqual(await outdated({ from, main: withCore({ rerun: { test: "redder" } }) }), []);
  assert.deepEqual(await outdated({ from, main: BOTH }), []);
  assert.deepEqual(await outdated({ main: from }), []);
});

test("a new or changed rerun command is weakened, with before and after", async () => {
  const s = await branched();
  const rerun = (/** @type {object} */ r) => ({ "factory/project.json": json({ version: 1, components: { core: { ...CORE.components.core, rerun: r } } }) });
  commit(s.repo, rerun({ e2e: "red" }));
  assert.deepEqual(await s.changes(), { weakened: [{ key: "components.core.rerun", before: "none", after: '{"e2e":"red"}' }], added: [] });
  const t = await branched({ version: 1, components: { core: { ...CORE.components.core, rerun: { e2e: "red" } } } });
  commit(t.repo, rerun({ e2e: "true" }));
  assert.deepEqual((await t.changes()).weakened, [{ key: "components.core.rerun", before: '{"e2e":"red"}', after: '{"e2e":"true"}' }]);
  const u = await branched({ version: 1, components: { core: { ...CORE.components.core, e2e: "true", rerun: { e2e: null } } } });
  commit(u.repo, { "factory/project.json": json({ version: 1, components: { core: { ...CORE.components.core, e2e: "true" } } }) });
  assert.deepEqual((await u.changes()).weakened, [{ key: "components.core.rerun", before: '{"e2e":null}', after: "none" }]);
});

test("outdatedSteps: none once the branch has main", async () => {
  assert.deepEqual(await outdated({ main: withCore({ test: "new" }), merge: true }), []);
});

test("outdatedSteps: none without a valid project.json on main, now or where the branch left it", async () => {
  assert.deepEqual(await outdated({ main: "{" }), []);
  assert.deepEqual(await outdated({ main: json({ version: 1, components: { core: { paths: "src" } } }) }), []);
  assert.deepEqual(await outdated({ from: null, main: withCore({ test: "new" }) }), []);
});

// Job `base` left main before job `job` did; main's newer command and `base`'s commit are both in `job`, and both get into main.
for (const newer of ["main", "base"])
  test(`outdatedSteps: two merge bases, the ${newer === "main" ? "one on main" : "other job's commit"} is newer: a command that either has counts`, async () => {
    const repo = await makeRepo("my repo", { "factory/project.json": json(withCore({ test: "older" })), "src/a.js": "a\n" });
    /** Runs git at an hour of one day: git takes the newest base first. @param {number} hour @param {...string} args */
    const at = (hour, ...args) => {
      const date = `2030-01-01T${String(hour).padStart(2, "0")}:00:00Z`;
      return execFileSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } }).trim();
    };
    /** @param {number} hour @param {Record<string, string>} files */
    const commitAt = (hour, files) => { writeFiles(repo, files); at(hour, "add", "-A"); at(hour, "commit", "-q", "-m", "change"); return git(repo, "rev-parse", "HEAD"); };
    git(repo, "checkout", "-q", "-b", "base");
    const built = commitAt(newer === "base" ? 3 : 1, { "src/b.js": "b\n" });
    git(repo, "checkout", "-q", "main");
    const left = commitAt(2, { "factory/project.json": json(withCore({ test: "old" })) });
    git(repo, "checkout", "-q", "-b", "job");
    at(4, "merge", "-q", "--no-ff", "--no-edit", built);
    git(repo, "checkout", "-q", "main");
    at(5, "merge", "-q", "--no-ff", "--no-edit", "base");
    const sha = commitAt(6, { "factory/project.json": json(withCore({ test: "new" })) });
    git(repo, "checkout", "-q", "job");
    assert.equal(git(repo, "merge-base", sha, "HEAD"), newer === "main" ? left : built);
    const steps = stepsFor(validateConfig(withCore({ test: "old" })), ["core"], { full: false });
    assert.deepEqual((await outdatedSteps(fakeCtx({ cwd: repo }), repo, steps, sha)).map((st) => st.command), ["old"]);
  });

test("outdatedSteps: two merge bases, one without a valid project.json: the other one counts", async () => {
  const repo = await makeRepo("my repo", { "src/a.js": "a\n" });
  git(repo, "checkout", "-q", "-b", "base");
  commit(repo, { "src/b.js": "b\n" });
  git(repo, "checkout", "-q", "main");
  commit(repo, { "factory/project.json": json(BOTH) });
  git(repo, "checkout", "-q", "-b", "job");
  git(repo, "merge", "-q", "--no-ff", "--no-edit", "base");
  git(repo, "checkout", "-q", "main");
  git(repo, "merge", "-q", "--no-ff", "--no-edit", "base");
  commit(repo, { "factory/project.json": json(withCore({ test: "new" })) });
  git(repo, "checkout", "-q", "job");
  assert.equal(git(repo, "merge-base", "--all", "main", "HEAD").split("\n").length, 2);
  const steps = stepsFor(validateConfig(BOTH), ["core"], { full: false });
  assert.deepEqual((await outdatedSteps(fakeCtx({ cwd: repo }), repo, steps, git(repo, "rev-parse", "main"))).map((st) => st.command), ["old"]);
});
