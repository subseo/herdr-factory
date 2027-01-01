// How much can go wrong with a job's change: from the files of its diff alone, each time anew, with REPO's rules. Nobody judges it and no agent can lower it. With
// the mode (src/mode.js) it says how much is checked before a merge into staging (src/level.js).
import { posix } from "node:path";
import { componentsFor, inComponent, lanesFor } from "./affected.js";
import { oneLine, someOf } from "./files.js";
import { matchesAny } from "./glob.js";

/** @typedef {import("./config.js").ProjectConfig} ProjectConfig */
/** @typedef {"small"|"medium"|"high"|"unknown"} Risk */
/** `why`: what made it that, for a text. @typedef {{risk: Risk, why: string}} Judged */

/** What decides which code of others is in the app. */
const LOCKS = new Set(["pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb", "Cargo.lock", "uv.lock", "poetry.lock", "go.sum", "gradle.lockfile", "verification-metadata.xml"]);
/** More files than this are no small change, whatever size the lead gave the job. */
const SMALL_FILES = 10;

/** What the checks themselves go by. @param {string} file */
export const changesChecks = (file) => file === "factory/project.json" || posix.basename(file) === ".gitattributes";

/** The security reviewer's paths: what counts while nobody has written `critical`. @param {ProjectConfig} config @returns {string[]} */
function securityPaths({ reviewers: { security } }) {
  if (!security) return [];
  return security.paths?.length ? security.paths : security.always ? ["**"] : [];
}

/** @param {ProjectConfig} config REPO's @param {string[]} files of the job's diff @param {string} size the job's: the lead's word, so it is held against the diff @returns {Judged} */
export function riskOf(config, files, size) {
  const named = (/** @type {string} */ what, /** @type {string[]} */ list) => list.length ? [`${what}: ${someOf(list.map(oneLine), 3)}`] : [];
  const code = files.filter((f) => inComponent(config, f) || !matchesAny(f, config.ignore));
  const nobodys = code.filter((f) => !inComponent(config, f)), checks = files.filter(changesChecks);
  if (!files.length) return { risk: "unknown", why: "no file changed" };
  const unknown = [...named("the checks", checks), ...named("in no component", nobodys.filter((f) => !checks.includes(f)))];
  if (unknown.length) return { risk: "unknown", why: unknown.join("; ") };

  // Somebody named these places: `ignore` does not take one away.
  const critical = config.critical ? files.filter((f) => matchesAny(f, config.critical ?? [])) : code.filter((f) => matchesAny(f, securityPaths(config)));
  const high = [...named(config.critical ? "critical" : "security", critical),
    ...lanesFor(config, files).includes("migrations") ? named("migration", files.filter((f) => matchesAny(f, config.lanes.migrations?.paths ?? []))) : [],
    ...named("dependencies", files.filter((f) => LOCKS.has(posix.basename(f)) || config.seed.some(({ lock }) => lock === f)))];
  if (high.length) return { risk: "high", why: high.join("; ") };

  const components = componentsFor(config, files), where = components.length ? components.map(oneLine).join(", ") : "no component";
  if (size !== "S") return { risk: "medium", why: where };
  const more = [...code.length > SMALL_FILES ? [`${code.length} files`] : [], ...components.length > 1 ? [`${components.length} components`] : [], ...named("hotspot", files.filter((f) => matchesAny(f, config.hotspots)))];
  return more.length ? { risk: "medium", why: `${where}; size S, but ${more.join(", ")}` } : { risk: "small", why: where };
}
