import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../templates/claude/hooks/factory-no-push.mjs", import.meta.url));
const DENY = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
  permissionDecisionReason: "The factory never pushes: git push is for the human." } });

/**
 * Runs the hook like Claude Code and pi-code do: the event as JSON on stdin.
 * @param {object|string} payload @param {string} [cwd] the folder the hook itself runs in
 */
function runHook(payload, cwd) {
  const input = typeof payload === "string" ? payload : JSON.stringify(payload);
  const r = spawnSync(process.execPath, [SCRIPT], { input, cwd, env: { PATH: process.env.PATH ?? "" }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  return r.stdout;
}
/** @param {string} command @param {string} [tool] */
const bash = (command, tool = "Bash") =>
  runHook({ hook_event_name: "PreToolUse", session_id: "s1", tool_name: tool, tool_input: { command } });

// AC21: the commands of the spec, then a few more ways to run git push.
const DENIED = ["git push", "git push origin main", "git -C /x push", "cd x && git push", "git status; git push",
  "git -c a=b push --force",
  "git status | git push", "(git push)", "x=$(git push)", "echo `git push`", 'echo "$(git push)"', "git status\ngit push",
  "GIT_SSH=x git push", "/usr/bin/git push", "git --git-dir /x/.git push", "git --work-tree=/x push",
  "sh -c 'git push'", 'bash -lc "cd x && git push"', "env -i git push", "if true; then git push; fi",
  "eval git push", "git \\\n  push",
  // Round 1: a substitution is part of its word, so the git command around it stays one command.
  'git -C "$(pwd)" push', "git -C $(git rev-parse --show-toplevel) push", "git -C `pwd` push",
  'git --git-dir="$(pwd)/.git" push', 'git -C "$(dirname "$(pwd)")" push', "timeout 60 git push",
  'echo "a $(git push) b"', "x=`git push`",
  // Round 3: heredoc bodies are not shell code, an apostrophe in them hides nothing.
  "git commit -m \"$(cat <<'EOF'\nWe don't push.\nEOF\n)\" && git push",
  "git commit -m \"$(cat <<'EOF'\n…don't…\nEOF\n)\"\ngit push",
  "git commit -F - <<'EOF'\nit's done\nEOF\ngit push origin main",
  "cat <<-EOF\n\tit's\n\tEOF\ngit push", "cat <<EOF\n$(git push)\nEOF", "cat <<EOF; git push\nit's\nEOF",
  // Wrapper options with a value, redirections, aliases, $'…' and $"…".
  "nice -n 10 git push", "env -u FOO git push", "sudo -u x git push", "timeout -s KILL 60 git push",
  "sudo -u x bash -c 'git push'", "git push>/dev/null", "git push 2>&1", "git 2>/dev/null push", "git >x push",
  "git -c alias.p=push p", "git -c 'alias.p=!git push' p", "git -c Alias.p=push p", "git --config-env alias.p=FOO p",
  "git --config-env=alias.p=FOO p", "git $'push'", 'git $"push"', "git $'\\x70ush'", "git $'pu\\163h'",
  // Round 4: fail closed on escapes without hex digits; comments; a << that is no heredoc.
  "echo $'\\x'; git push", "echo $'\\U'; git push",
  'git commit -m "wip" # don\'t forget\ngit push origin main', "echo hi # don't\ngit push", "x=$(echo a # it's\n); git push",
  "(( x = 1 << 2 ))\ngit push", "for ((i=0; i<<1; i++)); do :; done\ngit push", "echo $[1<<2]\ngit push",
  "echo ${x//<</y}\ngit push", "x=$(cat <<EOF\nhi\nEOF)\ngit push",
  // Round 5: inside $(…) bash also ends a heredoc at `EOF)` or `EOF )`.
  "git commit -m \"$(cat <<'EOF'\nFix the parser.\n\nIt doesn't skip comments.\nEOF)\" && git push",
  "git commit -m \"$(cat <<EOF\nIt's done\nEOF)\"; git push origin main", "x=$(cat <<EOF\ndon't\nEOF)\ngit push",
  "git commit -m \"$(cat <<'EOF'\nIt's done\nEOF )\" && git push", "git commit -m \"$(cat <<-'EOF'\n\tit's\n\tEOF)\"; git push"];
const ALLOWED = ["git status", "git log --oneline", "git pull", 'echo "git pushed"', 'git commit -m "push"',
  "git commit -m 'git push'", "echo git push", "gitk push", "git stash push -m x", "ls # nothing", "",
  'git -C "$(pwd)" status', "git log $(git rev-parse HEAD) --oneline", "timeout 60 git status", 'echo "$(date) push"',
  "git commit -m \"$(cat <<'EOF'\nWe don't push yet.\n\nThe human does.\nEOF\n)\"", "cat <<'EOF'\n$(git push)\nEOF",
  "nice -n 10 git status", "git status >/dev/null", "git -c alias.st=status st", "git -c user.name=push commit",
  "git commit -m $'line one\\nline two'", "echo $'git push'", "cat <<< 'git push'",
  // bash keeps \u without hex digits as written: this runs `git \upush`, not a push.
  "echo $'\\x'", "git $'\\u'push", "git status # it's fine", "echo $# a#b push", "git status # git push",
  "git commit -m \"$(cat <<'EOF'\nIt's done\nEOF)\"", "x=$(cat <<EOF\nhi\nEOF)\necho ok",
  "git commit -m \"$(cat <<'EOF'\nIt's done, git push later\nEOF)\""];

for (const command of DENIED) test(`AC21 denies ${JSON.stringify(command)}`, () => assert.equal(bash(command), DENY));
for (const command of ALLOWED) test(`AC21 allows ${JSON.stringify(command)}`, () => assert.equal(bash(command), ""));

test("AC21 pi-code's lower-case bash tool is checked too", () => assert.equal(bash("git push", "bash"), DENY));
test("AC21 other tools pass", () => assert.equal(runHook({ tool_name: "Write", tool_input: { content: "git push" } }), ""));
test("AC21 unreadable input passes: the deny rules still cover Claude", () => {
  assert.equal(runHook("{not json"), "");
  assert.equal(runHook({ tool_name: "Bash" }), "");
  assert.equal(runHook("null"), "");
});
test("AC21 a command the parser can't read is denied (fail closed)", () => {
  // 50,000 nested $( overflow the parser's stack: it throws, and the hook denies instead of erroring.
  assert.equal(bash(`echo ${"$(".repeat(50000)}`), DENY);
});

test("codex: a Bash event with Codex's extra fields is denied the same way", () => {
  assert.equal(runHook({ session_id: "s", turn_id: "t", hook_event_name: "PreToolUse", model: "gpt", permission_mode: "default",
    cwd: "/w", tool_name: "Bash", tool_input: { command: "git push origin x" }, tool_use_id: "u" }), DENY);
});

// Part 3 of the check queues, AC19: test loops belong into a slot. Only in a worktree of the factory: `.git` is a file, and the folder is called factory-<job>.
const DENY_LOOP = JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
  permissionDecisionReason: "Test loops run in a slot with a time limit. One test n times: factory test <job> --repeat <n> -- <test command>. "
    + "Anything else: factory test <job> -- '<the loop, each test without a pipe and with || exit 1 behind it>'. In a task worktree add --task <task>." } });
