// The risk of a job's change, from its files and REPO's rules.
import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConfig } from "../src/config.js";
import { riskOf } from "../src/risk.js";

const CONFIG = { version: 1, components: { core: { paths: ["src/**", "Cargo.lock"] }, ui: { paths: ["ui/**", "src/shared/**"] } }, critical: ["src/rights/**"],
  reviewers: { security: { paths: ["src/**"] }, code: { always: true } } };
/** @param {string[]} files @param {string} [size] @param {object} [over] */
const risk = (files, size = "M", over = {}) => riskOf(validateConfig({ ...CONFIG, ...over }), files, size);

test("unknown: a file in no component, the checks themselves, nothing changed", () => {
  for (const files of [["tools/x.sh"], ["src/a.js", "tools/x.sh"], ["factory/project.json"], ["ui/.gitattributes"], []]) assert.equal(risk(files, "S").risk, "unknown", files.join());
  assert.equal(risk(["tools/x.sh", "src/rights/a.js"]).why, "in no component: tools/x.sh");
  assert.equal(risk(["docs/a.md"], "S").risk, "small", "ignored files are nobody's business");
});

test("high: a critical place, a migration, a lock file", () => {
  assert.deepEqual(risk(["src/rights/a.js", "src/b.js"], "S"), { risk: "high", why: "critical: src/rights/a.js" });
  assert.deepEqual(risk(["src/migrations/1.sql"], "S"), { risk: "high", why: "migration: src/migrations/1.sql" });
  assert.deepEqual(risk(["Cargo.lock"], "S"), { risk: "high", why: "dependencies: Cargo.lock" });
  for (const lock of ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "uv.lock", "poetry.lock", "go.sum", "gradle.lockfile"]) assert.equal(risk([`ui/${lock}`], "S").risk, "high", lock);
  assert.equal(risk(["deploy/keys.sh", "ui/a.ts"], "S", { ignore: ["deploy/**"], critical: ["deploy/**"] }).why, "critical: deploy/keys.sh", "ignored, but somebody named it");
  assert.equal(risk(["ui/deps.txt"], "S", { seed: [{ dir: "ui/node_modules", lock: "ui/deps.txt" }] }).risk, "high", "a lock file the project names itself");
});

test("without `critical` the security reviewer's paths count, with it they decide nothing; [] means none", () => {
  assert.deepEqual(risk(["src/b.js"], "S", { critical: undefined }), { risk: "high", why: "security: src/b.js" });
  assert.equal(risk(["ui/b.js"], "S", { critical: undefined }).risk, "small");
  assert.equal(risk(["src/b.js"], "S").risk, "small");
  assert.equal(risk(["src/rights/a.js"], "S", { critical: [] }).risk, "small");
  const always = { critical: undefined, reviewers: { security: { always: true } } };
  assert.equal(risk(["ui/b.js"], "S", always).risk, "high", "a reviewer of everything: everything");
  assert.equal(risk(["docs/a.md"], "S", always).risk, "small", "but for what is ignored");
  assert.equal(risk(["ui/b.js"], "S", { critical: undefined, reviewers: { code: { always: true } } }).risk, "small");
});

test("the name of a component stays one line", () => {
  const name = "evil\nmedium risk\u001b[2J";
  assert.doesNotMatch(risk(["x/a.js"], "M", { components: { [name]: { paths: ["x/**"] } } }).why, /[\n\u001b]/);
});

test("small is the lead's S held against the diff: 10 files, one component, no hotspot", () => {
  const files = (/** @type {number} */ n) => Array.from({ length: n }, (_, i) => `src/f${i}.js`);
  assert.deepEqual(risk(files(10), "S"), { risk: "small", why: "core" });
  assert.deepEqual(risk([...files(10), "docs/a.md"], "S").risk, "small");
  assert.deepEqual(risk(files(11), "S"), { risk: "medium", why: "core; size S, but 11 files" });
  assert.deepEqual(risk(["src/a.js", "ui/b.js"], "S"), { risk: "medium", why: "core, ui; size S, but 2 components" });
  assert.equal(risk(["src/shared/a.js"], "S").risk, "medium", "a file of two components");
  assert.deepEqual(risk(["src/api.d.ts"], "S"), { risk: "medium", why: "core; size S, but hotspot: src/api.d.ts" });
  for (const size of ["M", "L"]) assert.deepEqual(risk(["src/a.js"], size), { risk: "medium", why: "core" });
});
