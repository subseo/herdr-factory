// @ts-check
// PreToolUse hook of the factory: denies a Bash command that runs `git push`. Claude Code also has
// the deny rules in .claude/settings.json; pi (through pi-code) has no permission rules but runs
// this hook with Claude's decision fields, and Codex runs it from the main checkout's
// .codex/hooks.json, so it guards all three harnesses. It reads the command with a
// small shell-word splitter: quoted text is one word, so `git commit -m "push"` passes.
// It fails closed: a command it can't read (the parser throws, or nests too deep) is denied. Only
// unreadable hook input passes (prints nothing), so a broken event never blocks an agent.
// In a worktree of the factory it also denies tests in a shell loop or with --repeat-each: they would run
// outside the machine's slots and without a time limit. This second rule is best effort: a form it
// does not know passes, and so does an error in it. It stops the habit, not a determined agent.
// A third rule denies, in every session, the few commands that hit far more processes than the agent started: on
// 2026-12-26 a `kill -- -$g` with a list in $g ended every session of the human. It is best effort like the second.

import { statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const REASON = "The factory never pushes: git push is for the human.";
const LOOP = "Test loops run in a slot with a time limit. One test n times: factory test <job> --repeat <n> -- <test command>. Anything else: factory test <job> -- '<the loop, each test without a pipe and with || exit 1 behind it>'. In a task worktree add --task <task>.";
// The third rule's reasons: each names the right form, so the agent goes on by itself.
const GROUP = 'This can end every process of the human. Put the target in quotes: kill -TERM -- "-$g", with the group from g=$(ps -o pgid= -p "$pid" | tr -d " ").';
const EVERYTHING = 'The target -1 is every process of the human. Name yours: kill "$pid", or its group: kill -TERM -- "-$g".';
const LIST_ALL = 'With an empty variable ps lists every process of the human. Write ps -o pgid= -p "$pid".';
const BY_NAME = 'This also hits other jobs and projects. End only what you started: kill "$pid" with the pid from $!, pkill -P "$pid", or pkill -f with a pattern only yours has.';
const SESSION = "The session and the machine are the human's. Say in your report what you need and why.";
// git's global options that take the next word as their value (unless written with `=`).
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);
// Words in front of a command that run the rest as a command.
const WRAPPERS = new Set(["env", "command", "builtin", "exec", "nohup", "time", "sudo", "nice", "xargs", "timeout"]);
const KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "{", "!"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SEPARATORS = new Set([";", "&", "|", "\n", "(", ")"]);
// Characters that end a heredoc delimiter word.
const WORD_END = /[\s;&|()<>]/;
// What a `$(…)` or backtick leaves in its word: its output is unknown, its text is checked on its own.
const SUBSTITUTION = "$()";
// Reserved words that can stand in front of a command or another reserved word (`fi done`).
const RESERVED = new Set([...KEYWORDS, "time", "fi", "esac", "}", "done"]);
// Options of the push rule's wrappers that take the next word as their value (numbers are left out anyway).
const WRAPPER_VALUE_OPTIONS = new Set(["-u", "-g", "-s", "-C", "-I", "-d", "-a"]);
// Programs that run tests whatever follows. Their names are plain words too (`pip install pytest`), so
// they count only where a command starts or behind a launcher.
const PROGRAM = "(vitest|jest|pytest)( |$)";
const TEST_PROGRAM = new RegExp(`^${PROGRAM}`);
const RUN_PROGRAM = new RegExp(`^run ${PROGRAM}`);
const PACKAGE_TEST = new RegExp(`^(run )?(test|e2e)(:| |$)|^((exec|dlx|x|run) )?${PROGRAM}`);
// Runners and launchers, which count at any word. `test` reads the first two words behind them, options left
// out; `values`: the options that take the next word as their value.
/** @type {Map<string, {test: RegExp, values: string[]}>} */
const TEST_RUNNERS = new Map([
  ["cargo", { test: /^(test|t|nextest)( |$)/, values: ["--config", "--color", "-C", "-Z"] }],
  ["go", { test: /^test( |$)/, values: ["-C"] }],
  ["playwright", { test: /^test( |$)/, values: [] }],
  ["pnpm", { test: PACKAGE_TEST, values: ["--dir", "-C", "--filter", "-F", "--filter-prod", "--reporter", "--loglevel"] }],
  ["npm", { test: PACKAGE_TEST, values: ["--prefix", "--workspace", "-w", "--loglevel"] }],
  ["yarn", { test: PACKAGE_TEST, values: ["--cwd"] }],
  ["bun", { test: PACKAGE_TEST, values: ["--cwd", "--filter", "-F"] }],
  ["npx", { test: TEST_PROGRAM, values: ["-p", "--package"] }],
  ["bunx", { test: TEST_PROGRAM, values: [] }],
  ["uv", { test: RUN_PROGRAM, values: ["--project", "--directory", "--with", "--python", "-p", "--extra", "--group", "--package", "--env-file"] }],
  ["poetry", { test: RUN_PROGRAM, values: ["--directory", "-C", "--project", "-P"] }],
  ["python", { test: TEST_PROGRAM, values: ["-W", "-X"] }],
  ["python3", { test: TEST_PROGRAM, values: ["-W", "-X"] }],
]);
// With one of these a test command only lists or builds.
const NO_RUN = new Set(["--no-run", "--list", "--collect-only", "--co", "--help"]);

