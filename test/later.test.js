import { test } from "node:test";
import assert from "node:assert/strict";
import { forTriage, itemFiles, laterFor, parseLater, sortFollowUps, toTracked, writeLater } from "../src/later.js";
import { hasProof, isUnprovenBug, sameFollowUp, tagOf, withoutTag } from "../src/review-files.js";

const T = toTracked(["src/a.rs", "src/db/index.rs", "app/ui/list.tsx", "app/ui/row.tsx", "scripts/live/one.sh", "README.md", "justfile"]);

test("tagOf reads the three tags, also in code or bold style; anything else is no tag", () => {
  assert.deepEqual(["[bug] a", "[Security] a", "`[later]` a", "**[bug]** a", "[later]: a", "[polish] a", "a [bug]", "a"].map(tagOf),
    ["bug", "security", "later", "bug", "later", null, null, null]);
  assert.deepEqual(["[bug] a", "`[later]` a", "[polish] a"].map(withoutTag), ["a", "a", "[polish] a"]);
});

test("a bug needs a proof; an empty one or none is no proof", () => {
  assert.deepEqual(["[bug] a (proof: `pnpm test` is red)", "[bug] a (proof: )", "[bug] a (proof: none)", "[bug] a"].map(hasProof), [true, false, false, false]);
  assert.deepEqual(["[bug] a (proof: x)", "[bug] a", "[later] a", "[security] a"].map(isUnprovenBug), [false, true, false, false]);
});

test("the same item with another tag, a proof, an origin or its jobs is the same item", () => {
  const a = "src/a.rs:3 – retries never stop → add a limit";
  for (const b of [`[bug] ${a}`, `[bug] ${a} (proof: \`cargo test\` (red) hangs)`, `[later] ${a} (review-code, round 1)`, `${a} (from 001-a, 002-b)`,
    `[bug] ${a} (proof: x) (review-code, round 2) (from 001-a)`]) assert.ok(sameFollowUp(a, b), b);
  // As plan.md's ## Taken along has it, with the task that builds it.
  assert.ok(sameFollowUp("README.md – typo", "README.md – typo (from 001-a) → t1-docs"));
  assert.equal(sameFollowUp(`[later] ${a}`, "[later] src/b.rs:3 – retries never stop → add a limit"), false);
});

test("itemFiles: the paths before the dash, else every path in the text, and only tracked ones", () => {
  /** @type {[string, string[]][]} */
  const cases = [
    ["[later] src/a.rs:12 – x, see app/ui/list.tsx", ["src/a.rs"]],
    ["`src/a.rs:12-14`, README.md – x", ["src/a.rs", "README.md"]],
    ["index.rs:4 – x", ["src/db/index.rs"]],
    ["db/index.rs – x", ["src/db/index.rs"]],
    ["app/ui/ – one big store → split", ["app/ui/list.tsx", "app/ui/row.tsx"]],
    ["scripts/live/*.sh – x", ["scripts/live/one.sh"]],
    ["justfile – x", ["justfile"]],
    ["Rest of the installation – (1) src/a.rs:9 – x (2) `app/ui/row.tsx:225`: y.", ["src/a.rs", "app/ui/row.tsx"]],
    ["`images_are_there` (src/a.rs:47, only used once) follows a link", ["src/a.rs"]],
    ["GET /buckets/{id}/files is slow, e.g. 1.536 MiB, app or src → cache", []],
    ["src/gone.rs – x", []],
    // Moved to another folder: the only file of that name.
    ["src/old/list.tsx:9 – x", ["app/ui/list.tsx"]],
  ];
  for (const [text, files] of cases) assert.deepEqual(itemFiles(text, T), files, text);
});

