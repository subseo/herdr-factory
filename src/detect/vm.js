// The VM a project's checks can run in, from what is in the repo: `vm` of factory/project.json as factory vm init and factory init write it. A first
// version: factory vm try says what is still missing.
import { posix } from "node:path";
import { join } from "node:path";
import { coldTests } from "../config.js";
import { readMaybe } from "./stack.js";
import { git } from "../repo.js";

/** @typedef {import("../config.js").ProjectConfig} ProjectConfig */
/** What goes into the file. @typedef {{on: false, image: string, setup: string[], start?: string[]}} NewVmSettings */

const IMAGE = "debian:trixie";
/** What a build and its tests nearly always need; a small image has none of it. */
const BASE = ["git", "curl", "ca-certificates", "xz-utils", "unzip", "procps", "build-essential", "pkg-config"];
/** Programs that the commands, a script or a string in the code name, and their packages. @type {Record<string, string>} */
const TOOLS = { dash: "dash", busybox: "busybox", gawk: "gawk", bc: "bc", jq: "jq", shellcheck: "shellcheck", sqlite3: "sqlite3", cmake: "cmake", protoc: "protobuf-compiler", rsync: "rsync", zip: "zip", python3: "python3", ffmpeg: "ffmpeg", psql: "postgresql-client" };
/** Crates that link a library of the system, and the package that has it. */
const CRATES = [["openssl-sys", "libssl-dev"], ["libsqlite3-sys", "libsqlite3-dev"], ["glib-sys", "libglib2.0-dev"], ["gtk-sys", "libgtk-3-dev"], ["webkit2gtk-sys", "libwebkit2gtk-4.1-dev"],
  ["soup3-sys", "libsoup-3.0-dev"], ["libdbus-sys", "libdbus-1-dev"], ["alsa-sys", "libasound2-dev"], ["libudev-sys", "libudev-dev"], ["libappindicator-sys", "libayatana-appindicator3-dev"]];
const SOCKET = "/run/podman.sock";
/** A version or a channel that may stand in a command. */
const PLAIN = /^[\w.+-]+$/;

/** @param {string} text */
const json = (text) => { try { return JSON.parse(text); } catch { return {}; } };

/** Every command of the config. @param {ProjectConfig} config */
const commandsOf = (config) => [...config.gate, ...Object.values(config.components).flatMap((c) => [c.setup, ...c.gate, c.build, c.test, c.e2e])].filter((c) => c != null).join("\n");

/** @param {string} major */
const installNode = (major) => `A=$(dpkg --print-architecture | sed s/amd64/x64/) && U=https://nodejs.org/dist/latest-v${major}.x && F=$(curl -fsSL $U/SHASUMS256.txt | grep -o "node-v[0-9.]*-linux-$A.tar.xz" | head -n 1) && curl -fsSL "$U/$F" | tar -xJ -C /usr/local --strip-components=1`;

/**
 * @param {import("../ctx.js").Ctx} ctx @param {string} repo @param {ProjectConfig} config
 * @returns {Promise<{vm: NewVmSettings, notes: string[]}>} `notes`: what the human should know
 */
