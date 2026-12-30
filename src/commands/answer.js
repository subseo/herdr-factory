// factory answer: the human's answer, from the band or the manager, to one open question
// (src/questions.js). A q<n> question stores the answer on the board and sends it to the asker; a
// derived one runs the manager command that decision needs (approve, rework, prepare) through the
// registry, with the arguments the manager would type, so the board ends the same. A design Change
// only writes JOB/design/notes-<n>.md: the manager runs the designer again. Manager only.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { register, registry } from "../cli.js";
import { readBoard, updateBoard } from "../board.js";
import { NOT_A_FOLDER, designDir, irregularDesignDir } from "../design.js";
import { NO_FIX } from "../diagnosis.js";
import { FactoryError } from "../errors.js";
import { createNumbered } from "../files.js";
import { assertManager } from "../manager.js";
import { jobNames } from "../names.js";
import { PARKED } from "../night.js";
import { WHO, WHO_USAGE, answerAs, closeNight, nightReason, recordDecision } from "../night-run.js";
import { LIMITS, OTHER, deriveQuestions, endedJob, isOther } from "../questions.js";
import { irregularJobDir, repoRoot } from "../repo.js";
import { tellLead } from "../restart.js";
import { sendToLead } from "../send.js";

/** @typedef {import("../ctx.js").Ctx} Ctx */
/** @typedef {import("../questions.js").BandQuestion} BandQuestion */
/** @typedef {import("../board.js").Board} Board */

const USAGE = `factory answer <id> <option…> [--note <text>] [--resend] ${WHO_USAGE}`;

/** @param {Board} b */
const autoOn = (b) => b.auto?.on === true;

/** Runs a registered command as the manager would type it. @param {Ctx} ctx @param {string} name
 *  @param {string[]} positionals @param {Record<string, unknown>} [values] */
async function runCommand(ctx, name, positionals, values = {}) {
  const command = registry.get(name);
  if (!command) throw new Error(`factory ${name} is not registered`);
  return command.run(ctx, { positionals, values, json: true });
}

/** The warning of a command's data, if any. @param {object} data @returns {{warning?: string}} */
const warningOf = (data) => {
  const w = /** @type {{warning?: unknown}} */ (data).warning;
  return typeof w === "string" && w ? { warning: w } : {};
};

/**
 * A q<n> question: the answer stored (checked again inside the board lock), then sent to the
 * asker; a manager's own question (job null) is sent nowhere.
 * @param {Ctx} ctx @param {string} repo @param {string} id @param {string[]} words @param {string|null} note @param {boolean} resend
 * @param {Record<string, unknown>} values
 */
async function answerAsked(ctx, repo, id, words, note, resend, values) {
  const board = await readBoard(repo);
  const q = board.questions.find((x) => x.id === id);
  if (!q) throw new FactoryError(`no question ${id} on the board: factory questions lists the open ones`, 3);
  const ended = endedJob(board, q.job);
  if (ended) throw new FactoryError(`${id} is closed: ${ended.id} is ${ended.stage}, its lead no longer waits for the answer`, 3);
  // A plain shell (no herdr terminal) asks as "human": its job's lead gets the answer.
  const to = q.job === null ? null : q.from !== "human" ? q.from
    : jobNames(board.jobs.find((j) => j.id === q.job) ?? { id: q.job }).lead;
  const job = board.jobs.find((j) => j.id === q.job);
  if (!job && nightReason(values) !== null) throw new FactoryError(`${id} is your own question to the human: it takes no --night`, 3);
  if (job && !resend) answerAs(board, job, values, ctx);
  /** @type {string} */
  let answer;
  let byManager = q.answeredBy === "manager";
  if (resend) {
    if (q.answer === null) throw new FactoryError(`${id} is not answered yet: factory answer ${id} <answer>`, 3);
    if (q.delivered !== false || !to) throw new FactoryError(`${id} has nothing to send again (answer: ${q.answer}, delivered: ${q.delivered})`, 3);
    answer = q.answer;
  } else {
    const given = words.join(" ").trim();
    if (!given) throw new FactoryError(`usage: ${USAGE}`, 2);
    const option = q.options.find((o) => o.toLowerCase() === given.toLowerCase());
    const other = q.options.length > 0 && option === undefined && isOther(given);
    if (other && !note) throw new FactoryError(`${OTHER} needs a note: factory answer ${id} ${OTHER} --note "<your answer>"`, 2);
    if (q.options.length && option === undefined && !other)
      throw new FactoryError(`${id} offers ${q.options.join(", ")} or ${OTHER} --note <text>: answer with one of them`, 2, { options: q.options });
    const head = other ? OTHER : option ?? given;
    answer = note ? `${head} – ${note}` : head;
    if (answer.length > LIMITS.text) throw new FactoryError(`the answer is over ${LIMITS.text} characters: make it shorter`, 2);
    const at = ctx.now().toISOString();
    await updateBoard(repo, (b) => {
      const now = b.questions.find((x) => x.id === id);
      if (!now) throw new FactoryError(`no question ${id} on the board`, 3);
      if (now.answer !== null) throw new FactoryError(`already answered: ${id} = ${now.answer} (${now.answeredAt})`, 3, { answer: now.answer });
      const j = b.jobs.find((x) => x.id === q.job);
      byManager = !!j && answerAs(b, j, values, ctx) === "manager";
      now.answer = answer;
      now.answeredAt = at;
      if (j && byManager) {
        now.answeredBy = "manager";
        recordDecision(b, j.id, `question ${id}: ${q.text.split("\n")[0]}`, answer, values, ctx);
      }
      // The last answer is what a job parked while it worked waited for.
      if (j?.parked && j.waitingFor === PARKED && !b.questions.some((x) => x.job === j.id && x.answer === null)) {
        j.stage = j.parked.stage;
        j.waitingFor = null;
        delete j.parked;
      }
      // Until the send succeeds the answer counts as not delivered: a crash in between leaves it to --resend.
      now.delivered = to ? false : null;
    });
  }
  const managerTurn = autoOn(board) || q.job === null;
  if (!to) return { data: { id, answer, ran: null, managerTurn, delivered: null }, text: `${id}: ${answer}` };
  const text = `answer to ${id} from ${byManager ? "the manager at night" : "the human"}: ${answer}`;
  // The manager may ask about a job too, in its own terminal: that one is not paused.
  const warning = job && to === jobNames(job).lead ? await tellLead(ctx, repo, job.id, text, { question: id }) : await sendToLead(ctx, to, text);
  await updateBoard(repo, (b) => {
    const now = b.questions.find((x) => x.id === id);
    // A start may have sent it meanwhile: a warning never takes that back.
    if (now && !warning) now.delivered = true;
  });
  return { data: { id, answer, ran: null, managerTurn, delivered: !warning, ...(warning ? { warning } : {}) },
    text: [`${id}: ${answer} (${warning ? "not delivered" : `sent to ${to}`})`, ...(warning ? [`warning: ${warning}`] : [])].join("\n") };
}

