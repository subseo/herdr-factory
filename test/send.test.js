import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_RETRY, LATE_MS, REPORT_RETRY, isPermanentSendError, sendToLead, sendWithRetry } from "../src/send.js";
import { fakeCtx } from "./helpers/fake-ctx.js";

/** hc send fails with "<to> is blocked (question)" `fails` times, then answers exit 0. @param {number} fails @param {() => void} [each] */
const sendFails = (fails, each) => {
  let n = 0;
  return (/** @type {string[]} */ args) => {
    each?.();
    n++;
    return n <= fails ? { code: 1, stdout: "", stderr: `${args[1]} is blocked (question)\n` } : { code: 0, stdout: "", stderr: "" };
  };
};

/** @param {Partial<Parameters<typeof fakeCtx>[0]>} [over] */
const ctxWith = (over = {}) => fakeCtx({ cwd: mkdtempSync(join(tmpdir(), "fx-send-")), ...over });
/** @param {{calls: {cmd: string, args: string[]}[]}} c */
const sends = (c) => c.calls.filter((x) => x.cmd === "hc" && x.args[0] === "send").map((x) => x.args);
const BLOCKED = "hc send lead-001: lead-001 is blocked (question)";

test("AC1 the two plans", () => {
  assert.deepEqual(REPORT_RETRY, { waitsS: [15, 30, 60, 120, 240], budgetS: 480 });
  assert.deepEqual(CLI_RETRY, { waitsS: [3, 10], budgetS: 15 });
});

test("AC1 sendWithRetry: delivered at once, no wait", async () => {
  const c = ctxWith({ responses: { hc: { send: sendFails(0) } } });
  const r = await sendWithRetry(c, { text: "go", plan: CLI_RETRY, address: async () => "lead-001" });
  assert.deepEqual(r, { sent: true, to: "lead-001", tries: 1, error: null, answered: false, permanent: false });
  assert.deepEqual(sends(c), [["send", "lead-001", "go"]]);
  assert.deepEqual([c.slept, c.errors], [[], []]);
});

test("AC1 sendWithRetry: fails twice, then delivered", async () => {
  const c = ctxWith({ responses: { hc: { send: sendFails(2) } } });
  const r = await sendWithRetry(c, { text: "go", plan: { waitsS: [3, 10], budgetS: 15 }, address: async () => "lead-001" });
  assert.deepEqual(r, { sent: true, to: "lead-001", tries: 3, error: null, answered: false, permanent: false });
  assert.deepEqual(c.slept, [3000, 10000]);
  assert.equal(c.errors.length, 2);
});

test("AC1 sendWithRetry: the label starts the stderr line", async () => {
  const c = ctxWith({ responses: { hc: { send: sendFails(1) } } });
  await sendWithRetry(c, { text: "go", plan: CLI_RETRY, address: async () => "lead-001", label: "message to lead-001" });
  assert.deepEqual(c.errors, [`message to lead-001 not delivered (try 1: ${BLOCKED}), next try in 3 s`]);
});

test("AC1 sendWithRetry: a null address fails the try with noAddress, without hc send", async () => {
  const c = ctxWith({ responses: { hc: { send: sendFails(0) } } });
  /** @type {string[]} */
  const failed = [];
  const r = await sendWithRetry(c, { text: "x", plan: CLI_RETRY, address: async () => null,
    noAddress: "no managerAddress in factory/board.json", onFail: async (f) => { failed.push(f.error); } });
  assert.deepEqual(r, { sent: false, to: null, tries: 3, error: "no managerAddress in factory/board.json", answered: false, permanent: false });
  assert.deepEqual(sends(c), []);
  assert.deepEqual(failed, Array(3).fill("no managerAddress in factory/board.json"));
});

test("AC1 sendWithRetry: the address is read before every try", async () => {
  const c = ctxWith({ responses: { hc: { send: sendFails(1) } } });
  let n = 0;
  const r = await sendWithRetry(c, { text: "x", plan: CLI_RETRY, address: async () => (n++ ? "lead-b" : "lead-a") });
  assert.deepEqual(sends(c), [["send", "lead-a", "x"], ["send", "lead-b", "x"]]);
  assert.equal(r.to, "lead-b");
});