const LOOPS = ["for i in 1 2 3; do cargo test -p x --test y 2>&1 | tail -1; done", "for i in $(seq 8); do cargo test; done; git status",
  "for n in {1..10}; do cargo +nightly test -q || break; done",
  "for t in ac4 ac15; do\n  cargo test --test buckets $t\ndone", "while cargo nextest run; do :; done",
  "until pnpm --dir ui e2e a.spec.ts; do sleep 1; done",
  "for v in a b; do unshare -rn bash x.sh $v pnpm exec playwright test a; done", "for i in 1 2; do t pnpm run test:unit; done",
  "for i in 1; do for k in 2; do :; done; pytest -q; done",
  "hc run --bg --name tests-x -- bash -c \"for i in 1 2 3; do cargo test; done > b.log\"",
  "(cd ui && npx playwright test a --repeat-each 40)", "pnpm e2e a.spec.ts --repeat-each=15 | tail -2"];
const FREE = ["cargo test --workspace", "pnpm --dir ui e2e a.spec.ts",
  "while pgrep -f \"cargo test\" >/dev/null; do sleep 3; done; cargo test -p x",
  "for f in a b; do sed -i s/x/y/ $f; done && cargo test", "(for i in {1..8}; do pnpm lint; done) & pnpm e2e",
  "for f in a b; do pnpm exec prettier --write e2e; done",
  "factory test 001-a --repeat 20 -- cargo test x", "factory test 001-a -- 'for t in a b; do cargo test $t; done'",
  "hc run --bg --name t -- factory test 001-a -- pnpm e2e a --repeat-each 40",
  "git commit -m 'for i in 1 2; do cargo test; done'", "cat > run.sh <<'E'\nfor i in 1 2; do cargo test; done\nE",
  "for i in 1 2; do grep -rn 'cargo test' src; done"];
