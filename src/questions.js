// Questions to the human: the q<n> ones of factory ask (limits, link checks) and the ones derived
// from what the board waits for (a held job, a merge's setup not run), in the band's shape.
import { lstat } from "node:fs/promises";
import { isAbsolute, join, normalize, sep } from "node:path";
import { loadConfig } from "./config.js";
import { designDir, hasCurrentRender, irregularDesignDir, listArtboards } from "./design.js";
import { DESIGN_CHECK } from "./design-pick.js";
import { DIAGNOSIS_CHECK, readDiagnosis, wayLines } from "./diagnosis.js";
import { cut, isRegularFile, oneLine, readPlainBytes } from "./files.js";
import { FINDINGS_CHECK } from "./findings.js";
import { jobNames } from "./names.js";
import { PARKED } from "./night.js";
import { irregularJobDir, jobPaths, worktreeBase } from "./repo.js";

/** @typedef {import("./board.js").Question} Question */
/**
 * @typedef {object} BandQuestion what the band shows for one question
 * @property {string} id @property {string|null} job @property {string} tab "manager" or "lead-<job>"
 * @property {string} kind @property {string} title @property {string} body @property {string} since
 * @property {{label: string, note: "none"|"optional"|"required"}[]} options
 * @property {{placeholder: string}} note
 * @property {{label: string, kind: "file"|"url"|"terminal"|"run", target: string}[]} links
 * @property {string[]} [steps] @property {string} [code] @property {boolean} [chatOnly]
 */

/** What `factory hold` is told when the human has to look at the app. */
export const MANUAL_CHECK = "manual check";

export const LIMITS = { text: 2000, options: 6, option: 80, links: 6, link: 300 };

/** @param {string} dir @param {string} path */
const inside = (dir, path) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/**
 * A link the band may open: an http(s) URL, or a path (`<path>:<line>` allowed) that stays inside
 * the repo or the job's worktree after normalising. Any other scheme is refused.
 * @param {string} repo @param {string|null} worktree @param {string} link
 */
export function validLink(repo, worktree, link) {
  if (/^https?:\/\/[^\s]+$/i.test(link)) return true;
  // A scheme (ftp:, file:) is no path; "a.js:12" is a path with a line number.
  if (!link || /^[a-z][a-z0-9+.-]*:(?!\d+$)/i.test(link)) return false;
  const path = link.replace(/:\d+$/, "");
  if (!path || path.includes("\0")) return false;
  const roots = [repo, ...(worktree ? [worktree] : [])];
  const full = isAbsolute(path) ? normalize(path) : normalize(join(repo, path));
  if (!isAbsolute(path) && !inside(repo, full)) return false;
  return roots.some((r) => inside(normalize(r), full));
}

/** @param {string} text */
const firstLine = (text) => {
  const line = text.split("\n")[0].trim();
  return line.length > 80 ? line.slice(0, 79) + "…" : line;
};

/** @param {string} link @returns {BandQuestion["links"][number]} */
const bandLink = (link) => /^https?:\/\//i.test(link)
  ? { label: link, kind: "url", target: link }
  : { label: link.split("/").pop() || link, kind: "file", target: link };

/** The free-text option of a question with options (`factory answer q<n> Other --note …`). */
export const OTHER = "Other";
/** @param {string} label */
export const isOther = (label) => label.toLowerCase() === OTHER.toLowerCase();

/** @param {Question} q @param {Date} now @returns {BandQuestion} */
export function fromBoardQuestion(q, now) {
  void now;
  return { id: q.id, job: q.job, tab: q.job ? `lead-${q.job}` : "manager", kind: "Question",
    title: firstLine(q.text), body: q.text, since: q.asked,
    options: [...q.options.map((label) => ({ label, note: /** @type {const} */ ("none") })),
      // Beside the asker's options the human may always answer in their own words.
      ...(q.options.length && !q.options.some(isOther) ? [{ label: OTHER, note: /** @type {const} */ ("required") }] : [])],
    note: { placeholder: "Your answer" }, links: q.links.map(bandLink) };
}

