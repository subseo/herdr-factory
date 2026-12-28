// factory ask / factory questions: a lead or the manager asks the human a question that the band
// shows; the question lives on the board (src/questions.js). `factory questions` only reads: the
// open q<n> questions and those derived from what the board waits for (deriveQuestions).
import { register } from "../cli.js";
import { findJob, readBoard, updateBoard } from "../board.js";
import { FactoryError } from "../errors.js";
import { hcList } from "../herdr.js";
import { assertManager } from "../manager.js";
import { jobNames } from "../names.js";
import { LIMITS, deriveQuestions, fromBoardQuestion, openQuestions, validLink } from "../questions.js";
import { jobPaths, repoRoot, worktreeBase } from "../repo.js";
import { CLI_RETRY, sendWithRetry } from "../send.js";

const ASK = 'factory ask <job|-> "<text>" [--option <o>]… [--link <l>]…';

/** The asking terminal's herdr name, "human" when there is none or it is not live. @param {import("../ctx.js").Ctx} ctx */
async function asker(ctx) {
  const id = ctx.env.HC_TERMINAL_ID;
  if (!id) return "human";
  const t = (await hcList(ctx).catch(() => [])).find((x) => x.address === id);
  return t?.name || "human";
}

/**
 * A codex manager has no band: a question asked under a job (by its lead) reaches it only as a message.
 * The manager's own questions and a Claude manager (the band shows them) get none. A failed send is a
 * warning; the question is on the board either way and `factory questions` lists it.
 * @param {import("../ctx.js").Ctx} ctx @param {import("../board.js").Board} board @param {string} id @param {string} job @param {string} text
 * @returns {Promise<string|null>}
 */
async function tellCodexManager(ctx, board, id, job, text) {
  const manager = board.managerAddress;
  if (job === "-" || board.managerHarness !== "codex" || !manager || ctx.env.HC_TERMINAL_ID === manager) return null;
  // Typed into the manager's terminal: no control characters (ESC, CR); a tab stays.
  const first = text.split("\n")[0].replace(/[\u0000-\u0008\u000a-\u001f\u007f]/g, "").slice(0, 200);
  const r = await sendWithRetry(ctx, { text: `question ${id} from ${job}: ${first} – show it to the human in the chat (factory questions ${id})`,
    plan: CLI_RETRY, address: async () => manager, label: `question ${id} to the manager` });
  return r.sent ? null : `the manager did not get ${id} (${r.error}): it is on the board, factory questions lists it`;
}

register("ask", {
  summary: "Ask the human a question (the band shows it); the answer comes back with factory answer",
  usage: ASK,
  options: { option: { type: "string", multiple: true }, link: { type: "string", multiple: true } },
  async run(ctx, { positionals: [job, text, ...extra], values }) {
    const given = /** @type {string[]} */ (values.option ?? []);
    const links = /** @type {string[]} */ (values.link ?? []);
    if (!job || !text?.trim() || extra.length) throw new FactoryError(`usage: ${ASK}`, 2);
    const bad = (/** @type {string} */ m) => new FactoryError(m, 2);
    if (given.some((o) => !o.trim())) throw bad("an option is empty: give each --option a text");
    // factory answer matches an option without case: two that differ only in case would be one.
    const options = given.filter((o, i) => given.findIndex((x) => x.toLowerCase() === o.toLowerCase()) === i);
    if (text.length > LIMITS.text) throw bad(`the question is over ${LIMITS.text} characters: make it shorter`);
    if (options.length > LIMITS.options) throw bad(`at most ${LIMITS.options} options`);
    const long = options.find((o) => o.length > LIMITS.option);
    if (long !== undefined) throw bad(`an option is over ${LIMITS.option} characters: ${long.slice(0, 40)}…`);
    if (links.length > LIMITS.links) throw bad(`at most ${LIMITS.links} links`);
    const longLink = links.find((l) => l.length > LIMITS.link);
    if (longLink !== undefined) throw bad(`a link is over ${LIMITS.link} characters: ${longLink.slice(0, 40)}…`);
    const repo = await repoRoot(ctx);
    // A `-` question is filed under the manager and its answer starts a manager turn: manager only.
    if (job === "-") await assertManager(ctx, repo, "factory ask -");
    const from = await asker(ctx);
    let worktree = null;
    if (job !== "-") {
      const board = await readBoard(repo);
      if (!board.jobs.some((j) => j.id === job)) throw new FactoryError(`no job ${job} in factory/board.json`, 3);
      const lead = jobNames(findJob(board, job)).lead;
      // In a herdr terminal only the job's own lead (by name, as `from`) or the manager asks under it.
      const terminal = ctx.env.HC_TERMINAL_ID;
      if (terminal && terminal !== board.managerAddress && from !== lead)
        throw new FactoryError(`factory ask ${job} is for the lead of ${job} (${lead}) or the manager: this terminal (${from === "human" ? terminal : from}) `
          + "is neither – ask under your own job id", 3, { terminal, lead });
      worktree = jobPaths(repo, await worktreeBase(ctx, repo), job).worktree;
    }
    const badLink = links.find((l) => !validLink(repo, worktree, l));
    if (badLink !== undefined)
      throw bad(`link ${badLink}: use a path inside the repo or the job's worktree, or an http(s) URL`);
    const asked = ctx.now().toISOString();
    let id = "";
    const board = await updateBoard(repo, (b) => {
      id = `q${b.nextQuestion++}`;
      b.questions.push({ id, job: job === "-" ? null : job, from, text, options, links, asked,
        answer: null, answeredAt: null, delivered: null });
    });
    const question = board.questions.find((q) => q.id === id);
    const warning = await tellCodexManager(ctx, board, id, job, text);
    return { data: { id, question, ...(warning ? { warning } : {}) }, text: [`asked ${id}`, ...(warning ? [`warning: ${warning}`] : [])].join("\n") };
  },
});

register("questions", {
  summary: "List the open questions to the human: q<n> and the decisions the board waits for (or show one)",
  usage: "factory questions [<id>] [--job <id>]",
  options: { job: { type: "string" } },
  async run(ctx, { positionals: [id], values }) {
    const repo = await repoRoot(ctx);
    const now = ctx.now();
    const board = await readBoard(repo);
    const all = board.questions;
    const derived = await deriveQuestions(ctx, repo, board, now);
    if (id) {
      const q = all.find((x) => x.id === id);
      if (q) return { data: { question: { ...fromBoardQuestion(q, now), answer: q.answer, answeredAt: q.answeredAt, delivered: q.delivered } },
        text: `${q.id}: ${q.text}${q.answer !== null ? `\nanswer: ${q.answer}` : ""}` };
      const d = derived.find((x) => x.id === id);
      if (!d) throw new FactoryError(`no question ${id} on the board`, 3);
      return { data: { question: d }, text: `${d.id}: ${d.title}` };
    }
    const questions = await openQuestions(ctx, repo, board, now, /** @type {string|undefined} */ (values.job));
    return { data: { questions }, text: questions.length ? questions.map((q) => `${q.id}  ${q.job ?? "manager"}  ${q.title}`).join("\n") : "no open questions" };
  },
});
