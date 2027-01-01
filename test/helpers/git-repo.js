// Real git repos in temp folders for tests.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** @param {string} dir @param {...string} args */
export const git = (dir, ...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();

/** @param {string} dir @param {Record<string, string>} files */
export function writeFiles(dir, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/** A repo with one commit on main, in a folder whose name has a space. */
/** @param {string} [name] @param {Record<string, string>} [files] @returns {Promise<string>} */
export async function makeRepo(name = "my repo", files = { "README.md": "hi\n" }) {
  const dir = join(mkdtempSync(join(tmpdir(), "fx-")), name);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
  writeFiles(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

/**
 * A bare repo in its own temp folder, added to `repo` as remote `name`: tests push only there.
 * @param {string} repo @param {string} [name] @returns {string} the bare repo's path
 */
export function addBareRemote(repo, name = "origin") {
  const bare = join(mkdtempSync(join(tmpdir(), "fx-bare-")), `${name}.git`);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  git(repo, "remote", "add", name, bare);
  return bare;
}

/** The branch names in a repo, bare or not. @param {string} dir @returns {string[]} */
export const branches = (dir) => git(dir, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").filter(Boolean);

/** @param {string} dir @param {Record<string, string>} files @param {string} [message] */
export function commit(dir, files, message = "change") {
  writeFiles(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
}
