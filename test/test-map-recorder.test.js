// The kit's recorder (templates/factory/tools/test-map.mjs) with a page that answers like Chromium's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testMap } from "../templates/factory/tools/test-map.mjs";
import { writeFiles } from "./helpers/git-repo.js";

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** @param {number} n */
function vlq(n) {
  let v = n < 0 ? (-n << 1) | 1 : n << 1, out = "";
  do { const d = v & 31; v >>= 5; out += B64[v ? d | 32 : d]; } while (v);
  return out;
}
/** A bundle of one line per source, each a function, and its map. @param {string[]} sources */
function bundle(sources) {
  const lines = sources.map((_, i) => `function f${i}(){}`);
  const mappings = sources.map((_, i) => `${vlq(0)}${vlq(i ? 1 : 0)}${vlq(0)}${vlq(0)}`).join(";");
  return { code: lines.join("\n"), map: JSON.stringify({ version: 3, sources, names: [], mappings }) };
}
/** What V8 says: the script itself ran, and of the functions those in `ran`. @param {string} code @param {number[]} ran */
function functions(code, ran) {
  const lines = code.split("\n").filter((l) => l.startsWith("function"));
  let at = 0;
  const out = [{ ranges: [{ startOffset: 0, endOffset: code.length, count: 1 }] }];
  for (const [i, line] of lines.entries()) {
    out.push({ ranges: [{ startOffset: at, endOffset: at + line.length, count: ran.includes(i) ? 2 : 0 }] });
    at += line.length + 1;
  }
  return out;
}

/** @param {{scripts?: any, browser?: string, start?: () => Promise<void>, closed?: boolean, url?: string, opener?: any}} [opts] */
function fakePage({ scripts = [], browser = "chromium", start = async () => {}, closed = false, url = "http://localhost/", opener = null } = {}) {
  /** @type {((p: any) => void)[]} */
  let listeners = [];
  /** @type {string[]} */
  const calls = [];
  const context = { browser: () => ({ browserType: () => ({ name: () => browser }) }), on: (/** @type {string} */ _, /** @type {any} */ f) => { listeners.push(f); },
    off: (/** @type {string} */ _, /** @type {any} */ f) => { listeners = listeners.filter((l) => l !== f); } };
  return { calls, opens: (/** @type {any} */ p) => { for (const l of listeners) l(p); }, listening: () => listeners.length,
    context: () => { calls.push("context"); return context; }, isClosed: () => closed, url: () => url, opener: async () => opener,
    coverage: { startJSCoverage: async () => { calls.push("start"); await start(); },
      stopJSCoverage: typeof scripts === "function" ? scripts : async () => scripts } };
}

/** A repo with ui/src/App.tsx and ui/src/List.tsx, and the TestInfo of a test in it. */
function setup() {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "fx-map-")));
  writeFiles(repo, { ".git/HEAD": "", "ui/src/App.tsx": "", "ui/src/List.tsx": "", "shared/x.ts": "", "ui/node_modules/react/index.js": "", "ui/e2e/a.spec.ts": "" });
  return { repo, out: join(repo, "map.jsonl"), info: { testId: "id-1", project: { name: "chromium" }, file: join(repo, "ui/e2e/a.spec.ts"),
    titlePath: ["a.spec.ts", "list", "shows it"], config: { rootDir: join(repo, "ui/e2e"), configFile: join(repo, "ui/playwright.config.ts") } } };
}
/** @param {string} out @param {() => Promise<void>} fn */
async function withMap(out, fn) {
  const before = process.env.FACTORY_TEST_MAP;
  process.env.FACTORY_TEST_MAP = out;
  try { await fn(); } finally {
    if (before === undefined) delete process.env.FACTORY_TEST_MAP;
    else process.env.FACTORY_TEST_MAP = before;
  }
}
/** @param {string} out @returns {any[]} */
const lines = (out) => existsSync(out) ? readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];

