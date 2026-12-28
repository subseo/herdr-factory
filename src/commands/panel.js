// factory panel: opens the herdr panel beside the manager's terminal. herdr-app ls and status do
// not list mod panes, so the board remembers the pane this command opened; a pane herdr still
// knows (a rename of it succeeds) in the manager's tab is not opened again.
import { register } from "../cli.js";
import { readBoard, updateBoard } from "../board.js";
import { FactoryError } from "../errors.js";
import { herdrDo, herdrSpaces, whereIs } from "../herdr.js";
import { assertManager } from "../manager.js";
import { repoRoot } from "../repo.js";

const USAGE = "factory panel";

register("panel", {
  summary: "Open the factory panel beside the manager's terminal, unless the one it opened is still there",
  usage: USAGE,
  async run(ctx, { positionals }) {
    if (positionals.length) throw new FactoryError(`usage: ${USAGE}`, 2);
    const address = ctx.env.HC_TERMINAL_ID;
    if (!address) throw new FactoryError("factory panel runs in the manager's herdr terminal: HC_TERMINAL_ID is not set", 2);
    const repo = await repoRoot(ctx);
    await assertManager(ctx, repo, "factory panel");
    const here = whereIs((await herdrSpaces(ctx)) ?? [], address);
    if (!here) throw new FactoryError(`herdr-app ls shows no pane for ${address}: open the herdr window and run factory panel in the manager's terminal`);
    const old = (await readBoard(repo)).panel;
    // The check renames the pane: never one of a terminal (herdr could have given its id again).
    if (old && typeof old === "object" && typeof old.pane === "string" && old.tab === here.tab.id && !here.terminalPanes.has(old.pane)
      && (await herdrDo(ctx, "pane.rename", { pane: old.pane, name: "factory" })) === null)
      return { data: { pane: old.pane, tab: old.tab, opened: false }, text: `panel: already open (${old.pane})` };
    const r = await ctx.run("herdr-app", ["do", "pane.split",
      JSON.stringify({ pane: here.pane, direction: "right", mod: "factory", props: { folder: repo } })]);
    /** @type {{pane?: unknown, error?: unknown}} */ let out = {};
    try { out = JSON.parse(r.stdout) ?? {}; } catch { out = {}; }
    const pane = r.code === 0 && typeof out.pane === "string" && out.pane ? out.pane : null;
    if (!pane) {
      const why = typeof out.error === "string" ? out.error : (r.stderr || r.stdout).trim() || `exit ${r.code}`;
      throw new FactoryError(`herdr-app do pane.split: ${why} – if the panel is not installed, run factory mod install`);
    }
    const panel = { pane, tab: here.tab.id };
    await updateBoard(repo, (b) => { b.panel = panel; });
    return { data: { ...panel, opened: true }, text: `panel: opened (${pane})` };
  },
});