// Programs whose arguments are only text: `pgrep -f pytest` waits for a test, it runs none.
const TEXT_PROGRAMS = new Set(["pgrep", "pkill", "grep", "egrep", "fgrep", "rg", "echo", "printf", "ls", "which", "cat", "head", "tail"]);

// What can hold more than one word outside of quotes: $name, ${…}, $1, $@, $*. The others ($!, $$, $?, $#) are one number, or nothing.
const EXPANSION = /[A-Za-z0-9_{@*]/;
// ps options that take the next word as their value: long ones, a group whose first letter with a value is its last (-eo fmt;
// -oargs has its value already), and the BSD groups without a dash (axo fmt).
const PS_VALUE_OPTION = /^(-[^-opCuUgGtsOqk]*[opCuUgGtsOqk]|[^\W\d_opUtkqO]*[opUtkqO]|--(quick-pid|pid|ppid|sid|[Uu]ser|[Gg]roup|tty|format|sort|cols|columns|width|rows|lines))$/;
// What says which processes pkill may take, beside a name. A signal (-HUP, -9) is none of them.
const PKILL_SCOPE = /^(-[A-Za-z]*[fPgstF]|--(full|parent|pgroup|session|terminal|pidfile)(=|$))/;
const SIGNAL_OPTION = /^-(\d+|(?!P\d)(SIG)?[A-Z][A-Z0-9+]+)$/;
const POWER_PROGRAMS = new Set(["reboot", "shutdown", "poweroff", "halt"]);
const SESSION_VERB = /^(exit|reboot|soft-reboot|poweroff|halt|suspend|hibernate|kexec|terminate-.*|kill-.*)$/;

/**
 * Index of the `close` character that ends a backtick or a `$'…'` opened before i (a backslash
 * escapes it), or the end of the line. @param {string} line @param {number} i @param {string} close
 * @returns {number}
 */
function closeEscaped(line, i, close) {
  for (; i < line.length; i++) { if (line[i] === "\\") i++; else if (line[i] === close) return i; }
  return line.length;
}

/** Index of the `'` that ends a single quote opened before i (nothing escapes it), or the end of the line. @param {string} line @param {number} i */
function closeSingle(line, i) {
  const end = line.indexOf("'", i);
  return end < 0 ? line.length : end;
}

/** Index of the newline that ends a `#` comment at i, or the end of the line. @param {string} line @param {number} i */
function commentEnd(line, i) {
  const end = line.indexOf("\n", i);
  return end < 0 ? line.length : end;
}

/** Index of the `"` that closes one opened before i. @param {string} line @param {number} i @returns {number} */
function closeQuote(line, i) {
  for (; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\") i++;
    else if (ch === '"') return i;
    else if (ch === "`") i = closeEscaped(line, i + 1, "`");
    else if (ch === "$" && line[i + 1] === "(") i = closeParen(line, i + 2);
  }
  return line.length;
}

/**
 * A heredoc operator `<<` or `<<-`: its delimiter word (quotes removed) and where the word ends.
 * @typedef {object} Heredoc
 * @property {string} delimiter
 * @property {boolean} quoted a quoted delimiter: the body is plain text, no `$(…)` runs
 * @property {boolean} tabs `<<-`: leading tabs of the body lines are stripped
 * @property {number} end the index after the delimiter word
 */

/** The heredoc whose `<<` is at i. @param {string} line @param {number} i @returns {Heredoc} */
function readHeredoc(line, i) {
  const tabs = line[i + 2] === "-";
  let j = i + (tabs ? 3 : 2);
  while (line[j] === " " || line[j] === "\t") j++;
  let delimiter = "";
  let quoted = false;
  for (; j < line.length && !WORD_END.test(line[j]); j++) {
    const ch = line[j];
    if (ch === "'" || ch === '"') {
      const end = line.indexOf(ch, j + 1);
      delimiter += line.slice(j + 1, end < 0 ? line.length : end);
      quoted = true;
      j = end < 0 ? line.length : end;
    } else if (ch === "\\") { delimiter += line[j + 1] ?? ""; quoted = true; j++; }
    else delimiter += ch;
  }
  return { delimiter, quoted, tabs, end: j };
}

/**
 * @typedef {object} Bodies
 * @property {number} end the newline after the last delimiter line, the index right after the delimiter on an EOF) line, or the end of the line
 * @property {string[]} bodies the bodies of heredocs with an unquoted delimiter
 */

/**
 * Skips the bodies of the heredocs opened on the line that ends at the newline `nl`: whole lines up
 * to each delimiter line, no quotes read in them. Returns the newline after the last delimiter line
 * and the bodies whose `$(…)` and backticks the shell runs (unquoted delimiter). Empties `heredocs`.
 * A line `EOF)` or `EOF )` also ends a body (as inside $(…)); then end is the index right after the
 * delimiter, so the caller reads the ) next. Without a delimiter line it skips nothing and returns `nl`.
 * @param {string} line @param {number} nl @param {Heredoc[]} heredocs @returns {Bodies}
 */
function skipBodies(line, nl, heredocs) {
  /** @type {string[]} */
  const bodies = [];
  let at = nl;
  let found = true;
  for (const h of heredocs) {
    const from = at + 1;
    found = false;
    while (!found && at < line.length) {
      const start = at + 1;
      const stop = line.indexOf("\n", start);
      at = stop < 0 ? line.length : stop;
      const text = line.slice(start, at);
      const body = h.tabs ? text.replace(/^\t+/, "") : text;
      found = body === h.delimiter;
      // Inside $(…) bash also ends the body at `EOF)` or `EOF )`: go on right after the delimiter,
      // so the caller reads the `)` next.
      const closes = !found && body.startsWith(h.delimiter) && /^[ \t]*\)/.test(body.slice(h.delimiter.length));
      if (closes) { found = true; at = start + text.length - body.length + h.delimiter.length; }
      if (found && !h.quoted) bodies.push(line.slice(from, start));
      if (closes) { heredocs.length = 0; return { end: at, bodies }; }
    }
    if (!found) break;
  }
  heredocs.length = 0;
  // No delimiter line: bash did not read it as a heredoc (`1 << 2`). Skip nothing, so the lines
  // after it are read as commands; denying too much is fine here.
  return found ? { end: at, bodies } : { end: nl, bodies: [] };
}

