// Plays `msb`, `systemd-run`, `systemctl` and the few root programs of a guest for the tests: a VM is a folder, a layer a copy of one, and
// what runs "in" a VM runs for real on this machine, with the guest's paths (/fx/…) turned into that folder's. `FAKE_MSB` names the state's folder:
// calls.jsonl has every call, usage.json what `metrics` answers ({vcpu_time_ns, memory_host_resident_bytes}), fail a pattern: such calls fail.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const state = process.env.FAKE_MSB ?? "", [program, ...args] = [basename(process.argv[2]), ...process.argv.slice(3)];
const read = (file, fallback) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return fallback; } };
const vm = (name) => join(state, "vms", name), layer = (name) => join(state, "layers", name);
const end = (code, text = "") => { if (text) (code ? process.stderr : process.stdout).write(`${text}\n`); process.exit(code); };
const copy = (from, to) => { const r = spawnSync("cp", ["-a", from, to]); if (r.status) end(1, String(r.stderr)); };

if (program === "systemd-run") {
  // Its options end where the program begins.
  const at = args.findIndex((a, i) => !a.startsWith("-") && args[i - 1] !== "-p");
  const r = spawnSync(args[at], args.slice(at + 1), { stdio: "inherit" });
  process.exit(r.status ?? 1);
}
// Only the sizes a test has set; else the real one.
if (program === "du") {
  const kb = read(join(state, "du"), null), r = kb === null ? spawnSync("/usr/bin/du", args, { stdio: "inherit" }) : null;
  if (r) process.exit(r.status ?? 1);
  end(0, `${kb}\t${args.at(-1)}`);
}
if (program === "stat") {
  const fs = join(state, "fs");
  if (args[0] === "-f") end(0, existsSync(fs) ? readFileSync(fs, "utf8") : "btrfs");
  process.exit(spawnSync("/usr/bin/stat", args, { stdio: "inherit" }).status ?? 1);
}
if (program === "df") end(0, `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda 9999999 ${read(join(state, "df"), 1_000_000)} ${read(join(state, "df-free"), 9_000_000)} 1% /`);
if (program !== "msb") process.exit(0); // systemctl, useradd, chown, setcap …
appendFileSync(join(state, "calls.jsonl"), `${JSON.stringify(args)}\n`);
if (existsSync(join(state, "fail")) && new RegExp(readFileSync(join(state, "fail"), "utf8").trim()).test(args.join(" "))) end(1, "error: made to fail");

/** The words of a call: options with their values, and the rest. */
function parse(words, withValue) {
  const opts = {}, rest = [];
  let i = 0;
  for (; i < words.length && words[i] !== "--"; i++) {
    if (!words[i].startsWith("-")) rest.push(words[i]);
    else if (withValue.includes(words[i])) (opts[words[i]] ??= []).push(words[++i]);
    else opts[words[i]] = true;
  }
  return { opts, rest, command: words.slice(i + 1) };
}
const VALUES = ["--from-snapshot", "--checkpoint", "--name", "-n", "-c", "-m", "--root-disk", "--max-duration", "--label", "--mount-dir", "--net", "-u", "-w", "-e", "--sandbox", "--format"];
const [first, second] = args, group = first === "snapshot";
const { opts, rest, command } = parse(args.slice(group ? 2 : 1), VALUES);

