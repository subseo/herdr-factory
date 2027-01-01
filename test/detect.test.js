import { test } from "node:test";
import assert from "node:assert/strict";
import { detect } from "../src/detect/index.js";
import { validateConfig } from "../src/config.js";
import { fakeCtx } from "./helpers/fake-ctx.js";
import { makeRepo, git } from "./helpers/git-repo.js";

const queue = { gate: "short", test: "long", e2e: "long" };
const pkg = (/** @type {object} */ p) => JSON.stringify(p);

/** @param {Record<string,string>} files */
async function run(files) {
  const repo = await makeRepo("repo", files);
  const result = await detect(fakeCtx({ cwd: repo }), repo);
  validateConfig(result.config);
  return { repo, ...result };
}

test("tauri + pnpm: rust workspace at the root, svelte ui in ui/", async () => {
  const { config } = await run({
    "Cargo.toml": "[workspace]\nmembers = [\"crates/*\", \"src-tauri\"]\n",
    "Cargo.lock": "",
    "crates/core/Cargo.toml": "[package]\nname = \"core\"\n",
    "src-tauri/Cargo.toml": "[package]\nname = \"app\"\n",
    "src-tauri/tauri.conf.json": "{}",
    "ui/package.json": pkg({ scripts: { test: "vitest run", check: "svelte-check", e2e: "playwright test" },
      devDependencies: { svelte: "^5", vite: "^6", "@playwright/test": "^1" } }),
    "ui/pnpm-lock.yaml": "",
    "README.md": "x",
  });
  assert.deepEqual(config.components, {
    rust: { paths: ["Cargo.toml", "Cargo.lock", "crates/**", "src-tauri/**"], setup: null,
      gate: ["cargo fmt --check", "cargo clippy --workspace --all-targets -- -D warnings"],
      test: "cargo test --workspace", e2e: null, queue, rerun: null, pick: { e2e: true }, inTask: {}, build: null, size: {}, shared: null },
    ui: { paths: ["ui/**"], setup: "cd ui && pnpm install --frozen-lockfile --prefer-offline",
      gate: ["cd ui && pnpm run check"], test: "cd ui && pnpm run test", e2e: "cd ui && pnpm run e2e", queue, rerun: null, pick: { e2e: true }, inTask: {}, build: null, size: {}, shared: null },
  });
  assert.deepEqual(config.reviewers, {
    code: { always: true }, architecture: { always: true },
    ux: { paths: ["ui/**"] }, ui: { paths: ["ui/**"] },
    security: { paths: ["Cargo.toml", "Cargo.lock", "crates/**", "src-tauri/**"] },
  });
  assert.deepEqual(config.seed, [{ dir: "target/debug", lock: "target/debug/.cargo-lock" }]);
  assert.equal(config.screenshots, "ui/test-results/**/*.png");
  assert.equal(config.mainBranch, "main");
});

test("next + npm at the root: one component with **, playwright via exec", async () => {
  const { config } = await run({
    "package.json": pkg({ scripts: { test: "jest", lint: "next lint", typecheck: "tsc --noEmit" },
      dependencies: { next: "15", react: "19" }, devDependencies: { "@playwright/test": "1" } }),
    "package-lock.json": "{}",
    "src/app/page.tsx": "x",
  });
  assert.deepEqual(config.components.node, { paths: ["**"], setup: "npm ci",
    gate: ["npm run lint", "npm run typecheck"], test: "npm run test", e2e: "npm exec playwright test", queue, rerun: null, pick: { e2e: true }, inTask: {}, build: null, size: {}, shared: null });
  assert.deepEqual(config.reviewers.ux, { paths: ["**"] });
  assert.deepEqual(config.reviewers.security, { paths: ["**"] });
});

test("python with uv and ruff", async () => {
  const { config } = await run({
    "pyproject.toml": "[project]\nname = \"x\"\ndependencies = []\n[dependency-groups]\ndev = [\"pytest\", \"ruff\"]\n[tool.ruff]\nline-length = 100\n",
    "uv.lock": "",
  });
  assert.deepEqual(config.components.python, { paths: ["**"], setup: "uv sync",
    gate: ["uv run ruff check", "uv run ruff format --check"], test: "uv run pytest", e2e: null, queue, rerun: null, pick: { e2e: true }, inTask: {}, build: null, size: {}, shared: null });
  assert.equal(config.reviewers.ux, undefined);
});

test("go module on master", async () => {
  const { repo, config } = await run({ "go.mod": "module x\n", "main.go": "package main\n" });
  assert.deepEqual(config.components.go, { paths: ["**"], setup: null,
    gate: ["go vet ./...", 'test -z "$(gofmt -l .)"'], test: "go test ./...", e2e: null, queue, rerun: null, pick: { e2e: true }, inTask: {}, build: null, size: {}, shared: null });
  git(repo, "branch", "-m", "main", "master");
  assert.equal((await detect(fakeCtx({ cwd: repo }), repo)).config.mainBranch, "master");
});

test("gradle with wrapper", async () => {
  const { config } = await run({ "build.gradle.kts": "", "settings.gradle.kts": "", gradlew: "#!/bin/sh" });
  assert.deepEqual(config.components.gradle, { paths: ["**"], setup: null,
    gate: ["./gradlew check -x test"], test: "./gradlew test", e2e: null, queue, rerun: null, pick: { e2e: true }, inTask: {}, build: null, size: {}, shared: null });
});

test("an empty repo has no components and says so", async () => {
  const { config, notes } = await run({ "README.md": "x" });
  assert.deepEqual(config.components, {});
  assert.deepEqual(config.reviewers, { code: { always: true }, architecture: { always: true } });
  assert.match(notes.join("\n"), /no stack detected: \/factory setup asks for one and builds a walking skeleton/);
});

test("node_modules and target are never scanned", async () => {
  const { config } = await run({ "package.json": pkg({ scripts: { test: "x" } }), "pnpm-lock.yaml": "",
    "node_modules/dep/package.json": pkg({}), "node_modules/dep/Cargo.toml": "[package]" });
  assert.deepEqual(Object.keys(config.components), ["node"]);
});

test("two stacks at the root (sourdough): folders with a manifest go to their stack, the rest to the other", async () => {
  const { config } = await run({
    "Cargo.toml": "[workspace]\nmembers = [\"crates/*\", \"src-tauri\"]\n",
    "Cargo.lock": "",
    "crates/core/Cargo.toml": "[package]\n",
    "src-tauri/Cargo.toml": "[package]\n",
    "package.json": pkg({ scripts: { test: "vitest" }, devDependencies: { svelte: "5" } }),
    "pnpm-lock.yaml": "",
    "ui/src/App.svelte": "x",
    "e2e/smoke.spec.ts": "x",
    "factory/README.md": "x",
    "test-results/a.png": "x",
    "coverage/index.html": "x",
  });
  assert.deepEqual(config.components.rust.paths, ["Cargo.toml", "Cargo.lock", "crates/**", "src-tauri/**"]);
  assert.deepEqual(config.components.node.paths, ["package.json", "pnpm-lock.yaml", "e2e/**", "ui/**"]);
  assert.deepEqual(config.reviewers.ui, { paths: ["package.json", "pnpm-lock.yaml", "e2e/**", "ui/**"] });
});

test("the drafted config carries the default ignore globs", async () => {
  const { config } = await run({ "go.mod": "module x\n", "main.go": "package main\n" });
  assert.deepEqual(config.ignore, ["**/*.md", "**/*.mdx"]);
});
