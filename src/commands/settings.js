// factory settings: choose once per machine whether the factory works with Claude only or
// with Claude + Pi (and install or remove the pi-code package to match), and which preset
// (~/.config/factory/presets.json) new jobs get (--project: only those of this repo, stored on its board), and whether Claude sessions come back after a reboot.
import { readBoard, updateBoard } from "../board.js";
import { register } from "../cli.js";
import { loadConfig } from "../config.js";
import { FactoryError } from "../errors.js";
import { withLock } from "../lock.js";
import { assertManager } from "../manager.js";
import { hasPi, listsPiCode, PI_CODE_SPEC, PI_CODE_VERSION, PI_INSTALL_HINT, piCodeSource, piCodeVersion, runPi } from "../pi.js";
import { activePresetName, assertPiOn, BUILTIN, LEAVE_PROJECT_PRESET, noPresetError, piOffError, presetName, readPresetsSafe } from "../presets.js";
import { repoRoot } from "../repo.js";
import { readUserSettings, SETTINGS_SHOWN, userSettingsPath, writeUserSettings } from "../user-settings.js";
import { LEAST, vmOfMachine } from "../vm-pool.js";

/** @typedef {import("../ctx.js").Ctx} Ctx */
/** @typedef {import("../user-settings.js").UserSettings} UserSettings */
/** @typedef {import("../presets.js").Preset} Preset */
/** @typedef {{presets: Preset[], error: string|null}} Presets what readPresetsSafe returns */

const USAGE = "factory settings [--pi on|off] [--preset <name> [--project]] [--resume on|off] [--design-canvas on|off] [--vm-cores|--vm-memory|--vm-free-disk <n>|default]";

/** What each flag sets in `vm` of settings.json. */
const VM_FLAGS = /** @type {const} */ ({ "vm-cores": "cores", "vm-memory": "memoryGb", "vm-free-disk": "minFreeDiskGb" });
/** @typedef {keyof typeof VM_FLAGS} VmFlag */
/** Below this a run in a VM is soon ended for want of disk (src/vm-limits.js). */
const LEAST_FREE_DISK_GB = 10;

/** @param {Ctx} ctx @param {Awaited<ReturnType<typeof vmOfMachine>>} vm */
const vmLine = (ctx, vm) => `VMs of this machine: ${vm.cores} of ${ctx.machine().cores} cores, ${vm.memoryGb} of ${Math.floor(ctx.machine().memoryGb)} GB for all together; checks start only with ${vm.minFreeDiskGb} GB of free disk`;

/** @param {UserSettings} s */
const agents = (s) => s.pi === true ? "Claude + Pi" : s.pi === false ? "Claude only" : "not chosen yet";
/** @param {UserSettings} s */
const resumeLine = (s) => `Resume after reboot: ${s.resume === true ? "on" : "off"}`;

/** @param {UserSettings} s */
const canvasLine = (s) => `Design canvas: ${s.designCanvas === true ? "on" : "off"}`;

/** The numbered presets; a broken presets.json shows its message, and only the built-in ones are offered. @param {Presets} p */
const presetLines = (p) => [...(p.error ? [p.error] : []), ...p.presets.map((x, i) => `  ${i + 1}  ${x.name} (${x.harness})`)];

/**
 * @param {Ctx} ctx @param {Presets} p @param {UserSettings} settings @param {string[]} ran
 * @param {boolean} changed @param {string} text
 */
const result = (ctx, p, settings, ran, changed, text) => ({
  data: { path: userSettingsPath(ctx), pi: typeof settings.pi === "boolean" ? settings.pi : null,
    piCodeByFactory: settings.piCodeByFactory === true, changed, ran,
    preset: activePresetName(settings), resume: settings.resume === true, designCanvas: settings.designCanvas === true, presets: p.presets.map((x) => ({ name: x.name, harness: x.harness })),
    ...(p.error ? { presetsError: p.error } : {}) },
  text,
});

