// Which UI specs import a file, directly or through others: a changed helper runs the specs that use it. It reads the text, like
// checkConfig in last-failed.js: a spec with an import it cannot follow is `unsure`, and the check runs it whatever has changed.
import { isBuiltin } from "node:module";
import { dirname, join, normalize } from "node:path";
import { filesOf, PACKAGES } from "./last-failed.js";
import { readPlainText } from "./files.js";

/** `import … from "x"`, `export … from "x"` and `import "x"` at the start of a statement: a test's own texts have a `from "x"` too. */
const STATEMENT = /(?:^|[;}])[ \t]*(?:import|export)\b(?:[^;'"`()]*?\bfrom)?\s*["']([^"'\n]+)["']/gm;
const CALL = /\b(?:require|import)\s*\(\s*(?:"([^"\n]+)"|'([^'\n]+)')\s*[,)]/g;
/** The start of an import statement. One that STATEMENT does not match (a quote in a comment between its names) must not get lost. */
const IMPORTS = /^[ \t]*import\b(?!\s*[(.])/gm;
const COMPUTED = /\b(?:require|import)\s*\(\s*(?!"[^"\n]+"\s*[,)]|'[^'\n]+'\s*[,)])/;

/** `@a/b/c` → `@a/b`, `a/b` → `a`. @param {string} name */
const packageOf = (name) => name.split("/").slice(0, name.startsWith("@") ? 2 : 1).join("/");

/**
 * @param {string} dir the worktree @param {string[]} specs paths in it @param {string[]} packages the names package.json has
 * @returns {Promise<{users: Map<string, Set<string>>, unsure: Set<string>}>} `users`: by file, the specs that import it
 */
export async function specImports(dir, specs, packages) {
  /** What each file imports; null: not all of it can be read. @type {Map<string, Promise<string[]|null>>} */
  const known = new Map();
  /** @param {string} file @returns {Promise<string[]|null>} */
  const read = async (file) => {
    const text = await readPlainText(join(dir, file)).catch(() => null);
    if (text === null) return null;
    if (file.endsWith(".json")) return [];
    const statements = [...text.matchAll(STATEMENT)];
    if (COMPUTED.test(text) || [...text.matchAll(IMPORTS)].length > statements.filter(([s]) => /\bimport\b/.test(s)).length) return null;
    /** @type {string[]} */
    const out = [];
    for (const m of [...statements, ...text.matchAll(CALL)]) {
      const name = m[1] ?? m[2];
      if (isBuiltin(name) || PACKAGES.includes(name) || packages.includes(packageOf(name))) continue;
      const path = normalize(join(dirname(file), name));
      if (!/^\.\.?(?:\/|$)/.test(name) || path.startsWith("..")) return null;
      const found = [];
      for (const f of filesOf(path)) if (await readPlainText(join(dir, f)).catch(() => null) !== null) found.push(f);
      if (!found.length) return null;
      out.push(...found);
    }
    return out;
  };
  /** @type {Map<string, Set<string>>} */
  const users = new Map(), unsure = new Set();
  for (const spec of specs) {
    const todo = [spec];
    for (const file of todo) {
      if (!known.has(file)) known.set(file, read(file));
      const imports = await known.get(file);
      if (!imports) unsure.add(spec);
      for (const f of imports ?? []) {
        if (todo.includes(f)) continue;
        todo.push(f);
        users.set(f, (users.get(f) ?? new Set()).add(spec));
      }
    }
  }
  return { users, unsure };
}