/** Index of the `)` that closes a `$(` opened before i. @param {string} line @param {number} i @returns {number} */
function closeParen(line, i) {
  let depth = 1;
  /** @type {Heredoc[]} */
  const heredocs = [];
  for (; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\\") i++;
    else if (ch === "'") i = closeSingle(line, i + 1);
    else if (ch === '"') i = closeQuote(line, i + 1);
    else if (ch === "`") i = closeEscaped(line, i + 1, "`");
    else if (ch === "$" && line[i + 1] === "(") i = closeParen(line, i + 2);
    // A comment starts with # at the start of a word and runs to the newline.
    else if (ch === "#" && /[\s;&|()]/.test(line[i - 1] ?? " ")) i = commentEnd(line, i) - 1;
    else if (ch === "<" && line[i + 1] === "<" && line[i + 2] === "<") i += 2;
    else if (ch === "<" && line[i + 1] === "<") {
      const h = readHeredoc(line, i);
      heredocs.push(h);
      i = h.end - 1;
    } else if (ch === "\n" && heredocs.length) i = skipBodies(line, i, heredocs).end - 1;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i;
  }
  return line.length;
}

/** Adds the `$(…)` and backtick command lines of a heredoc body to `out`. @param {string} body @param {string[]} out */
function bodySubstitutions(body, out) {
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "\\") i++;
    else if (ch === "`" || (ch === "$" && body[i + 1] === "(")) {
      const from = ch === "`" ? i + 1 : i + 2;
      const end = ch === "`" ? closeEscaped(body, from, "`") : closeParen(body, from);
      out.push(body.slice(from, end));
      i = end;
    }
  }
}

