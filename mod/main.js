// Factory: one lane per job of a repo's software factory (factory/board.json + jobs/<id>/).
// A lane shows the job's stage, one card per task (its agent's "doing" line and live herdr
// state) and each review round as a row of reviewer chips. Click a card to go to its agent's
// terminal; click a file link or chip to open the markdown beside this panel.
// Above the lanes, one line about the checks of this machine, from `factory checks --json`.
// Props: { folder: "<repo>" }. Files are polled (factory/jobs is git-ignored, so not watched).
// Shipped with herdr-factory and installed by `factory mod install`; terminal names come from
// the board and the status files, so they are never rebuilt here.

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { terminals, panes, focused, run, exec, setShared, theme, readTextFile, props, window } from "herdr";

const STAGES = ["spec", "plan", "build", "integrate", "review", "approve", "merge"];
// The manager's stages, as MANAGER_STAGES in src/commands/status.js (plus split, which the panel shows).
const MANAGER_STAGES = ["merge-queue", "merging", "needs-human", "merged", "split"];
// As in src/commands/status.js: from the merge queue on the manager owns the stage; before that the
// lead's file is newer, except a lead's "waiting" the board no longer has (the go came already).
const jobStage = (job, lead) => MANAGER_STAGES.includes(job.stage) || (lead.stage === "waiting" && !job.waitingFor)
  ? job.stage ?? "queued" : lead.stage ?? job.stage ?? "queued";
// As factory status: a stale "waiting" (the go came) has a stale doing line too.
const leadDoing = (job, lead) => lead.stage === "waiting" && !job.waitingFor ? null : lead.doing ?? null;
const STAGE_AT = { queued: -1, diagnose: 0, spec: 0, audit: 0, plan: 1, waiting: 1, build: 2, integrate: 3,
  review: 4, polish: 4, approve: 5, "needs-human": 5, "merge-queue": 6, merging: 6, merged: 7, split: 7 };
// Same keys and order as REVIEWER_KEYS in src/config.js (test/mod.test.js checks it).
const REVIEWERS = [["security", "factory-security-reviewer"], ["ux", "factory-ux-reviewer"], ["ui", "factory-ui-reviewer"],
  ["code", "factory-code-reviewer"], ["architecture", "factory-architect"]];
const MERGED_SHOWN = 3;
// Task lines in plan.md, as LINE in src/plan.js: "- t2-api | core | after: t1 | files".
const TASK_LINE = /^\s*-\s*(t\d+[\w-]*)\s*\|\s*([\w-]+)\s*\|\s*after:\s*([^|]*)\|/;

const FINISHED = ["merged", "split"];

// As IDLE_MS and idleOf in src/idle.js (test/mod.test.js runs both on the same cases): no terminal of
// an active job works and no status file changed for 10 minutes. Each stays one expression.
const IDLE_MS = 10 * 60 * 1000;
const idleOf = (jobs, nowMs) => {
  // A live lead without any status file has just started: that is work, not idle.
  if (!jobs.length || jobs.some((j) => j.working || (j.updated === null && j.lead !== "not running"))) return null
  const times = jobs.map((j) => j.updated).filter((t) => typeof t === "number")
  const newest = times.length ? Math.max(...times) : null
  if (newest !== null && nowMs - newest < IDLE_MS) return null
  return { minutes: newest === null ? null : Math.floor((nowMs - newest) / 60000),
    reasons: jobs.map((j) => j.stage === "needs-human" ? `${j.id} needs the human (${j.waitingFor})`
      : j.stage === "waiting" ? `${j.id} waits for ${j.waitingFor}`
      : j.stage === "merge-queue" ? `${j.id} is in the merge queue`
      : j.stage === "merging" ? `${j.id} is merging`
      : `${j.id}: lead ${j.lead}`) }
};