/** @typedef {import("./board.js").Board} Board */
/** @typedef {import("./board.js").Job} Job */
/** @typedef {BandQuestion["options"][number]} Option */
/** @typedef {BandQuestion["links"][number]} Link */

const STEPS = { lines: 12, line: 200 };
const CHAT = { placeholder: "answer in the chat" };
const REWORK_NOTE = { placeholder: "What to change (needed for Rework)" };

/** @param {string} label @returns {Option} */
const plain = (label) => ({ label, note: "none" });
/** @param {string} label @returns {Option} */
const withNote = (label) => ({ label, note: "required" });
/** @param {string} path @returns {Link} */
const fileLink = (path) => ({ label: path.split("/").pop() || path, kind: "file", target: path });

/** Links to the regular files, in the given order: a symlink would show the human its target.
 *  @param {string[]} paths @returns {Promise<Link[]>} */
async function fileLinks(paths) {
  const out = [];
  for (const p of paths) if (await isRegularFile(p)) out.push(fileLink(p));
  return out;
}

/** The text of a file in JOB: null when missing, false when JOB is no real folder or the file is
 *  not a plain file (readPlainBytes). @param {string} repo @param {string} id @param {string} name
 *  @returns {Promise<string|null|false>} */
async function jobText(repo, id, name) {
  if (await irregularJobDir(repo, id)) return false;
  const bytes = await readPlainBytes(join(repo, "factory/jobs", id, name));
  return bytes ? bytes.toString("utf8") : bytes;
}

/** When the first of `paths` that exists was last changed (lstat), else `now`. @param {string[]} paths @param {Date} now */
async function changedAt(paths, now) {
  for (const p of paths) {
    const st = await lstat(p).catch(() => null);
    if (st) return st.mtime.toISOString();
  }
  return now.toISOString();
}

/** The numbered lines of `## Manual check`, without their numbers. @param {string} text */
export function manualLines(text) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^#{1,6}\s+manual check\b/i.test(l.trim()));
  if (start < 0) return [];
  const rest = lines.slice(start + 1), end = rest.findIndex((l) => /^#{1,2}\s/.test(l)), part = (end < 0 ? rest : rest.slice(0, end)).map((l) => l.trim()).filter(Boolean);
  const numbered = part.flatMap((l) => /^\d+[.)]\s+(.*)$/.exec(l)?.[1] ?? []);
  // Nobody has to number them, and a step that gets lost here is one the human never does.
  return numbered.length ? numbered : part.map((l) => l.replace(/^[-*+]\s+/, "")).filter((l) => !/^none\b/i.test(l));
}

/** The steps as the band shows them: at most 12 of 200 characters. @param {string} text */
export const manualSteps = (text) => manualLines(text).slice(0, STEPS.lines)
  .map((s) => (s.length > STEPS.line ? s.slice(0, STEPS.line - 1) + "…" : s));

/** An `F<n> open` item in decision.md: a review job's escalate the human answers in the chat. @param {string} text */
const hasOpenFinding = (text) => /^\s*(?:-\s*)?F\d+\s+open\b/im.test(text);

/**
 * The question for one needs-human job, by its waitingFor.
 * @param {import("./ctx.js").Ctx} ctx @param {string} repo @param {Board} board @param {Job} job @param {Date} now
 * @param {string|null} start main's app.start (factory app runs it), null without one
 * @returns {Promise<BandQuestion>}
 */