/** @param {import("../ctx.js").RunResult} r */
const piError = (r) => (r.stderr || r.stdout).trim() || `exit code ${r.code}`;

/**
 * Turns Pi on or off; writes the file only after pi did its part. Off also moves the active preset
 * back to BUILTIN unless it is a claude preset, so the default never needs a harness that is off.
 * @param {Ctx} ctx @param {Presets} p @param {UserSettings} before @param {boolean} on
 */
async function choose(ctx, p, before, on) {
  /** @type {string[]} */
  const ran = [];
  /** @param {string[]} args */
  const pi = async (args) => {
    const r = await runPi(ctx, args);
    ran.push(`pi ${args.join(" ")}`);
    if (r.code !== 0) throw new FactoryError(`pi ${args.join(" ")} failed: ${piError(r)}. Nothing changed.`, 1, { ran });
  };
  // A failed pi list is no answer: read as "no pi-code" it would take over a user's pi-code (on)
  // or forget the factory's (off).
  const listOrFail = async () => {
    const r = await runPi(ctx, ["list"]);
    if (r.code !== 0) throw new FactoryError(`pi list failed: ${piError(r)}. Nothing changed.`, 1, { ran });
    return r.stdout;
  };
  /** @type {UserSettings} */
  let after;
  let text;
  if (on) {
    if (!(await hasPi(ctx))) throw new FactoryError(`pi is not installed: ${PI_INSTALL_HINT}, then run factory settings --pi on`, 3);
    const list = await listOrFail();
    const version = piCodeVersion(list);
    const mine = before.piCodeByFactory === true;
    if (!listsPiCode(list)) {
      await pi(["install", PI_CODE_SPEC]);
      after = { ...before, pi: true, piCodeByFactory: true };
      text = "Pi is on: installed pi-code into pi.";
    } else if (mine && version !== PI_CODE_VERSION) {
      // The factory owns this pi-code, so it may move it to the pinned version.
      await pi(["install", PI_CODE_SPEC]);
      after = { ...before, pi: true, piCodeByFactory: true };
      text = `Pi is on: updated pi-code ${version ?? "(no version)"} to ${PI_CODE_VERSION}.`;
    } else {
      // A pi-code the user installed is never taken over or changed.
      after = { ...before, pi: true, piCodeByFactory: mine };
      text = "Pi is on (pi-code was already installed).";
    }
  } else if (before.piCodeByFactory === true) {
    after = { ...before, pi: false, piCodeByFactory: false };
    const installed = await hasPi(ctx);
    // A broken pi must not block going back to Claude only: the factory keeps its pi-code claim, so
    // a later --pi off (with pi working again) still removes it.
    const listed = installed ? await runPi(ctx, ["list"]) : null;
    const list = listed?.code === 0 ? listed.stdout : null;
    if (listed && listed.code !== 0) {
      after = { ...before, pi: false, piCodeByFactory: true };
      text = `Claude only. pi list failed (${piError(listed)}): pi-code not removed – run factory settings --pi off again once pi works.`;
    } else if (list !== null && listsPiCode(list)) {
      await pi(["remove", piCodeSource(list)]);
      text = "Claude only: removed pi-code from pi.";
    } else if (list === null) text = "Claude only (pi is not installed, nothing to remove).";
    else text = "Claude only (pi-code is not in pi list, nothing to remove).";
  } else {
    // No pi call at all: a Claude-only user gets nothing run or installed.
    after = { ...before, pi: false };
    text = before.pi === true ? "Claude only. pi-code stays: the factory did not install it." : "Claude only.";
  }
  const active = activePresetName(before);
  // A preset that is gone, or that a broken presets.json can't tell about, moves back to be safe;
  // the built-in ones are always known, and claude and codex presets need no Pi and stay.
  const harness = p.presets.find((x) => x.name === active)?.harness;
  if (!on && (harness === undefined || harness === "pi")) {
    after.preset = BUILTIN;
    text += ` The preset is now ${BUILTIN}.`;
  }
  const own = on ? null : await projectPreset(ctx);
  if (own && p.presets.find((x) => x.name === own)?.harness === "pi")
    text += ` This project's preset ${own} uses pi: ${LEAVE_PROJECT_PRESET} goes back to the machine's.`;
  const changed = JSON.stringify(after) !== JSON.stringify(before);
  if (changed) await writeUserSettings(ctx, after);
  return result(ctx, p, after, ran, changed, text);
}

