// A repo ready for a night run: factory init committed, trusted, three lines of capability cap-a and a side job.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../src/cli.js";
import { parseBacklog } from "../../src/backlog.js";
import "../../src/commands/index.js";
import { fakeCtx } from "./fake-ctx.js";
import { git, makeRepo, writeFiles } from "./git-repo.js";
import { hcRunOutput } from "./fixtures.js";
import { lastJson, setManager } from "./job-setup.js";

export const LINES = "- [ ] Side job\n- [ ] One – first (cap: cap-a)\n- [ ] Two (cap: cap-a, after: One)\n- [ ] Three (cap: cap-a)\n";
export const RUN = "2026-12-10";
export const QUESTIONS = "# Questions\n\n### Q1\nHow many rows?\n- 100\n- 1000\nRecommended: 100 – fast\nFeatures: One\nAnswer: 1000\n";

/** @param {{lines?: string, status?: string, maxParallel?: number, components?: object}} [opts] */
export async function nightRepo({ lines = LINES, status = "approved", maxParallel = 2, components = { app: { paths: ["src/**"], test: "true" } } } = {}) {
  const repo = await makeRepo("my repo", { "package.json": JSON.stringify({ scripts: { test: "x" } }), "pnpm-lock.yaml": "" });
  const home = mkdtempSync(join(tmpdir(), "fx-home-"));
  await main(["init", "--no-mod"], fakeCtx({ cwd: repo, home }));
  writeFiles(repo, { "factory/project.json": JSON.stringify({ version: 1, maxParallel, components }), "factory/backlog.md": `# Backlog\n\n${lines}`,
    "factory/capabilities/cap-a.md": `# A\n\nStatus: ${status}\n\n## Features\n\n### One\n` });
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "factory");
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } }));
  setManager(repo);
  const s = {
    repo, home, now: new Date("2026-12-10T12:00:00Z"),
    /** The live terminals. @type {object[]} */ live: [],
    /** @type {Record<string, string>} */ env: { HC_TERMINAL_ID: "t2y" },
    board: () => JSON.parse(readFileSync(join(repo, "factory/board.json"), "utf8")),
    job: (/** @type {string} */ id) => s.board().jobs.find((/** @type {any} */ j) => j.id === id),
    setBoard: (/** @type {(b: any) => void} */ fn) => { const b = s.board(); fn(b); writeFileSync(join(repo, "factory/board.json"), JSON.stringify(b, null, 2)); },
    files: (/** @type {Record<string, string>} */ f) => writeFiles(repo, f),
    read: (/** @type {string} */ f) => readFileSync(join(repo, f), "utf8"),
    /** The evening's file; without `read` its agent read every line of the backlog. @param {string} [text] @param {string} [run] @param {string[]} [read] */
    questions: (text = QUESTIONS, run = RUN, read = parseBacklog(s.read("factory/backlog.md")).map((l) => l.title)) =>
      writeFiles(repo, { [`factory/night/${run}/questions.md`]: `${text}\n## Features read\n${read.map((t) => `- ${t}\n`).join("")}` }),
    /** @param {Record<string, any>} [over] */
    ctx: (over = {}) => fakeCtx({ cwd: repo, home, env: s.env, now: () => s.now,
      responses: { hc: { run: (/** @type {string[]} */ args) => ({ code: 0, stdout: hcRunOutput(args[args.indexOf("--name") + 1]), stderr: "" }),
        ls: () => ({ code: 0, stdout: JSON.stringify({ terminals: s.live }), stderr: "" }) } }, ...over }),
    /** @param {string[]} args @returns {Promise<{code: number, data: any, err: string, c: any}>} */
    run: async (...args) => {
      const c = s.ctx();
      const code = await main([...args, "--json"], c);
      const data = lastJson(c);
      return { code, data, err: data.error ?? c.errors.join("\n"), c };
    },
    /** Starts the run, whatever the check says. @param {string[]} args */
    start: async (...args) => {
      s.questions();
      const r = await s.run("night", "start", ...args, "--anyway", "test");
      assert.equal(r.code, 0, r.err);
    },
  };
  return s;
}

/** Artboard A with a current render in the job's design folder. @template {{files: (f: Record<string, string>) => void}} T @param {T} s @param {string} id */
export async function designJob(s, id) {
  const html = "<p>A</p>\n", dir = `factory/jobs/${id}/design`;
  s.files({ [`${dir}/A.html`]: html, [`${dir}/A.md`]: "# A\n\nViewport: 1280x800\n", [`${dir}/A.png`]: "png",
    [`${dir}/render.json`]: JSON.stringify({ artboards: { A: { sha256: createHash("sha256").update(html).digest("hex"), code: 0, width: 1, height: 1, ok: true } } }) });
  return s;
}
