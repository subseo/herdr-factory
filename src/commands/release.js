// factory release: brings a checked commit of staging to the release branch, with a pull request the human merges (src/release.js).
import { readBoard, updateBoard } from "../board.js";
import { register } from "../cli.js";
import { loadConfig } from "../config.js";
import { FactoryError } from "../errors.js";
import { oneLine } from "../files.js";
import { assertManager } from "../manager.js";
import { isOpen, releaseLine } from "../release-state.js";
import { beginRelease, nextStep, runRelease, stopRelease } from "../release.js";
import { repoRoot } from "../repo.js";
import { isStaging } from "../staging.js";

const USAGE = "factory release [<version>]";

/** @param {import("../ctx.js").Ctx} ctx */
async function managedRepo(ctx) {
  const repo = await repoRoot(ctx);
  if (!isStaging(await loadConfig(repo))) throw new FactoryError("a release needs a staging branch: the human turns it on with factory staging on", 2);
  await assertManager(ctx, repo, "factory release");
  return repo;
}

register("release", {
  summary: "With a version, on the human's word: check the staging branch as it is now from nothing, push it as release/<version> and open the pull request the human merges; without: where the release stands, and its next step (after the merge: tag it)",
  usage: USAGE,
  async run(ctx, { positionals: [version, ...more] }) {
    if (more.length) throw new FactoryError(`usage: ${USAGE}`, 2);
    const repo = await managedRepo(ctx);
    if (version === undefined) {
      const { release, said } = await nextStep(ctx, repo);
      return { data: release, text: said.join("\n") };
    }
    const { release, warning } = await beginRelease(ctx, repo, version);
    return { data: { ...release, ...(warning ? { warnings: [warning] } : {}) }, text: [`release ${version} of ${release.sha.slice(0, 7)} for ${release.github} has begun: everything is checked from nothing now, in the background. Jobs go on merging; a message comes when it is red or its pull request is there`,
      ...warning ? [`warning: ${warning}`] : []].join("\n") };
  },
});

register("release run", {
  summary: "The program behind it: the check and the pull request of an open release (factory release starts it in the background)",
  usage: "factory release run",
  async run(ctx, { positionals }) {
    if (positionals.length) throw new FactoryError("usage: factory release run", 2);
    const release = await runRelease(ctx, await repoRoot(ctx));
    return { code: release?.why ? 1 : 0, data: { release }, text: release ? releaseLine(release) : "no release has anything to do here" };
  },
});

register("release stop", {
  summary: "End the open release and close its pull request with the reason; the same version can be released again",
  usage: 'factory release stop "<why>"',
  async run(ctx, { positionals }) {
    const why = oneLine(positionals.join(" ")).trim();
    if (!why) throw new FactoryError('usage: factory release stop "<why>"', 2);
    const repo = await managedRepo(ctx);
    let done = await stopRelease(ctx, repo, why);
    if (!done) throw new FactoryError("no release is open", 3);
    if (!done.stopped) {
      let note = "GitHub does not say whether it is merged: when it is, it stays without a tag";
      if (done.merged) try {
        const { release, said } = await nextStep(ctx, repo);
        return { data: { release, stopped: false, warnings: [] }, text: [`the human has merged it already, so it is finished instead`, ...said].join("\n") };
      } catch (e) { note = `it is merged on GitHub and could not be finished: ${oneLine(e instanceof Error ? e.message : String(e))}. The next version can go on when the release branch is merged into the staging branch`; }
      done = await stopRelease(ctx, repo, why, { force: true });
      // Finishing it may have ended it: another tree than the checked one.
      if (!done) throw new FactoryError(note, 3);
      done.warnings.unshift(note);
    }
    return { data: done, text: [releaseLine(done.release), ...done.warnings.map((w) => `warning: ${w}`)].join("\n") };
  },
});

register("release block", {
  summary: "Note what must be mended before the next release; stops an open one",
  usage: 'factory release block "<what>"',
  async run(ctx, { positionals }) {
    const what = oneLine(positionals.join(" ")).trim();
    if (!what) throw new FactoryError('usage: factory release block "<what>"', 2);
    const repo = await managedRepo(ctx);
    let n = 0;
    await updateBoard(repo, (b) => {
      n = Math.max(0, ...(b.releaseBlocks ?? []).map((x) => x.n)) + 1;
      b.releaseBlocks = [...b.releaseBlocks ?? [], { n, what, at: ctx.now().toISOString() }];
    });
    const done = await stopRelease(ctx, repo, what);
    return { data: { n, what, stopped: done?.stopped ? done.release.version : null }, text: [`${n}. ${what}: no release before factory release unblock ${n}`, ...done ? [releaseLine(done.release), ...done.warnings.map((w) => `warning: ${w}`)] : []].join("\n") };
  },
});

register("release unblock", {
  summary: "Take a point off the list of what blocks a release",
  usage: "factory release unblock <n>",
  async run(ctx, { positionals: [n, ...more] }) {
    if (!/^\d+$/.test(n ?? "") || more.length) throw new FactoryError("usage: factory release unblock <n>", 2);
    const repo = await managedRepo(ctx), has = (await readBoard(repo)).releaseBlocks ?? [];
    if (!has.some((b) => b.n === Number(n))) throw new FactoryError(has.length ? `no point ${n}: ${has.map((b) => `${b.n}. ${b.what}`).join("; ")}` : "nothing blocks a release", 3);
    const b = await updateBoard(repo, (b) => { b.releaseBlocks = (b.releaseBlocks ?? []).filter((x) => x.n !== Number(n)); });
    return { data: { blocks: b.releaseBlocks, open: isOpen(b.release) }, text: b.releaseBlocks?.length ? b.releaseBlocks.map((x) => `${x.n}. ${x.what}`).join("\n") : "nothing blocks a release any more" };
  },
});
