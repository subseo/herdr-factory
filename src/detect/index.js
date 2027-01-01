// A first factory/project.json from what is in the repo. /factory setup refines it.
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { validateConfig, DEFAULT_IGNORE } from "../config.js";
import { exists } from "../files.js";
import { git, hasCommits } from "../repo.js";
import node from "./node.js";
import rust from "./rust.js";
import python from "./python.js";
import go from "./go.js";
import gradle from "./gradle.js";

/** @typedef {import("./stack.js").Stack} Stack */
/** @typedef {import("./stack.js").Found & {name: string, stack: Stack, rel: string}} Candidate */

const STACKS = [rust, node, python, go, gradle];
// Build output, caches and the factory's own folder never belong to a component.
const SKIP = new Set(["node_modules", "target", "dist", "build", "out", "vendor", "venv", "factory",
  "test-results", "playwright-report", "coverage"]);
const MAX_DEPTH = 2;

/** @param {string} repo @returns {Promise<string[]>} rel folders: "" and up to MAX_DEPTH below */
async function folders(repo) {
  const all = [""];
  for (let i = 0; i < all.length; i++) {
    const rel = all[i];
    if (rel.split("/").filter(Boolean).length >= MAX_DEPTH) continue;
    const entries = await readdir(join(repo, rel), { withFileTypes: true }).catch(() => []);
    for (const e of entries)
      if (e.isDirectory() && !e.name.startsWith(".") && !SKIP.has(e.name)) all.push(rel ? `${rel}/${e.name}` : e.name);
  }
  return all;
}

/** @param {string} repo */
async function candidates(repo) {
  /** @type {Candidate[]} */
  const found = [];
  /** @type {{stack: Stack, rel: string}[]} */
  const covering = [];
  /** @type {{stack: Stack, rel: string}[]} every manifest, also those a workspace covers */
  const manifests = [];
  for (const rel of await folders(repo)) {
    const dir = join(repo, rel);
    for (const stack of STACKS) {
      if (!(await Promise.all(stack.manifests.map((m) => exists(join(dir, m))))).some(Boolean)) continue;
      manifests.push({ stack, rel });
      if (covering.some((c) => c.stack === stack && (c.rel === "" || rel.startsWith(`${c.rel}/`)))) continue;
      if (await stack.coversNested(dir)) covering.push({ stack, rel });
      const f = await stack.found(dir, { repo, rel, cd: rel ? `cd ${shQuote(rel)} && ` : "" });
      let name = rel ? basename(rel) : stack.name;
      if (found.some((c) => c.name === name)) name = rel.replaceAll("/", "-") || stack.name;
      found.push({ ...f, name, stack, rel });
    }
  }
  return { found, manifests };
}

/**
 * Paths of a component. One in a subfolder owns that folder. A root component owns its files
 * plus the top folders that hold a manifest of its stack (a workspace's crates/, src-tauri/);
 * top folders without any manifest go to the root components that own no folder yet (or to
 * all, if each owns one). A root component that is the only component owns "**".
 * @param {string} repo @param {Candidate[]} found @param {{stack: Stack, rel: string}[]} manifests @param {Candidate} c
 */
async function pathsOf(repo, found, manifests, c) {
  if (c.rel) return [`${c.rel}/**`];
  if (found.length === 1) return ["**"];
  const top = (/** @type {string} */ rel) => rel.split("/")[0];
  const bySub = new Set(found.filter((o) => o.rel).map((o) => top(o.rel)));
  const dirsOf = (/** @type {Stack} */ s) =>
    new Set(manifests.filter((m) => m.stack === s && m.rel && !bySub.has(top(m.rel))).map((m) => top(m.rel)));
  const anyManifest = new Set(manifests.filter((m) => m.rel).map((m) => top(m.rel)));
  const roots = found.filter((o) => !o.rel);
  const mine = dirsOf(c.stack);
  const takesRest = mine.size === 0 || roots.every((r) => dirsOf(r.stack).size > 0);
  const dirs = (await readdir(repo, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP.has(e.name) && !bySub.has(e.name))
    .map((e) => e.name)
    .filter((d) => mine.has(d) || (takesRest && !anyManifest.has(d)))
    .sort().map((d) => `${d}/**`);
  const own = [];
  for (const f of c.stack.ownFiles) if (await exists(join(repo, f))) own.push(f);
  return [...own, ...dirs];
}

/** A path as one shell word. @param {string} s */
const shQuote = (s) => /^[\w./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`;

/** @param {import("../ctx.js").Ctx} ctx @param {string} repo */
async function mainBranch(ctx, repo) {
  const out = await git(ctx, ["branch", "--list", "main", "master", "--format=%(refname:short)"], repo);
  const names = out.split("\n").map((s) => s.trim());
  if (names.includes("main")) return "main";
  if (names.includes("master")) return "master";
  if (!(await hasCommits(ctx, repo))) return (await git(ctx, ["symbolic-ref", "--short", "HEAD"], repo)).trim();
  return (await git(ctx, ["rev-parse", "--abbrev-ref", "HEAD"], repo)).trim();
}

/** @param {import("../ctx.js").Ctx} ctx @param {string} repo */
export async function detect(ctx, repo) {
  const { found, manifests } = await candidates(repo);
  /** @type {string[]} */
  const notes = [];
  // Without `queue` and `rerun`: validateConfig fills in the defaults.
  /** @type {Record<string, Omit<import("../config.js").Component, "queue"|"rerun"|"pick"|"inTask"|"build"|"size"|"shared">>} */
  const components = {};
  for (const c of found) {
    components[c.name] = { paths: await pathsOf(repo, found, manifests, c), setup: c.setup, gate: c.gate, test: c.test, e2e: c.e2e };
    if (!c.test) notes.push(`component ${c.name} has no test command – add one in /factory setup`);
  }
  if (!found.length) notes.push("no stack detected: /factory setup asks for one and builds a walking skeleton");

  const union = (/** @type {Candidate[]} */ cs) => [...new Set(cs.flatMap((c) => components[c.name].paths))];
  const uiPaths = union(found.filter((c) => c.ui));
  const otherPaths = union(found.filter((c) => !c.ui));
  /** @type {Record<string, import("../config.js").ReviewerRule>} */
  const reviewers = { code: { always: true }, architecture: { always: true } };
  if (uiPaths.length) { reviewers.ux = { paths: uiPaths }; reviewers.ui = { paths: uiPaths }; }
  if (found.length) reviewers.security = { paths: otherPaths.length ? otherPaths : union(found) };

  const config = validateConfig({
    version: 1,
    mainBranch: await mainBranch(ctx, repo),
    maxParallel: 3,
    components,
    gate: [],
    ignore: DEFAULT_IGNORE,
    reviewers,
    seed: found.flatMap((c) => c.seed ?? []),
    screenshots: found.find((c) => c.screenshots)?.screenshots ?? null,
    models: {},
  });
  return { config, notes };
}
