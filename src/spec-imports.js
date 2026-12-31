// Which UI specs import a file, directly or through others: a changed helper runs the specs that use it. It reads the text, like
// checkConfig in last-failed.js: a spec with an import it cannot follow is `unsure`, and the check runs it whatever has changed.
import { isBuiltin } from "node:module";
import { dirname, join, normalize } from "node:path";
import { filesOf, PACKAGES } from "./last-failed.js";
import { readPlainText } from "./files.js";

/** Where an import or export statement begins: at the start of a line, behind another statement or a comment. */
const START = /(?:^|[;}]|\*\/)[ \t]*(import|export)\b(?!\s*[(.])/gm;
/** No statement is longer. */
const LONGEST = 20_000;
/** What follows there, without comments. A test's own texts have a `from "x"` too, so only these forms count. */
const IMPORT = /^\s*(?:[^;'"`()]*?\bfrom)?\s*["']([^"'\n]+)["']/, EXPORT = /^\s*(?:type\s*)?(?:\*[^;'"`(){}]*?|\{[^}]*\}\s*)\bfrom\s*["']([^"'\n]+)["']/;
const CALL = /\b(?:require|import)\s*\(\s*(?:"([^"\n]+)"|'([^'\n]+)')\s*[,)]/g;
const COMPUTED = /\b(?:require|import)\s*\(\s*(?!"[^"\n]+"\s*[,)]|'[^'\n]+'\s*[,)])/;

/** `@a/b/c` → `@a/b`, `a/b` → `a`. @param {string} name */
const packageOf = (name) => name.split("/").slice(0, name.startsWith("@") ? 2 : 1).join("/");

/** The names in the import and export statements of a file; null when one of them cannot be read. Each part of the text is looked at once. @param {string} text @returns {string[]|null} */
function statements(text) {
  const starts = [...text.matchAll(START)], out = [];
  for (const [i, m] of starts.entries()) {
    const part = text.slice(m.index + m[0].length, Math.min(starts[i + 1]?.index ?? Infinity, m.index + LONGEST)).replace(/\/\/.*|\/\*[^]*?\*\//g, " ");
    const name = (m[1] === "import" ? IMPORT : EXPORT).exec(part)?.[1];
    if (name !== undefined) out.push(name);
    else if (m[1] === "import") return null;
  }
  return out;
}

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
    const names = statements(text);
    if (COMPUTED.test(text) || names === null) return null;
    /** @type {string[]} */
    const out = [];
    for (const name of [...names, ...[...text.matchAll(CALL)].map((m) => m[1] ?? m[2])]) {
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
