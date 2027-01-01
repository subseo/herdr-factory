// factory capability new|add|approve|list: capability documents and the backlog lines made from them.
// approve releases a capability for the human: manager-only (assertManager, src/manager.js).
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { register } from "../cli.js";
import { settleCaps } from "../cap-done.js";
import { capDir, capPath, capProgress, capSkeleton, newCapId, parseCap, setStatus } from "../capabilities.js";
import { capLines, lockBacklog, parseBacklog, withTags } from "../backlog.js";
import { findJob, readBoard, updateBoard } from "../board.js";
import { isStaging } from "../staging.js";
import { startStagingCheck } from "../staging-check.js";
import { cleanupJob, cleanupLines } from "./cleanup.js";
import { releaseWaiters } from "./go.js";
import { isActive } from "./job.js";
import { loadConfig } from "../config.js";
import { FactoryError } from "../errors.js";
import { readCommittedText, writeTextAtomic } from "../files.js";
import { assertManager } from "../manager.js";
import { currentBranch, git, headSha, repoRoot } from "../repo.js";

const TRIAGE = /^## Triage[ \t]*$/;
const MAX_TITLE_WORDS = 5;

/** The document for a new capability; returns its id. @param {string} repo @param {string} title @param {string} origin */
export async function createCap(repo, title, origin) {
  const names = await readdir(capDir(repo)).catch(() => /** @type {string[]} */ ([]));
  const id = newCapId(names.filter((n) => n.endsWith(".md")).map((n) => n.slice(0, -3)), title);
  await writeTextAtomic(capPath(repo, id), capSkeleton(title, origin));
  return id;
}

/** @param {string} id */
function checkId(id) {
  if (!/^cap-[a-z0-9-]+$/.test(id ?? "")) throw new FactoryError(`not a capability id: ${id ?? ""} (cap-<name>)`, 2);
}

/** Problems of the document's features, all of them. @param {string} id @param {import("../capabilities.js").CapDoc["features"]} feats @param {import("../backlog.js").BacklogLine[]} lines */
function problems(id, feats, lines) {
  /** @type {string[]} */ const out = [];
  const low = (/** @type {string} */ s) => s.toLowerCase();
  const own = capLines(lines, id);
  const replaced = new Set(own.filter((l) => l.mark === " " || l.mark === "~"));
  const started = own.filter((l) => l.mark === "x");
  const others = lines.filter((l) => !replaced.has(l));
  if (feats.length < 2 || feats.length > 6) out.push(`${feats.length} features in ## Features: a capability has 2–6 features`);
  for (const s of started)
    if (!feats.some((f) => low(f.title) === low(s.title))) out.push(`started feature "${s.title}" is missing from the document`);
  const startedTitles = new Set(started.map((s) => low(s.title)));
  const seen = new Set();
  for (const f of feats) {
    const words = f.title.split(/\s+/).filter(Boolean).length;
    const bad = [" – ", " & ", ", ", "(", ")", " → "].filter((x) => f.title.includes(x));
    if (bad.length) out.push(`feature "${f.title}": the title must not contain ${bad.map((x) => `"${x}"`).join(", ")}`);
    if (words < 1 || words > MAX_TITLE_WORDS) out.push(`feature "${f.title}": the title has ${words} words, use 1–${MAX_TITLE_WORDS}`);
    if (seen.has(low(f.title))) out.push(`feature "${f.title}" appears twice in the document`);
    seen.add(low(f.title));
    if (startedTitles.has(low(f.title))) continue;
    if (!f.line) out.push(`feature "${f.title}": no "Line: <one sentence>" under its heading`);
    if (f.design !== null && f.design !== "yes" && f.design !== "no") out.push(`feature "${f.title}": Design: must be yes or no, not "${f.design}"`);
    if (others.some((l) => low(l.title) === low(f.title))) out.push(`feature "${f.title}": a backlog line has this title already`);
  }
  const titles = new Set(feats.map((f) => low(f.title)));
  for (const f of feats) for (const a of f.after) {
    // The tag bracket "(cap: …, after: …)" holds no parentheses: parseBacklog would drop the tags.
    const bad = ["(", ")"].filter((x) => a.includes(x));
    if (bad.length) out.push(`feature "${f.title}": After "${a}" names a title with ${bad.map((x) => `"${x}"`).join(", ")}: rename that backlog line first`);
    else if (!titles.has(low(a)) && !others.some((l) => low(l.title) === low(a)))
      out.push(`feature "${f.title}": After "${a}" matches no feature of this capability and no backlog line`);
  }

  // cycles among the document's features, and "the last feature comes after all others"
  /** @type {Map<string, string[]>} */ const edges = new Map(feats.map((f) => [low(f.title), f.after.map(low).filter((a) => titles.has(a))]));
  /** @type {Map<string, 1|2>} */ const mark = new Map();
  /** @type {string[]} */ const path = [];
  const byLow = new Map(feats.map((f) => [low(f.title), f.title]));
  const walk = (/** @type {string} */ n) => {
    mark.set(n, 1); path.push(n);
    for (const next of edges.get(n) ?? []) {
      if (mark.get(next) === 1) out.push(`cycle in After: ${[...path.slice(path.indexOf(next)), next].map((t) => byLow.get(t)).join(" → ")}`);
      else if (!mark.has(next)) walk(next);
    }
    path.pop(); mark.set(n, 2);
  };
  for (const n of edges.keys()) if (!mark.has(n)) walk(n);
  const last = feats.at(-1);
  if (last) {
    /** @type {Set<string>} */ const reach = new Set();
    const climb = (/** @type {string} */ n) => { for (const p of edges.get(n) ?? []) if (!reach.has(p)) { reach.add(p); climb(p); } };
    climb(low(last.title));
    for (const f of feats.slice(0, -1))
      if (!reach.has(low(f.title))) out.push(`last feature "${last.title}" must come after "${f.title}" (After: …)`);
  }
  return out;
}

