// factory staging: how the staging branch stands, a check of it on the human's word, and the program that checks it (src/staging-check.js).
import { readBoard } from "../board.js";
import { register } from "../cli.js";
import { loadConfig } from "../config.js";
import { FactoryError } from "../errors.js";
import { assertManager } from "../manager.js";
import { mainSha, repoRoot } from "../repo.js";
import { isStaging, sameCode, stagingLines, stagingOf, stagingState, wantCheck } from "../staging.js";
import { isChecking, runStaging, startStagingCheck } from "../staging-check.js";

const USAGE = "factory staging [check]";

/** @param {import("../ctx.js").Ctx} ctx */
async function stagingRepo(ctx) {
  const repo = await repoRoot(ctx), config = await loadConfig(repo);
  if (!isStaging(config)) throw new FactoryError("this project has no staging branch: the human turns it on with factory staging on", 2);
  return { repo, config };
}

register("staging", {
  summary: "How the staging branch stands: the last green check, the merges since then, what is red, what is due",
  usage: USAGE,
  async run(ctx, { positionals }) {
    if (positionals.length) throw new FactoryError(`usage: ${USAGE}`, 2);
    const { repo, config } = await stagingRepo(ctx), board = await readBoard(repo), checking = isChecking(stagingOf(board));
    return { data: stagingState(board, config, checking), text: stagingLines(board, config, checking).join("\n") };
  },
});

register("staging check", {
  summary: "Check the staging branch as a whole, in the background, on the human's word; also again when it is red and that may be chance",
  usage: "factory staging check",
  async run(ctx, { positionals }) {
    if (positionals.length) throw new FactoryError("usage: factory staging check", 2);
    const { repo, config } = await stagingRepo(ctx);
    await assertManager(ctx, repo, "factory staging check");
    const sha = await mainSha(ctx, repo, config.mainBranch), { green, red, running, ...staging } = stagingOf(await readBoard(repo)), at = `${config.mainBranch} at ${sha.slice(0, 7)}`;
    if (!red && green && await sameCode(ctx, repo, green.sha, sha)) return { data: { started: false, sha, green: true }, text: `${at} is green already (${green.check})` };
    const isNow = running?.sha && isChecking({ ...staging, green, red, running }) && await sameCode(ctx, repo, running.sha, sha);
    if (isNow) return { data: { started: false, sha, running: true }, text: `${at} is being checked already` };
    await wantCheck(ctx, repo, "the human asked for it", { force: true });
    const warning = await startStagingCheck(ctx, repo, { again: true });
    if (warning) throw new FactoryError(warning, 1);
    return { data: { started: true, sha }, text: `${at} is checked now, in the background: a message comes when it is red or something waited for it` };
  },
});

register("staging run", {
  summary: "The program behind it: checks the staging branch until nothing is due (factory merge and factory watch start it in the background)",
  usage: "factory staging run",
  async run(ctx, { positionals }) {
    if (positionals.length) throw new FactoryError("usage: factory staging run", 2);
    const { repo, config } = await stagingRepo(ctx), did = await runStaging(ctx, repo);
    if ("already" in did) return { data: did, text: `a check of ${config.mainBranch} runs already` };
    const lines = did.ran.map((r) => `${r.sha.slice(0, 7)}: ${r.check} ${r.ok ? "green" : `red (${r.red.join(", ")})`}`);
    return { code: did.failed ? 1 : 0, data: did, text: [...lines, ...did.failed ? [`could not run: ${did.failed}`] : []].join("\n") || "nothing was due" };
  },
});
