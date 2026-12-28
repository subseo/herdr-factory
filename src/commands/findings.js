// factory findings: collect a review job's audit files into JOB/findings.md, or set the human's
// decisions in it (F<n>=fix|backlog|drop; manager-only, src/manager.js). findings.md is written
// only here and by factory rework F<n>=…, under its own lock. After the findings check
// (approvedFix on the board) it refuses both: then only the human's rework changes a decision.
import { join } from "node:path";
import { register } from "../cli.js";
import { findJob, readBoard } from "../board.js";
import { REVIEWER_KEYS } from "../config.js";
import { FactoryError } from "../errors.js";
import { exists, readText, writeTextAtomic } from "../files.js";
import { collectFindings, findingsLockBusy, findingsLocked, formatFindings, parseDecisionArgs, parseFindings, setDecisions, setSummary }
  from "../findings.js";
import { withLock } from "../lock.js";
import { assertManager } from "../manager.js";
import { jobPaths, repoRoot, worktreeBase } from "../repo.js";

const USAGE = "factory findings <job> [F<n>=fix|backlog|drop …]";

/** @param {import("../findings.js").Finding} f */
const line = (f) => `F${f.n}  ${f.severity}  ${f.lanes.join(", ")}  ${f.where} – ${f.text}  [${f.decision}]`;

register("findings", {
  summary: "Collect a review job's audit files into findings.md, or set decisions (F<n>=fix|backlog|drop)",
  usage: USAGE,
  async run(ctx, { positionals: [id, ...sets] }) {
    if (!id) throw new FactoryError(`usage: ${USAGE}`, 2);
    const parsed = parseDecisionArgs(sets, USAGE);
    const repo = await repoRoot(ctx);
    // Decisions are the human's (manager-only); collecting is the lead's.
    if (parsed.length) await assertManager(ctx, repo, "factory findings with decisions");
    const job = findJob(await readBoard(repo), id);
    if (!job.review?.length)
      throw new FactoryError(`${id} is not a review job (no review targets): factory findings works on jobs from factory job new --review`, 3);
    if (findingsLocked(job))
      throw new FactoryError(`${id} left the findings check (approved as fix: ${job.approvedFix?.join(", ") || "none"}): `
        + `only the human changes a decision now – factory rework ${id} <note-file> F<n>=fix|backlog|drop`, 3, { approvedFix: job.approvedFix });
    const { dir } = jobPaths(repo, await worktreeBase(ctx, repo), id);
    const file = join(dir, "findings.md");

    if (parsed.length) {
      const findings = await setDecisions(file, id, parsed);
      const { set, line: setLine } = setSummary(parsed, file);
      return { data: { file, findings, set }, text: [setLine, ...findings.map(line)].join("\n") };
    }
    return withLock(`${file}.lock`, async () => {
      const auditDir = join(dir, "audit");
      if (!(await exists(auditDir))) throw new FactoryError(`no audit yet: factory reviewers ${id} audit`, 3);
      const audits = await Promise.all(REVIEWER_KEYS.map(async (key) => ({ key, text: await readText(join(auditDir, `review-${key}.md`)) })));
      const old = parseFindings((await readText(file)) ?? "");
      const r = collectFindings(audits, old);
      if (r.problems.length)
        throw new FactoryError(`${r.problems.join("\n")}\nnothing written: rerun the reviewer of each named file in audit mode, then factory findings ${id}`,
          3, { problems: r.problems });
      await writeTextAtomic(file, formatFindings({ job: id, targets: job.review ?? [], ...r }));
      return { data: { file, findings: r.findings, picked: r.picked, skipped: r.skipped },
        text: [`${r.findings.length} findings in ${file}`, ...r.findings.map(line)].join("\n") };
    }, findingsLockBusy(file));
  },
});
