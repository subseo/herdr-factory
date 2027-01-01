// A repo with project.json, a home without herdr settings, and job 001-export started; or a
// review job (reviewRepo) with its board and a run helper. Their terminal t2y is the board's
// managerAddress.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../src/cli.js";
import "../../src/commands/index.js";
import { fakeCtx } from "./fake-ctx.js";
import { commit, git, makeRepo, writeFiles } from "./git-repo.js";
import { hcRunOutput } from "./fixtures.js";
import { MIXED, writePresets } from "./presets.js";

export const CONFIG = { version: 1, components: { core: { paths: ["src/**"], test: "true" }, ui: { paths: ["ui/**"], test: "true" } } };
export const PLAN = "## Tasks\n- t1-contract | core | after: - | src/types.ts\n- t2-api | core | after: t1 | src/api/*\n";

/** The helpers' contexts run in terminal t2y: make it the manager, so the manager-only commands
 *  (src/manager.js) run. Without a board it writes one with only managerAddress.
 *  @param {string} repo */
export function setManager(repo, address = "t2y") {
  const file = join(repo, "factory/board.json");
  const board = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  writeFileSync(file, JSON.stringify({ ...board, managerAddress: address }, null, 2));
}

/** Changes a job on the board by hand. @param {{repo: string}} s @param {(job: any) => void} fn @param {string} [id] without it the first job */
export function patchJob({ repo }, fn, id) {
  const file = join(repo, "factory/board.json"), b = JSON.parse(readFileSync(file, "utf8"));
  fn(id ? b.jobs.find((/** @type {{id: string}} */ j) => j.id === id) : b.jobs[0]);
  writeFileSync(file, JSON.stringify(b, null, 2));
}

/** The gate has passed at the tip of the job's branch, as factory gate notes it. A job written on the board by hand gets a branch first.
 *  @param {{repo: string}} s @param {string} [id] */
export const passGate = (s, id) => patchJob(s, (j) => {
  if (!git(s.repo, "branch", "--list", j.branch)) git(s.repo, "branch", j.branch);
  j.gatePassed = git(s.repo, "rev-parse", `refs/heads/${j.branch}`);
}, id);

/** Job 001 with a plan, after its factory go (stage plan). @param {{config?: object, plan?: string, files?: Record<string,string>, live?: object[]}} [opts] */
export async function startedJob({ config = CONFIG, plan = PLAN, files = {}, live = [] } = {}) {
  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify(config), "src/types.ts": "a\n", ...files });
  const branch = /** @type {{mainBranch?: string}} */ (config).mainBranch;
  if (branch && branch !== "main") git(repo, "checkout", "-q", "-b", branch);
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  /** @param {Record<string, any>} [over] */
  const ctx = (over = {}) => fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" },
    responses: { hc: { run: (args) => ({ code: 0, stdout: hcRunOutput(args[args.indexOf("--name") + 1]), stderr: "" }),
      ls: { code: 0, stdout: JSON.stringify({ terminals: live }), stderr: "" } } }, ...over });
  await main(["job", "new", "export"], ctx());
  setManager(repo);
  await main(["job", "start", "001-export"], ctx());
  writeFiles(repo, { "factory/jobs/001-export/plan.md": plan });
  patchJob({ repo }, (j) => { j.stage = "plan"; });
  const board = () => JSON.parse(readFileSync(join(repo, "factory/board.json"), "utf8"));
  const wt = join(home, ".herdr/worktrees/my repo");
  return { repo, home, ctx, board, wt, space: board().jobs[0].space,
    jobWt: join(wt, "factory-001-export"), jobDir: join(repo, "factory/jobs/001-export"),
    taskWt: (/** @type {string} */ t) => join(wt, `factory-001-export-${t}`) };
}

/**
 * Sets a job's board picks for one round (`reviewerPicks[round]`), as factory reviewers would:
 * for tests that make their rounds by hand. `lanes` null removes the round's entry. `head`: also
 * the round's `reviewerHeads[round]` (without it the job keeps no head for the round).
 * @param {string} repo @param {string} id @param {number} round @param {string[]|null} lanes @param {string} [head]
 */