test("AC1 sendWithRetry: no wait ends after the budget", async () => {
  let t = Date.parse("2026-12-10T12:00:00Z");
  const c = ctxWith({ now: () => new Date(t), responses: { hc: { send: sendFails(99, () => { t += 6000; }) } } });
  const r = await sendWithRetry(c, { text: "go", plan: CLI_RETRY, address: async () => "lead-001" });
  // try 1 ends at 6 s, + 3 s = 9 s ≤ 15; try 2 ends at 12 s, + 10 s = 22 s > 15
  assert.deepEqual(c.slept, [3000]);
  assert.deepEqual(r, { sent: false, to: "lead-001", tries: 2, error: BLOCKED, answered: false, permanent: false });
});

test("AC1 sendWithRetry: onFail gets every failed try with the start time", async () => {
  const c = ctxWith({ responses: { hc: { send: sendFails(2) } } });
  /** @type {object[]} */
  const failed = [];
  await sendWithRetry(c, { text: "x", plan: CLI_RETRY, address: async () => "lead-001", onFail: async (f) => { failed.push(f); } });
  const since = "2026-12-10T12:00:00.000Z";
  assert.deepEqual(failed, [{ to: "lead-001", tries: 1, error: BLOCKED, since }, { to: "lead-001", tries: 2, error: BLOCKED, since }]);
});

test("AC1 sendWithRetry: answered stops the loop before a retry", async () => {
  const c = ctxWith({ responses: { hc: { send: sendFails(99) } } });
  /** @type {string[]} */
  const order = [];
  const r = await sendWithRetry(c, { text: "x", plan: CLI_RETRY, address: async () => "lead-001",
    onFail: async () => { order.push("fail"); }, answered: async () => { order.push("answered?"); return true; } });
  assert.deepEqual(r, { sent: false, to: "lead-001", tries: 1, error: BLOCKED, answered: true, permanent: false });
  assert.deepEqual(sends(c).length, 1);
  assert.deepEqual(order, ["fail", "answered?"]);
});

test("AC1 sendToLead: null when delivered, else a warning that says what to send", async () => {
  const ok = ctxWith({ responses: { hc: { send: sendFails(1) } } });
  assert.equal(await sendToLead(ok, "lead-001", "go"), null);
  assert.deepEqual(ok.slept, [3000]);
  assert.equal(ok.errors[0], `message to lead-001 not delivered (try 1: ${BLOCKED}), next try in 3 s`);

  const bad = ctxWith({ responses: { hc: { send: { code: 1, stdout: "", stderr: "no such terminal" } } } });
  assert.equal(await sendToLead(bad, "lead-001", "go"),
    "hc send lead-001: no such terminal (3 tries) – when the lead is free, send it again: hc send lead-001 'go'");
  assert.deepEqual(bad.slept, [3000, 10000]);
});

test("AC1 sendToLead: the text in the warning is quoted for sh, a ' included", async () => {
  const bad = ctxWith({ responses: { hc: { send: { code: 1, stdout: "", stderr: "no such terminal" } } } });
  const w = await sendToLead(bad, "lead-001", "go – apply JOB/it's $HOME `x`.md");
  assert.equal(w, "hc send lead-001: no such terminal (3 tries) – when the lead is free, send it again: "
    + "hc send lead-001 'go – apply JOB/it'\\''s $HOME `x`.md'");
});

test("permanent error: one try, no wait", async () => {
  const c = ctxWith({ responses: { hc: { send: { code: 1, stdout: "", stderr: "cannot open core start lock: Read-only file system (os error 30)" } } } });
  const r = await sendWithRetry(c, { text: "x", plan: REPORT_RETRY, address: async () => "t9" });
  assert.deepEqual([r.sent, r.tries, r.permanent], [false, 1, true]);
  assert.deepEqual(c.slept, []);
  const ok = await sendWithRetry(ctxWith({ responses: { hc: { send: sendFails(0) } } }), { text: "x", plan: REPORT_RETRY, address: async () => "t9" });
  assert.equal(ok.permanent, false);
});