// More ways to write a loop: what is inside it, and where it ends.
const MORE_LOOPS = ["for i in 1 2; do out=$(cargo test 2>&1 | tail -1); echo \"$out\"; done", "while ! out=`pytest -q`; do sleep 1; done",
  "for i in 1 2; do bash -c 'cd ui && npx vitest run'; done", "time for i in 1 2; do go test ./...; done",
  "for ((i=0; i<3; i++)); do npm test; done", "select t in a b; do yarn test $t; done", "for i in 1 2; do cat <<E\n$(cargo t)\nE\ndone",
  "for i in 1 2; do if [ -f a ]; then a; else jest; fi done", "x=$(for i in 1 2; do cargo test; done)",
  "for i in 1 2; do cargo --config net.offline=true -q test; done", "for i in 1 2; do npm --prefix ui run --silent test; done",
  "for i in 1 2; do ./node_modules/.bin/vitest run; done"];
const MORE_FREE = ["for t in $(cargo test -- --list); do echo $t; done", "for i in 1 2; do for r in pytest jest; do echo $r; done; done",
  "while read -r l; do echo \"$l\"; done < <(cargo test -- --list)", "cargo test | while read -r l; do echo \"$l\"; done",
  "for i in 1 2; do if a; then b; fi done; cargo test", "for i in 1; do for k in 2; do :; done done; cargo test",
  "for i in 1 2; do cargo run -- test; done", "for i in 1 2; do pnpm -s eslint e2e; done", "echo done; echo for; cargo test",
  "while ! factory test 001-a -- pytest; do sleep 9; done", "bash -c 'for i in 1 2; do ls; done'; bash -c 'cargo test'"];

// A program whose arguments are only text runs no test: the first three wait for one or search for its name.
const TEXT_FREE = ["while pgrep -f pytest >/dev/null; do sleep 3; done", "for f in a b; do grep -n vitest $f; done",
  "for i in 1 2; do timeout 5 ls node_modules/.bin/vitest; done", "until ! /usr/bin/pgrep -x jest; do sleep 1; done",
  `for i in 1 2; do ${["pgrep", "pkill -f", "grep", "egrep", "fgrep", "rg", "echo", "printf", "ls", "which", "cat", "head", "tail"]
    .map((p) => `${p} pytest`).join("; ")}; done`, "echo pnpm e2e --repeat-each 5"];
// It hides only its own arguments, not another command of the loop or what the shell runs for it.
const TEXT_LOOPS = ["for i in 1 2; do pytest -q | tail -1; done", "for i in 1 2; do echo $i; pytest -q; done",
  "for i in 1 2; do echo \"$(cargo test)\"; done", "for i in 1 2; do bash -c 'echo $0; pytest -q' echo; done",
  "echo \"$(pnpm e2e --repeat-each 5)\""];
