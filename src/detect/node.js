import { join } from "node:path";
import { readMaybe, firstExisting } from "./stack.js";
import { exists } from "../files.js";

const UI_DEPS = ["react", "vue", "svelte", "solid-js", "next", "astro", "@tanstack/react-start", "vite"];
const LOCKS = /** @type {const} */ ([["pnpm-lock.yaml", "pnpm"], ["bun.lock", "bun"], ["bun.lockb", "bun"],
  ["yarn.lock", "yarn"], ["package-lock.json", "npm"]]);
const SETUP = { pnpm: "pnpm install --frozen-lockfile --prefer-offline", npm: "npm ci",
  yarn: "yarn install --immutable", bun: "bun install --frozen-lockfile" };

/** @param {string} dir */
const readPkg = async (dir) => { try { return JSON.parse(await readMaybe(join(dir, "package.json"))); } catch { return {}; } };

/** @param {string[]} dirs */
async function packageManager(dirs) {
  for (const dir of dirs)
    for (const [file, pm] of LOCKS) if (await exists(join(dir, file))) return { pm, locked: true };
  return { pm: /** @type {const} */ ("npm"), locked: false };
}

/** @type {import("./stack.js").Stack} */
export default {
  name: "node",
  manifests: ["package.json"],
  ownFiles: ["package.json", ...LOCKS.map(([f]) => f), "pnpm-workspace.yaml"],
  coversNested: async (dir) => (await exists(join(dir, "pnpm-workspace.yaml"))) || !!(await readPkg(dir)).workspaces,
  async found(dir, { repo, rel, cd }) {
    const pkg = await readPkg(dir);
    const scripts = pkg.scripts ?? {};
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const { pm, locked } = await packageManager([dir, repo]);
    const script = (/** @type {string[]} */ names) => names.find((n) => n in scripts);
    const runScript = (/** @type {string} */ n) => `${cd}${pm} run ${n}`;
    const gate = [script(["lint"]), script(["typecheck", "check", "type-check"]), script(["format:check", "fmt:check"])]
      .filter((n) => n !== undefined).map((n) => runScript(/** @type {string} */ (n)));
    const e2eScript = script(["e2e", "test:e2e"]);
    const playwright = "@playwright/test" in deps;
    return {
      setup: `${cd}${pm === "npm" && !locked ? "npm install" : SETUP[pm]}`,
      gate,
      test: "test" in scripts ? runScript("test") : null,
      e2e: e2eScript ? runScript(e2eScript) : playwright ? `${cd}${pm} exec playwright test` : null,
      ui: UI_DEPS.some((d) => d in deps),
      ...(playwright ? { screenshots: `${rel ? `${rel}/` : ""}test-results/**/*.png` } : {}),
    };
  },
};