test("isPermanentSendError", () => {
  for (const e of ["Read-only file system", "x (os error 30)", "EROFS: read-only", "Permission denied"]) assert.equal(isPermanentSendError(e), true, e);
  for (const e of ["terminal not found", "t9 is blocked (question)", "busy"]) assert.equal(isPermanentSendError(e), false, e);
});

/** hc send answers `started: false` at turn 3 `times` times, then `started: true`. @param {number} times */
const swallowed = (times) => {
  let n = 0;
  return () => ({ code: 0, stdout: JSON.stringify({ started: ++n > times, status: "done", turn: 3 }), stderr: "" });
};
/** @param {object} t */
const ls = (t) => ({ code: 0, stdout: JSON.stringify({ terminals: [{ address: "t9", name: "lead-001", state: "live", turn: 3, status: "done", ...t }] }), stderr: "" });

test("delivery AC1 started true, null or no JSON at all counts as sent", async () => {
  for (const stdout of ['{"started":true,"turn":1}', '{"started":null,"turn":1}', '{"turn":1}', "", "sent", "null"]) {
    const c = ctxWith({ responses: { hc: { send: { code: 0, stdout, stderr: "" } } } });
    const r = await sendWithRetry(c, { text: "go", plan: CLI_RETRY, address: async () => "lead-001" });
    assert.equal(r.sent, true, stdout);
    assert.equal(sends(c).length, 1);
  }
});

test("delivery AC1 started false is an error and is sent again", async () => {
  const c = ctxWith({ responses: { hc: { send: swallowed(1), ls: ls({}) } } });
  const r = await sendWithRetry(c, { text: "go", plan: CLI_RETRY, address: async () => "lead-001" });
  assert.deepEqual([r.sent, r.tries, sends(c).length], [true, 2, 2]);
  assert.deepEqual(c.slept, [LATE_MS, 3000]);
  assert.match(c.errors[0], /delivered, but lead-001 did not start working \(a dialog may have taken the message\)/);
});

test("delivery AC3 a late start (working, or a higher turn) is not sent twice, found by name or address", async () => {
  for (const [to, t] of /** @type {[string, object][]} */ ([["lead-001", { status: "working" }], ["t9", { turn: 4 }]])) {
    const c = ctxWith({ responses: { hc: { send: swallowed(9), ls: ls(t) } } });
    const r = await sendWithRetry(c, { text: "go", plan: CLI_RETRY, address: async () => to });
    assert.deepEqual([r.sent, r.to, r.error, sends(c).length], [true, to, null, 1]);
  }
});

test("delivery AC3 when hc ls fails, the message is sent again", async () => {
  const c = ctxWith({ responses: { hc: { send: swallowed(1), ls: { code: 1, stdout: "", stderr: "down" } } } });
  const r = await sendWithRetry(c, { text: "go", plan: CLI_RETRY, address: async () => "lead-001" });
  assert.deepEqual([r.sent, sends(c).length], [true, 2]);
});

test("delivery AC3 work that begins only during the long wait is no proof: the message is sent again", async () => {
  let looks = 0;
  const c = ctxWith({ responses: { hc: { send: swallowed(1), ls: () => ls(++looks > 1 ? { status: "working" } : {}) } } });
  const r = await sendWithRetry(c, { text: "go", plan: REPORT_RETRY, address: async () => "lead-001" });
  assert.deepEqual([r.sent, sends(c).length, looks], [true, 2, 1]);
});

test("delivery AC3 a late start after the last try counts too", async () => {
  let looks = 0;
  const c = ctxWith({ responses: { hc: { send: swallowed(9), ls: () => ls(++looks > 1 ? { turn: 4 } : {}) } } });
  const r = await sendWithRetry(c, { text: "go", plan: { waitsS: [3], budgetS: 15 }, address: async () => "lead-001" });
  assert.deepEqual([r.sent, r.tries, sends(c).length], [true, 2, 2]);
});