// vitest, jest and pytest are also plain words: they count where a command starts or behind a launcher. The last
// lines: a test command that only lists or builds.
const WORD_FREE = ["while pidof pytest; do sleep 2; done", "until ! killall -0 pytest; do sleep 1; done",
  "for d in . ui; do [ -x $d/node_modules/.bin/vitest ] && echo $d; done",
  "for x in a b; do case $x in pytest) echo 1;; esac; done", "for x in a b; do case $x in a) :;; vitest|jest) echo 1;; pytest) echo 2;; esac; done",
  "for d in ui web; do pnpm --dir $d add -D vitest; done", "for d in a b; do pip install -q pytest; done",
  "for d in a b; do python3 -m pip install pytest; uv add pytest; done", "until command -v pytest; do sleep 1; done",
  "for d in a b; do rm -rf $d/node_modules/.cache/vitest; done", "for d in a b; do timeout 5 find $d -name vitest; done",
  "for c in a b; do cargo test -p $c --no-run; done", "for c in a b; do pnpm exec playwright test --list $c; done",
  "for c in a b; do pytest --collect-only $c; pytest --co $c; npx jest --help; done", "pnpm e2e a --repeat-each=3 --list"];
const WORD_LOOPS = ["for i in 1 2; do timeout 60 pytest -q; done", "for i in 1 2; do FOO=1 uv run --project api pytest -q; done",
  "for i in 1 2; do python3 -m pytest x; done", "for i in 1 2; do pnpm --dir ui exec vitest run a; done",
  "for i in 1 2; do ./node_modules/.bin/vitest run a; done", "for i in 1 2; do npx jest a; done",
  "for i in 1 2; do sudo -u x nice -n 10 env -u A B=1 timeout -s KILL 5m jest; done", "for i in 1 2; do time -p pytest; done",
  "for i in 1 2; do t yarn vitest; done", "for i in 1 2; do hc run -- .venv/bin/python -m pytest; done",
  "for i in 1 2; do case $i in 1) pytest -q;; esac; done", "for i in 1 2; do case $i in 1) :;; esac; pytest; done",
  "for i in 1 2; do cargo test -- --list; cargo test; done"];

/** A folder below a new temp folder whose `.git` is a file, as in a linked worktree, or a folder. @param {"file"|"folder"|"none"} git @param {string} [name] */
function checkout(git, name = "factory-001-a") {
  const dir = join(mkdtempSync(join(tmpdir(), "fx-hook-")), name);
  mkdirSync(dir);
  if (git === "file") writeFileSync(join(dir, ".git"), "gitdir: /x/.git/worktrees/a\n");
  if (git === "folder") mkdirSync(join(dir, ".git"));
  return dir;
}
const worktree = checkout("file");
const mainCheckout = checkout("folder");
/** @param {string} command @param {string} cwd */
const bashIn = (command, cwd) => runHook({ hook_event_name: "PreToolUse", cwd, tool_name: "Bash", tool_input: { command } });

for (const command of [...LOOPS, ...MORE_LOOPS, ...TEXT_LOOPS, ...WORD_LOOPS]) test(`AC19 denies the test loop ${JSON.stringify(command)}`, () => assert.equal(bashIn(command, worktree), DENY_LOOP));
for (const command of LOOPS) test(`AC19 allows it in the main checkout ${JSON.stringify(command)}`, () => assert.equal(bashIn(command, mainCheckout), ""));
for (const command of [...FREE, ...MORE_FREE, ...TEXT_FREE, ...WORD_FREE]) test(`AC19 allows ${JSON.stringify(command)}`, () => assert.equal(bashIn(command, worktree), ""));

