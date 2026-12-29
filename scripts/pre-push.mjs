// The pre-push hook for the clone the public repo is pushed from: a pushed branch is public at
// once, so everything private must be found before. It looks at every object the push would add
// (also what a later commit removed), then runs gitleaks, typecheck and the tests.
// It stops mistakes, not somebody who pushes with --no-verify.
//
//   node scripts/pre-push.mjs --install <file>   puts the hook into this clone (all its worktrees)
//
// <file> lists text that must never go out, one entry per line. Keep it outside of the repo.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MARK = "# herdr-factory pre-push";
const NOREPLY = /(@users\.noreply\.github\.com$|^noreply@)/;
const MAX = 1024 ** 3;

// git gives a hook GIT_DIR and more; with them the git calls of the tests would hit this repo.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));

/** @param {string[]} lines @returns {never} */
function refuse(lines) {
  console.error(["pre-push: nothing was pushed.", ...lines.map((l) => `  - ${l}`)].join("\n"));
  process.exit(1);
}

/** @param {string[]} args @param {string} [input] @param {number[]} [okCodes] @returns {Buffer} */
function git(args, input, okCodes = [0]) {
  const r = spawnSync("git", args, { env, input, maxBuffer: MAX });
  if (r.error || !okCodes.includes(r.status ?? -1)) refuse([`git ${args[0]} failed: ${r.error?.message ?? r.stderr}`]);
  return r.stdout;
}
/** @param {string[]} args */
const gitText = (args) => git(args).toString().trim();

/** @param {string} file @returns {string[]} */
function readList(file) {
  /** @type {string[]} */
  let list = [];
  try {
    list = readFileSync(file, "utf8").split("\n").map((l) => l.trim().toLowerCase()).filter((l) => l && !l.startsWith("#"));
  } catch { /* refused below, like an empty one */ }
  if (!list.length) refuse([`the list of private text ${file} is missing or empty: restore it, or run --install with another one`]);
  return list;
}

