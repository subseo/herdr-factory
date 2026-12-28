import { test } from "node:test";
import assert from "node:assert/strict";
import { slugify, nextJobId, jobNumber, assertTaskId, terminalName, jobNames, isJobTerminal } from "../src/names.js";
import { ownTerminal } from "../src/herdr.js";
import { FactoryError } from "../src/errors.js";

test("slugify cuts long German text at a word boundary", () => {
  assert.equal(slugify("Info-Modal: ein Icon unten links öffnet ein Modal"), "info-modal-ein-icon");
});
test("slugify transliterates umlauts", () => assert.equal(slugify("Über-Dialog"), "ueber-dialog"));
test("slugify falls back to 'job'", () => assert.equal(slugify("!!!"), "job"));
test("slugify cuts a word longer than max", () => assert.equal(slugify("a".repeat(30)), "a".repeat(20)));

test("nextJobId takes the next number", () => {
  assert.equal(nextJobId(["001-a", "003-b"], "Export CSV"), "004-export-csv");
  assert.equal(nextJobId([], "x"), "001-x");
});
test("jobNumber", () => assert.equal(jobNumber("003-error-text-styles"), "003"));

test("terminal names", () => {
  assert.equal(terminalName("dev", "003-error-text-styles", "t1-error-text"), "dev-003-t1-error-text");
  assert.equal(terminalName("lead", "003-x"), "lead-003");
  assert.equal(terminalName("tests", "003-x"), "tests-003");
  assert.equal(terminalName("tests", "003-x", "t2-api"), "tests-003-t2-api");
});
test("a task id longer than 20 characters is rejected", () => {
  assert.throws(() => assertTaskId("t1-" + "x".repeat(20)), FactoryError);
  assert.throws(() => assertTaskId("api"), FactoryError);
  assertTaskId("t12-settings-ui");
});
test("terminalName rejects names hc would refuse", () => {
  assert.throws(() => terminalName("dev", "003-x", "T1"), FactoryError);
});

test("terminal names with the project code", () => {
  assert.equal(terminalName("lead", "051-x", undefined, "hm"), "lead-hm051");
  assert.equal(terminalName("dev", "051-x", "t1-a", "hm"), "dev-hm051-t1-a");
  assert.equal(terminalName("tests", "051-x", undefined, "hm"), "tests-hm051");
  assert.equal(terminalName("tests", "051-x", "t2-b", "hm"), "tests-hm051-t2-b");
});

test("a coded name may use all 32 characters; a longer one names the longest task id that fits", () => {
  assert.equal(terminalName("tests", "999-x", "t1-abcdefghijklmnopq", "hm"), "tests-hm999-t1-abcdefghijklmnopq");
  assert.equal(terminalName("tests", "999-x", "t1-abcdefghijklmnopq", "hm").length, 32);
  assert.throws(() => terminalName("tests", "1000-x", "t1-abcdefghijklmnopq", "hm"), (e) => e instanceof FactoryError && e.code === 2
    && e.message === '"tests-hm1000-t1-abcdefghijklmnopq" is too long for hc (32 characters): use a task id of at most 19 characters for this job');
});

test("jobNames derive dev and tests names from the job's stored lead name: old names stay old", () => {
  const old = jobNames({ id: "051-x", lead: "lead-051" });
  assert.deepEqual([old.code, old.lead, old.tests, old.dev("t1"), old.testsOf("t1")], [null, "lead-051", "tests-051", "dev-051-t1", "tests-051-t1"]);
  const coded = jobNames({ id: "051-x", lead: "lead-hm051" });
  assert.deepEqual([coded.code, coded.lead, coded.tests, coded.dev("t1"), coded.testsOf("t1")], ["hm", "lead-hm051", "tests-hm051", "dev-hm051-t1", "tests-hm051-t1"]);
  // A code of digits: the job number anchors the match.
  assert.equal(jobNames({ id: "051-x", lead: "lead-12051" }).dev("t1"), "dev-12051-t1");
  // No lead yet: the old form.
  assert.equal(jobNames({ id: "051-x", lead: null }).lead, "lead-051");
});

test("ownTerminal: any name only in one of the job's folders, or without a cwd", () => {
  const dirs = ["/r/repo", "/w/factory-051-x", "/w/factory-051-x-t1"];
  const t = (/** @type {string} */ name, /** @type {string|undefined} */ cwd) => ({ address: "t1", name, cwd, state: "live" });
  // A coded name is no proof: codes.json can be deleted or edited, the board's lead forged.
  assert.ok(!ownTerminal(t("lead-hm051", "/other"), "lead-hm051", dirs));
  assert.ok(!ownTerminal(t("dev-hm051-x", "/other/repo-worktree"), "dev-hm051-x", dirs));
  assert.ok(ownTerminal(t("dev-hm051-t1", "/w/factory-051-x-t1"), "dev-hm051-t1", dirs));
  assert.ok(ownTerminal(t("lead-hm051", undefined), "lead-hm051", dirs));
  assert.ok(ownTerminal(t("lead-051", "/w/factory-051-x"), "lead-051", dirs));
  assert.ok(ownTerminal(t("dev-051-t1", "/w/factory-051-x-t1/sub"), "dev-051-t1", dirs));
  assert.ok(ownTerminal(t("tests-051", "/r/repo"), "tests-051", dirs));
  assert.ok(ownTerminal(t("lead-051", undefined), "lead-051", dirs));
  assert.ok(!ownTerminal(t("lead-051", "/other/repo-worktree"), "lead-051", dirs));
  assert.ok(!ownTerminal(t("lead-051", "/r/repo2"), "lead-051", dirs));
  assert.ok(!ownTerminal(t("lead-052", "/w/factory-051-x"), "lead-051", dirs));
});

test("a reviewer's terminal: rev-<code><n>-<key>, the job's also without its lead", () => {
  const n = jobNames({ id: "051-x", lead: "lead-hm051" });
  assert.equal(n.rev("architecture"), "rev-hm051-architecture");
  assert.equal(jobNames({ id: "051-x", lead: "lead-051" }).rev("code"), "rev-051-code");
  assert.equal(isJobTerminal(n, "rev-hm051-code", false), true);
  assert.equal(isJobTerminal(n, "rev-hm052-code", false), false);
});