/** @type {Record<string, string>} */
const ESCAPES = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", v: "\v",
  "\\": "\\", "'": "'", '"': '"', "?": "?" };

/** The text of `$'…'` with bash's escapes decoded, so `$'\x70ush'` reads as push. @param {string} text */
const ansiC = (text) => text.replace(/\\(x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|[0-7]{1,3}|c[\s\S]|[\s\S])/g,
  (/** @type {string} */ all, /** @type {string} */ e) => {
    if (/^[xuU]/.test(e)) {
      // `\x` without hex digits stays as written, as in bash.
      const n = parseInt(e.slice(1), 16);
      return Number.isNaN(n) ? all : String.fromCodePoint(Math.min(n, 0x10ffff));
    }
    if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8) & 0xff);
    if (e.length === 2) return String.fromCharCode(e.charCodeAt(1) & 0x1f);
    return ESCAPES[e] ?? all;
  });

/**
 * @typedef {object} Split
 * @property {string[][]} commands the simple commands, each a list of words
 * @property {string[]} substitutions the command lines inside `$(…)` and backticks
 * @property {boolean[][]} loose for each word of `commands`: an expansion in it stood outside of quotes
 * @property {boolean[]} names for each of `commands`: it runs nothing, it is a function's name or the elements of an array
 * @property {number[]} owners for each substitution the index in `commands` of the command it belongs to
 *   (no such index when it stands without a command)
 */

/**
 * Splits a command line into simple commands, each a list of words, and the command lines of its
 * `$(…)` and backticks (also inside double quotes and unquoted heredocs, as in the shell). A
 * substitution stays part of its word, so `git -C "$(pwd)" push` is still one git command.
 * Redirections and their targets are left out; heredoc bodies are skipped.
 * @param {string} line @returns {Split}
 */