if (first === "--version") end(0, `msb ${process.env.FAKE_MSB_VERSION ?? "0.8.7"}`);
if (group && second === "ls" && rest[0]) {
  if (!existsSync(layer(rest[0]))) end(1, "error: io error: No such file or directory (os error 2)");
  end(0, JSON.stringify([{ name: "one", artifact_path: layer(rest[0]) }]));
}
if (group && second === "ls") end(0, JSON.stringify(readdirSync(join(state, "layers")).map((name) => ({ name, count: 1 }))));
if (group && second === "create") {
  if (existsSync(layer(rest[0]))) end(1, "error: snapshot group exists");
  if (!existsSync(vm(opts["--sandbox"][0]))) end(1, "error: sandbox not found");
  mkdirSync(layer(rest[0]), { recursive: true });
  copy(join(vm(opts["--sandbox"][0]), "root"), join(layer(rest[0]), "root"));
  writeFileSync(join(layer(rest[0]), "parents.json"), JSON.stringify(read(join(vm(opts["--sandbox"][0]), "meta.json"), {}).parents ?? []));
  // What is mounted is no part of a disk.
  for (const m of ["src", "objects"]) rmSync(join(layer(rest[0]), "root/fx", m), { recursive: true, force: true });
  end(0);
}
if (group && second === "remove") {
  if (!existsSync(layer(rest[0]))) end(1, "error: io error: No such file or directory (os error 2)");
  // One member with --force: its disk goes, its empty group stays until --all. What came from it has all it needs.
  if (opts["--checkpoint"]) {
    if (!opts["--force"]) end(1, "error: indexed children");
    rmSync(join(layer(rest[0]), "root"), { recursive: true, force: true });
    writeFileSync(join(layer(rest[0]), "empty"), "");
    end(0);
  }
  // msb keeps a whole group as long as the history of another one needs it.
  const on = readdirSync(join(state, "layers")).find((name) => read(join(layer(name), "parents.json"), []).includes(rest[0]));
  if (on && !existsSync(join(layer(rest[0]), "empty"))) end(1, `error: snapshot integrity check failed: cannot remove snapshot group: surviving checkpoint ${on} depends on its history`);
  rmSync(layer(rest[0]), { recursive: true, force: true });
  end(0);
}
if (first === "ls") end(0, JSON.stringify(readdirSync(join(state, "vms")).map((name) => ({ name, status: "Running", created_at: read(join(vm(name), "meta.json"), {}).at }))));
if (first === "create") {
  const [name] = opts["--name"], root = join(vm(name), "root"), [from] = opts["--from-snapshot"] ?? [];
  if (existsSync(vm(name))) end(1, "error: sandbox exists");
  if (from && !existsSync(layer(from))) end(1, `error: snapshot not found: ${from}`);
  mkdirSync(vm(name), { recursive: true });
  if (from) copy(join(layer(from), "root"), root);
  mkdirSync(join(root, "fx"), { recursive: true });
  for (const m of opts["--mount-dir"] ?? []) {
    const [host, guest] = m.split(":"), to = join(root, guest);
    rmSync(to, { recursive: true, force: true });
    if (guest === "/fx/src") {
      cpSync(host, to, { recursive: true });
      const alternates = join(to, "objects/info/alternates");
      if (existsSync(alternates)) writeFileSync(alternates, readFileSync(alternates, "utf8").replaceAll("/fx/", `${root}/fx/`));
    }
    else symlinkSync(host, to);
  }
  writeFileSync(join(vm(name), "meta.json"), JSON.stringify({ at: new Date().toISOString(), args, parents: from ? [from, ...read(join(layer(from), "parents.json"), [])] : [] }));
  end(0);
}
const [name] = rest;
if (first === "rm" || first === "stop") {
  if (!existsSync(vm(name))) end(1, `error: sandbox not found: ${name}`);
  if (first === "rm") rmSync(vm(name), { recursive: true, force: true });
  end(0);
}
if (first === "metrics") {
  if (!existsSync(vm(name))) end(1, "error: sandbox not found");
  end(0, JSON.stringify({ name, vcpu_time_ns: 1e9, memory_host_resident_bytes: 2 ** 30, ...read(join(state, "usage.json"), {}) }));
}
if (first === "exec") {
  if (!existsSync(vm(name))) end(1, "error: sandbox not found");
  const root = join(vm(name), "root"), proc = join(state, "proc"), inGuest = (text) => text.replaceAll("/fx/", `${root}/fx/`);
  // What the VM says of itself, when a test set it.
  const here = (text) => existsSync(proc) ? inGuest(text).replaceAll("/proc/", `${proc}/`) : inGuest(text);
  const env = { PATH: process.env.PATH, HOME: join(root, "root"), FAKE_MSB: state, FAKE_MSB_USER: (opts["-u"] ?? ["root"])[0] };
  mkdirSync(env.HOME, { recursive: true });
  for (const pair of opts["-e"] ?? []) env[pair.slice(0, pair.indexOf("="))] = here(pair.slice(pair.indexOf("=") + 1));
  // Never mounts anything on this machine, whoever runs the tests.
  const words = command.map(here).map((w) => w.replace(/\bmount -o \S+ \S+/g, ":"));
  // Its commands run on this machine: nothing here may load or install something.
  if (/\b(curl|wget|apt-get|dnf|npx|npm install)\b/.test(command.join(" "))) end(1, "error: the fake installs nothing");
  // A login shell would read this machine's profile.
  if (words[0] === "sh" && words[1] === "-lc") words[1] = "-c";
  const child = spawn(words[0], words.slice(1), { cwd: here((opts["-w"] ?? [root])[0]), env, stdio: "inherit" });
  for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => child.kill(s));
  child.on("error", (e) => end(127, e.message));
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 143 : 1)));
} else end(2, `error: unknown command ${first}`);