test("AC19 the worktree is the first folder upwards with a .git", () => {
  const sub = join(worktree, "crates", "x");
  mkdirSync(sub, { recursive: true });
  assert.equal(bashIn(LOOPS[0], sub), DENY_LOOP);
  // A repo inside the worktree is a checkout of its own.
  mkdirSync(join(worktree, "vendor", ".git"), { recursive: true });
  assert.equal(bashIn(LOOPS[0], join(worktree, "vendor")), "");
  assert.equal(bashIn(LOOPS[0], checkout("none")), "", "no repo at all");
});
test("AC19 the human's own worktree has no job: a loop passes there", () => {
  for (const name of ["my-feature", "factory", "my-factory-001-a"]) assert.equal(bashIn(LOOPS[0], checkout("file", name)), "", name);
  // The name of the worktree counts, not that of a folder in it.
  const own = checkout("file", "my-feature"), sub = join(own, "factory-001-a");
  mkdirSync(sub);
  assert.equal(bashIn(LOOPS[0], sub), "");
  assert.equal(bashIn("git push", own), DENY, "the push rule counts everywhere");
});
test("AC19 an event without a cwd counts from the hook's own folder", () => {
  const event = { tool_name: "Bash", tool_input: { command: LOOPS[0] } };
  assert.equal(runHook(event, worktree), DENY_LOOP);
  assert.equal(runHook(event, mainCheckout), "");
});
test("AC19 git push in a loop still gives the push rule's text", () => {
  assert.equal(bashIn("for i in 1 2; do git push; done", worktree), DENY);
  assert.equal(bashIn("for i in 1 2; do cargo test && git push; done", worktree), DENY);
});
test("AC19 a cwd that is no path passes: an error in the loop rule never blocks", () => {
  assert.equal(bashIn(LOOPS[0], "/x\0y"), "");
});

// The guard against signals that hit everything (docs/superpowers/specs/2026-12-26-signal-guard-design.md). The hook only gets the texts: no
// test may ever run one of them.
const GROUP = 'This can end every process of the human. Put the target in quotes: kill -TERM -- "-$g", with the group from g=$(ps -o pgid= -p "$pid" | tr -d " ").';
const EVERYTHING = 'The target -1 is every process of the human. Name yours: kill "$pid", or its group: kill -TERM -- "-$g".';
const LIST_ALL = 'With an empty variable ps lists every process of the human. Write ps -o pgid= -p "$pid".';
const BY_NAME = 'This also hits other jobs and projects. End only what you started: kill "$pid" with the pid from $!, pkill -P "$pid", or pkill -f with a pattern only yours has.';
const SESSION = "The session and the machine are the human's. Say in your report what you need and why.";
/** @param {string} reason */
const deny = (reason) => JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
// The command that ended every session on 2026-12-26, word for word.
const CRASH = "pg=$(pgrep -f 'true && bash app/scripts/live-text-limit.sh server' | head -1); g=$(ps -o pgid= $pg | tr -d ' ')\nkill -TERM -- -$g";
/** @type {[string, string[]][]} */
const SIGNALS = [
  [GROUP, [CRASH, "kill -TERM -- -$g", "kill -9 -$g", "kill -- -${g}", "kill -s TERM -- -$(cat pid)", "kill -- -`cat pid`", 'kill -- -"$a"$b', "kill -$sig -- -$g", "kill -- -$1",
    "sudo kill -9 -- -$g", "env X=1 kill -- -$g", "timeout 5 kill -- -$g", "bash -c 'kill -- -$g'", 'eval "kill -- -$g"', "echo $(kill -- -$g)",
    "for g in $gs; do kill -- -$g; done", "kill -$g", "kill -$(cat pids)", "if x; then /usr/bin/kill -- -$g; fi"]],
  [EVERYTHING, ["kill -9 -1", "kill -- -1", "kill -s KILL -- -1", "kill --signal=KILL -1", "kill -TERM 12 -1"]],
  [LIST_ALL, ["ps -o pgid= $pg", "g=$(ps -o pgid= $pg | tr -d ' ')", "ps -f $(pgrep x)", "ps $pid", "ps -o pgid= $!", "ps -oargs $pid", "ps -ostat $pid", "ps u $pid", "ps aux $pid"]],
  [BY_NAME, ["killall node", "killall -9 node", "pkill claude", "pkill -9 claude", "pkill -HUP node", "pkill -SIGTERM node", "pkill -u andre"]],
  [SESSION, ["reboot", "sudo shutdown -h now", "poweroff", "halt", "systemctl --user exit", "systemctl reboot", "loginctl terminate-user andre", "loginctl kill-session 2"]],
];
const SAFE = ["kill $pid", 'kill "$pid"', "kill -9 $pid $other", 'kill -TERM -- "-$g"', "kill -- -$!", "kill -$sig $pid", "kill -1 123", "kill -1", "kill -l $x", "kill 0", "kill %1",
  "kill -0 -- -$g", "kill -s 0 -- -1", "killall -0 x", "pkill -0 x", 'ps -o pgid= -p "$pg"', "ps -o pgid= -p $pg", "ps -fp $pid", "ps -eo $fmt", "ps --ppid $pid -o pid=", "ps aux", "ps p $pid", "ps wwp $pid", "ps axo $fmt", "ps ax -k $key",
  "ps --quick-pid $pid", "ps --User $u", "ps --cols $COLUMNS -ef", "ps -o pgid= -p $!",
  "pkill -f vite.config", "pkill -9 -f x", "pkill -P $$", "pkill -P12345 node", "pkill -PIPE -f x", "pkill -s $s", "pkill -t pts/3", "pkill -g $g", "pkill -F run.pid", "systemctl --user status x", "loginctl list-sessions", "command -v killall",
  "case $1 in stop) x;; halt) y;; esac", 'echo "kill -9 -1"', "echo reboot", "git commit -m 'kill -- -$g and reboot'", "cat > x.sh <<'E'\nkill -9 -1\nE",
  "podman exec x sh -c 'kill -9 -1'", "ssh host reboot",
  // Words that only look like the start of a command: a function's name, an array, a regular expression.
  'shutdown() { kill "$pid"; }; trap shutdown EXIT', "halt () { :; }", "cmds=(reboot halt)", "words+=(killall pkill)", "[[ $x =~ ^(reboot|halt)$ ]] && echo y"];
