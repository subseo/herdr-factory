// Path globs relative to the repo: ** crosses folders, * and ? stay inside one.

/** Compiled globs: a check matches every file of the repo against the same few globs. No flags, so a shared RegExp has no state. */
/** @type {Map<string, RegExp>} */
const compiled = new Map();

/** @param {string} glob */
export function globToRegExp(glob) {
  let cached = compiled.get(glob);
  if (!cached) compiled.set(glob, cached = compile(glob));
  return cached;
}

/** @param {string} glob */
function compile(glob) {
  // A row of asterisks (the end of a comment banner in a guide) would try every split of a path: it means no more than two.
  glob = glob.replace(/\*{3,}/g, "**").replace(/(?:\*\*\/){2,}/g, "**/");
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") { i++; re += "(?:.*/)?"; } else re += ".*";
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** @param {string} path @param {string[]} globs */
export const matchesAny = (path, globs) => globs.some((g) => globToRegExp(g).test(path));

/** Do two paths or globs of plan task lines name the same file? Either matches the other. @param {string} a @param {string} b a path or glob each */
export const same = (a, b) => a === b || matchesAny(a, [b]) || matchesAny(b, [a]);
