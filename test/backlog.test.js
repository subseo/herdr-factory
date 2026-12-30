import { test } from "node:test";
import assert from "node:assert/strict";
import { parseBacklog, resolveBacklog, withTags, capLines } from "../src/backlog.js";
import { nextJobId } from "../src/names.js";

const none = { merged: () => false, capDone: () => false };
const titles = (/** @type {{line: {title: string}, on: string}[]} */ l) => l.map((x) => [x.line.title, x.on]);

test("parseBacklog reads mark, title, tags, job id and the triage part", () => {
  const text = "# Backlog\n\n- [x] Session-Store – SQLite (cap: cap-auth) → 004-session-store\n" +
    "- [~] Login-Form – Name & Passwort (cap: cap-auth, after: Session-Store & Other)\n" +
    "- [-] Big auth – all of it (split into cap-auth)\n- [ ] Export – CSV → file\n\n## Triage\n\n- [?] lint (from 004)\n";
  const l = parseBacklog(text);
  assert.deepEqual(l.map((x) => [x.mark, x.title, x.cap, x.after, x.jobId, x.splitInto, x.triage]), [
    ["x", "Session-Store", "cap-auth", [], "004-session-store", null, false],
    ["~", "Login-Form", "cap-auth", ["Session-Store", "Other"], null, null, false],
    ["-", "Big auth", null, [], null, "cap-auth", false],
    [" ", "Export", null, [], null, null, false],
    ["?", "lint (from 004)", null, [], null, null, true]]);
  assert.equal(l[1].feature, "Login-Form – Name & Passwort");
  assert.equal(l[3].feature, "Export – CSV → file"); // "→ file" is not a job id
  assert.equal(l[0].feature, "Session-Store – SQLite");
  assert.equal(text.slice(l[3].start, l[3].end), "- [ ] Export – CSV → file");
  assert.equal(l[3].lineNo, 6);
});

test("parseBacklog strips a dropped note and keeps the tag bracket before it", () => {
  const [l] = parseBacklog("- [-] Old – thing (cap: cap-x, after: A) (dropped: too big)\n");
  assert.deepEqual([l.feature, l.cap, l.after, l.splitInto], ["Old – thing", "cap-x", ["A"], null]);
});

test("resolve: ready in order, waiting on an unmerged predecessor, blocked on a dropped one", () => {
  const lines = parseBacklog("- [x] Base – a → 001-base\n- [x] Open – b → 002-open\n- [ ] One – c (after: base)\n" +
    "- [~] Two – d (after: Open)\n- [ ] Three – e (after: Gone)\n- [-] Gone – f\n- [ ] Free – g\n- [ ] Both – h (after: Base & One)\n");
  const r = resolveBacklog(lines, { merged: (id) => id === "001-base", capDone: () => false });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.ready.map((l) => l.title), ["One", "Free"]);
  assert.deepEqual(titles(r.waiting), [["Two", "Open"], ["Both", "One"]]);
  assert.deepEqual(titles(r.blocked), [["Three", "Gone"]]);
});

test("resolve: an unknown, an ambiguous (case-insensitive) title and a cycle are errors", () => {
  const lines = parseBacklog("- [ ] A – a (after: Nope)\n- [ ] B – b (after: c)\n- [ ] C – c\n- [ ] c – d\n" +
    "- [ ] X – x (after: Y)\n- [ ] Y – y (after: X)\n- [ ] Fine – f\n");
  const r = resolveBacklog(lines, none);
  assert.deepEqual(r.errors, [
    'line 1: after "Nope": no line has this title',
    'line 2: after "c": 2 lines have this title',
    "line 5: after cycle X → Y → X"]);
  assert.deepEqual(r.ready.map((l) => l.title), ["C", "c", "Fine"]);
  assert.deepEqual([r.waiting, r.blocked], [[], []]);
});

test("resolve: after a split line waits until its capability is done", () => {
  const lines = parseBacklog("- [-] Big – all (split into cap-auth)\n- [ ] Next – n (after: Big)\n");
  const wait = resolveBacklog(lines, none);
  assert.deepEqual(titles(wait.waiting), [["Next", "Big"]]);
  assert.deepEqual(wait.ready, []);
  const done = resolveBacklog(lines, { merged: () => false, capDone: (c) => c === "cap-auth" });
  assert.deepEqual(done.ready.map((l) => l.title), ["Next"]);
});

test("resolve: a [?] predecessor blocks; a title below Triage does not count", () => {
  const lines = parseBacklog("- [ ] Next – n (after: Q)\n- [ ] Other – o (after: R)\n- [?] R – r\n\n## Triage\n\n- [?] Q – q\n");
  const r = resolveBacklog(lines, none);
  assert.deepEqual(r.errors, ['line 1: after "Q": no line has this title']);
  assert.deepEqual(titles(r.blocked), [["Other", "R"]]);
});

test("withTags round-trips through parseBacklog", () => {
  assert.equal(withTags("Login – x", {}), "Login – x");
  assert.equal(withTags("Login – x", { cap: "cap-auth", after: [] }), "Login – x (cap: cap-auth)");
  assert.equal(withTags("Login – x", { after: ["A", "B"] }), "Login – x (after: A & B)");
  const text = `- [~] ${withTags("Login – x & y", { cap: "cap-auth", after: ["A", "B"] })}\n- [ ] ${withTags("Plain – z", {})}\n`;
  const l = parseBacklog(text);
  assert.deepEqual(l.map((x) => [x.feature, x.cap, x.after]), [["Login – x & y", "cap-auth", ["A", "B"]], ["Plain – z", null, []]]);
  assert.deepEqual(capLines(l, "cap-auth").map((x) => x.title), ["Login"]);
});

test("parseBacklog strips a dropped reason that contains parentheses", () => {
  const [l] = parseBacklog("- [-] A – a (dropped: too big (see #3))\n");
  assert.equal(l.mark, "-");
  assert.equal(l.title, "A");
  assert.equal(l.feature, "A – a");
});

test("job ids past 999 are read like nextJobId writes them", () => {
  const id = nextJobId(["999-last"], "Export");
  assert.equal(id, "1000-export");
  assert.equal(parseBacklog(`- [x] Export → ${id}\n`)[0].jobId, "1000-export");
});

test("bug-jobs: (diagnose) alone and as the last key beside every other one; another order is an error, prose stays text", () => {
  const one = (/** @type {string} */ bracket) => parseBacklog(`- [ ] A – x ${bracket}\n`)[0];
  assert.deepEqual([one("(diagnose)").diagnose, one("(diagnose)").feature, one("(design)").diagnose], [true, "A – x", false]);
  for (const bracket of ["(cap: cap-a, diagnose)", "(after: B & C, diagnose)", "(brief: b, diagnose)", "(design, diagnose)", "(spec check, diagnose)", "(cap: cap-a, after: B, design, spec check, diagnose)"]) {
    const l = one(bracket);
    assert.deepEqual([l.diagnose, l.badTag, withTags(l.feature, l)], [true, null, `A – x ${bracket}`], bracket);
  }
  assert.deepEqual(one("(after: B, diagnose)").after, ["B"]);
  for (const bracket of ["(diagnose, design)", "(diagnose only)", "(Diagnose)", "(diagnose: x)"]) assert.equal(one(bracket).badTag, bracket);
  for (const text of ["(diagnose the cache)", "and diagnose", "(we diagnose)"]) assert.deepEqual([one(text).diagnose, one(text).badTag], [false, null], text);
});