async function jobQuestion(ctx, repo, board, job, now, start) {
  const { id } = job;
  const dir = join(repo, "factory/jobs", id);
  const lead = jobNames(job).lead;
  const leadLink = /** @type {Link} */ ({ label: lead, kind: "terminal", target: lead });
  const brief = job.brief ? [join(repo, "factory/briefs", `${job.brief}.md`)] : [];
  const why = job.waitingFor ?? "";
  const base = { job: id, tab: `lead-${id}`, body: job.feature };
  // Parked at night: the question comes before everything the check itself shows.
  const asks = (/** @type {string} */ body) => (job.parked ? `${job.parked.why}\n${body}` : body);
  /** @param {string} key @param {string} kind @param {Option[]} options @param {Link[]} links @param {string[]} files @param {object} [more] @returns {Promise<BandQuestion>} */
  const make = async (key, kind, options, links, files, more = {}) => ({ ...base, id: `${id}:${key}`, kind,
    title: `${id}: ${kind.toLowerCase()}`, since: await changedAt(files, now), options,
    note: options.some((o) => o.note === "required") ? REWORK_NOTE : options.length ? { placeholder: "" } : CHAT, links,
    ...(options.length ? {} : { chatOnly: true }), ...more, body: asks("body" in more ? String(more.body) : base.body) });
  if (why === PARKED) {
    // Its open q<n> are the way back: their answers bring the job on.
    const asked = board.questions.some((q) => q.job === id && q.answer === null);
    return make("parked", "Parked", asked ? [] : [withNote("Rework")], [leadLink], [join(dir, "decision.md")], { since: job.parked?.at ?? now.toISOString() });
  }
  if (why === "spec check") {
    const spec = join(dir, "spec.md");
    return make("spec", "Spec check", [plain("Approve"), withNote("Rework")],
      [...await fileLinks([spec, ...brief, join(repo, "factory/decisions.md")]), leadLink], [spec]);
  }
  if (why === DIAGNOSIS_CHECK) {
    const file = join(dir, "diagnosis.md"), d = await readDiagnosis(repo, id);
    // First, before the human's own words: the band cuts a long text.
    const found = d ? [...(d.verdict ? [`${d.verdict}: ${cut(oneLine(d.cause), 160)}`] : []), ...wayLines(d),
      ...(d.problems.length ? [`not complete: ${cut(oneLine(d.problems.join("; ")), 300)}`] : [])] : [];
    // What approve would refuse is no option.
    const ways = d && !d.problems.length ? d.ways.map((_, i) => plain(`Fix ${i + 1}`)) : [];
    return make("diagnosis", "Diagnosis check", [...ways, plain("No fix"), withNote("Rework")], [...await fileLinks([file]), leadLink], [file],
      { body: [...found, job.feature].join("\n") });
  }
  if (why === DESIGN_CHECK) {
    const design = designDir(repo, id);
    const real = !(await irregularDesignDir(repo, id));
    /** @type {string[]} */
    const rendered = [];
    if (real) for (const v of await listArtboards(design)) if (await hasCurrentRender(design, v)) rendered.push(v);
    const options = rendered.length
      ? [...rendered.map(plain), withNote("Change"), withNote("Rework")] : [withNote("Change")];
    const links = real ? await fileLinks([join(design, "canvas.html"), ...rendered.map((v) => join(design, `${v}.png`)), ...brief]) : [];
    return make("design", "Design pick", options, links, [join(design, "render.json"), design],
      { note: { placeholder: "What to change (needed for Change and Rework)" } });
  }
  const decisionPath = join(dir, "decision.md");
  const decision = await jobText(repo, id, "decision.md");
  const decisionText = typeof decision === "string" ? decision : "";
  if (why === MANUAL_CHECK) {
    const worktree = jobPaths(repo, await worktreeBase(ctx, repo), id).worktree;
    // ▶ only with main's app.start, shown beside it as code: the human sees what the click runs.
    const run = start ? [/** @type {Link} */ ({ label: "start the app", kind: "run", target: `factory app ${id}` })] : [];
    return make("manual", "Manual check", [plain("Approve"), withNote("Rework")],
      [...run, ...await fileLinks([decisionPath]), ...((await lstat(worktree).catch(() => null))?.isDirectory() ? [fileLink(worktree)] : [])],
      [decisionPath], { steps: manualSteps(decisionText), ...(start ? { code: start } : {}), ...(job.lookDue ? { body: `${job.feature}\nit changed what the app shows: look at that` } : {}) });
  }
  if (why === "escalate") {
    const keys = job.escalatedCheckChanges ?? [];
    // A review job's escalate (the gate's drift one has no F<n> lines) needs the findings decided:
    // answered in the chat, by the board's review field, not by what an agent wrote in decision.md.
    const chat = !!job.review?.length || decision === false || hasOpenFinding(decisionText);
    const options = chat ? [] : [plain("Approve"), withNote("Rework")];
    return make("escalate", "Escalate", options, await fileLinks([decisionPath]), [decisionPath],
      keys.length ? { body: `${job.feature}\nweakened checks: ${keys.join(", ")}` } : {});
  }
  if (why === FINDINGS_CHECK) {
    const findings = join(dir, "findings.md");
    return make("findings", "Findings check", [], await fileLinks([findings]), [findings]);
  }
  if (why === "capability check") {
    const doc = job.capability ? [join(repo, "factory/capabilities", `${job.capability}.md`)] : [];
    return make("capability", "Capability check", [], await fileLinks(doc), doc);
  }
  return make("hold", "Held", [], [...await fileLinks([decisionPath]), leadLink], [decisionPath],
    { body: `${job.feature}\nwaits for: ${why || "the human"}` });
}

