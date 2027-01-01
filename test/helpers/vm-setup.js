// Puts the fake `msb` (fake-msb.mjs) first on PATH, for this test file only: node:test runs each in a process of its own.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** @returns what the tests see and set of the fake */
export function installMsb() {
  const state = mkdtempSync(join(tmpdir(), "fx-msb-")), bin = join(state, "bin");
  for (const d of ["bin", "vms", "layers"]) mkdirSync(join(state, d));
  const fake = fileURLToPath(new URL("fake-msb.mjs", import.meta.url));
  for (const name of ["msb", "systemd-run", "systemctl", "useradd", "chown", "df", "du", "stat", "sync"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$0" "$@"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.FAKE_MSB = state;
  return {
    state,
    vms: () => readdirSync(join(state, "vms")),
    layers: () => readdirSync(join(state, "layers")).sort(),
    /** Every call of msb, as argv. @returns {string[][]} */
    calls: () => existsSync(join(state, "calls.jsonl")) ? readFileSync(join(state, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [],
    /** A path in a VM or a layer. @param {"vms"|"layers"} of @param {string} name @param {string} path */
    file: (of, name, path) => join(state, of, name, "root", path),
    /** What metrics answers. @param {{vcpu_time_ns?: number, memory_host_resident_bytes?: number}} usage */
    usage: (usage) => writeFileSync(join(state, "usage.json"), JSON.stringify(usage)),
    /** How full the disk of every VM is, kB. @param {number} kb */
    used: (kb) => writeFileSync(join(state, "df"), String(kb)),
    /** How much every layer takes of this machine's disk, with those it stands on, kB. @param {number} kb */
    onDisk: (kb) => writeFileSync(join(state, "du"), String(kb)),
    /** The file system the VMs lie on, as `stat -f` names it; btrfs unless a test says so. @param {string} name */
    fileSystem: (name) => writeFileSync(join(state, "fs"), name),
    /** How much of the disk of a VM is free. @param {number} kb */
    free: (kb) => writeFileSync(join(state, "df-free"), String(kb)),
    /** Calls that match fail from now on; "" ends that. @param {string} pattern */
    fail: (pattern) => writeFileSync(join(state, "fail"), pattern || "^$never"),
  };
}