function split(line) {
  /** @type {string[][]} */
  const commands = [];
  /** @type {boolean[][]} */
  const loose = [];
  /** @type {boolean[]} */
  const names = [];
  /** @type {string[]} */
  const substitutions = [];
  /** @type {number[]} */
  const owners = [];
  /** @type {string[]} */
  let words = [];
  /** @type {boolean[]} */
  let marks = [];
  /** @type {string|null} null: no word started */
  let word = null;
  let expands = false;
  let dq = false;
  // The next word is the target of a redirection, not an argument.
  let target = false;
  // Inside `x=(…)`.
  let array = false;
  /** @type {Heredoc[]} */
  const heredocs = [];
  const endWord = () => {
    if (word === null) return;
    if (!target) { words.push(word); marks.push(expands); }
    target = false;
    word = null;
    expands = false;
  };
  const endCommand = (name = false) => {
    endWord();
    target = false;
    if (words.length) { commands.push(words); loose.push(marks); names.push(name || array); }
    words = [];
    marks = [];
  };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1];
    if (ch === "`" || (ch === "$" && next === "(")) {
      const from = ch === "`" ? i + 1 : i + 2;
      const end = ch === "`" ? closeEscaped(line, from, "`") : closeParen(line, from);
      substitutions.push(line.slice(from, end));
      owners.push(commands.length);
      word = (word ?? "") + SUBSTITUTION;
      expands ||= !dq;
      i = end;
    } else if (dq) {
      if (ch === "\\" && next !== undefined) { word += next; i++; }
      else if (ch === '"') dq = false;
      else word += ch;
    } else if (ch === " " || ch === "\t") endWord();
    // A comment runs to the newline, which is then read as usual; quotes and << in it mean nothing.
    else if (ch === "#" && word === null) i = commentEnd(line, i) - 1;
    else if (ch === "\\") {
      if (next !== "\n" && next !== undefined) word = (word ?? "") + next;
      i++;
    } else if (ch === "$" && next === "'") {
      const end = closeEscaped(line, i + 2, "'");
      word = (word ?? "") + ansiC(line.slice(i + 2, end));
      i = end;
    } else if (ch === "'") {
      const end = closeSingle(line, i + 1);
      word = (word ?? "") + line.slice(i + 1, end);
      i = end;
    } else if (ch === '"' || (ch === "$" && next === '"')) {
      // $"…" is a translated string: for this check a double-quoted word.
      if (ch === "$") i++;
      dq = true;
      word ??= "";
    } else if (ch === "<" && next === "<" && line[i + 2] !== "<") {
      endWord();
      const h = readHeredoc(line, i);
      heredocs.push(h);
      i = h.end - 1;
    } else if (ch === "<" || ch === ">") {
      // A file descriptor in front (2>) belongs to the redirection, the word after it is its target.
      if (word !== null && /^\d+$/.test(word)) word = null;
      endWord();
      while (line[i + 1] === "<" || line[i + 1] === ">" || line[i + 1] === "&" || line[i + 1] === "|") i++;
      target = true;
    } else if (ch === "\n" && heredocs.length) {
      endCommand();
      const { end, bodies } = skipBodies(line, i, heredocs);
      for (const b of bodies) bodySubstitutions(b, substitutions);
      while (owners.length < substitutions.length) owners.push(commands.length - 1);
      i = end - 1;
    } else if (ch === "(") {
      const opens = word?.endsWith("=") ?? false;
      endCommand(/^\(\s*\)/.test(line.slice(i, i + 20)));
      array ||= opens;
    } else if (SEPARATORS.has(ch)) {
      endCommand();
      if (ch === ")") array = false;
    }
    else {
      expands ||= ch === "$" && EXPANSION.test(next ?? "");
      word = (word ?? "") + ch;
    }
  }
  endCommand();
  return { commands, loose, names, substitutions, owners };
}

/** @param {string} line @param {number} depth @returns {boolean} */
function runsPush(line, depth = 0) {
  // Nesting this deep is no normal command: deny rather than guess.
  if (depth > 8) return true;
  const { commands, substitutions } = split(line);
  return commands.some((words) => commandPushes(words, depth, true)) || substitutions.some((s) => runsPush(s, depth + 1));
}

/**
 * Whether one simple command pushes.
 * @param {string[]} words @param {number} depth
 * @param {boolean} wrappers false while trying the words after a wrapper (they are all tried already)
 * @returns {boolean}
 */
