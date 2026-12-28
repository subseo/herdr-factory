// factory followups: every "## Follow-ups" item of the plan check and the review rounds, once
// (by `sameFollowUp`: a near-verbatim repeat of an earlier item is dropped), into
// JOB/follow-ups.md. Lines already there (polish items the lead moved) stay first. A review job's
// `backlog` findings come last, rebuilt from findings.md on every run (a dropped one goes away).
// An item the lead lists in JOB/built.md (the job built it in a later round) stays out.
// The tags ([bug], [security], [later]) decide where factory merge puts an item (src/later.js): what would not go where its reviewer
// meant is named here, while the lead can still do something about it.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { register } from "../cli.js";
import { findJob, readBoard } from "../board.js";
import { FactoryError } from "../errors.js";
import { oneLine, readJson, readPlainText, readText, writeTextAtomic } from "../files.js";
import { backlogItem, isBacklogItem, readFindings } from "../findings.js";
import { jobPaths, repoRoot, worktreeBase } from "../repo.js";
import { LATER, forTriage, isFlaky, itemFiles, parseLater, trackedFiles } from "../later.js";
import { hasOrigin, isUnprovenBug, sameFollowUp, section, tagOf } from "../review-files.js";

/** Of two lines that say the same the heavier one stays: one reviewer proved what another only noticed, or the lead gave it a tag. @param {string} item */
const weight = (item) => !tagOf(item) ? 0 : tagOf(item) === "security" ? 4 : forTriage(item) ? 3 : tagOf(item) === "bug" ? 2 : 1;

register("followups", {
  summary: "Collect every Follow-ups item of a job's plan check and reviews into follow-ups.md",
  usage: "factory followups <job>",
  async run(ctx, { positionals: [id] }) {
    if (!id) throw new FactoryError("usage: factory followups <job>", 2);
    const repo = await repoRoot(ctx);
    const job = findJob(await readBoard(repo), id);
    const { dir, worktree } = jobPaths(repo, await worktreeBase(ctx, repo), id);
    const file = join(dir, "follow-ups.md");
    // readPlainText: an agent writes it; a link or FIFO counts as empty.
    const built = ((await readPlainText(join(dir, "built.md"))) ?? "").split(/\r?\n/).map((l) => /^\s*-\s+(.*)$/.exec(l)?.[1]?.trim())
      .filter((x) => !!x).map(String);
    /** @type {Set<number>} */
    const hit = new Set();
    const isBuilt = (/** @type {string} */ item) => {
      const i = built.findIndex((b) => sameFollowUp(b, item));
      if (i >= 0) hit.add(i);
      return i >= 0;
    };
    const items = ((await readText(file)) ?? "").split(/\r?\n/).map((l) => /^\s*-\s+(.*)$/.exec(l)?.[1]?.trim())
      // Finding lines are written again from findings.md below. Only followups writes the
      // "(finding F<n>, … audit)" ending, so a line with it is one of them, never a moved item.
      .filter((x) => x && x !== "None." && !isBacklogItem(x)).map(String)
      // A line an earlier run collected (it has its origin) goes when the lead lists it as built.
      .filter((x) => !(hasOrigin(x) && isBuilt(x)));
    const add = (/** @type {string} */ item, /** @type {string} */ origin) => {
      if (isBuilt(item)) return;
      const line = item.endsWith(`(${origin})`) ? item : `${item} (${origin})`;
      const at = items.findIndex((seen) => sameFollowUp(seen, item));
      if (at < 0) items.push(line);
      else if (weight(item) > weight(items[at])) items[at] = line;
    };
    for (const item of section((await readText(join(dir, "review-plan.md"))) ?? "", "Follow-ups")) add(item, "review-plan");
    const rounds = (await readdir(dir).catch(() => [])).filter((d) => /^round-\d+$/.test(d))
      .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)));
    for (const r of rounds)
      for (const f of (await readdir(join(dir, r))).filter((f) => /^review-[\w-]+\.md$/.test(f)).sort())
        for (const item of section((await readText(join(dir, r, f))) ?? "", "Follow-ups"))
          add(item, `${f.slice(0, -3)}, round ${r.slice(6)}`);
    // Flaky test steps of every check (job and task), once per command and component.
    for (const f of (await readdir(dir).catch(() => [])).filter((f) => /^check-[\w-]*\d+\.json$/.test(f)).sort())
      for (const st of (await readJson(join(dir, f), {})).steps ?? [])
        if (st.flaky) add(`[later] Flaky: \`${st.command}\` [${st.component ?? "repo"} ${st.kind}] failed once and passed on rerun`, f.slice(0, -5));
    if (job.review?.length)
      for (const f of (await readFindings(dir)) ?? []) if (f.decision === "backlog") items.push(backlogItem(f));
    await writeTextAtomic(file, items.length ? items.map((i) => `- ${i}\n`).join("") : "None.\n");
    // Without the worktree (gone after a clean-up) nobody can say which file an item means.
    const tracked = await trackedFiles(ctx, worktree).catch(() => null);
    const mine = items.filter((i) => !isBacklogItem(i) && !isFlaky(i));
    const unproven = mine.filter(isUnprovenBug), untagged = mine.filter((i) => !tagOf(i));
    const noFile = tracked ? mine.filter((i) => !forTriage(i) && !itemFiles(i, tracked).length) : [];
    const waiting = parseLater((await readPlainText(join(repo, LATER))) ?? "");
    const unknownBuilt = built.filter((b, i) => b !== "None." && !hit.has(i) && !waiting.some((w) => sameFollowUp(w.text, b)));
    return { data: { count: items.length, built: hit.size, file, unproven, noFile, untagged, unknownBuilt },
      text: [`${items.length} follow-ups in ${file}${hit.size ? ` (${hit.size} built by the job, from built.md)` : ""}`,
        ...unproven.map((i) => `no proof: ${i} → show it and add (proof: …) to its line in follow-ups.md, else it waits in ${LATER}`),
        ...noFile.map((i) => `no file: ${i} → it goes to the triage`),
        ...untagged.map((i) => `no tag: ${i} → begin its line with [bug], [security] or [later]`),
        ...unknownBuilt.map((b) => `built.md: ${b} → no follow-up of this job and not in ${LATER}: copy the line word for word`)].map(oneLine).join("\n") };
  },
});
