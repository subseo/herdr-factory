// Capability documents (factory/capabilities/<cap-id>.md): ids, parsing, status and progress counts.
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { exists, readText } from "./files.js";
import { parseBacklog } from "./backlog.js";
import { slugify } from "./names.js";

/** @typedef {{title: string, status: string|null, origin: string|null, features: {title: string, line: string|null, after: string[], design: string|null}[]}} CapDoc */
// A feature's `design` is the raw value of its first "Design: " line; factory capability add checks it (yes|no).

/** @param {string} repo */
export const capDir = (repo) => join(repo, "factory/capabilities");

/** @param {string} repo @param {string} id */
export const capPath = (repo, id) => join(capDir(repo), `${id}.md`);

/** @param {string[]} existing ids of the documents that exist @param {string} title */
export function newCapId(existing, title) {
  const base = `cap-${slugify(title)}`;
  let id = base;
  for (let n = 2; existing.includes(id); n++) id = `${base}-${n}`;
  return id;
}

/** @param {string} text @returns {CapDoc} */
export function parseCap(text) {
  const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  /** @type {CapDoc} */
  const doc = { title: "", status: null, origin: null, features: [] };
  let inFeatures = false;
  /** @type {CapDoc["features"][number]|null} */
  let cur = null;
  for (const l of lines) {
    if (/^## /.test(l)) { inFeatures = /^## Features\s*$/.test(l); cur = null; continue; }
    if (!doc.title && /^# /.test(l)) { doc.title = l.slice(2).trim(); continue; }
    if (inFeatures) {
      const h = /^### (.+?)\s*$/.exec(l);
      if (h) { cur = { title: h[1].replace(/ \(last\)$/, "").trim(), line: null, after: [], design: null }; doc.features.push(cur); continue; }
      const li = /^Line: (.*)$/.exec(l);
      if (cur && li && cur.line === null) { cur.line = li[1].trim(); continue; }
      const de = /^Design: (.*)$/.exec(l);
      if (cur && de && cur.design === null) { cur.design = de[1].trim(); continue; }
      const af = /^After: (.*)$/.exec(l);
      if (cur && af) cur.after = af[1].split(" & ").map((t) => t.trim()).filter(Boolean);
      continue;
    }
    const st = /^Status: (.*)$/.exec(l);
    if (st && doc.status === null) doc.status = st[1].trim();
    const or = /^Origin: (.*)$/.exec(l);
    if (or && doc.origin === null) doc.origin = or[1].trim();
  }
  return doc;
}

/** @param {string} text @param {"proposed"|"approved"|"done"} status */
export function setStatus(text, status) {
  if (/^Status:.*$/m.test(text)) return text.replace(/^Status:.*$/m, `Status: ${status}`);
  const nl = text.indexOf("\n");
  return nl < 0 ? `${text}\n\nStatus: ${status}\n` : `${text.slice(0, nl)}\n\nStatus: ${status}${text.slice(nl)}`;
}

/** @param {string} title @param {string} origin */
export const capSkeleton = (title, origin) => `# ${title}

Status: proposed
Origin: ${origin}

## Goal

## Acceptance

## Contract

## Features

## Out of scope

## Open questions
`;

/**
 * Progress of one capability from its backlog lines.
 * @param {import("./backlog.js").BacklogLine[]} lines @param {string} capId @param {(jobId: string) => boolean} merged
 */
export function capState(lines, capId, merged) {
  const own = lines.filter((l) => l.cap === capId);
  const isMerged = (/** @type {import("./backlog.js").BacklogLine} */ l) => l.mark === "x" && !!l.jobId && merged(l.jobId);
  const mergedN = own.filter(isMerged).length;
  const dropped = own.filter((l) => l.mark === "-").length;
  return {
    total: own.length, merged: mergedN, started: own.filter((l) => l.mark === "x").length,
    waiting: own.filter((l) => l.mark === "~").length, dropped,
    done: mergedN > 0 && own.every((l) => isMerged(l) || l.mark === "-"),
  };
}

/** All documents, oldest file first. @param {string} repo @returns {Promise<{id: string, doc: CapDoc}[]>} */
export async function listCaps(repo) {
  const names = (await readdir(capDir(repo)).catch(() => /** @type {string[]} */ ([]))).filter((n) => n.endsWith(".md"));
  const found = await Promise.all(names.map(async (n) => {
    const path = join(capDir(repo), n);
    return { id: n.slice(0, -3), mtime: (await stat(path)).mtimeMs, text: (await readText(path)) ?? "" };
  }));
  return found.sort((a, b) => a.mtime - b.mtime || a.id.localeCompare(b.id)).map((f) => ({ id: f.id, doc: parseCap(f.text) }));
}

/**
 * Every capability with its progress. A job counts as merged when factory/history/<job>/ exists in REPO.
 * @param {string} repo @param {import("./backlog.js").BacklogLine[]} [lines] default: the backlog file
 */
export async function capProgress(repo, lines) {
  const all = lines ?? parseBacklog((await readText(join(repo, "factory/backlog.md"))) ?? "");
  const ids = [...new Set(all.flatMap((l) => (l.mark === "x" && l.jobId ? [l.jobId] : [])))];
  const have = new Set((await Promise.all(ids.map(async (j) => ((await exists(join(repo, "factory/history", j))) ? j : null)))).filter((j) => j !== null));
  return (await listCaps(repo)).map(({ id, doc }) => ({ id, title: doc.title, status: doc.status, doc, ...capState(all, id, (j) => have.has(j)) }));
}
