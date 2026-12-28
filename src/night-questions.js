// factory/night/<run>/questions.md: what the human answers in the evening, before a night run starts.
// Written by the factory-spec-reviewer (mode Night questions), the answers by the manager.

import { section } from "./review-files.js";

export const MAX_QUESTIONS = 10;

/** @typedef {{id: string, text: string, options: string[], recommended: string, features: string, answer: string, line: number, answerLine: number}} NightQuestion */

/** @param {string} text @returns {{questions: NightQuestion[], problems: string[]}} */
export function parseNightQuestions(text) {
  /** @type {(NightQuestion & {has: Set<string>, words: string[]})[]} */
  const found = [];
  /** @type {string[]} */
  const problems = [];
  /** @type {(typeof found)[number]|null} */
  let q = null;
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim(), n = i + 1;
    if (/^##? /.test(line)) { q = null; return; }
    const head = /^###\s+(.+)$/.exec(line)?.[1];
    if (head !== undefined) {
      q = null;
      if (!/^Q\d+$/.test(head)) { problems.push(`line ${n}: "${head}" is no Q<n>`); return; }
      if (found.some((x) => x.id === head)) problems.push(`line ${n}: ${head} is there twice`);
      q = { id: head, text: "", options: [], recommended: "", features: "", answer: "", line: n, answerLine: 0, has: new Set(), words: [] };
      found.push(q);
      return;
    }
    if (!q || !line) return;
    const field = /^(Recommended|Features|Answer):\s*(.*)$/.exec(line);
    if (field) {
      const key = /** @type {"recommended"|"features"|"answer"} */ (field[1].toLowerCase());
      if (key === "answer") q.answerLine = n;
      q[key] = field[2];
      q.has.add(key);
    } else if (q.has.has("answer")) q.answer += `${q.answer ? " " : ""}${line}`;
    else if (/^- /.test(line)) q.options.push(line.slice(2).trim());
    else if (!q.options.length) q.words.push(line);
  });
  for (const x of found) {
    const at = `line ${x.line}: ${x.id}`;
    x.text = x.words.join(" ");
    if (!x.text) problems.push(`${at} has no question text`);
    if (x.options.length < 2 || x.options.length > 4) problems.push(`${at} needs 2 to 4 options, it has ${x.options.length}`);
    if (!x.recommended) problems.push(`${at} has no Recommended: line`);
    if (!x.features) problems.push(`${at} has no Features: line`);
    if (!x.has.has("answer")) problems.push(`${at} has no Answer: line`);
  }
  if (found.length > MAX_QUESTIONS) problems.push(`line ${found[MAX_QUESTIONS].line}: more than ${MAX_QUESTIONS} questions: the rest belongs under ## Assumed`);
  return { questions: found.map(({ has: _has, words: _words, ...rest }) => rest), problems };
}

/** The features the reviewer went through, in lower case (`## Features read`). @param {string} text @returns {Set<string>} */
export const featuresRead = (text) => new Set(section(text, "Features read").map((l) => l.replace(/^- /, "").trim().toLowerCase()));

/**
 * `--decide`: every empty answer becomes the recommended one, in the file, so the leads read one binding text.
 * @param {string} text @returns {{text: string, filled: {id: string, answer: string, text: string}[]}}
 */
export function fillAnswers(text) {
  const lines = text.split("\n");
  const filled = parseNightQuestions(text).questions.filter((q) => !q.answer).map((q) => {
    const answer = `as recommended: ${q.recommended}`;
    lines[q.answerLine - 1] = `Answer: ${answer}`;
    return { id: q.id, answer, text: q.text };
  });
  return { text: lines.join("\n"), filled };
}