/** Active jobs, then the last few merged ones: all the panel shows, and all it loads. */
const shownJobs = (board) => {
  const all = board?.jobs ?? [];
  return all.filter((j) => !FINISHED.includes(j.stage)).concat(all.filter((j) => FINISHED.includes(j.stage)).slice(-MERGED_SHOWN));
};
// Per capability in factory/backlog.md, like `factory status`: total counts every line (also dropped
// "[-]"), merged counts lines whose " → <job-id>" job has stage "merged" on the board (the CLI looks
// in factory/history/<job>/ instead; the panel cannot test a folder), held is any "[~]" line. A
// capability is done when every line is merged or dropped and one is merged; done ones are left out.
// Same tag format as src/backlog.js, own small regex.
const capProgress = (text, board) => {
  const stage = Object.fromEntries((board?.jobs ?? []).map((j) => [j.id, j.stage]));
  const caps = new Map();
  for (const l of (text ?? "").split("\n")) {
    const m = /^- \[(.)\] .*\(([^()]*\bcap: (cap-[a-z0-9-]+)[^()]*)\)/.exec(l);
    if (!m) continue;
    const c = caps.get(m[3]) ?? { id: m[3], merged: 0, total: 0, held: false, dropped: 0 };
    const job = /\s→\s(\S+)\s*$/.exec(l)?.[1];
    c.total++;
    if (m[1] === "-") c.dropped++;
    else if (job && stage[job] === "merged") c.merged++;
    if (m[1] === "~") c.held = true;
    caps.set(m[3], c);
  }
  return [...caps.values()].filter((c) => !(c.merged > 0 && c.merged + c.dropped === c.total))
    .map(({ id, merged, total, held }) => ({ id, merged, total, held }));
};
// As typeOf and typeWord in src/job-label.js: the board's type, a review or bug job's, else what an older kit's lead wrote; null when nobody said it.
const TYPES = ["feature", "bugfix", "refactor", "chore", "skeleton", "review"];
const typeWord = (job, lead) => {
  const type = [job.type, job.review?.length ? "review" : job.diagnose ? "bugfix" : null, lead.type].find((x) => TYPES.includes(x)) ?? null;
  return type === "bugfix" ? "bug" : type;
};
// As jobNames(job).lead in src/names.js: the lead name the board keeps, else "lead-001" for job 001-export.
const leadName = (job) => job.lead ?? `lead-${job.id.split("-")[0]}`;
// As jobNames(job).dev(taskId) in src/names.js: "dev-hm001-t1-contract". The project code comes from
// the stored lead name and is anchored on the job number (a code can hold digits); no lead: no code.
const devName = (job, task) => `dev-${(job.lead ? new RegExp(`^lead-([a-z0-9]{2})?${job.id.split("-")[0]}$`).exec(job.lead)?.[1] : undefined) ?? ""}${job.id.split("-")[0]}-${task.id}`;
// As jobNames(job).rev(key) in src/names.js: the terminals of a mixed preset's codex reviewers and approver.
const revNames = (job) => ["security", "ux", "ui", "code", "architecture", "approver", "spec"].map((key) => `rev-${(job.lead ? new RegExp(`^lead-([a-z0-9]{2})?${job.id.split("-")[0]}$`).exec(job.lead)?.[1] : undefined) ?? ""}${job.id.split("-")[0]}-${key}`);

// Status files are written by agents: "done" is often a list of steps. Show a list's last entry
// (the latest step) and never pass a non-string to child(), which throws.
const line = (v) => (typeof v === "string" ? v : Array.isArray(v) ? (v.length ? line(v[v.length - 1]) : "") : typeof v === "number" || typeof v === "boolean" ? String(v) : "");
const json = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
// Mirrors readStatus in src/status-file.js: empty text, text that does not parse and JSON that is not a plain object are broken.
const isBrokenStatus = (text) => { let v; try { v = JSON.parse(text); } catch { return true; } return v === null || typeof v !== "object" || Array.isArray(v); };
// As verdictOf in src/review-files.js: the word after a "VERDICT:" line, else the file's first word.
const verdict = (s) => { const m = /^\s*VERDICT:\s*(\w+)/im.exec(s ?? "") ?? /^\s*(\w+)/.exec(s ?? ""); return m ? m[1].toUpperCase() : null; };
// Every path up to two levels below a job folder ("status/lead.json", "round-1/review-ui.md"), from
// one find (POSIX options only, for BSD find too): herdr refuses fs.readdir outside its read
// roots, and a repo can live anywhere.
const listJob = (dir) => {
  const base = dir.replace(/\/+$/, "");
  return exec("find", [base, "-mindepth", "1", "-maxdepth", "2"])
    .then((r) => (r.code === 0 ? r.stdout.split("\n").filter((p) => p.startsWith(`${base}/`)).map((p) => p.slice(base.length + 1)) : []),
      () => []);
};
// The line of factory checks (checksLine in src/running-checks.js): what runs and waits in the slots of this machine. "" when nothing does,
// after an error, and from an older CLI without the command (exit 2).
const checksText = (r) => (r?.code === 0 ? line(json(r.stdout)?.line) : "");
const under = (paths, folder) => paths.filter((p) => p.startsWith(`${folder}/`)).map((p) => p.slice(folder.length + 1));