/** @param {string} file */
function install(file) {
  const list = resolve(file);
  readList(list);
  if (git(["config", "get", "core.hooksPath"], undefined, [0, 1]).length) refuse(["core.hooksPath is set, so git would not run this hook: unset it first"]);
  const hook = join(resolve(gitText(["rev-parse", "--git-common-dir"])), "hooks/pre-push");
  if (existsSync(hook) && !readFileSync(hook, "utf8").includes(MARK)) refuse([`${hook} is not from this script: remove it first`]);
  /** @param {string} s */
  const quote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\n${MARK}\nexec node ${quote(fileURLToPath(import.meta.url))} --list ${quote(list)} "$@"\n`);
  chmodSync(hook, 0o755);
  console.log(`installed: ${hook}`);
}

/**
 * Every object as git stores it: a commit or tag with its message, a tree with its file names.
 * @param {string} ids one per line @returns {Generator<{ id: string, type: string, body: Buffer }>}
 */
function* objects(ids) {
  const out = git(["cat-file", "--batch"], ids);
  for (let at = 0; at < out.length;) {
    const end = out.indexOf(10, at);
    const [id, type, size] = out.toString("utf8", at, end).split(" ");
    if (!/^\d+$/.test(size ?? "")) refuse([`git cannot read object ${id}`]);
    yield { id, type, body: out.subarray(end + 1, end + 1 + Number(size)) };
    at = end + 1 + Number(size) + 1;
  }
}

/**
 * gitleaks gets the objects themselves: its own `git log` misses messages and binary files, and
 * says "no leaks" when that git log fails.
 * @param {Buffer[]} bodies @returns {boolean} true when it finds nothing
 */
function noLeaks(bodies) {
  const r = spawnSync("gitleaks", ["stdin", "--no-banner", "--redact", "--ignore-gitleaks-allow"],
    { env, input: Buffer.concat(bodies.flatMap((b) => [b, Buffer.from("\n\n")])), maxBuffer: MAX });
  if (r.error || (r.status !== 0 && r.status !== 1)) {
    refuse([`gitleaks did not run (${r.error?.message ?? r.stderr}): install it from github.com/gitleaks/gitleaks`]);
  }
  return r.status === 0;
}

/** @param {string} list @param {string} remote */
function check(list, remote) {
  const words = readList(list);
  const pushed = readFileSync(0, "utf8").split("\n").filter(Boolean).map((l) => l.split(" "))
    .map(([, sha, name]) => ({ sha, name }));
  // GitHub refuses it too; this says it before the checks run, and what to do instead.
  if (pushed.some((r) => r.name === "refs/heads/main")) refuse(["main takes no direct push: push a branch and open a pull request"]);
  const refs = pushed.filter((r) => !/^0+$/.test(r.sha));
  if (!refs.length) return;
  /** @type {Set<string>} */
  const problems = new Set();
  /** @param {string} text @param {string} where */
  const scan = (text, where) => {
    const low = text.toLowerCase();
    for (const w of words) if (low.includes(w)) problems.add(`"${w}" (private) in ${where}`);
  };
  for (const { name } of refs) scan(name, `the name ${name}`);

  const fresh = [...refs.map((r) => r.sha), "--not", `--remotes=${remote}`];
  const listed = gitText(["rev-list", "--objects", ...fresh]).split("\n").filter(Boolean);
  const paths = new Map(listed.map((l) => [l.split(" ", 1)[0], l.slice(l.indexOf(" ") + 1)]));
  /** @type {{ what: string, body: Buffer }[]} */
  const texts = [];
  for (const o of listed.length ? objects([...paths.keys()].join("\n") + "\n") : []) {
    const what = o.type === "blob" ? String(paths.get(o.id)) : o.type === "tree" ? `a file name in ${paths.get(o.id) || "the top folder"}` : `${o.type} ${o.id.slice(0, 8)}`;
    // Without the NUL bytes a UTF-16 file reads like any other.
    const text = o.body.toString("utf8").replaceAll("\0", "");
    scan(text, what);
    if (o.type !== "tree") texts.push({ what, body: Buffer.from(text) });
    if (o.type !== "commit" && o.type !== "tag") continue;
    // A space in front: the tag a merge commit holds. `…-by:` is a trailer of the message.
    for (const m of text.matchAll(/^ ?(author|committer|tagger|[a-z-]+-by:) .*<(.*)>/gim)) {
      if (!NOREPLY.test(m[2])) problems.add(`${o.type} ${o.id.slice(0, 8)}: the ${m[1]} address ${m[2]} is not a GitHub noreply address`);
    }
  }

  const commits = gitText(["rev-list", ...fresh]).split("\n").filter(Boolean);
  /** @type {Set<string>} */
  const files = new Set();
  for (const c of commits) {
    for (const line of git(["ls-tree", "-r", "-z", c]).toString().split("\0").filter(Boolean)) {
      const path = line.slice(line.indexOf("\t") + 1);
      files.add(path);
      if (/^(120000|160000)/.test(line)) problems.add(`${path} is a symlink or submodule`);
    }
  }
  // A path below a link of this checkout (the private notes) makes check-ignore fail: that refuses too.
  const ignored = files.size ? git(["check-ignore", "--no-index", "-z", "--stdin"], [...files].join("\0"), [0, 1]) : "";
  for (const path of ignored.toString().split("\0").filter(Boolean)) problems.add(`${path} is a path this repo ignores`);
  if (problems.size) refuse([...problems, "a later commit does not help: rewrite the commits that hold it"]);
  if (texts.length && !noLeaks(texts.map((t) => t.body))) {
    const where = texts.filter((t) => !noLeaks([t.body])).map((t) => t.what);
    refuse([`gitleaks found a secret in ${where.join(", ") || "what would go out"}: rewrite the commits that hold it`]);
  }
  if (!commits.length) return;

  // The checks run on the checkout, so it must be what goes out.
  const head = gitText(["rev-parse", "HEAD"]);
  for (const { sha, name } of refs) {
    if (gitText(["rev-parse", `${sha}^{commit}`]) !== head) refuse([`${name} is not what is checked out here: check it out and push it alone`]);
  }
  const changes = gitText(["status", "--porcelain"]);
  if (changes) refuse([`the checkout has changes that are not committed: ${changes.split("\n").slice(0, 10).join(", ")}`]);
  const tree = gitText(["rev-parse", "HEAD^{tree}"]);
  const stamp = join(resolve(gitText(["rev-parse", "--git-common-dir"])), "pre-push-green");
  if (existsSync(stamp) && readFileSync(stamp, "utf8") === tree) return;
  for (const step of ["typecheck", "test"]) {
    if (spawnSync("pnpm", ["run", step], { env, stdio: ["ignore", 2, 2] }).status !== 0) refuse([`pnpm run ${step} is red, see above`]);
  }
  writeFileSync(stamp, tree);
}

const [mode, file, remote] = process.argv.slice(2);
if (mode === "--install" && file) install(file);
else if (mode === "--list" && file && remote) check(file, remote);
else refuse(["usage: node scripts/pre-push.mjs --install <file with private text>"]);