/**
 * The option `words` name (case-insensitive) and the words after it: the whole text first
 * ("Not now"), then the first word ("Rework B").
 * @param {BandQuestion} q @param {string[]} words @returns {{label: string, note: string, rest: string[]}}
 */
function pickOption(q, words) {
  const whole = words.join(" ").toLowerCase();
  const all = q.options.find((o) => o.label.toLowerCase() === whole);
  if (all) return { ...all, rest: [] };
  const first = q.options.find((o) => o.label.toLowerCase() === words[0]?.toLowerCase());
  if (first) return { ...first, rest: words.slice(1) };
  throw new FactoryError(`${q.id} offers ${q.options.map((o) => o.label).join(", ")}: answer with one of them`, 2,
    { options: q.options.map((o) => o.label) });
}

/**
 * Writes the human's note as the next free JOB/rework-<n>.md, runs `rework` with it and removes it
 * again when rework refuses (a lead treats a rework-<n>.md without `done` as work).
 * @param {Ctx} ctx @param {string} repo @param {string} job @param {string} note @param {Record<string, unknown>} values
 */
async function rework(ctx, repo, job, note, values) {
  const folder = await irregularJobDir(repo, job);
  if (folder) throw new FactoryError(`${folder} ${NOT_A_FOLDER}: replace it with a real folder, then answer again`, 3);
  // Created exclusively: the catch below removes only this call's own file, never the lead's.
  const file = await createNumbered(join(repo, "factory/jobs", job), "rework-", `${note}\n`);
  try {
    const r = await runCommand(ctx, "rework", [job, file], values);
    const rel = `JOB/${file.split("/").pop()}`;
    return { ran: `factory rework ${job} ${rel}${values.design ? ` --design ${values.design}` : ""}`, data: r.data };
  } catch (e) {
    await rm(file, { force: true });
    throw e;
  }
}

/**
 * A derived question: the option checked against what it offers now, then the manager's command.
 * @param {Ctx} ctx @param {string} repo @param {string} id @param {string[]} words @param {string|null} note @param {Record<string, unknown>} values
 */