function commandPushes(words, depth, wrappers) {
  let i = 0;
  while (words[i] !== undefined && (ASSIGNMENT.test(words[i]) || KEYWORDS.has(words[i]))) i++;
  const cmd = words[i];
  if (cmd === undefined) return false;
  if (WRAPPERS.has(cmd)) {
    // Wrapper options can take values (nice -n 10, sudo -u x, timeout -s KILL 60): instead of
    // knowing each, try every later word as the start of the command.
    return wrappers && words.slice(i + 1).some((_, j) => commandPushes(words.slice(i + 1 + j), depth, false));
  }
  const base = cmd.slice(cmd.lastIndexOf("/") + 1);
  if (SHELLS.has(base)) {
    // sh -c '…', bash -lc '…': the word after the option with a c is a command line.
    const c = words.findIndex((w, j) => j > i && /^-[A-Za-z]*c[A-Za-z]*$/.test(w));
    return c > 0 && words[c + 1] !== undefined && runsPush(words[c + 1], depth + 1);
  }
  if (cmd === "eval") return runsPush(words.slice(i + 1).join(" "), depth + 1);
  if (base !== "git") return false;
  i++;
  while (words[i]?.startsWith("-")) {
    const option = words[i];
    const eq = option.startsWith("--") ? option.indexOf("=") : -1;
    const name = eq < 0 ? option : option.slice(0, eq);
    const takesNext = eq < 0 && GIT_VALUE_OPTIONS.has(name);
    const value = eq >= 0 ? option.slice(eq + 1) : takesNext ? words[i + 1] ?? "" : "";
    // An alias can hide push: -c alias.p=push, or --config-env alias.p=VAR whose value we can't see.
    if (name === "-c" && /^alias\./i.test(value) && value.includes("push")) return true;
    if (name === "--config-env" && /^alias\./i.test(value)) return true;
    i += takesNext ? 2 : 1;
  }
  return words[i] === "push";
}

/** @param {string} word a program with or without its path */
const programName = (word) => word.slice(word.lastIndexOf("/") + 1);

/** Index of the word a simple command starts with: behind assignments and wrappers with their options. @param {string[]} words */
function commandStart(words) {
  for (let i = 0; i < words.length; i++) {
    // `command -v x` only asks where x is.
    if (words[i] === "command" && /^-[vV]$/.test(words[i + 1] ?? "")) return -1;
    if (WRAPPER_VALUE_OPTIONS.has(words[i])) i++;
    else if (!ASSIGNMENT.test(words[i]) && !WRAPPERS.has(words[i]) && !/^(-|\d[\d.]*[smhd]?$)/.test(words[i])) return i;
  }
  return -1;
}

/** Whether a runner or launcher at words[i] starts a test. @param {string[]} words @param {number} i */
function startsTest(words, i) {
  const runner = TEST_RUNNERS.get(programName(words[i]));
  if (!runner) return false;
  /** @type {string[]} */
  const next = [];
  for (i++; i < words.length && next.length < 2; i++) {
    if (runner.values.includes(words[i])) i++;
    // An option, or cargo's +toolchain; a lone `-` is a script from stdin.
    else if (!/^[-+]./.test(words[i])) next.push(words[i]);
  }
  return runner.test.test(next.join(" "));
}

/**
 * Whether a command line runs a test in a shell loop, or with --repeat-each.
 * @param {string} line @param {number} depth
 * @param {boolean} inLoop whether the whole line runs in a loop
 * @returns {boolean}
 */
