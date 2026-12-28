import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePlanTasks } from "../src/plan.js";

const PLAN = `# Plan

## Contract
- not a task line

## Tasks
- t1-contract    | core | after: -  | db/migrations/012_rate_limit.sql, src/types/rate-limit.ts
- t2-api         | core | after: t1 | src/api/rate-limit/*
- t3-settings-ui | ui   | after: t1, t2 | src/ui/settings/RateLimit*
`;

test("parses task lines", () => {
  assert.deepEqual(parsePlanTasks(PLAN), [
    { id: "t1-contract", component: "core", after: [], files: ["db/migrations/012_rate_limit.sql", "src/types/rate-limit.ts"] },
    { id: "t2-api", component: "core", after: ["t1"], files: ["src/api/rate-limit/*"] },
    { id: "t3-settings-ui", component: "ui", after: ["t1", "t2"], files: ["src/ui/settings/RateLimit*"] },
  ]);
});
test("no task lines → empty", () => assert.deepEqual(parsePlanTasks("# nothing"), []));

test("taskForRef finds t1 as t1-contract and an exact id as itself", async () => {
  const { taskForRef } = await import("../src/plan.js");
  const tasks = parsePlanTasks(PLAN);
  assert.equal(taskForRef(tasks, "t1")?.id, "t1-contract");
  assert.equal(taskForRef(tasks, "t2-api")?.id, "t2-api");
  assert.equal(taskForRef(tasks, "t9"), undefined);
});

test("a last column by: test-writer marks a test task; another name is refused", () => {
  const line = "- t4-accept | core | after: t1 | tests/a.test.ts, tests/b.test.ts | by: test-writer";
  assert.deepEqual(parsePlanTasks(line), [{ id: "t4-accept", component: "core", after: ["t1"], files: ["tests/a.test.ts", "tests/b.test.ts"], by: "test-writer" }]);
  assert.deepEqual(parsePlanTasks(`${line}  \r\n`)[0].by, "test-writer");
  assert.throws(() => parsePlanTasks("- t4-accept | core | after: t1 | tests/a.test.ts | by: tester"),
    { code: 3, message: 'plan.md: t4-accept: "by: tester" is not known, use by: test-writer' });
  // The fourth column of an older plan may hold anything; only "by:" is a mark.
  assert.deepEqual(parsePlanTasks("- t1-a | core | after: - | src/a.js | note")[0].files, ["src/a.js | note"]);
});