register("capability new", {
  summary: "Create the empty document for a new capability and print its id",
  usage: 'factory capability new "<title>"',
  async run(ctx, { positionals: [title] }) {
    if (!title?.trim()) throw new FactoryError('usage: factory capability new "<title>"', 2);
    const repo = await repoRoot(ctx);
    const id = await createCap(repo, title.trim(), "/factory capability");
    const path = capPath(repo, id);
    return { data: { id, path }, text: `${id}\n${path}` };
  },
});

register("capability add", {
  summary: "Check a capability document and write its features as [~] backlog lines (again on rework)",
  usage: "factory capability add <cap-id>",
  async run(ctx, { positionals: [id] }) {
    checkId(id);
    const repo = await repoRoot(ctx), config = await loadConfig(repo);
    const result = await lockBacklog(repo, async () => {
      const doc = await readCommittedText(capPath(repo, id), `factory/capabilities/${id}.md`);
      if (doc === null) throw new FactoryError(`no document: factory/capabilities/${id}.md`, 3);
      const path = join(repo, "factory/backlog.md");
      const text = (await readCommittedText(path, "factory/backlog.md")) ?? "# Backlog\n";
      const lines = parseBacklog(text);
      const feats = parseCap(doc).features;
      const found = problems(id, feats, lines);
      if (found.length) throw new FactoryError(`${id} cannot be added:\n- ${found.join("\n- ")}`, 3, { problems: found });

      const own = capLines(lines, id);
      const startedTitles = new Set(own.filter((l) => l.mark === "x").map((l) => l.title.toLowerCase()));
      const added = feats.filter((f) => !startedTitles.has(f.title.toLowerCase()))
        .map((f) => `- [~] ${withTags(`${f.title} – ${f.line}`, { cap: id, after: f.after, design: f.design === "yes" })}`);
      const raw = text.split("\n");
      const drop = new Set(own.filter((l) => l.mark === " " || l.mark === "~").map((l) => l.lineNo - 1));
      const queue = lines.filter((l) => !l.triage);
      const split = lines.find((l) => l.mark === "-" && l.splitInto === id);
      let at, pad = false;
      if (drop.size) at = Math.min(...drop);
      else if (split) at = split.lineNo;
      else if (queue.length) at = queue[queue.length - 1].lineNo;
      else {
        const t = raw.findIndex((l) => TRIAGE.test(l));
        pad = t >= 0;
        at = t >= 0 ? t : raw.at(-1) === "" ? raw.length - 1 : raw.length;
      }
      /** @type {string[]} */ const out = [];
      raw.forEach((l, i) => {
        if (i === at) out.push(...added, ...pad ? [""] : []);
        if (!drop.has(i)) out.push(l);
      });
      if (at >= raw.length) out.push(...added);
      await writeTextAtomic(path, out.join("\n"));
      // New [~] lines put the capability back to waiting for the check; a capability the rewrite finished is done.
      const status = parseCap(doc).status;
      const now = (await capProgress(repo)).find((c) => c.id === id);
      // With staging it is done after the green check there.
      if (now?.done && status !== "done") { if (!isStaging(config)) await writeTextAtomic(capPath(repo, id), setStatus(doc, "done")); }
      else if (added.length && own.length && status !== "proposed") await writeTextAtomic(capPath(repo, id), setStatus(doc, "proposed"));
      return { data: { id, lines: added }, text: `${id}: ${added.length} lines in the backlog, waiting for the check\n${added.join("\n")}` };
    });
    await settleCaps(ctx, repo);
    const warning = await startStagingCheck(ctx, repo);
    return warning ? { ...result, text: `${result.text}\nwarning: ${warning}` } : result;
  },
});