function loopsTest(line, depth = 0, inLoop = false) {
  if (depth > 8) return false;
  const { commands, substitutions, owners } = split(line);
  let open = 0;
  let cases = 0;
  /** @type {boolean[]} whether each command runs in a loop */
  const looped = [];
  for (const words of commands) {
    let i = 0;
    for (; RESERVED.has(words[i]); i++) {
      if (words[i] === "while" || words[i] === "until") open++;
      if (words[i] === "done" && open > 0) open--;
      if (words[i] === "esac" && cases > 0) cases--;
    }
    if (words[i] === "case") cases++;
    looped.push(inLoop || open > 0);
    // `for x in a b` is a list, no command, and the shell reads it once: the loop starts after it.
    if (words[i] === "for" || words[i] === "select") open++;
    // A single word between `case` and `esac` can be a pattern (`vitest|jest)`).
    else if (cases > 0 && words.length === 1) continue;
    else if (repeatsTest(words.slice(i), depth, looped[looped.length - 1])) return true;
  }
  return substitutions.some((s, n) => loopsTest(s, depth + 1, looped[owners[n]] ?? inLoop));
}

/**
 * Whether one simple command runs a test in a loop or with --repeat-each. What stands in front of a
 * runner can be anything (`timeout 60`, `pnpm exec`, a script or a shell function), so every word is
 * tried as one. Behind the factory's own command everything passes, that is the way to do it, and
 * so it does behind a program that takes only text.
 * @param {string[]} words @param {number} depth @param {boolean} inLoop @returns {boolean}
 */
function repeatsTest(words, depth, inLoop) {
  const repeatEach = words.findLastIndex((w) => /^--repeat-each(=|$)/.test(w));
  const noRun = words.findLastIndex((w) => NO_RUN.has(w));
  const start = commandStart(words);
  let shell = false;
  for (let i = 0; i < words.length; i++) {
    const name = programName(words[i]);
    if (name === "factory" || TEXT_PROGRAMS.has(name)) return false;
    if (SHELLS.has(name)) shell = true;
    // sh -c '…', bash -lc '…': the next word is a command line.
    if (shell && /^-[A-Za-z]*c[A-Za-z]*$/.test(words[i]) && loopsTest(words[i + 1] ?? "", depth + 1, inLoop)) return true;
    const runsTest = startsTest(words, i) || (i === start && TEST_PROGRAM.test(name));
    if (runsTest && (inLoop || i < repeatEach) && i > noRun) return true;
  }
  return false;
}

/**
 * Why a command line must not run: it can hit processes the agent did not start, or ends the session. Null when it may.
 * @param {string} line @param {number} depth @returns {string|null}
 */
function signalReason(line, depth = 0) {
  if (depth > 8) return null;
  const { commands, loose, names, substitutions } = split(line);
  let cases = 0;
  // Between `[[` and `]]`: the | and ( ) of a regular expression are no commands.
  let inTest = false;
  for (const [n, words] of commands.entries()) {
    let i = 0;
    for (; RESERVED.has(words[i]); i++) if (words[i] === "esac" && cases > 0) cases--;
    if (words[i] === "case") cases++;
    inTest ||= words[i] === "[[";
    if (inTest) { inTest = !words.includes("]]"); continue; }
    // A single word between `case` and `esac` can be a pattern (`stop|halt)`).
    if (names[n] || (cases > 0 && words.length === 1)) continue;
    const start = commandStart(words.slice(i));
    if (start < 0) continue;
    const reason = commandReason(words.slice(i + start), loose[n].slice(i + start), depth);
    if (reason) return reason;
  }
  for (const s of substitutions) {
    const reason = signalReason(s, depth + 1);
    if (reason) return reason;
  }
  return null;
}

