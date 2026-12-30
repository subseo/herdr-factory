// hc and herdr-app calls the factory makes.
import { randomBytes } from "node:crypto";
import { FactoryError } from "./errors.js";

/** @typedef {import("./ctx.js").Ctx} Ctx */
/** @typedef {{address: string, name?: string, agent?: string, cwd?: string, parent?: string, state: string, status?: string, turn?: number}} HcTerminal */

/** A new herdr space or tab id; a label with an unknown id makes a new space or tab. */
/** @param {"sp"|"tb"} prefix */
export const newId = (prefix) => `${prefix}${randomBytes(16).toString("hex")}`;

/**
 * Starts a terminal in the background, in the given space and tab (without them herdr places it).
 * @param {Ctx} ctx
 * @param {{name: string, cwd: string, space?: string, tab?: string, outliveParent?: boolean, keep?: boolean, noParent?: boolean, rm?: boolean, argv: string[]}} opts
 * `keep`: herdr restores the terminal after a reboot with its resume command. `noParent`: no agent's
 * `hc wait --children` counts it. `rm`: gone from the list once it ends.
 * @returns {Promise<{address: string}>}
 */
export async function hcRun(ctx, { name, cwd, space, tab, outliveParent = false, keep = false, noParent = false, rm = false, argv }) {
  const args = ["run", "--json", "--bg", ...(outliveParent ? ["--outlive-parent"] : []), ...(keep ? ["--keep"] : []),
    ...(noParent ? ["--no-parent"] : []), ...(rm ? ["--rm"] : []), "--name", name, "--cwd", cwd,
    ...(space && tab ? ["--label", `herdr.space=${space}`, "--label", `herdr.tab=${tab}`] : []), "--", ...argv];
  const r = await ctx.run("hc", args);
  if (r.code !== 0) throw new FactoryError(`hc run ${name} failed: ${r.stderr.trim() || r.stdout.trim()}`);
  try { return { address: JSON.parse(r.stdout).address }; }
  catch { throw new FactoryError(`hc run ${name}: unexpected output: ${r.stdout.trim()}`); }
}

/**
 * @typedef {{terminal: string, pane: string}} HerdrTerminal
 * @typedef {{id: string, name?: string, terminals?: HerdrTerminal[]}} HerdrTab
 * @typedef {{id: string, name?: string, folder?: string, machine?: string|null, tabs?: HerdrTab[]}} HerdrSpace
 */

/** The window's spaces (`herdr-app ls`); null when the window does not answer. @param {Ctx} ctx @returns {Promise<HerdrSpace[]|null>} */
export async function herdrSpaces(ctx) {
  const r = await ctx.run("herdr-app", ["ls"]);
  if (r.code !== 0) return null;
  try { const spaces = JSON.parse(r.stdout).spaces; return Array.isArray(spaces) ? spaces : null; }
  catch { return null; }
}

const list = (/** @type {unknown} */ v) => Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : [];

/**
 * Where a terminal sits in the window, and the panes of all terminals (mod panes are not listed).
 * Reads `herdr-app ls` as untrusted shape: an entry without string ids is skipped.
 * @param {HerdrSpace[]} spaces @param {string} address
 * @returns {{space: HerdrSpace, tab: {id: string}, pane: string, terminalPanes: Set<string>}|null}
 */
export function whereIs(spaces, address) {
  /** @type {{space: HerdrSpace, tab: {id: string}, pane: string}|null} */ let here = null;
  const terminalPanes = new Set();
  for (const space of list(spaces))
    for (const tab of list(space.tabs))
      for (const t of list(tab.terminals)) {
        if (typeof t.pane === "string") terminalPanes.add(t.pane);
        if (!here && t.terminal === address && typeof t.pane === "string" && t.pane && typeof tab.id === "string" && tab.id)
          here = { space, tab: { id: tab.id }, pane: t.pane };
      }
  return here && { ...here, terminalPanes };
}

/** Live terminals. @param {Ctx} ctx @returns {Promise<HcTerminal[]>} */
export async function hcList(ctx) {
  const r = await ctx.run("hc", ["ls", "--json"]);
  if (r.code !== 0) throw new FactoryError(`hc ls failed: ${r.stderr.trim()}`);
  try { return (JSON.parse(r.stdout).terminals ?? []).filter((/** @type {HcTerminal} */ t) => t.state === "live"); }
  catch { throw new FactoryError(`hc ls: unexpected output: ${r.stdout.slice(0, 200)}`); }
}

/**
 * Is `t` the terminal `name` of this job? hc names are machine-wide: an old-form name (lead-051) can
 * belong to another project, and a coded one too when codes.json was deleted or edited, or the
 * board's lead forged. So the folder the terminal was started in must be one of `dirs` (REPO, the
 * job and task worktrees) or below one. Without a cwd (an older hc) the name alone decides, as before.
 * @param {HcTerminal} t @param {string} name @param {string[]} dirs
 */
export function ownTerminal(t, name, dirs) {
  if (t.name !== name) return false;
  if (typeof t.cwd !== "string" || !t.cwd) return true;
  const cwd = t.cwd;
  return dirs.some((d) => cwd === d || cwd.startsWith(d.endsWith("/") ? d : `${d}/`));
}

