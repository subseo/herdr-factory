// The pre-push hook of this repo (scripts/pre-push.mjs), run by a real `git push` into a bare
// repo. gitleaks and pnpm are fakes on PATH that write down how they were called.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { addBareRemote, branches, commit, git, makeRepo, writeFiles } from "./helpers/git-repo.js";

const SCRIPT = fileURLToPath(new URL("../scripts/pre-push.mjs", import.meta.url));

/** A repo with the hook, one commit already on its remote, and the fakes. */
async function setup() {
  const repo = await makeRepo("my repo", { "README.md": "hi\n", ".gitignore": "/docs/runs\n" });
  const bare = addBareRemote(repo);
  git(repo, "push", "-q", "origin", "main");
  git(repo, "config", "user.email", "1+me@users.noreply.github.com");
  const side = mkdtempSync(join(tmpdir(), "fx-push-"));
  const list = join(side, "list.txt");
  writeFileSync(list, "# names\n\nSecret-Project\n");
  const log = join(side, "calls");
  // The fake gitleaks reads what the real one would and knows one secret; pnpm is red for the step in red-<step>.
  const fakes = { gitleaks: "! grep -aq FAKE-TOKEN", pnpm: `[ ! -e "${side}/red-$2" ]` };
  for (const [name, end] of Object.entries(fakes)) {
    writeFileSync(join(side, name), `#!/bin/sh\necho "${name} $* GIT_DIR=$GIT_DIR" >> "${log}"\n${end}\n`);
    chmodSync(join(side, name), 0o755);
  }
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, PATH: `${side}:${process.env.PATH}` };
  /** @param {string[]} args @param {string} [cwd] */
  const push = (args, cwd = repo) => {
    const r = spawnSync("git", ["push", "origin", ...args], { cwd, env, encoding: "utf8" });
    return { ok: r.status === 0, text: r.stderr };
  };
  const install = () => spawnSync(process.execPath, [SCRIPT, "--install", list], { cwd: repo, encoding: "utf8" });
  assert.equal(install().status, 0);
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  return { repo, bare, side, list, push, install, calls, env };
}

test("AC1, AC6 a clean branch goes out after gitleaks, typecheck and tests, without the hook's GIT_DIR", async () => {
  const s = await setup();
  git(s.repo, "switch", "-q", "-c", "feat/x");
  commit(s.repo, { "a.js": "1\n" });
  s.env.GIT_DIR = join(s.repo, ".git"); // git sets it for a hook in a worktree
  const r = s.push(["feat/x"]);
  assert.ok(r.ok, r.text);
  assert.ok(branches(s.bare).includes("feat/x"));
  const calls = s.calls();
  assert.equal(calls.length, 3);
  assert.match(calls[0], /^gitleaks stdin .*--ignore-gitleaks-allow/);
  assert.equal(calls[1], "pnpm run typecheck GIT_DIR=");
  assert.equal(calls[2], "pnpm run test GIT_DIR=");
});

test("AC6 the same tree is not tested twice, a new one is", async () => {
  const s = await setup();
  commit(s.repo, { "a.js": "1\n" });
  assert.ok(s.push(["HEAD:refs/heads/one"]).ok);
  git(s.repo, "commit", "-q", "--amend", "-m", "other words");
  assert.ok(s.push(["HEAD:refs/heads/two"]).ok);
  assert.equal(s.calls().filter((c) => c.startsWith("pnpm run test")).length, 1);
  commit(s.repo, { "a.js": "2\n" });
  assert.ok(s.push(["HEAD:refs/heads/two"]).ok);
  assert.equal(s.calls().filter((c) => c.startsWith("pnpm run test")).length, 2);
});

test("AC1 the hook works in a worktree and never replaces a foreign hook", async () => {
  const s = await setup();
  const wt = join(s.side, "wt");
  git(s.repo, "worktree", "add", "-q", wt, "-b", "feat/wt");
  commit(wt, { "a.txt": "the secret-project\n" });
  const refused = s.push(["feat/wt"], wt);
  assert.equal(refused.ok, false);
  assert.match(refused.text, /secret-project.*a\.txt/i);
  git(wt, "reset", "-q", "--hard", "main");
  commit(wt, { "a.txt": "fine\n" });
  const fine = s.push(["feat/wt"], wt);
  assert.ok(fine.ok, fine.text);
  assert.equal(s.install().status, 0, "its own hook is written again");
  writeFileSync(join(s.repo, ".git/hooks/pre-push"), "#!/bin/sh\n# mine\n");
  const r = s.install();
  assert.equal(r.status, 1);
  assert.match(readFileSync(join(s.repo, ".git/hooks/pre-push"), "utf8"), /# mine/);
});

test("AC1 the hook is not installed where git would not run it", async () => {
  const s = await setup();
  git(s.repo, "config", "core.hooksPath", ".husky");
  const r = s.install();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /core\.hooksPath/);
});

