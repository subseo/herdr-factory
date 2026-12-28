import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.js";
import { git, commit, writeFiles } from "./helpers/git-repo.js";
import { CONFIG, lastJson, patchJob, startedJob } from "./helpers/job-setup.js";

const GUIDES = {
  "factory/architecture.md": "# Architecture\n\n## Stack\nNode 24.\n\n## Patterns\n- Types: `src/types.ts` first.\n- Api: `src/api/`.\n- Panel: `ui/panel.tsx`.\n\n## Design\nTokens.\n",
  "factory/components/core.md": "# Component: core\n\n- `src/api/a.ts` is the entry point.\n",
  "factory/components/ui.md": "# Component: ui\n\n- `ui/panel.tsx` is the panel.\n",
  "factory/lessons.md": "- `src/types.ts` breaks the build (000-a)\n",
};
const FILES = { ...GUIDES, "src/api/a.ts": "a\n", "ui/panel.tsx": "p\n" };
const PLAN = "## Tasks\n- t1-contract | core | after: - | src/types.ts\n- t2-api | core | after: t1 | src/api/*, src/new.ts\n";
const started = (/** @type {Record<string, string>} */ files = FILES, config = CONFIG) => startedJob({ files, plan: PLAN, config });

/** @param {Awaited<ReturnType<typeof startedJob>>} s @param {string[]} args @param {string} [cwd] */
async function brief(s, args, cwd = s.jobWt) {
  const c = s.ctx({ cwd }), j = s.ctx({ cwd });
  const code = await main(["brief", ...args], c);
  await main(["brief", ...args, "--json"], j);
  return { code, text: c.output.join("\n"), error: c.errors.join("\n"), json: lastJson(j) };
}
const refs = (/** @type {string[]} */ list) => list.map((r) => r.replace(/:.*/, ""));

test("AC4 --task: the files of its line, with its component's guide; t1 is enough", async () => {
  const s = await started();
  for (const t of ["t1", "t1-contract"]) {
    const r = await brief(s, ["001-export", "--task", t]);
    assert.equal(r.code, 0, r.error);
    assert.deepEqual([r.json.whole, refs(r.json.titles)], [["architecture.md:7", "lessons.md:1"], ["architecture.md", "components/core.md", "architecture.md", "architecture.md"]]);
    assert.match(r.text, /for 001-export t1-contract, 1 path\. Page 1 of 1\./);
    assert.match(r.text, /\n- Types: `src\/types\.ts` first\.\n/);
  }
  assert.deepEqual((await brief(s, ["001-export", "--task", "t2"])).json.whole, ["architecture.md:8", "components/core.md:3"]);
});