test("pick AC13 without FACTORY_TEST_MAP it does not touch the page and writes nothing", async () => {
  const before = process.env.FACTORY_TEST_MAP;
  delete process.env.FACTORY_TEST_MAP;
  try {
    const page = fakePage();
    await (await testMap(page, {}))();
    assert.deepEqual(page.calls, []);
  } finally { if (before !== undefined) process.env.FACTORY_TEST_MAP = before; }
});

test("pick AC13 it never makes a test red: what it could not see is lost", async () => {
  const { repo, out, info } = setup();
  const never = () => new Promise(() => {});
  await withMap(out, async () => {
    for (const page of [fakePage({ start: async () => { throw new Error("already enabled"); } }), fakePage({ start: /** @type {any} */ (never) }), fakePage({ scripts: never }),
      fakePage({ scripts: async () => { throw new Error("Target closed"); } }), fakePage({ closed: true })])
      await (await testMap(page, info, { wait: 20 }))();
  });
  assert.deepEqual(lines(out).map((l) => [l.files, l.lost]), Array(5).fill([[], true]));
  await withMap(join(repo, "gone/map.jsonl"), async () => { await (await testMap(fakePage(), info))(); });
  await withMap(out, async () => {
    await (await testMap({}, info))();
    await (await testMap(fakePage(), {}))();
  });
  assert.equal(lines(out).length, 6);
});

test("pick the files whose functions ran, through the bundle's source map: over HTTP and inside the script", async () => {
  const { out, info } = setup();
  const { code, map } = bundle(["../../../src/App.tsx", "../../../src/List.tsx", "../../../node_modules/react/index.js", "../../../../shared/x.ts", "\u0000virtual"]);
  let asked = 0;
  const server = createServer((_, res) => { asked++; res.end(map); });
  await new Promise((r) => server.listen(0, "127.0.0.1", () => r(null)));
  try {
    const url = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}/assets/index.js`, source = `${code}\n//# sourceMappingURL=index.js.map\n`;
    await withMap(out, async () => {
      await (await testMap(fakePage({ scripts: [{ url, source, functions: functions(source, [0, 2, 3, 4]) }] }), info))();
      const main = fakePage({ scripts: [{ url, source, functions: functions(source, [0]) }] });
      const done = await testMap(main, { ...info, testId: "id-2" });
      main.opens(fakePage({ scripts: [{ url, source, functions: functions(source, [1]) }] }));
      main.opens(fakePage({ closed: true, url: "about:blank" }));
      await done();
      assert.equal(main.listening(), 0);
    });
  } finally { server.close(); }
  assert.equal(asked, 1);
  assert.deepEqual(lines(out), [
    { id: "id-1", project: "chromium", spec: "ui/e2e/a.spec.ts", root: "ui/e2e", dirs: ["ui/e2e"], title: ["list", "shows it"], files: ["ui/src/App.tsx", "shared/x.ts"] },
    { id: "id-2", project: "chromium", spec: "ui/e2e/a.spec.ts", root: "ui/e2e", dirs: ["ui/e2e"], title: ["list", "shows it"], files: ["ui/src/App.tsx", "ui/src/List.tsx"] }]);
  const own = bundle(["App.tsx"]), inline = `${own.code}\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(own.map).toString("base64")}`;
  await withMap(out, async () => { await (await testMap(fakePage({ scripts: [{ url: "http://localhost/src/App.tsx", source: inline, functions: functions(inline, [0]) }] }), info))(); });
  assert.deepEqual(lines(out)[2].files, ["ui/src/App.tsx"]);
});

