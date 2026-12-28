import { readFileSync } from "node:fs";

/** The project.json example from docs/design.md (sourdough). */
export const EXAMPLE = JSON.parse(readFileSync(new URL("../fixtures/config/example.json", import.meta.url), "utf8"));

/** `hc ls --json` with lead-mr001 (working), dev-mr001-t1-x (idle) and tests-mr001, as hc prints it: the names job 001 of
 *  the helpers' repo "my repo" gets (code mr). */
export const HC_LS = readFileSync(new URL("../fixtures/hc/ls.json", import.meta.url), "utf8");
/** HC_LS with its cwds (`/w/…`) under the worktree base `wt`: a job's terminals count only in its folders. @param {string} wt */
export const hcLsIn = (wt) => HC_LS.replaceAll('"/w/', JSON.stringify(`${wt}/`).slice(0, -1));

/** What `hc run --json --bg` prints, for a terminal of the given name. */
/** @param {string} name @param {string} [address] */
export const hcRunOutput = (name, address = "t50") => JSON.stringify({
  ...JSON.parse(readFileSync(new URL("../fixtures/hc/run.json", import.meta.url), "utf8")), name, address });

/**
 * The program an `hc run` starts: the words behind `--`, without the variables in front of it (`env TMPDIR=… claude …`); test/agent-temp.test.js
 * looks at those. @param {string[]} args the argv of hc
 */
export function programOf(args) {
  const words = args.slice(args.indexOf("--") + 1);
  return words[0] === "env" ? words.slice(words.findIndex((w, i) => i > 0 && !/^[A-Z_]+=/.test(w))) : words;
}