async function loadJob(dir, job) {
  const [plan, planCheck, decision, paths] = await Promise.all([
    readTextFile(`${dir}/plan.md`), readTextFile(`${dir}/review-plan.md`), readTextFile(`${dir}/decision.md`), listJob(dir)]);
  const entries = paths.filter((p) => !p.includes("/"));
  const statusNames = under(paths, "status");
  const taskNames = under(paths, "tasks");
  const statusFiles = statusNames.filter((n) => n.endsWith(".json"));
  const statusTexts = await Promise.all(statusFiles.map((n) => readTextFile(`${dir}/status/${n}`)));
  const status = Object.fromEntries(statusFiles.map((n, i) => [n.slice(0, -5), json(statusTexts[i])]));
  // A status file that does not parse to an object (an agent's sed broke it): shown, not hidden.
  const broken = statusFiles.filter((n, i) => statusTexts[i] !== null && isBrokenStatus(statusTexts[i]));
  const tasks = [];
  for (const line of (plan ?? "").split("\n")) {
    const m = TASK_LINE.exec(line);
    if (m) tasks.push({ id: m[1], role: m[2], after: m[3].trim() });
  }
  for (const id of Object.keys(status.lead?.tasks ?? {}))
    if (!tasks.some((t) => t.id === id)) tasks.push({ id, role: "", after: "" });
  const rounds = await Promise.all(entries.filter((e) => /^round-\d+$/.test(e))
    .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6))).map(async (r) => {
      const files = under(paths, r);
      const keys = REVIEWERS.map(([key]) => key).filter((key) => files.includes(`review-${key}.md`));
      const texts = await Promise.all(keys.map((key) => readTextFile(`${dir}/${r}/review-${key}.md`)));
      return { n: Number(r.slice(6)), verdicts: Object.fromEntries(keys.map((key, i) => [key, verdict(texts[i])])) };
    }));
  return { dir, status, broken, tasks, rounds, reports: new Set(taskNames.map((n) => n.replace(/\.md$/, ""))),
    has: new Set(entries), planCheck: verdict(planCheck), decision: verdict(decision) };
}

export default class Factory extends View {
  init(_props, cx) {
    this.board = null;
    this.caps = [];
    this.jobs = {};
    this.error = null;
    this.checks = "";
    this.refresh(cx);
    this.refreshChecks(cx);
    cx.timer.every(2500, (cx) => { if (window()?.visible !== false) this.refresh(cx); });
    // Its own, slower timer: it starts a program.
    cx.timer.every(15_000, (cx) => { if (window()?.visible !== false) this.refreshChecks(cx); });
  }

  folder() { return (props()?.folder ?? "").replace(/\/+$/, ""); }