for (const [reason, commands] of SIGNALS) for (const command of commands)
  test(`signals: denies ${JSON.stringify(command)}`, () => assert.equal(bashIn(command, mainCheckout), deny(reason)));
for (const command of SAFE) test(`signals: allows ${JSON.stringify(command)}`, () => assert.equal(bashIn(command, mainCheckout), ""));

test("signals: every kind is seen behind every wrapper", () => {
  const kinds = [["kill -- -$g", GROUP], ["kill -9 -1", EVERYTHING], ["ps -o pgid= $pg", LIST_ALL], ["killall node", BY_NAME], ["pkill node", BY_NAME], ["reboot", SESSION], ["systemctl --user exit", SESSION]];
  const wrappers = ["sudo @", "env X=1 @", "timeout 5 @", "bash -c '@'", "eval '@'", "echo $(@)", "while x; do @; done", "a && @ || b",
    // Behind what is no command itself.
    "f() { @; }", "a=(1 2); @", "[[ $x =~ (a|b) ]] && @", "a=($(@))"];
  for (const [command, reason] of kinds) for (const wrapper of wrappers) {
    const whole = wrapper.replace("@", () => command);
    assert.equal(bashIn(whole, mainCheckout), deny(reason), whole);
  }
});
test("signals: a job worktree and Codex get the same answer", () => {
  assert.equal(bashIn(CRASH, worktree), deny(GROUP));
  assert.equal(bashIn('kill -TERM -- "-$g"', worktree), "");
  const event = { session_id: "s", turn_id: "t", hook_event_name: "PreToolUse", model: "gpt", cwd: mainCheckout, tool_name: "Bash", tool_input: { command: CRASH }, tool_use_id: "u" };
  const r = spawnSync(process.execPath, [SCRIPT, "codex"], { input: JSON.stringify(event), env: { PATH: process.env.PATH ?? "" }, encoding: "utf8" });
  assert.equal(r.stdout, deny(GROUP));
});
test("signals: the push rule comes first, the test loop last", () => {
  assert.equal(bashIn("kill -9 -1; git push", worktree), DENY);
  assert.equal(bashIn("for i in 1 2; do cargo test; killall node; done", worktree), deny(BY_NAME));
});