/**
 * The questions the board already waits for: one per needs-human job (by waitingFor) and one per
 * merge setup not run (pendingSetups). Those without options are answered in the chat (chatOnly).
 * @param {import("./ctx.js").Ctx} ctx @param {string} repo @param {Board} board @param {Date} now
 * @returns {Promise<BandQuestion[]>}
 */
export async function deriveQuestions(ctx, repo, board, now) {
  /** @type {BandQuestion[]} */
  const out = [];
  const needs = board.jobs.filter((j) => j.stage === "needs-human");
  const start = needs.some((j) => j.waitingFor === MANUAL_CHECK)
    ? (await loadConfig(repo).catch(() => null))?.app?.start ?? null : null;
  for (const job of needs) out.push(await jobQuestion(ctx, repo, board, job, now, start));
  const project = join(repo, "factory/project.json");
  for (const p of board.pendingSetups) out.push({ id: `setup:${p.component}`, job: p.job ?? null, tab: "manager", kind: "Setup",
    title: `run the setup of ${p.component}?`,
    body: `${p.job ? `${p.job} merged ` : ""}${p.reason === "new" ? "a new component" : "a changed setup"}: ${p.component}`,
    since: now.toISOString(), options: [plain("Run"), plain("Not now")], note: { placeholder: "" },
    links: [fileLink(project)], code: p.setup });
  return out;
}

/**
 * Every open question to the human, oldest first: the unanswered q<n> ones and the derived ones
 * (`factory questions` and `factory band` list them the same way).
 * @param {import("./ctx.js").Ctx} ctx @param {string} repo @param {Board} board @param {Date} now @param {string} [job] only this job's
 * @returns {Promise<BandQuestion[]>}
 */
export async function openQuestions(ctx, repo, board, now, job) {
  const derived = await deriveQuestions(ctx, repo, board, now);
  const open = board.questions.filter((q) => q.answer === null && !endedJob(board, q.job));
  return [...open.map((q) => fromBoardQuestion(q, now)), ...derived]
    .filter((q) => !job || q.job === job)
    .sort((a, b) => a.since.localeCompare(b.since));
}

/**
 * The job of a q<n> when it merged, was split or left the board: its lead is gone, so nobody waits
 * for the answer and the question is closed. Null for a live job or a manager's question.
 * @param {Board} board @param {string|null} id @returns {{id: string, stage: string}|null}
 */
export function endedJob(board, id) {
  if (id === null) return null;
  const job = board.jobs.find((j) => j.id === id);
  if (!job) return { id, stage: "gone from the board" };
  return ["merged", "split"].includes(job.stage) ? { id, stage: job.stage } : null;
}

/** The q<n> ids whose answer did not reach the asker (delivered false), of jobs not ended. @param {Board} board @returns {Question[]} */
export const undeliveredQuestions = (board) => board.questions.filter((q) => q.answer !== null && q.delivered === false && !endedJob(board, q.job));

/** One status line for an answer that was not delivered. @param {Question} q */
export const undeliveredText = (q) => `${q.id} answered, not delivered to ${q.from}: factory answer ${q.id} --resend`;
