// @ts-check
// For this project's Playwright tests: writes down which source files the browser ran in each test, so that the check of a task runs only
// the UI tests its changes can concern ("Which UI tests a task check runs" in the manual of herdr-factory). It needs Chromium and a build
// with source maps (for Vite `build: { sourcemap: "hidden" }`), and two lines in a fixture every test has:
//   const done = await testMap(page, testInfo);
//   await use(…);
//   await done();
// A test that opens a browser context of its own calls testMap for a page of that one too.
// Without $FACTORY_TEST_MAP it does nothing. It never makes a test red: what it cannot see it calls `lost`, and that test then always runs.
import { appendFileSync, existsSync, statSync } from "node:fs";
import { SourceMap } from "node:module";
import { dirname, join, relative, sep } from "node:path";

/** What V8 says about one script of a page. @typedef { {url: string, source?: string, functions: {ranges: {startOffset: number, endOffset: number, count: number}[]}[]}} Script */
/** The source file at an offset of a script, null when it is none of this repo's. @typedef {(offset: number) => string[]} FilesAt */

/** How long reading a page may take: the time is the test's own. */
const WAIT_MS = 5000;

/** The scripts whose source map was read, one bundle for all tests of a worker. @type {Map<string, Promise<FilesAt|null>>} */
const scripts = new Map();

/** The folder of the repo: the nearest one above that has .git. @param {string} from @returns {string|null} */
function repoOf(from) {
  for (let dir = from; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dir === dirname(dir)) return null;
  }
}

/** Ends after `ms`, whatever a page does. @template T @param {Promise<T>} work @param {number} ms @returns {Promise<T>} */
function within(work, ms) {
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  return Promise.race([work, new Promise((_, no) => { timer = setTimeout(() => no(new Error("too slow")), ms); })])
    .finally(() => clearTimeout(timer));
}

/**
 * Where a source of a map lies in the repo. A bundler writes it relative to its output folder, which is not known here: resolved like a
 * URL what leads above the server's root falls away, and the rest is looked for from the tests' own folder up to the repo's. Is it in two
 * of them, both count.
 * @param {string} name @param {string} base the map's URL @param {string} from @param {string} repo @returns {string[]}
 */