export async function vmFor(ctx, repo, config) {
  const files = (await git(ctx, ["ls-files", "-z"], repo)).split("\0").filter(Boolean), commands = commandsOf(config);
  const named = (/** @type {string} */ name) => files.filter((f) => posix.basename(f) === name && !/(^|\/)(node_modules|vendor|fixtures?|testdata)\//.test(f)).sort((a, b) => a.length - b.length);
  const read = (/** @type {string} */ file) => readMaybe(join(repo, file));
  const first = async (/** @type {string[]} */ names) => { for (const n of names) for (const f of named(n)) { const text = (await read(f)).trim(); if (text) return text; } return ""; };
  // What a test starts stands only in its code: Command::new("shellcheck"). One package too many does no harm.
  const words = Object.keys(TOOLS).join("|"), grep = async (/** @type {string[]} */ args) => (await ctx.run("git", ["grep", "-hoIE", ...args], { cwd: repo })).stdout;
  const started = new Set([...(await grep([`["'](${words})["']`])).matchAll(/["'](\w+)["']/g), ...(await grep([`(^|[|;&(])\\s*(${words})\\s`, "--", "*.sh"])).matchAll(/(\w+)\s*$/gm)].map((m) => m[1]));
  const uses = (/** @type {string} */ word) => new RegExp(`(^|[\\s;&|(/])${word}\\b`, "m").test(commands);
  /** @type {string[]} */
  const notes = [], tools = Object.entries(TOOLS).flatMap(([word, name]) => started.has(word) || uses(word) ? [name] : []);
  /** @type {string[]} */
  const setup = [], start = [];

  if (named("Cargo.toml").length || uses("cargo")) {
    const [file, lock, cargo] = [await first(["rust-toolchain.toml", "rust-toolchain"]), await first(["Cargo.lock"]), `${await read(".cargo/config.toml")}\n${await read(".cargo/config")}`];
    const channel = /channel\s*=\s*"([^"]+)"/.exec(file)?.[1] ?? (/^\S+$/.test(file) ? file : "stable");
    for (const [name, needs] of CRATES) if (lock.includes(`name = "${name}"`)) tools.push(needs);
    for (const linker of ["mold", "clang", "lld"]) if (new RegExp(`\\b${linker}\\b`).test(cargo)) tools.push(linker);
    setup.push(`curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain ${PLAIN.test(channel) ? channel : "stable"} -c rustfmt -c clippy && ln -sf "$HOME"/.cargo/bin/* /usr/local/bin/`);
  }
  const packages = await Promise.all(named("package.json").map(async (f) => ({ dir: posix.dirname(f), pkg: json(await read(f)) })));
  if (packages.length || uses("node")) {
    const own = /^v?(\d+)/.exec(await first([".nvmrc", ".node-version"]))?.[1], major = own ?? process.versions.node.split(".")[0];
    if (!own) notes.push(`Node ${major}, as on this machine: the repo names no version (.nvmrc)`);
    setup.push(installNode(major));
    const manager = String(packages.map((p) => p.pkg.packageManager).find(Boolean) ?? "").split("+")[0];
    for (const pm of ["pnpm", "yarn", "bun"]) if (uses(pm)) setup.push(`npm install -g ${manager.startsWith(`${pm}@`) && PLAIN.test(manager.slice(pm.length + 1)) ? manager : pm}`);
    tools.push("python3"); // some packages compile with node-gyp
    const player = packages.find(({ pkg }) => "@playwright/test" in { ...pkg.dependencies, ...pkg.devDependencies });
    if (player) {
      const { dir, pkg } = player, range = String({ ...pkg.dependencies, ...pkg.devDependencies }["@playwright/test"]);
      const locked = /@playwright\/test@(\d+\.\d+\.\d+)/.exec(await first(["pnpm-lock.yaml"]))?.[1], there = json(await readMaybe(join(repo, dir, "node_modules/@playwright/test/package.json"))).version;
      const version = [there, locked, range.replace(/^[\^~=]/, "")].find((v) => /^\d+\.\d+\.\d+$/.test(String(v ?? "")));
      const settings = (await Promise.all(["ts", "js", "mjs", "mts"].map((end) => read(posix.join(dir, `playwright.config.${end}`))))).join("\n");
      const browsers = ["chromium", ...["firefox", "webkit"].filter((b) => settings.includes(b))];
      setup.push(`npx -y playwright@${version ?? "latest"} install --with-deps ${browsers.join(" ")}`);
      if (!version) notes.push("nobody knows which Playwright this repo has: its version in vm.setup must be that of the lockfile");
    }
  }
  if (named("pyproject.toml").length || uses("(python|pytest|uv)")) {
    tools.push("python3", "python3-venv", "python3-pip");
    if (named("uv.lock").length || uses("uv")) setup.push("curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin UV_NO_MODIFY_PATH=1 sh");
    else {
      setup.push("ln -sf python3 /usr/bin/python");
      notes.push("nothing installs this repo's Python packages: add that as `setup` of its component (or to vm.setup)");
    }
  }
  const go = /^go (\d+\.\d+)(\.\d+)?/m.exec(await first(["go.mod"]));
  if (go || uses("go (test|build|vet)")) setup.push(`curl -fsSL https://go.dev/dl/go${go ? go[1] + (go[2] ?? ".0") : "1.25.0"}.linux-$(dpkg --print-architecture).tar.gz | tar -xz -C /usr/local && ln -sf /usr/local/go/bin/* /usr/local/bin/`);
  if (uses("(gradle|gradlew)")) tools.push("default-jdk-headless");
  const inFiles = await Promise.all([...named("Cargo.toml"), ...named("package.json"), ...named("pyproject.toml"), ...named("go.mod")].slice(0, 50).map(read));
  if (uses("(docker|podman)") || inFiles.some((text) => /testcontainers/.test(text))) {
    tools.push("podman", "nftables", "aardvark-dns"); // its networks, and names in them: apt only recommends both
    setup.push(`ln -sf podman /usr/bin/docker && echo 'export DOCKER_HOST=unix://${SOCKET} CONTAINER_HOST=unix://${SOCKET}' > /etc/profile.d/podman.sh`);
    // With CONTAINER_HOST podman is only a client. /run is on the disk here: that of a layer still has the socket of a service that ended.
    start.push(`rm -rf ${SOCKET} /run/containers /run/libpod; (env -u CONTAINER_HOST podman system service -t 0 unix://${SOCKET} >/var/log/podman.log 2>&1 &); for i in $(seq 100); do podman --url unix://${SOCKET} info >/dev/null 2>&1 && chmod 666 ${SOCKET} && exit 0; sleep 0.1; done; cat /var/log/podman.log; exit 1`);
    notes.push("containers run with Podman inside the VM: every run loads its images again, unless vm.setup pulls them (env -u CONTAINER_HOST podman pull <image>)");
  }
  const cold = coldTests(config);
  if (cold) notes.push(cold);
  if (!setup.length) notes.push("no known stack: add the installation of the project's tools to vm.setup");
  const packagesLine = `apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends ${[...new Set([...BASE, ...tools])].join(" ")}`;
  return { vm: { on: false, image: IMAGE, setup: [packagesLine, ...setup], ...(start.length ? { start } : {}) }, notes };
}
