// factory manager start: starts the manager on this herdr terminal, on Claude Code or Codex, from a
// preset. Claude: `claude "/factory"`, with the preset's manager model and effort. Codex: trusts the main checkout, writes the manager's codex
// files there (its subagents' roles with the preset's models, the rules that let its factory, hc and
// herdr-app commands run without a question), then hands the terminal to codex with `$factory`.
// The skill's first step claims managerAddress, as when the human starts the session by hand.
import { realpath } from "node:fs/promises";
import { readBoard } from "../board.js";
import { register } from "../cli.js";
import { trustCodexProject } from "../codex-trust.js";
import { FactoryError } from "../errors.js";
import { managerCodexCommand } from "../harness.js";
import { newJobPreset, loadPreset, readPresetsSafe } from "../presets.js";
import { repoRoot, worktreeBase } from "../repo.js";
import { readUserSettings } from "../user-settings.js";

const USAGE = "factory manager start [--preset <name>]";

/** @param {string} p */
const real = (p) => realpath(p).catch(() => p);

register("manager start", {
  summary: "Start the manager on this herdr terminal: claude or codex, from a preset (codex: its files, trust and rules first)",
  usage: USAGE,
  options: { preset: { type: "string" } },
  async run(ctx, { positionals, values }) {
    if (positionals.length) throw new FactoryError(`usage: ${USAGE}`, 2);
    if (!ctx.env.HC_TERMINAL_ID) throw new FactoryError("factory manager start runs in a herdr terminal: HC_TERMINAL_ID is not set", 2);
    const repo = await repoRoot(ctx);
    const top = await ctx.run("git", ["rev-parse", "--show-toplevel"], { cwd: ctx.cwd });
    if (top.code !== 0 || (await real(top.stdout.trim())) !== (await real(repo)))
      throw new FactoryError(`factory manager start runs in the main checkout: cd ${repo}, then run it again`, 2);
    const name = typeof values.preset === "string" ? values.preset : newJobPreset(await readBoard(repo), await readUserSettings(ctx)).name;
    const preset = await loadPreset(ctx, name);
    if (!preset) {
      const known = (await readPresetsSafe(ctx)).presets.map((p) => `"${p.name}"`).join(", ");
      throw new FactoryError(`no preset "${name}": pick one of ${known} with --preset`, 2);
    }
    if (preset.harness === "pi") throw new FactoryError(`preset "${preset.name}" uses pi: the manager runs on claude or codex: pick one with --preset`, 2);
    const harness = preset.harness;
    // Before any write: a missing program would otherwise leave trust and files for nothing.
    const version = await ctx.run(harness, ["--version"], { cwd: repo });
    if (version.code !== 0)
      throw new FactoryError(`${harness} is not installed or does not start: install ${harness === "codex" ? "the Codex CLI" : "Claude Code"}, `
        + "then run factory manager start again", 1);
    // The claim reads it: `factory manager claim` without --harness (also --takeover) stores this harness.
    const env = { FACTORY_MANAGER_HARNESS: harness };
    const model = preset.own?.models.manager;
    const effort = preset.own?.effort.manager;
    let args = [...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : []), "/factory"];
    if (harness === "codex") {
      // The files first: a refused file must leave ~/.codex/config.toml untouched.
      args = (await managerCodexCommand(ctx, preset, repo, await worktreeBase(ctx, repo))).slice(1);
      await trustCodexProject(ctx, repo);
    }
    const code = await ctx.interactive(harness, args, { cwd: repo, env });
    return { code, data: { preset: preset.name, harness, code }, text: `${harness} ended (exit ${code})` };
  },
});