async function answerDerived(ctx, repo, id, words, note, values) {
  const board = await readBoard(repo);
  const q = (await deriveQuestions(ctx, repo, board, ctx.now())).find((x) => x.id === id);
  if (!q) {
    const job = board.jobs.find((j) => j.id === id.split(":")[0]);
    const now = job ? ` (${job.id} is ${job.stage}${job.waitingFor ? `, waiting for ${job.waitingFor}` : ""})` : "";
    throw new FactoryError(`no open question ${id}${now}: already answered or never asked – factory questions lists the open ones`, 3);
  }
  if (q.chatOnly) throw new FactoryError(`${id} has no options: answer it in the chat (the manager runs the command)`, 3);
  const option = pickOption(q, words);
  const label = option.label;
  if (option.note === "required" && !note) throw new FactoryError(`${label} needs a note: factory answer ${id} ${label} --note "<what to change>"`, 2);
  if (option.note === "none" && note) throw new FactoryError(`${label} takes no note: send the note with Rework`, 2);
  const isDesignRework = q.kind === "Design pick" && label === "Rework";
  if (option.rest.length && !isDesignRework) throw new FactoryError(`usage: ${USAGE}`, 2);
  const answer = note ? `${label}: ${note}` : label;
  const job = /** @type {string} */ (q.job);
  const who = { night: values.night, human: values.human };
  const about = id.startsWith("setup:") ? null : board.jobs.find((j) => j.id === job);
  if (about) answerAs(board, about, values, ctx);
  else if (nightReason(values) !== null) throw new FactoryError(`${id}: a setup is the human's to run, it stands in the report`, 3);
  // approve and rework check it again inside the board lock: a second answer changes nothing.
  const waiting = board.jobs.find((j) => j.id === job)?.waitingFor ?? "";
  /** @type {{ran: string|null, data: object, file?: string}} */
  let done;
  if (id.startsWith("setup:")) {
    const component = id.slice("setup:".length);
    if (label === "Run") {
      const r = await runCommand(ctx, "prepare", [], { component: [component] });
      done = { ran: `factory prepare --component ${component}`, data: r.data };
    } else {
      await updateBoard(repo, (b) => {
        if (!b.pendingSetups.some((p) => p.component === component)) throw new FactoryError(`already answered: ${id}`, 3);
        b.pendingSetups = b.pendingSetups.filter((p) => p.component !== component);
      });
      done = { ran: null, data: {} };
    }
  } else if (q.kind === "Design pick" && label === "Change") {
    const folder = await irregularDesignDir(repo, job);
    if (folder) throw new FactoryError(`${folder} ${NOT_A_FOLDER}: replace it with a real folder, then answer again`, 3);
    if (nightReason(values) !== null) await updateBoard(repo, (b) => {
      const j = b.jobs.find((x) => x.id === job);
      if (j && answerAs(b, j, values, ctx) === "manager") recordDecision(b, job, q.kind.toLowerCase(), answer, values, ctx);
    });
    const file = await createNumbered(designDir(repo, job), "notes-", `${note}\n`);
    done = { ran: null, data: {}, file: `JOB/design/${file.split("/").pop()}` };
  } else if (q.kind === "Design pick" && label !== "Rework") {
    const r = await runCommand(ctx, "approve", [job], { design: label, expectWaiting: waiting, ...who });
    done = { ran: `factory approve ${job} --design ${label}`, data: r.data };
  } else if (isDesignRework) {
    const letters = q.options.filter((o) => o.note === "none").map((o) => o.label);
    const v = option.rest.join(" ").toUpperCase();
    if (option.rest.length !== 1 || !letters.includes(v))
      throw new FactoryError(`Rework needs the artboard to build: factory answer ${id} Rework <${letters.join("|")}> --note "<what to change>"`, 2);
    done = await rework(ctx, repo, job, /** @type {string} */ (note), { design: v, expectWaiting: waiting, ...who });
  } else if (q.kind === "Diagnosis check" && label !== "Rework") {
    const fix = label === "No fix" ? NO_FIX : label.replace("Fix ", "");
    const r = await runCommand(ctx, "approve", [job], { fix, expectWaiting: waiting, ...who });
    done = { ran: `factory approve ${job} --fix ${fix}`, data: r.data };
  } else if (label === "Approve") {
    const r = await runCommand(ctx, "approve", [job], { expectWaiting: waiting, ...who });
    done = { ran: `factory approve ${job}`, data: r.data };
  } else {
    done = await rework(ctx, repo, job, /** @type {string} */ (note), { expectWaiting: waiting, ...who });
  }
  // A design Change needs the manager to run the designer again: a turn at once.
  const managerTurn = autoOn(await readBoard(repo)) || (q.kind === "Design pick" && label === "Change");
  const warning = warningOf(done.data);
  const what = done.ran ?? (done.file ? `wrote ${done.file}` : "nothing ran");
  return { data: { id, answer, ran: done.ran, managerTurn, ...(done.file ? { file: done.file } : {}), ...warning },
    text: [`${id}: ${answer} (${what})`, ...(warning.warning ? warning.warning.split("\n").map((w) => `warning: ${w}`) : [])].join("\n") };
}

register("answer", {
  summary: "The human answers an open question (factory questions): a q<n> goes to its asker, a decision runs the manager's command",
  usage: USAGE,
  options: { note: { type: "string" }, resend: { type: "boolean" }, ...WHO },
  async run(ctx, { positionals: [id, ...words], values }) {
    const resend = values.resend === true;
    const note = typeof values.note === "string" && values.note.trim() ? values.note.trim() : null;
    if (!id || (resend ? words.length || note : !words.length)) throw new FactoryError(`usage: ${USAGE}`, 2);
    if (resend && !/^q\d+$/.test(id)) throw new FactoryError("--resend only works for a q<n> question", 2);
    if (note && note.length > LIMITS.text) throw new FactoryError(`the note is over ${LIMITS.text} characters: make it shorter`, 2);
    const repo = await repoRoot(ctx);
    await assertManager(ctx, repo, "factory answer");
    nightReason(values);
    await closeNight(ctx, repo);
    return /^q\d+$/.test(id) ? answerAsked(ctx, repo, id, words, note, resend, values) : answerDerived(ctx, repo, id, words, note, values);
  },
});