function filesOf(name, base, from, repo) {
  if (name.includes("node_modules")) return [];
  let path;
  try { path = decodeURIComponent(new URL(name.replace(/^webpack:\/\/[^/]*\//, "/"), base).pathname).replace(/^\/@fs\//, "/"); } catch { return []; }
  const isFile = (/** @type {string} */ f) => statSync(f, { throwIfNoEntry: false })?.isFile() === true;
  const found = path.startsWith(repo + sep) && isFile(path) ? [path] : [];
  for (let dir = from; ; dir = dirname(dir)) {
    if (isFile(join(dir, path))) found.push(join(dir, path));
    if (dir === repo || dir === dirname(dir)) break;
  }
  return found.map((f) => relative(repo, f).split(sep).join("/")).filter((f) => !f.startsWith("../") && !f.includes("node_modules"));
}

/** Is a script the tested app's own, not one of another site? @param {string} url @param {string} page its URL */
function isOwn(url, page) {
  if (!url.startsWith("http")) return false;
  const { hostname, origin } = new URL(url);
  return ["localhost", "127.0.0.1", "[::1]"].includes(hostname) || (page.startsWith("http") && new URL(page).origin === origin);
}

/** What the last line of a script names as its source map. @param {string} source @returns {string|undefined} */
function mapLink(source) {
  const end = source.trimEnd(), at = end.lastIndexOf("//# sourceMappingURL=");
  const link = at < 0 ? "" : end.slice(at + 21);
  return link && !/\s/.test(link) ? link : undefined;
}

/**
 * A script that names no source map: its own path is the file, or the map lies beside it (`sourcemap: "hidden"`). Null for one that is none
 * of this app: of a tool, or part of the page itself. Throws for one of the app that nobody can place.
 * @param {string} url @param {string} from @param {string} repo @returns {Promise<{files: string[]}|{payload: any}|null>}
 */
async function unnamed(url, from, repo) {
  const { origin, pathname } = new URL(url);
  if (pathname.startsWith("/@") || pathname.includes("/node_modules/") || !/\.\w+$/.test(pathname) || pathname.endsWith(".html")) return null;
  const files = [...filesOf(pathname, url, from, repo), ...filesOf(`/public${pathname}`, url, from, repo)];
  if (files.length) return { files };
  // A preview server answers with its page when there is none: no JSON.
  return { payload: await (await fetch(`${origin}${pathname}.map`)).json() };
}

/** Throws when the source map of a script cannot be read. @param {string} url @param {string} source @param {string} page @param {string} from @param {string} repo @returns {Promise<FilesAt|null>} */
async function readScript(url, source, page, from, repo) {
  if (!isOwn(url, page)) return null;
  const link = mapLink(source), other = link === undefined ? await unnamed(url, from, repo) : null;
  if (link === undefined && !other) return null;
  if (other && "files" in other) return () => other.files;
  const at = new URL(link ?? `${new URL(url).pathname}.map`, url);
  // Nothing else is asked for: a page must not make the tests' process call other servers.
  if (at.protocol !== "data:" && at.origin !== new URL(url).origin) throw new Error("a source map on another server");
  const payload = other?.payload ?? await (await fetch(at)).json();
  const map = new SourceMap(payload), base = at.protocol === "data:" ? url : at.href;
  const lines = [0];
  for (let i = source.indexOf("\n"); i >= 0; i = source.indexOf("\n", i + 1)) lines.push(i + 1);
  /** @type {Map<string, string[]>} */
  const names = new Map();
  return (offset) => {
    let low = 0, high = lines.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (lines[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    const entry = map.findEntry(low, offset - lines[low]), name = "originalSource" in entry ? entry.originalSource : undefined;
    if (!name) return [];
    let files = names.get(name);
    if (!files) names.set(name, files = filesOf(name, base, from, repo));
    return files;
  };
}

/**
 * Starts to look at `page` and at every page its browser context opens from now on. Call what it returns when the test is done.
 * @param {any} page Playwright's Page, @param {any} testInfo and its TestInfo: any, because this file must not import Playwright
 * @param { {wait?: number}} [options]
 * @returns {Promise<() => Promise<void>>}
 */
export async function testMap(page, testInfo, { wait = WAIT_MS } = {}) {
  const out = process.env.FACTORY_TEST_MAP;
  if (!out) return async () => {};
  let lost = false;
  /** Did it start there? @type {Map<any, Promise<void>>} */
  const pages = new Map();
  const start = (/** @type {any} */ p) => {
    pages.set(p, (async () => {
      await within(p.coverage.startJSCoverage({ resetOnNavigation: false }), wait);
      // A window the page itself opened: its first scripts ran before anybody could look.
      if (p !== page && await within(p.opener(), wait)) lost = true;
    })().catch(() => { lost = true; }));
  };
  let sees = false;
  try {
    // Only Chromium can say what ran.
    sees = page.context().browser()?.browserType().name() === "chromium";
    if (sees) {
      page.context().on("page", start);
      start(page);
      await pages.get(page);
    }
  } catch { lost = true; }

  /** @param {any} p @param {string} from @param {string} repo @param {Set<string>} files */
  const read = async (p, from, repo, files) => {
    await pages.get(p);
    // What a closed page ran is gone. One that never left its empty start ran nothing of the app.
    if (p.isClosed()) {
      if (p.url() !== "about:blank") lost = true;
      return;
    }
    for (const { url, source, functions } of /** @type {Script[]} */ (await p.coverage.stopJSCoverage())) {
      if (!source) continue;
      const key = `${source.length} ${url}`;
      let script = scripts.get(key);
      if (!script) scripts.set(key, script = readScript(url, source, p.url(), from, repo));
      const filesAt = await script.catch((e) => {
        scripts.delete(key);
        throw e;
      });
      if (!filesAt) continue;
      for (const { ranges: [range] } of functions) {
        // The whole script ran because it was loaded: that says nothing about its files.
        if (!range?.count || (range.startOffset === 0 && range.endOffset >= source.trimEnd().length)) continue;
        for (const f of filesAt(range.startOffset)) files.add(f);
      }
    }
  };

  return async () => {
    try {
      const { rootDir, configFile } = testInfo.config, repo = repoOf(rootDir);
      if (repo === null) return;
      // Playwright calls a file's own group by its path. A function the spec imports may have declared the test, in another file.
      const spec = join(rootDir, testInfo.titlePath[0]), projects = [testInfo.project, ...testInfo.config.projects ?? []];
      const inRepo = (/** @type {string} */ path) => relative(repo, path).split(sep).join("/") || ".";
      /** @type {Set<string>} */
      const files = new Set();
      if (sees) {
        page.context().off("page", start);
        const from = configFile ? dirname(configFile) : process.cwd();
        await within(Promise.all([...pages.keys()].map((p) => read(p, from, repo, files))), wait).catch(() => { lost = true; });
      }
      // One write for the line: the workers share the file.
      appendFileSync(out, `${JSON.stringify({ id: testInfo.testId, project: testInfo.project.name, spec: inRepo(spec), root: inRepo(rootDir),
        ...(testInfo.file === spec ? {} : { at: inRepo(testInfo.file) }), dirs: [...new Set(projects.map((p) => inRepo(p.testDir ?? rootDir)))],
        title: testInfo.titlePath.slice(1), files: sees || lost ? [...files] : null, ...(lost ? { lost: true } : {}) })}\n`);
    } catch { /* A test is worth more than its line. */ }
  };
}