/**
 * Makes `name` the active preset; no pi call. Unknown name: noPresetError; a pi preset while Pi is off: piOffError.
 * @param {Ctx} ctx @param {Presets} p @param {UserSettings} before @param {string} typed
 */
async function setPreset(ctx, p, before, typed) {
  const name = presetName(typed);
  const preset = p.presets.find((x) => x.name === name);
  if (!preset) throw noPresetError(name, p.presets);
  assertPiOn(preset, before);
  const own = await projectPreset(ctx);
  const changed = activePresetName(before) !== name;
  const after = changed ? { ...before, preset: name } : before;
  if (changed) await writeUserSettings(ctx, after);
  return result(ctx, p, after, [], changed,
    `Preset: ${name}.${own ? ` This project keeps its own preset ${own}: add --project to change it.` : ""}`);
}

/** The word that takes a project's preset away again. */
const MACHINE = "default";

/** This repo's own preset for new jobs; null outside a repo and when it has none. @param {Ctx} ctx */
async function projectPreset(ctx) {
  const repo = await repoRoot(ctx).catch(() => null);
  const preset = repo ? (await readBoard(repo)).preset : null;
  return typeof preset === "string" && preset ? presetName(preset) : null;
}

/** The line that names it. @param {string|null} own */
const projectLine = (own) => own
  ? [`Preset of this project: ${own} (for its new jobs; ${LEAVE_PROJECT_PRESET} goes back to the machine's)`] : [];

/**
 * Sets this repo's preset for new jobs on its board; MACHINE removes it. Manager only, settings.json stays.
 * @param {Ctx} ctx @param {Presets} p @param {UserSettings} settings @param {string} typed
 */
async function setProjectPreset(ctx, p, settings, typed) {
  const name = presetName(typed);
  const repo = await repoRoot(ctx);
  await loadConfig(repo);
  await assertManager(ctx, repo, "factory settings --project");
  const preset = p.presets.find((x) => x.name === name);
  if (name !== MACHINE) {
    if (!preset) throw noPresetError(name, p.presets);
    assertPiOn(preset, settings);
  }
  const before = (await readBoard(repo)).preset ?? null, after = name === MACHINE ? null : name;
  if (before !== after) await updateBoard(repo, (b) => {
    if (after === null) delete b.preset;
    else b.preset = after;
  });
  const r = result(ctx, p, settings, [], before !== after, after === null
    ? `New jobs of this project and factory manager start get the machine's preset again: ${activePresetName(settings)}.`
    : `New jobs of this project and factory manager start get the preset ${after}. Started jobs keep theirs.`);
  return { ...r, data: { ...r.data, projectPreset: after } };
}

/**
 * Turns the designer's claude.ai canvas on or off; nothing else changes. `factory design render` reports it as publishCanvas.
 * @param {Ctx} ctx @param {Presets} p @param {UserSettings} before @param {boolean} on
 */
async function setDesignCanvas(ctx, p, before, on) {
  const changed = (before.designCanvas === true) !== on;
  const after = changed ? { ...before, designCanvas: on } : before;
  if (changed) await writeUserSettings(ctx, after);
  return result(ctx, p, after, [], changed, `${canvasLine(after)}.`);
}

