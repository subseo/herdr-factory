// factory runner: runs in the background what the checks of tasks left out (src/runner.js). factory task merge starts it.
import { register } from "../cli.js";
import { loadConfig } from "../config.js";
import { FactoryError } from "../errors.js";
import { repoRoot } from "../repo.js";
import { runRunner } from "../runner.js";
import { vmReady } from "../vm.js";

const USAGE = "factory runner";

register("runner", {
  summary: "Run in microVMs what the checks of tasks left out, for the job branches as they are now; ends when nothing is left (factory task merge starts it in the background)",
  usage: USAGE,
  async run(ctx, { positionals }) {
    if (positionals.length) throw new FactoryError(`usage: ${USAGE}`, 2);
    const repo = await repoRoot(ctx);
    if (!(await loadConfig(repo)).vm) throw new FactoryError("factory/project.json has no vm: the runner is for checks in microVMs", 2);
    await vmReady(ctx);
    const did = await runRunner(ctx, repo);
    if ("already" in did) return { data: did, text: "the runner of this project runs already" };
    return { data: did, text: did.ran.length ? did.ran.map((r) => `${r.job}: ${r.name} ${r.ok ? "green" : `red (${r.red.join(", ")})`}`).join("\n") : "nothing was left to run" };
  },
});
