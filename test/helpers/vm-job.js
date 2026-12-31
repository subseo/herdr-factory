// A started job of a project whose checks run in microVMs, played by the fake msb (vm-setup.js).
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../src/cli.js";
import { commit, git } from "./git-repo.js";
import { CONFIG, lastJson, startedJob } from "./job-setup.js";
import { installMsb } from "./vm-setup.js";

export const msb = installMsb();
export const VM = { image: "debian:trixie", diskGb: 20 };
export const core = (/** @type {object} */ more) => ({ ...CONFIG, vm: VM, components: { core: { paths: ["src/**"], test: "true", ...more } } });

/** A started job whose checks run in VMs. @param {object} config @param {{files?: Record<string, string>, plan?: string, machine?: object}} [opts] */
export async function vmJob(config, { files = {}, machine, ...opts } = {}) {
  const s = await startedJob({ config, files: { ".gitignore": "*.log\nbuilt/\n", ...files }, ...opts });
  commit(s.jobWt, { "src/types.ts": "b\n" });
  const ctx = () => {
    const c = s.ctx({ machine });
    c.sleep = () => new Promise((r) => { setTimeout(r, 5).unref(); });
    // A step that hangs reaches its limit after a second.
    const { sh } = c;
    c.sh = (command, opts) => sh(command, { ...opts, timeoutMs: /sleep 30/.test(command) && /-u 1000 /.test(command) ? 1000 : opts.timeoutMs });
    return c;
  };
  /** @param {string[]} args @param {number} [code] */
  const check = async (args = [], code = 0) => {
    const c = ctx();
    assert.equal(await main(["check", "001-export", ...args, "--json"], c), code, c.output.join("\n"));
    return { c, r: lastJson(c), log: () => readFileSync(lastJson(c).log, "utf8") };
  };
  const text = async (/** @type {string[]} */ args = [], code = 0) => {
    const c = ctx();
    assert.equal(await main(["check", "001-export", ...args], c), code, c.output.join("\n"));
    return c.output.join("\n");
  };
  return { ...s, ctx, check, text };
}
export const step = (/** @type {any} */ r, /** @type {string} */ kind) => r.steps.find((/** @type {any} */ st) => st.kind === kind);
/** The VMs that were started since a call, by where they started from. @param {number} from */
export const starts = (from = 0) => msb.calls().slice(from).filter((a) => a[0] === "create").map((a) => a.includes("--from-snapshot") ? "layer" : "image");
/** Nothing is left of a check. @param {Awaited<ReturnType<typeof vmJob>>} s */
export function assertClean(s) {
  assert.equal(git(s.jobWt, "status", "--porcelain", "--ignored"), "");
  assert.deepEqual(msb.vms(), []);
  const vm = join(s.home, ".cache/factory/vm");
  assert.deepEqual([readdirSync(join(vm, "code")), readdirSync(join(vm, "vms"))], [[], []]);
  assert.deepEqual(JSON.parse(readFileSync(join(vm, "pool.json"), "utf8")), { holders: [], waiters: [] });
  const temp = join(s.home, ".cache/factory/tmp");
  assert.deepEqual(existsSync(temp) ? readdirSync(temp, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory() && e.name !== "owner.json").map((e) => e.name) : [], []); // the agents' own
  assert.deepEqual(readdirSync(s.jobDir).filter((f) => /^(rerun|ui)-|-step\d/.test(f)), []);
}