register("capability approve", {
  summary: "Release a capability: [~] lines become [ ], Status approved, commit document and backlog",
  usage: "factory capability approve <cap-id>",
  async run(ctx, { positionals: [id] }) {
    checkId(id);
    const repo = await repoRoot(ctx);
    await assertManager(ctx, repo, "factory capability approve");
    const config = await loadConfig(repo);
    const branch = await currentBranch(ctx, repo);
    if (branch !== config.mainBranch) throw new FactoryError(`REPO is on ${branch}, not ${config.mainBranch}`, 3);
    return lockBacklog(repo, async () => {
      const path = join(repo, "factory/backlog.md");
      const text = (await readCommittedText(path, "factory/backlog.md")) ?? "";
      const waiting = capLines(parseBacklog(text), id).filter((l) => l.mark === "~");
      if (!waiting.length) throw new FactoryError(`${id} has nothing waiting for the check`, 3);
      const doc = await readCommittedText(capPath(repo, id), `factory/capabilities/${id}.md`);
      if (doc === null) throw new FactoryError(`no document: factory/capabilities/${id}.md`, 3);
      let next = text;
      for (const l of [...waiting].reverse()) next = `${next.slice(0, l.start + 3)} ${next.slice(l.start + 4)}`;
      const docPath = capPath(repo, id);
      await writeTextAtomic(path, next);
      await writeTextAtomic(docPath, setStatus(doc, "approved"));
      // A pathspec commit takes only these two files: anything else the human staged stays staged.
      const files = [`factory/capabilities/${id}.md`, "factory/backlog.md"];
      try {
        await git(ctx, ["add", "--", ...files], repo);
        await git(ctx, ["commit", "-q", "-m", `capability ${id} approved`, "--", ...files], repo);
      } catch (e) {
        // Put everything back so a rerun still finds the [~] lines.
        await writeTextAtomic(path, text);
        await writeTextAtomic(docPath, doc);
        await ctx.run("git", ["reset", "-q", "HEAD", "--", ...files], { cwd: repo });
        throw e;
      }
      const sha = await headSha(ctx, repo);
      return { data: { id, sha }, text: `${id} approved (${sha.slice(0, 7)}): ${waiting.length} lines are open now` };
    });
  },
});

register("capability list", {
  summary: "List capabilities with status and progress",
  usage: "factory capability list [--json]",
  async run(ctx) {
    const repo = await repoRoot(ctx);
    const capabilities = (await capProgress(repo)).map(({ doc: _doc, ...c }) => c);
    const text = capabilities.map((c) => `${c.id}  ${c.status ?? "?"}  ${c.merged}/${c.total} merged, ${c.started} started, ${c.waiting} waiting${c.dropped ? `, ${c.dropped} dropped` : ""}${c.done ? "  (done)" : ""}  ${c.title}`).join("\n");
    return { data: { capabilities }, text: text || "no capabilities" };
  },
});

register("split", {
  summary: "A lead found its job too big: end the job, make a proposed capability of it and turn its backlog line into [-]",
  usage: "factory split <job>",
  async run(ctx, { positionals: [id] }) {
    if (!id) throw new FactoryError("usage: factory split <job>", 2);
    const repo = await repoRoot(ctx);
    const board = await readBoard(repo);
    const job = findJob(board, id);
    const on = board.jobs.find((j) => j.basedOn?.job === id && isActive(j.stage));
    if (on) throw new FactoryError(`${on.id} builds on ${id}: it cannot be split, ${on.id} could never be merged`, 3);
    if (["merged", "split", "merge-queue", "merging"].includes(job.stage))
      throw new FactoryError(`${id} is at stage ${job.stage}: only a job still being built can be split`, 3);
    if (job.capability) throw new FactoryError(`${id} is a feature of ${job.capability}: features are never split`, 3);
    const path = join(repo, "factory/backlog.md");
    const capability = await lockBacklog(repo, async () => {
      const text = (await readCommittedText(path, "factory/backlog.md")) ?? ""; // before anything changes
      const title = job.feature.split(" – ")[0].trim();
      const capability = await createCap(repo, title, `split of ${id}`);
      await updateBoard(repo, (b) => {
        findJob(b, id).stage = "split";
        b.queue = b.queue.filter((q) => q !== id);
        b.mergeQueue = b.mergeQueue.filter((q) => q !== id);
      });
      const line = parseBacklog(text).find((l) => l.mark === "x" && l.jobId === id);
      if (line) {
        const body = text.slice(line.start, line.end).replace(/^- \[x\] /, "").replace(` → ${id}`, "").trimEnd();
        await writeTextAtomic(path, `${text.slice(0, line.start)}- [-] ${body} (split into ${capability})${text.slice(line.end)}`);
      }
      return capability;
    });
    // A split job blocks no one any more: the jobs that waited for it go on.
    const { released, warnings } = await releaseWaiters(ctx, repo, id);
    // Last: the split may run in the lead's own terminal, which cleanup ends.
    /** @type {string|null} */ let cleanupError = null;
    const cleanup = await cleanupJob(ctx, repo, id, { all: true }).catch((/** @type {unknown} */ e) => { cleanupError = e instanceof Error ? e.message : String(e); return null; });
    return { data: { id, capability, cleanup, released, ...(warnings.length ? { warnings } : {}), ...cleanupError === null ? {} : { cleanupError } },
      text: [`split ${id} into ${capability} (proposed)`, ...released.map((r) => `${r}: go`), ...warnings.map((w) => `warning: ${w}`),
        ...(cleanup ? cleanupLines(cleanup) : [`cleanup failed: ${cleanupError}; run factory cleanup --all`])].join("\n") };
  },
});