/**
 * Turns resume on or off; nothing else changes and no pi call. The kit's factory-resume hook reads it.
 * @param {Ctx} ctx @param {Presets} p @param {UserSettings} before @param {boolean} on
 */
async function setResume(ctx, p, before, on) {
  const changed = (before.resume === true) !== on;
  const after = changed ? { ...before, resume: on } : before;
  if (changed) await writeUserSettings(ctx, after);
  return result(ctx, p, after, [], changed, `${resumeLine(after)}.`);
}

/**
 * What all VMs of this machine may use, of all projects. Checks that wait follow it at once; VMs that run keep what they have.
 * @param {Ctx} ctx @param {Presets} p @param {VmFlag} flag @param {string} value
 */
async function setVm(ctx, p, flag, value) {
  const key = VM_FLAGS[flag], there = ctx.machine(), n = Number(value);
  const [least, most] = { cores: [LEAST.cores, there.cores], memoryGb: [LEAST.memoryGb, Math.floor(there.memoryGb)], minFreeDiskGb: [LEAST_FREE_DISK_GB, Infinity] }[key];
  if (value !== "default" && !(/^\d{1,6}$/.test(value) && n >= least && n <= most))
    throw new FactoryError(`--${flag} takes default or a whole number from ${least}${most === Infinity ? " on" : ` to ${most}`}\nUsage: ${USAGE}`, 2);
  // Two clicks in the band come right after each other.
  return withLock(`${userSettingsPath(ctx)}.lock`, async () => {
    const was = await vmOfMachine(ctx), before = await readUserSettings(ctx), { vm: own, ...others } = before;
    const { [key]: _, ...rest } = /** @type {Record<string, unknown>} */ (own ?? {}), vm = value === "default" ? rest : { ...rest, [key]: n };
    const after = Object.keys(vm).length ? { ...others, vm } : others, changed = JSON.stringify(after) !== JSON.stringify(before);
    if (changed) await writeUserSettings(ctx, after);
    const now = await vmOfMachine(ctx), r = result(ctx, p, after, [], changed, `${vmLine(ctx, now)}.${was[key] === now[key] ? "" : " What waits follows it now; VMs that run keep what they have."}`);
    return { ...r, data: { ...r.data, vm: now } };
  }, "another factory command is changing the settings: run this again");
}

/** Option 3 of the menu. @param {Ctx} ctx @param {Presets} p @param {UserSettings} settings @param {NonNullable<Ctx["ask"]>} ask */
async function presetMenu(ctx, p, settings, ask) {
  const active = activePresetName(settings);
  ctx.out(presetLines(p).join("\n"));
  for (;;) {
    const a = (await ask(`Choose a preset by number, Enter keeps ${active}: `))?.trim();
    if (a === undefined || a === "") return result(ctx, p, settings, [], false, `Nothing changed. Preset: ${active}.`);
    const preset = /^\d+$/.test(a) ? p.presets[Number(a) - 1] : undefined;
    if (!preset) continue;
    // In the menu a refusal is an answer, not a failure: say why and leave everything as it is.
    if (preset.harness === "pi" && settings.pi !== true) return result(ctx, p, settings, [], false, piOffError(preset.name).message);
    return setPreset(ctx, p, settings, preset.name);
  }
}

/** @param {Ctx} ctx @param {Presets} p @param {UserSettings} settings @param {NonNullable<Ctx["ask"]>} ask */
async function menu(ctx, p, settings, ask) {
  ctx.out([
    `Factory settings – ${SETTINGS_SHOWN}`,
    `Agents: ${agents(settings)}`,
    `Preset: ${activePresetName(settings)}`,
    ...projectLine(await projectPreset(ctx)),
    resumeLine(settings),
    "  1  Claude only (nothing is installed)",
    "  2  Claude + Pi (installs pi-code into pi)",
    "  3  Choose the preset",
    "  4  Resume Claude sessions after a reboot: on/off",
  ].join("\n"));
  for (;;) {
    const answer = await ask("Choose 1, 2, 3 or 4, Enter keeps the current setting: ");
    const a = answer?.trim();
    if (a === "1" || a === "2") return choose(ctx, p, settings, a === "2");
    if (a === "3") return presetMenu(ctx, p, settings, ask);
    if (a === "4") return setResume(ctx, p, settings, settings.resume !== true);
    if (a === undefined || a === "") return result(ctx, p, settings, [], false, `Nothing changed. Agents: ${agents(settings)}.`);
  }
}