/** What hc names as the agent of a terminal in which none runs. */
const SHELLS = new Set(["bash", "sh", "zsh", "fish", "dash", "ksh"]);

/** A live terminal in which no agent runs: after a restart one can come back as its shell only. @param {HcTerminal} t */
export const isShell = (t) => SHELLS.has(t.agent ?? "");

/** In the middle of a turn. @param {HcTerminal} t */
export const isBusy = (t) => t.status === "working" || t.status === "blocked";

/**
 * Ends this job's terminal `name` when it is only a shell, so that an agent can start under its name. Exit 1 when it stays.
 * @param {Ctx} ctx @param {string} name @param {string[]} dirs as for ownTerminal @param {boolean} [agentToo] also one in which an agent runs that is idle (exit 3 when it is not)
 */
export async function endTerminal(ctx, name, dirs, agentToo = false) {
  const find = async () => (await hcList(ctx)).find((t) => ownTerminal(t, name, dirs) && (agentToo || isShell(t)));
  const old = await find();
  if (!old) return;
  if (!isShell(old) && isBusy(old)) throw new FactoryError(`${name} just began to work: run the command again when it is idle`, 3);
  const stays = (/** @type {string} */ why) => new FactoryError(`${name}${isShell(old) ? " is only a shell and" : ""} ${why}: end its terminal, then run the command again`);
  // An older hc names no folder: then the name alone says it is ours, too little to end it.
  if (!old.cwd) throw stays("runs in a folder that hc does not name");
  const r = await ctx.run("hc", ["kill", old.address]);
  if (r.code !== 0) throw stays(`stays, hc kill failed (${r.stderr.trim()})`);
  for (let i = 0; await find(); i++) {
    if (i === 10) throw stays("does not end");
    await ctx.sleep(500);
  }
}

/**
 * A herdr-app action. Returns an error text instead of throwing: renames are cosmetic.
 * `tries`: the window creates a space or tab a moment after `hc run` asks for it, so a rename
 * right after a start is retried.
 * @param {Ctx} ctx @param {string} action @param {object} payload
 * @param {{tries?: number, delayMs?: number}} [opts] @returns {Promise<string|null>}
 */
export async function herdrDo(ctx, action, payload, { tries = 1, delayMs = 300 } = {}) {
  let error = null;
  for (let i = 0; i < tries; i++) {
    if (i) await ctx.sleep(delayMs);
    const r = await ctx.run("herdr-app", ["do", action, JSON.stringify(payload)]);
    if (r.code === 0) return null;
    error = `herdr-app do ${action}: ${r.stderr.trim() || r.stdout.trim()}`;
  }
  return error;
}

/** Close a space. Ending its last terminal already closes it in herdr, so `no space "` (JSON-escaped in stdout) counts as closed. Returns a warning text or null. @param {Ctx} ctx @param {string} id @returns {Promise<string|null>} */
export async function closeSpace(ctx, id) {
  const r = await ctx.run("herdr-app", ["do", "space.close", JSON.stringify({ id, confirmed: true })]);
  if (r.code === 0 || /no space \\?"/.test(`${r.stdout}${r.stderr}`)) return null;
  return `herdr-app do space.close: ${r.stderr.trim() || r.stdout.trim()}`;
}

/**
 * Send a message to a terminal. Returns an error text instead of throwing: the board change stays.
 * hc answers `started: false` when the receiver did not go to work within a few seconds: a dialog took
 * the text (Codex's rate-limit dialog, project-a 064). That is an error too, with the receiver's
 * `turn` at that moment (see startedSince). null, or no JSON (an older hc): nobody can tell, so it counts as sent.
 * @param {Ctx} ctx @param {string} to @param {string} text @returns {Promise<{error: string|null, turn: number|null}>}
 */
export async function hcSend(ctx, to, text) {
  const r = await ctx.run("hc", ["send", to, text]);
  if (r.code !== 0) return { error: `hc send ${to}: ${r.stderr.trim() || r.stdout.trim()}`, turn: null };
  let answer = null;
  try { answer = JSON.parse(r.stdout); } catch { /* an older hc */ }
  if (answer?.started !== false) return { error: null, turn: null };
  return { error: `hc send ${to}: delivered, but ${to} did not start working (a dialog may have taken the message)`,
    turn: Number.isInteger(answer.turn) ? answer.turn : null };
}

/** Did `to` (address or name) start after all, since its turn was `turn`? false when hc ls fails. @param {Ctx} ctx @param {string} to @param {number} turn */
export async function startedSince(ctx, to, turn) {
  const t = (await hcList(ctx).catch(() => [])).find((x) => x.address === to || x.name === to);
  return !!t && (t.status === "working" || Number(t.turn) > turn);
}

/** Rename a space, tab or pane that `hc run` just asked for (retried for about 3 s). */
/** @param {Ctx} ctx @param {"space.rename"|"tab.rename"|"pane.rename"} action @param {{id: string, name: string}|{pane: string, name: string}} payload */
export const herdrRename = (ctx, action, payload) => herdrDo(ctx, action, payload, { tries: 10 });