test("pick a script that names no source map: its own file, the map beside it (sourcemap: hidden), or lost; not one of a tool or another site", async () => {
  const { repo, out, info } = setup();
  writeFiles(repo, { "ui/public/vendor/old.js": "" });
  const { code, map } = bundle(["../../../src/List.tsx", "../../../src/App.tsx"]);
  // A preview server answers every path it does not know with its page.
  const server = createServer((req, res) => res.end(req.url === "/assets/index.js.map" ? map : "<!doctype html>"));
  await new Promise((r) => server.listen(0, "127.0.0.1", () => r(null)));
  try {
    const here = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
    for (const [url, files, lost] of /** @type {[string, string[], true?][]} */ ([
      [`${here}/assets/index.js`, ["ui/src/List.tsx"]], [`${here}/src/App.tsx?t=1`, ["ui/src/App.tsx"]], [`${here}/vendor/old.js`, ["ui/public/vendor/old.js"]],
      [`${here}/assets/other.js`, [], true], [`${here}/@vite/client`, []], [`${here}/node_modules/x/index.js`, []], ["https://cdn.example/x.js", []], [`${here}/`, []]])) {
      await withMap(out, async () => { await (await testMap(fakePage({ url: `${here}/#a`, scripts: [{ url, source: code, functions: functions(code, [0]) }] }), info))(); });
      const line = lines(out).at(-1);
      assert.deepEqual([line.files, line.lost], [files, lost], url);
    }
  } finally { server.close(); }
});

test("pick the spec is the file Playwright loads, also when a function it imports declares the test; and the test folders of all projects", async () => {
  const { repo, out, info } = setup();
  await withMap(out, async () => {
    await (await testMap(fakePage(), { ...info, file: join(repo, "ui/e2e/support/shared.ts"), config: { ...info.config, projects: [{ testDir: join(repo, "ui/e2e") }, { testDir: join(repo, "ui/smoke") }] } }))();
  });
  const [{ spec, at, dirs }] = lines(out);
  assert.deepEqual([spec, at, dirs], ["ui/e2e/a.spec.ts", "ui/e2e/support/shared.ts", ["ui/e2e", "ui/smoke"]]);
});

test("pick a window the page itself opened is lost: its first scripts ran before anybody looked; a page the test opened is not", async () => {
  const { out, info } = setup();
  await withMap(out, async () => {
    for (const opener of [{}, null]) {
      const main = fakePage(), done = await testMap(main, info);
      main.opens(fakePage({ opener }));
      await done();
    }
  });
  assert.deepEqual(lines(out).map((l) => l.lost), [true, undefined]);
});

test("pick a script of another site: nothing is asked for, wherever its map comment points", async () => {
  const { out, info } = setup();
  /** @type {(string|undefined)[]} */
  const asked = [];
  const server = createServer((req, res) => { asked.push(req.url); res.end("{}"); });
  await new Promise((r) => server.listen(0, "127.0.0.1", () => r(null)));
  try {
    const here = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`, source = `function f0(){}\n//# sourceMappingURL=${here}/admin?delete=1`;
    await withMap(out, async () => {
      for (const url of ["https://cdn.example/w.js", "http://localhost/own.js"])
        await (await testMap(fakePage({ url: "http://localhost/", scripts: [{ url, source, functions: functions(source, [0]) }] }), info))();
    });
  } finally { server.close(); }
  assert.deepEqual([asked, lines(out).map((l) => l.lost)], [[], [undefined, true]]);
});

test("pick a source map that cannot be read is lost, another browser sees nothing", async () => {
  const { out, info } = setup();
  const bad = "function f0(){}\n//# sourceMappingURL=data:application/json,<html>";
  await withMap(out, async () => {
    for (const page of [fakePage({ scripts: [{ url: "http://localhost/a.js", source: bad, functions: functions(bad, [0]) }] }),
      fakePage({ browser: "firefox" })])
      await (await testMap(page, info))();
  });
  assert.deepEqual(lines(out).map((l) => [l.files, l.lost]), [[[], true], [null, undefined]]);
});

test("pick the recorder has none of the words that make the factory distrust a Playwright config", () => {
  const text = readFileSync(new URL("../templates/factory/tools/test-map.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(text, /\b(?:maxFailures|globalTimeout|shard|readFile(?:Sync)?)\b|\{\{/);
  assert.deepEqual([...text.matchAll(/^import .* from "([^"]+)"/gm)].map((m) => m[1]).filter((m) => !m.startsWith("node:")), []);
});