test("AC4 no flag: all task lines and the job's diff; UI files bring the UI guide and the Design section", async () => {
  const s = await started(FILES, /** @type {any} */ ({ ...CONFIG, reviewers: { ui: { paths: ["ui/**"] } } }));
  commit(s.jobWt, { "ui/panel.tsx": "changed\n" });
  const r = await brief(s, ["001-export"]);
  assert.deepEqual(r.json.whole, ["architecture.md:7", "architecture.md:8", "architecture.md:9", "components/core.md:3", "components/ui.md:3", "lessons.md:1"]);
  assert.deepEqual((await brief(s, ["001-export"], s.repo)).json.files, r.json.files, "the diff is the job's, wherever it runs");
  assert.equal((await brief(s, ["001-export", "--task", "t1"])).json.files.includes("ui/panel.tsx"), false, "a task has only its own files");
  assert.match(r.text, /Tokens\.\n\n## About these files/);
  assert.match(r.text, /## For every task\n\narchitecture\.md:4 \(Stack\)\nNode 24\.\n\narchitecture\.md:12 \(Design\)\nTokens\./);
});

test("UI sections: a folder or glob of UI files, only UI tests, a design job; not for others", async () => {
  const config = /** @type {any} */ ({ ...CONFIG, reviewers: { ui: { paths: ["ui/src/**", "ui/e2e/**"] } } });
  const s = await started({ ...FILES, "ui/src/a.tsx": "a\n", "ui/e2e/a.spec.ts": "a\n" }, config);
  const design = async (/** @type {string[]} */ ...files) => (await brief(s, ["001-export", "--files", ...files])).text.includes("(Design)\nTokens.");
  assert.deepEqual([await design("ui"), await design("ui/**"), await design("ui/e2e/new.spec.ts"), await design("src/types.ts")], [true, true, true, false]);
  patchJob(s, (j) => { j.design = true; });
  assert.equal(await design("src/types.ts"), true);
});

test("a component's guide finds its own folders; a file outside every component brings no guide; a new file counts", async () => {
  const s = await started({ ...FILES, "factory/components/core.md": "- `api/` is the way in.\n" });
  assert.deepEqual((await brief(s, ["001-export", "--files", "src/api/a.ts"])).json.whole, ["architecture.md:8", "components/core.md:1"]);
  const out = await brief(s, ["001-export", "--files", "README.md"]);
  assert.deepEqual([out.json.missing, out.json.titles.some((/** @type {string} */ t) => t.startsWith("components/"))], [[], false]);
  assert.deepEqual((await brief(s, ["001-export", "--files", "src/api/new.ts"])).json.whole, ["architecture.md:8", "components/core.md:1"]);
});

test("AC4 --files before there is a plan, several and from a subfolder; an audit takes its targets", async () => {
  const s = await started();
  rmSync(join(s.jobDir, "plan.md"));
  assert.deepEqual((await brief(s, ["001-export", "--files", "src/types.ts", "ui/*"])).json.files, ["src/types.ts", "ui/*"]);
  assert.deepEqual((await brief(s, ["001-export", "--files", "src/types.ts", "--files", "./ui/panel.tsx"])).json.files, ["src/types.ts", "ui/panel.tsx"]);
  assert.deepEqual((await brief(s, ["001-export", "--files", "src/api/"])).json.whole, ["architecture.md:8", "components/core.md:3"], "a folder");
  assert.deepEqual((await brief(s, ["001-export", "--files", "."])).json.files, ["**"]);
  assert.deepEqual((await brief(s, ["001-export", "--files", "api/a.ts"], join(s.jobWt, "src"))).json.whole, ["architecture.md:8", "components/core.md:3"]);
  writeFiles(s.jobDir, { "audit/targets.md": "# Review targets\n\nTargets: src\n\n## Files\n- src/types.ts\n" });
  assert.deepEqual((await brief(s, ["001-export"])).json.files, ["src/types.ts"]);
});

test("AC4 what is wrong with the call: exit 2 or 3 and what to do", async () => {
  const s = await started();
  for (const [args, code, message] of /** @type {[string[], number, RegExp][]} */ ([
    [[], 2, /^usage: factory brief <job>/], [["001-export", "extra"], 2, /^usage/], [["001-export", "--task", "t1", "--files", "src/a.ts"], 2, /^usage/],
    [["009-none"], 2, /009-none/], [["001-export", "--task", "t9"], 3, /plan\.md has no task t9: it has t1-contract, t2-api$/],
    [["001-export", "--page", "9"], 3, /^the brief has 1 page/], [["001-export", "--page", "x"], 2, /--page/], [["001-export", "--files", "../../x"], 3, /outside/], [["001-export", "--files", ""], 2, /empty/],
    [["001-export", "--files", "x\u001b[31my"], 3, /^x \[31my has control characters/], [["001-export", "--task", "\u001bx"], 3, /no task  x/]])) {
    const r = await brief(s, args);
    assert.deepEqual([r.code, message.test(r.error)], [code, true], `${args.join(" ")}: ${r.code} ${r.error}`);
  }
  writeFiles(s.jobDir, { "plan.md": "# Plan\n" });
  const none = await brief(s, ["001-export"]);
  assert.deepEqual([none.code, /no task line and no change yet: name the files you look at with --files <path>…/.test(none.error)], [3, true], none.error);
});

test("AC5 the guides come from the worktree it runs in; a missing one is named, a link is not read; nothing changes", async () => {
  const s = await started();
  writeFiles(s.jobWt, { "factory/architecture.md": "## Patterns\n- `src/types.ts` is new here.\n" });
  rmSync(join(s.jobWt, "factory/lessons.md"));
  symlinkSync("/etc/hostname", join(s.jobWt, "factory/lessons.md"));
  rmSync(join(s.jobWt, "factory/components/core.md"));
  const before = git(s.jobWt, "status", "--porcelain");
  const r = await brief(s, ["001-export", "--task", "t1"]);
  assert.match(r.text, /is new here/);
  assert.match(r.text, /\nNot read: factory\/components\/core\.md is missing, factory\/lessons\.md is not a plain file/);
  assert.deepEqual(r.json.missing, ["components/core.md"]);
  assert.equal(git(s.jobWt, "status", "--porcelain"), before);
  writeFiles(s.jobWt, { "factory/project.json": JSON.stringify({ ...CONFIG, components: { "../../evil": { paths: ["src/**"], test: "true" } } }), "evil.md": "- evil\n" });
  assert.match((await brief(s, ["001-export", "--files", "src/types.ts"])).text, /the guide of \.\.\/\.\.\/evil has no usable file name/);
  git(s.jobWt, "checkout", "--", "factory/project.json");
  rmSync(join(s.jobWt, "factory/components"), { recursive: true });
  symlinkSync(join(s.repo, "factory/components"), join(s.jobWt, "factory/components"));
  assert.match((await brief(s, ["001-export", "--files", "ui/panel.tsx"])).text, /factory\/components\/ui\.md is not a plain file/);
  assert.match((await brief(s, ["001-export", "--task", "t1"], s.repo)).text, /Types: `src\/types\.ts` first/);
});

test("AC6 a project with the template and no component docs gets a short brief", async () => {
  const template = readFileSync(new URL("../templates/project/architecture.md", import.meta.url), "utf8");
  const s = await started({ "factory/architecture.md": template, "src/api/a.ts": "a\n" });
  const r = await brief(s, ["001-export"]);
  assert.equal(r.code, 0, r.error);
  assert.match(r.text, /Page 1 of 1/);
  assert.match(r.text, /Not read: factory\/components\/core\.md is missing\./, "a new project has no lessons yet: that is no news");
  const bare = await started({ "src/api/a.ts": "a\n" });
  rmSync(join(bare.jobWt, "factory/architecture.md"), { force: true });
  assert.equal((await brief(bare, ["001-export"])).code, 0);
});

test("the command at the end of a page gives the next page", async () => {
  const s = await started({ ...FILES, "src/it's $(x).ts": "o\n", "factory/architecture.md": `## Patterns\n${Array.from({ length: 900 }, (_, i) => `- E${i}. \`src/types.ts\` ${"word ".repeat(15)}`).join("\n")}\n` });
  const first = (await brief(s, ["001-export", "--files", "src/types.ts", "src/it's $(x).ts"])).text;
  const command = /Read it too: (factory brief .*--page 2)$/.exec(first)?.[1] ?? "";
  assert.equal(command, "factory brief 001-export --files src/types.ts 'src/it'\\''s $(x).ts' --page 2");
  // The command must name the same files where the agent runs it.
  const sub = await brief(s, ["001-export", "--files", "types.ts", "./-x.ts"], join(s.jobWt, "src"));
  const again = /--files (.*) --page 2$/.exec(sub.text)?.[1].split(" ") ?? [];
  assert.deepEqual(again, ["types.ts", "./-x.ts"]);
  assert.deepEqual((await brief(s, ["001-export", "--files", ...again, "--page", "2"], join(s.jobWt, "src"))).json.files, sub.json.files);
  const next = await brief(s, ["001-export", "--files", "src/types.ts", "--files", "src/it's $(x).ts", "--page", "2"]);
  assert.match(next.text, /Page 2 of \d\./);
  assert.equal(next.json.page, 2);
});