/** The same for one simple command that starts with its program. @param {string[]} words @param {boolean[]} loose @param {number} depth @returns {string|null} */
function commandReason(words, loose, depth) {
  const name = programName(words[0]);
  const args = words.slice(1);
  if (SHELLS.has(name)) {
    const c = args.findIndex((w) => /^-[A-Za-z]*c[A-Za-z]*$/.test(w));
    return c < 0 ? null : signalReason(args[c + 1] ?? "", depth + 1);
  }
  if (name === "eval") return signalReason(args.join(" "), depth + 1);
  if (name === "kill") return killReason(args, loose.slice(1));
  // Here $! counts too: without a job in the background it is empty.
  if (name === "ps") return args.some((w, i) => (loose[i + 1] || w === "$!") && !w.startsWith("-") && !PS_VALUE_OPTION.test(args[i - 1] ?? "")) ? LIST_ALL : null;
  if (name === "killall") return asksOnly(args) || args.some((w) => /^(-l|--list|-V|--version)$/.test(w)) ? null : BY_NAME;
  if (name === "pkill") return asksOnly(args) || args.some((w) => !SIGNAL_OPTION.test(w) && PKILL_SCOPE.test(w)) ? null : BY_NAME;
  if (POWER_PROGRAMS.has(name)) return SESSION;
  if (name === "systemctl" || name === "loginctl") return SESSION_VERB.test(args.find((w) => !w.startsWith("-")) ?? "") ? SESSION : null;
  return null;
}

/** Whether killall or pkill sends signal 0: that only asks whether a process is there. @param {string[]} args */
const asksOnly = (args) => args.some((w, i) => w === "-0" || w === "--signal=0" || (w === "0" && /^(-s|--signal)$/.test(args[i - 1] ?? "")));

/** @param {string[]} args what stands behind `kill` @param {boolean[]} loose @returns {string|null} */
function killReason(args, loose) {
  let i = 0;
  let signal = "";
  // As in bash: the first word with a dash is the signal, every later one a group.
  if (/^(-s|-n|--signal)$/.test(args[0] ?? "")) { signal = args[1] ?? ""; i = 2; }
  else if (args[0]?.startsWith("-") && args[0] !== "--") { signal = args[0].replace(/^(--signal=|-)/, ""); i = 1; }
  if (/^(0|l|L)$/.test(signal)) return null;
  // Several words in `-$g`: the first is taken for the signal, the others for targets.
  if (args.length === 1 && i === 1 && loose[0]) return GROUP;
  if (args[i] === "--") i++;
  if (args.includes("-1", i)) return EVERYTHING;
  return args.some((w, j) => j >= i && loose[j] && w.startsWith("-")) ? GROUP : null;
}

/**
 * Whether a folder is in a worktree of the factory: `.git` is a file there, and its folder is called factory-<job> or
 * factory-<job>-<task> (factory-log.mjs knows them by that name too).
 * @param {string} dir
 */
function inWorktree(dir) {
  for (let at = resolve(dir); ; at = dirname(at)) {
    const git = statSync(join(at, ".git"), { throwIfNoEntry: false });
    if (git || at === dirname(at)) return !!git?.isFile() && basename(at).startsWith("factory-");
  }
}

let input = "";
for await (const chunk of process.stdin) input += chunk;
/** @type {any} */
let event = null;
try { event = JSON.parse(input); } catch { /* unreadable: pass */ }
const command = event?.tool_input?.command;
/** Fails closed: a command the parser can't read is denied. @param {string} c */
const denied = (c) => { try { return runsPush(c); } catch { return true; } };
/**
 * Passes on an error. Only a worktree of the factory counts: in the main checkout and in the human's own
 * worktree there is no job to run the test for.
 * @param {string} c @param {unknown} cwd
 */
const loopDenied = (c, cwd) => { try { return loopsTest(c) && inWorktree(typeof cwd === "string" ? cwd : process.cwd()); } catch { return false; } };
/** Passes on an error, and counts everywhere: the harm is the same in every folder. @param {string} c */
const signalDenied = (c) => { try { return signalReason(c); } catch { return null; } };
if (typeof event?.tool_name === "string" && event.tool_name.toLowerCase() === "bash" && typeof command === "string") {
  const reason = denied(command) ? REASON : signalDenied(command) ?? (loopDenied(command, event.cwd) ? LOOP : null);
  if (reason) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse",
    permissionDecision: "deny", permissionDecisionReason: reason } }));
}
