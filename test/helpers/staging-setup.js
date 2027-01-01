// A project with staging: REPO is on `staging`, main is the release branch.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG, startedJob } from "./job-setup.js";
import { git } from "./git-repo.js";

export const STAGING = { ...CONFIG, mainBranch: "staging", releaseBranch: "main" };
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
