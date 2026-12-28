// The managed files: where each template goes and the values it is rendered with.
import { readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { FactoryError } from "../errors.js";
import { DEFAULT_EFFORT, DEFAULT_MODELS } from "../config.js";

/** @param {string} text @param {Record<string, string>} vars */
export function render(text, vars) {
  /** @type {Set<string>} */
  const unknown = new Set();
  const out = text.replace(/\{\{([\w.-]+)\}\}/g, (_, name) => {
    if (name in vars) return vars[name];
    unknown.add(name);
    return "";
  });
  if (unknown.size) throw new FactoryError(`unknown template values: ${[...unknown].join(", ")}`);
  return out;
}

/**
 * The name of a checkout's band marketplace, from its path: Claude Code keeps these names per user, so two checkouts with one name would
 * share a band, and one could run its code in the other's sessions. So the name is never taken from a file of the repo and never committed.
 * @param {string} repo
 */
export function bandMarketplace(repo) {
  const base = basename(repo).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "repo";
  return `factory-${base}-${createHash("sha256").update(repo).digest("hex").slice(0, 6)}`;
}

/** @param {import("../config.js").ProjectConfig} config @param {string} kitVersion @returns {Record<string,string>} */
export function templateVars(config, kitVersion) {
  const models = { ...DEFAULT_MODELS, ...config.models };
  const effort = { ...DEFAULT_EFFORT, ...config.effort };
  return { kitVersion, mainBranch: config.mainBranch,
    ...Object.fromEntries(Object.entries(models).map(([role, m]) => [`model.${role}`, m])),
    ...Object.fromEntries(Object.entries(effort).map(([role, e]) => [`effort.${role}`, e])) };
}

/** @param {string} dir @returns {Promise<string[]>} */
async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files = await Promise.all(entries.map((e) => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
  return files.flat();
}

/**
 * templates/claude/** → .claude/**, templates/factory/gitignore and gitattributes → factory/.gitignore
 * and factory/.gitattributes (a dot file in the package would be dropped or apply to the package itself),
 * templates/factory/** → factory/**, templates/agents/** → .agents/** (the manager's skill stub for Codex).
 */
const DOT_FILES = ["gitignore", "gitattributes"];

/** @param {string} templatesDir @returns {Promise<{src: string, dest: string}[]>} */
export async function kitFiles(templatesDir) {
  const files = [];
  for (const top of ["claude", "factory", "agents"])
    for (const src of await walk(join(templatesDir, top))) {
      const rel = relative(join(templatesDir, top), src);
      // The band plugin's tests (templates/claude/plugins/**) are not part of what a repo gets.
      if (/\.test\.tsx?$/.test(rel)) continue;
      const dotted = DOT_FILES.includes(basename(rel)) ? join(dirname(rel), `.${basename(rel)}`) : rel;
      const dest = top === "claude" ? `.claude/${rel.startsWith("plugins/") ? dotted : rel}` : top === "agents" ? `.agents/${rel}`
        : DOT_FILES.includes(rel) ? `factory/.${rel}` : `factory/${rel}`;
      files.push({ src, dest });
    }
  return files.sort((a, b) => a.dest.localeCompare(b.dest));
}

/** The templates shipped with this package. */
export const TEMPLATES_DIR = fileURLToPath(new URL("../../templates", import.meta.url));
