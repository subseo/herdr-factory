// Which specs a file next to them belongs to (src/spec-imports.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { specImports } from "../src/spec-imports.js";
import { writeFiles } from "./helpers/git-repo.js";

/** @param {Record<string, string>} files @param {string[]} [specs] */
async function read(files, specs = ["e2e/a.spec.ts"]) {
  const dir = mkdtempSync(join(tmpdir(), "fx-imports-"));
  writeFiles(dir, files);
  const { users, unsure } = await specImports(dir, specs, ["axe-core", "@scope/kit"]);
  return { dir, users: Object.fromEntries([...users].map(([f, s]) => [f, [...s].sort()]).sort()), unsure: [...unsure] };
}

test("pick the files a spec imports, also through others", async () => {
  const { users, unsure } = await read({
    "e2e/a.spec.ts": 'import {\n  one,\n  two,\n} from "./support/one";\nimport type { T } from "../src/types";\nimport data from "./data.json" with { type: "json" };\nimport "./setup.js";\n',
    "e2e/b.spec.ts": "import { test } from '@playwright/test';\nconst x = require('./support/two');\nconst y = await import(\"./support\");\n",
    "e2e/support/one.ts": 'export { deep } from "./deep.js";\nexport * from "node:path";\n', "e2e/support/deep.ts": 'import axe from "axe-core/lib";\nimport { k } from "@scope/kit/x";\nimport "./one";\n',
    "e2e/support/two.ts": "", "e2e/support/index.ts": "", "e2e/setup.ts": "", "e2e/data.json": "{}", "src/types.ts": "" }, ["e2e/a.spec.ts", "e2e/b.spec.ts"]);
  const a = ["e2e/a.spec.ts"], b = ["e2e/b.spec.ts"];
  assert.deepEqual(users, { "e2e/data.json": a, "e2e/setup.ts": a, "e2e/support/deep.ts": a, "e2e/support/index.ts": b, "e2e/support/one.ts": a, "e2e/support/two.ts": b, "src/types.ts": a });
  assert.deepEqual(unsure, []);
});

test("pick comments beside and inside a statement do not hide it", async () => {
  const { users, unsure } = await read({ "e2e/a.spec.ts": '/* x */ import { a } from "./h";\nimport {\n  b, // isn\'t used\n  c,\n} from "./i";\nexport {\n  d, // it\'s used\n} from "./j";\nexport const e = 1; // from "./gone"\nexport type { F } from "./k";\n',
    "e2e/h.ts": "", "e2e/i.ts": "", "e2e/j.ts": "", "e2e/k.ts": "" });
  assert.deepEqual([Object.keys(users), unsure], [["e2e/h.ts", "e2e/i.ts", "e2e/j.ts", "e2e/k.ts"], []]);
});

test("pick a big generated file does not hold the check up", async () => {
  const started = process.cpuUsage().user;
  await read({ "e2e/a.spec.ts": 'import "./big";', "e2e/big.ts": "export const a = b\n".repeat(60_000) + "export type\n".repeat(20_000) });
  assert.ok(process.cpuUsage().user - started < 5_000_000);
});

test("pick text in a test is no import", async () => {
  const { unsure } = await read({ "e2e/a.spec.ts": 'test(\'opens it from "Library"\', async () => {\n  // moved here from "old"\n  await page.getByText("import from \\"Files\\"").click();\n});\n' });
  assert.deepEqual(unsure, []);
});

test("pick a spec whose imports cannot all be read is unsure", async () => {
  for (const text of ['import { x } from "@/lib/x";', "const x = await import(name);", "const x = await import(`./${name}`);", 'import { x } from "./gone";', 'import { x } from "../../outside";', "require(file);",
    'import {\n  a, b\n}\nfrom', `import {${"a, ".repeat(9000)}} from "./more";`])
    assert.deepEqual((await read({ "e2e/a.spec.ts": 'import "./h";', "e2e/h.ts": text })).unsure, ["e2e/a.spec.ts"], text);
  const { dir } = await read({ "e2e/a.spec.ts": "" });
  writeFiles(dir, { "e2e/b.spec.ts": 'import "./linked";' });
  symlinkSync("/etc/hostname", join(dir, "e2e/linked.ts"));
  assert.deepEqual([...(await specImports(dir, ["e2e/b.spec.ts", "e2e/gone.spec.ts"], [])).unsure], ["e2e/b.spec.ts", "e2e/gone.spec.ts"]);
});
