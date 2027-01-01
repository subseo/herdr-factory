// The manager's /factory commands as the band lists them below the prompt. Claude Code completes
// `/factory` but not its words, so the band shows them; the list lives in the CLI (served by
// `factory band --json`): it follows the installed CLI (`factory doctor` flags a kit that is
// behind), and test/templates.test.js keeps it equal to the manager skill's argument-hint.

/** @typedef {{name: string, args: string, text: string}} ManagerCommand */

/** In the skill's argument-hint order; `""` is bare `/factory`, `<feature>` any other text. */
export const MANAGER_COMMANDS = Object.freeze(/** @type {ManagerCommand[]} */ ([
  { name: "", args: "", text: "start, or take over as manager (after a reboot)" },
  { name: "setup", args: "", text: "set up the factory in this repo" },
  { name: "<feature>", args: "", text: "queue a feature as a job (any other text)" },
  { name: "bug", args: "<text>", text: "report a bug: its cause is proven first, then it is fixed" },
  { name: "discover", args: "<idea>", text: "clarify a feature with you before it becomes a job" },
  { name: "review", args: "<targets> <request>", text: "a review job that audits existing code" },
  { name: "capability", args: "<text>", text: "cut a request too big for one job into features" },
  { name: "next", args: "", text: "start the next backlog line" },
  { name: "auto supervised", args: "[n]", text: "jobs start alone, n or endless, and you look at what they change before the merge" },
  { name: "auto standard", args: "[n]", text: "jobs start and merge alone, n or endless" },
  { name: "auto off", args: "", text: "autopilot off" },
  { name: "night", args: "<cap-id|n|all|stop|report>", text: "work alone overnight; settles your questions first, reports in the morning" },
  { name: "status", args: "", text: "jobs, stages and what waits for you" },
  { name: "triage", args: "", text: "sort follow-ups into the backlog now" },
  { name: "approve", args: "[job-id]", text: "let a job through to the merge queue" },
  { name: "rework", args: "[job-id] [note]", text: "send a job back with a note" },
  { name: "resume", args: "[job-id]", text: "let jobs go on after a restart, or start a lead again" },
].map((c) => Object.freeze(c))));