  refresh(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const root = `${this.folder()}/factory`;
        const board = json(await readTextFile(`${root}/board.json`));
        const shown = shownJobs(board);
        const loaded = await Promise.all(shown.map((job) => loadJob(`${root}/jobs/${job.id}`, job)));
        const jobs = Object.fromEntries(shown.map((job, i) => [job.id, loaded[i]]));
        this.caps = capProgress(await readTextFile(`${root}/backlog.md`), board);
        this.board = board; this.jobs = jobs;
        this.error = board ? null : `No factory/board.json in ${this.folder() || "(no folder prop)"}`;
      } catch (e) { this.error = String(e?.message ?? e); }
      this.loading = false;
      cx.notify();
    });
  }

  refreshChecks(cx) {
    if (this.askingChecks) return;
    this.askingChecks = true;
    cx.spawn(async (cx) => {
      // Rejects when herdr finds no factory on its PATH.
      this.checks = checksText(await exec("factory", ["checks", "--json"]).catch(() => null));
      this.askingChecks = false;
      cx.notify();
    });
  }

  terminal(name) { return terminals().find((t) => t.name === name && t.state !== "finished") ?? null; }

  // The active jobs as src/idle.js wants them: lead status, any terminal or the designer working, newest
  // status time. Mirrors the idle input in src/commands/status.js (newestStatus and idleJobs there), except that
  // it does not know the jobs a restart paused: for them the panel says too that no job works.
  idleJobs(jobs) {
    return jobs.filter((job) => !FINISHED.includes(job.stage) && job.stage !== "queued").map((job) => {
      const d = this.jobs[job.id] ?? { status: {}, tasks: [] };
      const leadT = this.terminal(leadName(job));
      const devs = d.tasks.map((task) => this.terminal(d.status[`developer-${task.id}`]?.terminal ?? devName(job, task)));
      const times = Object.values(d.status).map((st) => Date.parse(line(st?.updated))).filter((t) => !Number.isNaN(t));
      return { id: job.id, stage: job.stage, waitingFor: job.waitingFor ?? null, lead: leadT ? leadT.status ?? "live" : "not running",
        working: [leadT, ...devs, ...revNames(job).map((name) => this.terminal(name))].some((t) => t?.status === "working") || d.status["factory-designer"]?.state === "working", updated: times.length ? Math.max(...times) : null };
    });
  }

  go(name) {
    const t = this.terminal(name);
    if (t) run("agent.focus", { terminal: t.address });
  }

  // Opens a file in the editor beside this panel (as the Files and Search panels do).
  open(path) {
    const all = panes();
    const tab = focused()?.tab ?? all.find((p) => p.mod === "factory")?.tab;
    const here = all.filter((p) => p.tab === tab);
    const editor = here.find((p) => p.mod === "file-editor");
    const me = here.find((p) => p.mod === "factory") ?? here[0];
    setShared("file-editor.open", { tab, path, on: null, at: Date.now(), select: null });
    if (editor) run("pane.focus", { pane: editor.pane });
    else if (me) run("pane.split", { pane: me.pane, direction: "right", mod: "file-editor", props: { tab } });
  }

  render() {
    const t = theme();
    const b = this.board;
    const jobs = shownJobs(b);
    const idle = b ? idleOf(this.idleJobs(jobs), Date.now()) : null;
    const stateColor = (s) => ({ working: t.working, blocked: t.blocked, error: t.blocked, done: t.done, idle: t.idle, queued: t.dim }[s] ?? t.dim);
    const dot = (s) => s === "working" ? div().flex_none().size(9).rounded(5).border_2().border_color(t.working).loop("opacity", { from: 0.35, to: 1, period: 1200 })
      : div().flex_none().size(8).rounded(4).bg(stateColor(s));
    const link = (id, label, path) => div().id(id).text_size(11).text_color(t.accent).hover((s) => s.opacity(0.7))
      .on_click((_e, cx) => { cx.stop_propagation(); this.open(path); }).child(label);
    const pill = (label, color, filled) => div().flex_none().px(7).py(1).rounded(9).text_size(10.5).border_1().border_color(color)
      .bg(filled ? color : t.background).text_color(filled ? t.background : color).child(label);
    const chips = (title, ids) => h_flex().gap(5).items_center().child(div().text_size(11).text_color(t.dim).child(title))
      .children(ids.length ? ids.map((id) => pill(id, t.muted, false)) : [div().text_size(11).text_color(t.dim).child("–")]);

    const lane = (job) => {
      const d = this.jobs[job.id] ?? { status: {}, tasks: [], rounds: [], reports: new Set(), has: new Set() };
      const lead = d.status.lead ?? {};
      const stage = jobStage(job, lead);
      const at = STAGE_AT[stage] ?? -1;
      const leadT = this.terminal(leadName(job));
      // The designer works in the background (the manager's or the lead's subagent): its file, not the lead's dot, shows it.
      const designer = d.status["factory-designer"] ?? null;
      const designerWorking = designer?.state === "working";
      // A report the lead's factory report could not deliver waits for the manager like a held job.
      const pending = line(lead.pendingReport?.text);
      const human = stage === "needs-human" || leadT?.status === "blocked" || !!pending;
      const taskState = lead.tasks ?? {};
      // Mirrors jobMeta (src/job-meta.js): the board's size wins over lead.json. XL is shown as is.
      const size = line(job.size ?? lead.size);
      const type = typeWord(job, lead);

      const card = (task) => {
        const name = devName(job, task); // when the status file lost its terminal field
        const st = d.status[`developer-${task.id}`] ?? d.status[`${task.role}-${task.id}`] ?? {};
        const live = this.terminal(st.terminal ?? name);
        const state = live?.status ?? st.state ?? taskState[task.id] ?? "queued";
        return v_flex().id(`c-${job.id}-${task.id}`).w(210).flex_none().p(8).gap(4).rounded(7).bg(t.background)
          .border_1().border_color(state === "blocked" ? t.blocked : t.border)
          .when(!!live, (el) => el.hover((s) => s.bg(t.hover)).on_click(() => this.go(st.terminal ?? name)))
          .child(h_flex().gap(6).items_center().child(dot(state))
            .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium().child(task.id))
            .child(div().flex_none().text_size(10.5).text_color(t.dim).child(task.role.replace("-dev", ""))))
          .child(div().text_size(11).text_color(t.muted).truncate().child(line(st.doing) || line(st.done) || (task.after && task.after !== "-" ? `after ${task.after}` : state)))
          .when(d.reports.has(task.id), (el) => el.child(link(`r-${job.id}-${task.id}`, "report", `${d.dir}/tasks/${task.id}.md`)));
      };

      const round = (r) => h_flex().gap(5).items_center()
        .child(div().w(22).text_size(11).text_color(t.dim).child(`R${r.n}`))
        .children(REVIEWERS.map(([key, agent]) => {
          const v = r.verdicts[key];
          const running = !v && d.status[agent]?.state === "working";
          const skipped = v === "SKIPPED";
          const color = v === "PASS" ? t.done : v === "CHANGES" ? t.blocked : running ? t.working : t.dim;
          return div().id(`v-${job.id}-${r.n}-${key}`).px(7).py(1).rounded(9).text_size(10.5).border_1().border_color(color)
            .bg(v && !skipped ? color : t.background).text_color(v && !skipped ? t.background : color)
            .when(!!v, (el) => el.hover((s) => s.opacity(0.8)).on_click(() => this.open(`${d.dir}/round-${r.n}/review-${key}.md`)))
            .when(running, (el) => el.loop("opacity", { from: 0.4, to: 1, period: 1200 }))
            .child(`${key}${v === "PASS" ? " ✓" : v === "CHANGES" ? " ✕" : skipped ? " –" : ""}`);
        }));

      const files = [["diagnosis.md", "diagnosis"], ["spec.md", "spec"], ["findings.md", "findings"], ["plan.md", "plan"], ["review-plan.md", `plan check${d.planCheck ? ` ${d.planCheck}` : ""}`],
        ["integration.md", "integration"], ["follow-ups.md", "follow-ups"], ["decision.md", d.decision ?? "decision"]].filter(([f]) => d.has.has(f));

      return v_flex().id(`job-${job.id}`).w_full().p(10).gap(8).rounded(9).bg(t.surface).border_1()
        .border_color(human ? t.blocked : t.border).when(FINISHED.includes(stage), (el) => el.opacity(0.55))
        .child(h_flex().gap(8).items_center()
          .child(div().id(`lead-${job.id}`).flex_none().when(!!leadT, (el) => el.hover((s) => s.opacity(0.7)).on_click(() => this.go(leadName(job))))
            .child(h_flex().gap(6).items_center().child(dot(designerWorking ? "working" : leadT?.status ?? (leadT ? "idle" : null))).child(div().font_semibold().child(job.id))))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(line(leadDoing(job, lead)) || line(job.feature)))
          .when(lead.round > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(`round ${lead.round}`)))
          .when(!!type, (el) => el.child(pill(type, t.muted, false)))
          .when(!!size, (el) => el.child(pill(size, t.muted, false)))
          .when(!!job.design, (el) => el.child(pill("design", t.muted, false)))
          .when(!!job.specCheck && !job.design, (el) => el.child(pill("spec check", t.muted, false)))
          .when(!!job.capability, (el) => el.child(pill(job.capability, t.muted, false)))
          .child(pill(line(stage), human ? t.blocked : t.accent, human)))
        .child(h_flex().gap(3).children(STAGES.map((s, i) => v_flex().flex_1().gap(3)
          .child(div().h(3).rounded(2).bg(i < at ? t.accent : i === at ? (human ? t.blocked : t.working) : t.border))
          .child(div().text_size(10).text_color(i === at ? t.foreground : t.dim).child(s)))))
        .when(!!job.waitingFor, (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(`waiting for ${job.waitingFor}`)))
        .when(!!designer && line(designer.state) !== "done", (el) => el.child(div().text_size(11.5).text_color(designerWorking ? t.working : t.muted)
          .child(`designer: ${line(designer.state) || "?"}${line(designer.doing) ? ` – ${line(designer.doing)}` : ""}`)))
        .when(!!pending, (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(`report not delivered: ${pending}`)))
        .when(!!d.broken?.length, (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(`status file broken: ${d.broken.join(", ")}`)))
        .when(d.tasks.length > 0, (el) => el.child(h_flex().gap(8).flex_wrap().items_start().children(d.tasks.map(card))))
        .children(d.rounds.map(round))
        .when(files.length > 0, (el) => el.child(h_flex().gap(10).children(files.map(([f, label]) => link(`f-${job.id}-${f}`, label, `${d.dir}/${f}`)))));
    };

    return v_flex().id("factory").size_full().min_h(0).bg(t.canvas).text_color(t.foreground).text_size(13)
      .child(h_flex().h(40).flex_none().px(12).gap(12).items_center().border_b(1).border_color(t.border).bg(t.background)
        .child(div().font_semibold().child("Factory"))
        .child(div().text_size(11.5).text_color(t.dim).child(this.folder().split("/").pop() ?? ""))
        .child(div().flex_1())
        .child(chips("queue", b?.queue ?? []))
        .child(chips("merge", b?.mergeQueue ?? [])))
      .child(v_flex().id("factory-jobs").flex_1().min_h(0).p(10).gap(10).overflow_y_scrollbar()
        .when(!!this.checks, (el) => el.child(div().text_size(11.5).text_color(t.dim).child(this.checks)))
        .when(!!this.error, (el) => el.child(div().p(10).text_size(12).text_color(t.dim).child(this.error)))
        .when(!!idle, (el) => el.child(div().p(8).rounded(7).border_1().border_color(t.blocked).text_size(12).text_color(t.blocked)
          .child(`idle${idle?.minutes == null ? "" : ` ${idle.minutes} min`}: no job works – ${idle?.reasons.join(", ")}`)))
        .when(!this.error && jobs.length === 0, (el) => el.child(div().p(10).text_size(12).text_color(t.dim)
          .child("No jobs yet. Start one with /factory <feature>.")))
        .children(this.caps.map((c) => h_flex().gap(8).items_center().child(div().font_semibold().text_size(12).child(`${c.id} ${c.merged}/${c.total}`))
          .when(c.held, (el) => el.child(pill("held", t.blocked, false)))))
        .children(jobs.map(lane)));
  }
}