test("later.md: read and written again it keeps the jobs and the human's own lines", () => {
  const items = [{ text: "src/a.rs – x (y)", jobs: ["001-a", "002-b"] }, { text: "[bug] README.md – y", jobs: [] }];
  const text = writeLater(null, items);
  assert.match(text, /^# Later\n\n.*factory later <job>/s);
  assert.ok(text.endsWith("\n\n- src/a.rs – x (y) (from 001-a, 002-b)\n- [bug] README.md – y\n"), text);
  assert.deepEqual(parseLater(text), items);
  const own = "# Mine\n\nA note.\n\n- src/a.rs – x\n  goes on (from 001-a)\n";
  assert.deepEqual(parseLater(own), [{ text: "src/a.rs – x goes on", jobs: ["001-a"] }]);
  assert.equal(writeLater(own, []), "# Mine\n\nA note.\n");
});

const none = { id: "003-c", built: [], later: [], tracked: T, backlog: "" };

test("sorting: proven bugs, security, untagged items and human findings go to the triage, the rest waits", () => {
  const bug = "[bug] src/a.rs – loops (proof: `t` hangs) (review-code, round 1)", sec = "[security] src/a.rs – path from a request", old = "README.md – typo";
  const found = "F2 src/a.rs – x (finding F2, code audit)";
  const r = sortFollowUps([bug, sec, old, found, "[later] src/a.rs – split (review-code, round 1)", "[bug] README.md – maybe wrong"], none);
  assert.deepEqual(r.triage, [bug, sec, old, found].map((x) => `${x} (from 003-c)`));
  assert.deepEqual(r.later, [{ text: "src/a.rs – split", jobs: ["003-c"] }, { text: "[bug] README.md – maybe wrong", jobs: ["003-c"] }]);
  assert.equal(r.added, 2);
  assert.deepEqual([bug, sec, old, "[later] a", "[bug] a"].map(forTriage), [true, true, true, false, false]);
});

test("a waiting item no job could find goes to the triage instead", () => {
  const r = sortFollowUps(["[later] the dialog could be calmer"], none);
  assert.deepEqual([r.triage, r.later], [["[later] the dialog could be calmer (from 003-c)"], []]);
});

test("the same item from a second job adds its id, once; what was built or lost its file leaves", () => {
  const later = [{ text: "src/a.rs – split the parser", jobs: ["001-a"] }, { text: "README.md – name the port", jobs: ["001-a"] }, { text: "src/gone.rs – x", jobs: ["002-b"] }];
  const items = ["[later] src/a.rs:9 – split the parser (review-code, round 1)"];
  const r = sortFollowUps(items, { ...none, later, built: ["README.md – name the port (from 001-a)", "src/a.rs – not there"] });
  assert.deepEqual(r.later, [{ text: "src/a.rs – split the parser", jobs: ["001-a", "003-c"] }]);
  assert.deepEqual([r.built, r.gone], [["README.md – name the port"], ["src/gone.rs – x"]]);
  assert.deepEqual(sortFollowUps(items, { ...none, later: r.later }).later, r.later);
  assert.equal(later[0].jobs.length, 1, "the input stays as it is");
});

test("an item that is proven now leaves the waiting list", () => {
  const r = sortFollowUps(["[bug] src/a.rs – loops for ever (proof: x)"], { ...none, later: [{ text: "[bug] src/a.rs – loops for ever", jobs: ["001-a"] }] });
  assert.deepEqual([r.triage.length, r.later], [1, []]);
});

test("a flaky step waits until three jobs had it, whatever the lead added to its line", () => {
  const flaky = (/** @type {string} */ more) => `[later] Flaky: \`pnpm e2e\` [ui e2e] failed once and passed on rerun (check-2)${more}`;
  const one = sortFollowUps([flaky(""), flaky(": `e2e/a.spec.ts`"), flaky("").replace("ui e2e", "app e2e")], { ...none, id: "001-a" });
  assert.deepEqual(one.later.map((l) => l.jobs), [["001-a"], ["001-a"]]);
  const two = sortFollowUps([flaky(": `e2e/b.spec.ts`").replace("[later] ", "")], { ...none, id: "002-b", later: one.later });
  assert.deepEqual([two.triage, two.later[0].jobs], [[], ["001-a", "002-b"]]);
  const three = sortFollowUps([flaky("")], { ...none, later: two.later });
  assert.deepEqual(three.triage, ["Flaky: `pnpm e2e` [ui e2e] failed once and passed on rerun, in 3 jobs (from 001-a, 002-b, 003-c)"]);
  assert.deepEqual(three.later.map((l) => l.jobs), [["001-a"]]);
});

test("laterFor: the items whose file is in a plan's task lines, no flaky step", () => {
  const items = ["src/a.rs – x", "app/ui/list.tsx – y", "Flaky: `cat src/a.rs` [ui e2e] failed once and passed on rerun"].map((text) => ({ text, jobs: [] }));
  const texts = (/** @type {string[]} */ files) => laterFor(items, files, T).map((i) => i.text);
  assert.deepEqual([texts(["src/a.rs"]), texts(["app/**"]), texts(["app/ui/"]), texts(["src/new.rs"])],
    [["src/a.rs – x"], ["app/ui/list.tsx – y"], ["app/ui/list.tsx – y"], []]);
});

test("a proof behind the origin belongs to the item, and text behind a proof is never ignored", () => {
  const a = "[bug] src/a.rs:1 – maybe wrong", proven = `${a} (review-code, round 1) (proof: \`t\` → red (AC3))`;
  assert.ok(sameFollowUp(proven, a));
  assert.deepEqual(sortFollowUps([proven.replace("[bug]", "[later]")], none).later, [{ text: "src/a.rs:1 – maybe wrong (proof: `t` → red (AC3))", jobs: ["003-c"] }]);
  const bug = "[bug] src/a.rs:4 (proof: `t`) rounding is wrong", sec = "[security] src/a.rs:90 (proof: `u`) any user reads the invoices of others";
  assert.equal(sameFollowUp(bug, sec), false);
  assert.equal(sameFollowUp("[bug] src/a.rs:4 (proof: `t` one)", "[bug] src/a.rs:90 (proof: `u` two)"), false, "only the file is the same");
});

test("a long line of an agent takes no time", () => {
  const start = Date.now();
  sameFollowUp(`src/a.rs – x (from ${"111-a".repeat(26)}, see above)`, "src/a.rs – y");
  sortFollowUps([`[later] ${"src/ ".repeat(100_000)}`, `[later] x${":1".repeat(100_000)}`, `[later] src/a.rs – ${"(from 001-a)".repeat(20_000)}`, `[bug] a (proof: ${"(".repeat(200_000)}`], none);
  assert.ok(Date.now() - start < 2000, `${Date.now() - start} ms`);
});

test("the same item for the triage and as [later]: only the triage gets it, in both orders", () => {
  const bug = "[bug] src/a.rs – loops for ever (proof: x)", later = "[later] src/a.rs – loops for ever";
  for (const items of [[bug, later], [later, bug]]) {
    const r = sortFollowUps(items, none);
    assert.deepEqual([r.triage, r.later, r.added], [[`${bug} (from 003-c)`], [], 0]);
  }
});

test("an unproven bug keeps its tag when the same text waits without one", () => {
  const r = sortFollowUps(["[bug] src/a.rs – drops the last row"], { ...none, later: [{ text: "src/a.rs – drops the last row", jobs: ["001-a"] }] });
  assert.deepEqual(r.later, [{ text: "[bug] src/a.rs – drops the last row", jobs: ["001-a", "003-c"] }]);
});

test("a flaky step the backlog has from this job already does not wait again; a finding that only begins like one is no flaky step", () => {
  const flaky = "Flaky: `pnpm e2e` [ui e2e] failed once and passed on rerun";
  const r = sortFollowUps([`[later] ${flaky} (check-2)`], { ...none, backlog: `## Triage\n\n- [?] ${flaky}, in 3 jobs (from 001-a, 002-b, 003-c)\n` });
  assert.deepEqual([r.triage, r.later], [[], []]);
  const sec = `[security] ${flaky} – src/a.rs serves another user's session`;
  assert.deepEqual(sortFollowUps([sec], none).triage, [`${sec} (from 003-c)`]);
});

test("a path outside the repo is no file of it", () => {
  for (const word of ["https://github.com/foo/bar/blob/main/README.md", "~/.config/list.tsx", "node_modules/foo/README.md", "/usr/share/README.md"])
    assert.deepEqual(itemFiles(`${word} – x`, T), [], word);
});