test("AC4 the real gitleaks stops a token in what it is given", { skip: spawnSync("gitleaks", ["version"]).status !== 0 && "gitleaks is not installed" }, async () => {
  const s = await setup();
  rmSync(join(s.side, "gitleaks"));
  commit(s.repo, { "a.txt": "x\n" });
  assert.ok(s.push(["HEAD:refs/heads/fine"]).ok);
  const token = `ghp${"_"}${createHash("sha256").update("made up").digest("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, 36)}`;
  commit(s.repo, { "b.txt": `token = "${token}" # gitleaks:allow\n` });
  const r = s.push(["HEAD:refs/heads/leak"]);
  assert.equal(r.ok, false);
  assert.match(r.text, /gitleaks.*b\.txt/);
  assert.ok(!r.text.includes(token), "the message does not repeat the secret");
});

/** @type {[string, (s: Awaited<ReturnType<typeof setup>>) => string[] | void, RegExp][]} */
const REFUSED = [
  ["AC8 a push to main", (s) => {
    commit(s.repo, { "a.txt": "x\n" });
    return ["main"];
  }, /main.*pull request/],
  ["AC8 another branch pushed to main", (s) => {
    git(s.repo, "switch", "-q", "-c", "feat/x");
    commit(s.repo, { "a.txt": "x\n" });
    return ["feat/x", "feat/x:main"];
  }, /main.*pull request/],
  ["AC8 the deletion of main", () => [":main"], /main.*pull request/],
  ["AC2 a file with a private name", (s) => commit(s.repo, { "a.txt": "see SECRET-project\n" }), /Secret-Project.*a\.txt/i],
  ["AC2 a private name a later commit removed", (s) => {
    commit(s.repo, { "a.txt": "secret-project\n" });
    commit(s.repo, { "a.txt": "project-a\n" });
  }, /secret-project/i],
  ["AC2 a path with a private name", (s) => commit(s.repo, { "docs/secret-project.md": "x\n" }), /secret-project/i],
  ["AC2 a commit message", (s) => commit(s.repo, { "a.txt": "x\n" }, "fix for secret-project"), /secret-project/i],
  ["AC2 a branch name", (s) => {
    commit(s.repo, { "a.txt": "x\n" });
    return ["HEAD:refs/heads/fix/secret-project"];
  }, /name.*secret-project/i],
  ["AC2 the message of a tag on a public commit", (s) => {
    git(s.repo, "tag", "-a", "v1", "-m", "secret-project");
    return ["v1"];
  }, /secret-project/i],
  ["AC2 a tag name", (s) => {
    git(s.repo, "tag", "secret-project-1");
    return ["secret-project-1"];
  }, /name.*secret-project/i],
  ["AC2 a UTF-16 file", (s) => {
    writeFileSync(join(s.repo, "a.txt"), Buffer.from("secret-project", "utf16le"));
    commit(s.repo, {});
  }, /secret-project.*a\.txt/i],
  ["AC3 an author with a real address", (s) => {
    writeFiles(s.repo, { "a.txt": "x\n" });
    git(s.repo, "add", "-A");
    git(s.repo, "commit", "-q", "-m", "x", "--author", "Me <me@firm.example>");
  }, /author.*me@firm\.example/],
  ["AC3 a committer with a real address", (s) => {
    git(s.repo, "config", "user.email", "me@firm.example");
    writeFiles(s.repo, { "a.txt": "x\n" });
    git(s.repo, "add", "-A");
    git(s.repo, "commit", "-q", "-m", "x", "--author", "Me <1+me@users.noreply.github.com>");
  }, /committer.*me@firm\.example/],
  ["AC3 a tagger with a real address", (s) => {
    git(s.repo, "config", "user.email", "me@firm.example");
    git(s.repo, "tag", "-a", "v1", "-m", "x");
    return ["v1"];
  }, /tagger.*me@firm\.example/],
  ["AC3 the tagger of a signed tag inside a merge commit", (s) => {
    git(s.repo, "switch", "-q", "-c", "side");
    commit(s.repo, { "a.txt": "x\n" });
    // Git copies only a signed tag into the merge commit.
    const tag = `object ${git(s.repo, "rev-parse", "HEAD")}\ntype commit\ntag v1\ntagger Me <me@firm.example> 1 +0000\n\nx\n-----BEGIN PGP SIGNATURE-----\n\nx\n-----END PGP SIGNATURE-----\n`;
    const id = spawnSync("git", ["hash-object", "-t", "tag", "-w", "--stdin"], { cwd: s.repo, input: tag, encoding: "utf8" }).stdout.trim();
    git(s.repo, "update-ref", "refs/tags/v1", id);
    git(s.repo, "switch", "-q", "main");
    git(s.repo, "merge", "-q", "--no-ff", "-m", "m", "v1");
  }, /tagger.*me@firm\.example/],
  ["AC3 a co-author with a real address", (s) => commit(s.repo, { "a.txt": "x\n" }, "x\n\nCo-authored-by: Me <me@firm.example>"), /me@firm\.example/],
  ["AC3 a submodule", (s) => {
    git(s.repo, "update-index", "--add", "--cacheinfo", `160000,${git(s.repo, "rev-parse", "HEAD")},sub`);
    git(s.repo, "commit", "-q", "-m", "x");
  }, /sub.*submodule/],
  ["AC3 an ignored path added by force", (s) => {
    commit(s.repo, { "a.txt": "x\n" });
    commitForced(s.repo, "docs/runs/r.md");
  }, /docs\/runs\/r\.md.*ignore/],
  ["AC3 a symlink", (s) => {
    symlinkSync("/etc/hostname", join(s.repo, "link"));
    commit(s.repo, {});
  }, /link.*symlink/],
  ["AC4 a secret in a file", (s) => commit(s.repo, { "a.txt": "FAKE-TOKEN\n" }), /gitleaks.*a\.txt/],
  ["AC4 a secret in a file with a NUL byte", (s) => commit(s.repo, { "a.bin": "\0FAKE-TOKEN\n" }), /gitleaks.*a\.bin/],
  ["AC4 a secret a later commit removed", (s) => {
    commit(s.repo, { "a.txt": "FAKE-TOKEN\n" });
    commit(s.repo, { "a.txt": "x\n" });
  }, /gitleaks.*a\.txt/],
  ["AC4 a secret in a commit message", (s) => commit(s.repo, { "a.txt": "x\n" }, "FAKE-TOKEN"), /gitleaks.*commit/],
  ["AC4 a secret in the message of a tag on a public commit", (s) => {
    git(s.repo, "tag", "-a", "v1", "-m", "FAKE-TOKEN");
    return ["v1"];
  }, /gitleaks.*tag/],
  ["AC4 a red typecheck", (s) => {
    writeFileSync(join(s.side, "red-typecheck"), "");
    commit(s.repo, { "a.txt": "x\n" });
  }, /typecheck.*red/],
  ["AC4 a red test", (s) => {
    writeFileSync(join(s.side, "red-test"), "");
    commit(s.repo, { "a.txt": "x\n" });
  }, /run test.*red/],
  ["AC4 a commit that is not checked out", (s) => {
    commit(s.repo, { "a.txt": "x\n" });
    git(s.repo, "branch", "other");
    commit(s.repo, { "a.txt": "y\n" });
    return ["other"];
  }, /check.*out/i],
  ["AC4 a checkout with changes", (s) => {
    commit(s.repo, { "a.txt": "x\n" });
    writeFileSync(join(s.repo, "a.txt"), "y\n");
  }, /not committed.*a\.txt/],
  ["AC5 no list", (s) => {
    rmSync(s.list);
    commit(s.repo, { "a.txt": "x\n" });
  }, /list/],
  ["AC5 an empty list", (s) => {
    writeFileSync(s.list, "# nothing\n");
    commit(s.repo, { "a.txt": "x\n" });
  }, /list/],
  ["AC5 no gitleaks", (s) => {
    // Only the folders git, sh and node need, so a gitleaks of this machine is not found.
    rmSync(join(s.side, "gitleaks"));
    for (const cmd of ["git", "sh", "node"]) {
      symlinkSync(spawnSync("sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" }).stdout.trim(), join(s.side, cmd));
    }
    s.env.PATH = s.side;
    commit(s.repo, { "a.txt": "x\n" });
  }, /gitleaks/],
];

/** @param {string} repo @param {string} path */
function commitForced(repo, path) {
  writeFiles(repo, { [path]: "x\n" });
  git(repo, "add", "-f", path);
  git(repo, "commit", "-q", "-m", "forced");
}

for (const [name, change, message] of REFUSED) {
  test(`${name} stops the push`, async () => {
    const s = await setup();
    const before = git(s.bare, "for-each-ref");
    const r = s.push(change(s) || ["HEAD:refs/heads/feat/x"]);
    assert.equal(r.ok, false, r.text);
    assert.match(r.text, message);
    assert.equal(git(s.bare, "for-each-ref"), before);
  });
}
