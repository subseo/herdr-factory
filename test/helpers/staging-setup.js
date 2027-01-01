// A project with staging: REPO is on `staging`, main is the release branch.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG, lastJson, startedJob } from "./job-setup.js";
import { main } from "../../src/cli.js";
import { commit, git, writeFiles } from "./git-repo.js";

export const STAGING = { ...CONFIG, mainBranch: "staging", releaseBranch: "main", critical: [] };
export const IGNORED = { "factory/.gitignore": "jobs/\nboard.json\nlog/\n*.lock\nstaging/\nrelease/\n" };

/** startedJob in such a project. @param {{config?: object, files?: Record<string, string>, live?: object[]}} [opts] */
export const stagingJob = ({ config = {}, files = {}, live } = {}) => startedJob({ config: { ...STAGING, ...config }, files: { ...IGNORED, ...files }, ...(live ? { live } : {}) });

/** Changes the board by hand. @param {{repo: string}} s @param {(b: any) => void} fn */
export function patchBoard({ repo }, fn) {
  const file = join(repo, "factory/board.json"), b = JSON.parse(readFileSync(file, "utf8"));
  fn(b);
  writeFileSync(file, JSON.stringify(b, null, 2));
}

/** @param {{repo: string}} s @param {string} [ref] */
export const shaOf = ({ repo }, ref = "HEAD") => git(repo, "rev-parse", ref);

/** The flags of what somebody runs in the repo, and its answer. @param {any} s @param {string[]} args @returns {Promise<{code: number, data: any, c: any}>} */
export async function run(s, ...args) {
  const c = s.ctx(), code = await main([...args, "--json"], c);
  return { code, data: lastJson(c), c };
}

/** Job 001 with a change of its own, started in the standard mode, at the merge's turn but for its check. @param {Record<string, string>} [files] @param {object} [config] @param {Record<string, string>} [repoFiles] */
export async function mergingJob(files = { "src/types.ts": "b\n" }, config = {}, repoFiles = {}) {
  const s = await stagingJob({ config: { gate: ["true # gate"], ...config }, files: repoFiles });
  commit(s.jobWt, files);
  writeFiles(s.jobDir, { "spec.md": "spec", "decision.md": "APPROVE", "follow-ups.md": "None.\n" });
  patchBoard(s, (b) => { b.jobs[0].stage = "merging"; b.jobs[0].mode = "standard"; b.mergeQueue = ["001-export"]; });
  return s;
}

/** The messages it sent. @param {any} c @returns {string[]} */
export const sent = (c) => c.calls.filter((/** @type {any} */ x) => x.cmd === "hc" && x.args[0] === "send").map((/** @type {any} */ x) => x.args.join(" "));
/** The terminals it started, by name and command. @param {any} c @returns {string[]} */
export const started = (c) => c.calls.filter((/** @type {any} */ x) => x.cmd === "hc" && x.args[0] === "run").map((/** @type {any} */ x) => `${x.args[x.args.indexOf("--name") + 1]}: ${x.args.slice(x.args.indexOf("--") + 1).join(" ")}`);