export function setPicks(repo, id, round, lanes, head) {
  const file = join(repo, "factory/board.json");
  const b = JSON.parse(readFileSync(file, "utf8"));
  const j = b.jobs.find((/** @type {{id: string}} */ x) => x.id === id);
  const picks = { ...j.reviewerPicks };
  if (lanes) picks[String(round)] = lanes;
  else delete picks[String(round)];
  j.reviewerPicks = picks;
  if (head) j.reviewerHeads = { ...j.reviewerHeads, [String(round)]: head };
  writeFileSync(file, JSON.stringify(b, null, 2));
}

/**
 * Lets the repo's first job run with the preset "Claude + Codex" (or `presets`' only one), as if it had started with it.
 * @param {{repo: string, home: string}} s @param {Record<string, any>} [presets]
 */
export function useMixed(s, presets = MIXED) {
  writePresets(s.home, presets);
  const file = join(s.repo, "factory/board.json");
  const b = JSON.parse(readFileSync(file, "utf8"));
  const [[name, preset]] = Object.entries(presets.presets);
  b.jobs[0].preset = name;
  if (preset.codex?.models?.["test-writer"]) b.jobs[0].testWriter = true;
  writeFileSync(file, JSON.stringify(b, null, 2));
}

/** The last JSON line a command printed. @param {{output: string[]}} c */
export const lastJson = (c) => JSON.parse(c.output.at(-1) ?? "{}");

/** A config with every reviewer: security on src, ux and ui on ui, code and architecture always. */
export const REVIEW_CONFIG = { version: 1, components: { core: { paths: ["src/**"], test: "true" }, ui: { paths: ["ui/**"], test: "true" } },
  reviewers: { security: { paths: ["src/**"] }, ux: { paths: ["ui/**"] }, ui: { paths: ["ui/**"] },
    code: { always: true }, architecture: { always: true } } };

/** The hc send calls' argv. @param {{calls: {cmd: string, args: string[]}[]}} c */
export const sends = (c) => c.calls.filter((x) => x.cmd === "hc" && x.args[0] === "send").map((x) => x.args);

/**
 * A repo with src/a.js, src/b.js, ui/x.css on main and commit A that changed src/a.js.
 * `review`: the --review arguments of `job new` (A stands for commit A); null: no job yet.
 * @param {{review?: string[]|null, start?: boolean, feature?: string}} [opts]
 */
export async function reviewRepo({ review = ["src"], start = true, feature = "audit" } = {}) {
  const repo = await makeRepo("my repo", { "factory/project.json": JSON.stringify(REVIEW_CONFIG), "factory/.gitignore": "jobs/\nboard.json\nlog/\n*.lock\n",
    "src/a.js": "a\n", "src/b.js": "b\n", "ui/x.css": "x\n" });
  commit(repo, { "src/a.js": "a2\n" }, "A");
  const A = git(repo, "rev-parse", "HEAD");
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  /** @param {Record<string, any>} [over] */
  const ctx = (over = {}) => fakeCtx({ cwd: repo, home, env: { HC_TERMINAL_ID: "t2y" },
    responses: { hc: { run: (/** @type {string[]} */ args) => ({ code: 0, stdout: hcRunOutput(args[args.indexOf("--name") + 1]), stderr: "" }),
      ls: { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" } } }, ...over });
  const id = `001-${feature}`;
  const board = () => JSON.parse(readFileSync(join(repo, "factory/board.json"), "utf8"));
  const setBoard = (/** @type {(b: any) => void} */ fn) => {
    const b = board();
    fn(b);
    writeFileSync(join(repo, "factory/board.json"), JSON.stringify(b, null, 2));
  };
  const s = { repo, home, A, ctx, id, board, setBoard, jobDir: join(repo, "factory/jobs", id),
    jobWt: join(home, ".herdr/worktrees/my repo", `factory-${id}`) };
  if (review !== null) {
    const args = review.flatMap((t) => ["--review", t.replaceAll("A", A)]);
    assert.equal(await main(["job", "new", ...args, feature], ctx()), 0);
    setManager(repo);
    if (start) assert.equal(await main(["job", "start", id], ctx()), 0);
  }
  return s;
}

/** Runs a command with --json. @param {Awaited<ReturnType<typeof reviewRepo>>} s @param {...string} args */
export async function run(s, ...args) {
  const c = s.ctx();
  const code = await main([...args, "--json"], c);
  const json = lastJson(c);
  return { code, json, c, err: json.error ?? c.errors.join("") };
}