register("settings", {
  summary: "Choose once per machine: Claude only or Claude + Pi (installs pi-code into pi), the preset for new jobs, and resume after a reboot",
  usage: USAGE,
  options: { pi: { type: "string" }, preset: { type: "string" }, project: { type: "boolean" }, resume: { type: "string" },
    "design-canvas": { type: "string" }, "vm-cores": { type: "string" }, "vm-memory": { type: "string" }, "vm-free-disk": { type: "string" } },
  async run(ctx, { values, json }) {
    const choice = values.pi;
    const name = /** @type {string|undefined} */ (values.preset);
    const resume = values.resume;
    const canvas = values["design-canvas"];
    const ofVms = /** @type {VmFlag[]} */ (Object.keys(VM_FLAGS)).filter((flag) => values[flag] !== undefined);
    if ([choice, name, resume, canvas, ...ofVms].filter((v) => v !== undefined).length > 1)
      throw new FactoryError(`give only one of --pi, --preset, --resume, --design-canvas and --vm-…\nUsage: ${USAGE}`, 2);
    if (choice !== undefined && choice !== "on" && choice !== "off")
      throw new FactoryError(`--pi takes on or off\nUsage: ${USAGE}`, 2);
    if (resume !== undefined && resume !== "on" && resume !== "off")
      throw new FactoryError(`--resume takes on or off\nUsage: ${USAGE}`, 2);
    if (canvas !== undefined && canvas !== "on" && canvas !== "off")
      throw new FactoryError(`--design-canvas takes on or off\nUsage: ${USAGE}`, 2);
    if (values.project && name === undefined) throw new FactoryError(`--project goes with --preset\nUsage: ${USAGE}`, 2);
    const settings = await readUserSettings(ctx);
    // A broken presets.json blocks only --preset: the menu and --pi still work.
    const p = await readPresetsSafe(ctx);
    if (name !== undefined) {
      if (p.error) throw new FactoryError(p.error, 1);
      return values.project ? setProjectPreset(ctx, p, settings, name) : setPreset(ctx, p, settings, name);
    }
    if (choice) return choose(ctx, p, settings, choice === "on");
    if (resume) return setResume(ctx, p, settings, resume === "on");
    if (canvas) return setDesignCanvas(ctx, p, settings, canvas === "on");
    if (ofVms.length) return setVm(ctx, p, ofVms[0], String(values[ofVms[0]]));
    if (ctx.ask && !json) return menu(ctx, p, settings, ctx.ask);
    const own = await projectPreset(ctx);
    const r = result(ctx, p, settings, [], false, [
      `Agents: ${agents(settings)} (${SETTINGS_SHOWN})`,
      `Preset: ${activePresetName(settings)}`,
      ...projectLine(own),
      ...presetLines(p),
      'run factory settings --pi on|off or factory settings --preset "<name>" to change it',
      resumeLine(settings),
      "run factory settings --resume on|off to change it",
      canvasLine(settings),
      "run factory settings --design-canvas on|off to change it",
      await vmOfMachine(ctx).then((vm) => vmLine(ctx, vm), (e) => /** @type {Error} */ (e).message),
      "run factory settings --vm-cores|--vm-memory|--vm-free-disk <n>|default to change it",
    ].join("\n"));
    return { ...r, data: { ...r.data, projectPreset: own } };
  },
});
