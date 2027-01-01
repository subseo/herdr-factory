import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren } from 'claude-code'

import type { BandCommand, BandData, BandHint, BandLink, BandMachine, BandPending, BandQuestion, BandQueue, BandRerun, BandSettings, BandSize, BandSized, BandStep, BandValue, BandVms } from '../types'

// The factory band above the manager's prompt: the human's open questions with what they need to
// answer them, the factory's state, the recurring settings and the /factory commands. All factory
// logic stays in the CLI: the band polls `factory band --json`, and every click runs a factory
// command by argv. It reads the prompt's draft (prompt.edit, prompt.change, prompt.fill) only to
// complete a /factory command, and fills the prompt only with a command name the CLI listed.

type $ = EngineInterface

const POLL_MS = 3000
const UNDO_MS = 5000
const RUN_MS = 10000
const SETTING_MS = 30000
// factory answer can run a setup (prepare) or send to a lead with retries: the engine's maximum.
const ANSWER_MS = 600000
const HINT_MS = 15000
const MAX_CARDS = 6
const GROUND = '#263042'
const CHIP = '#36425a'
// A tone's quiet ground (a key at rest, a badge) and its full fill (the picked key, send).
const TONE_BG: Record<Tone, string> = { success: '#1f3d2a', warning: '#45351a', subtle: CHIP, suggestion: '#2e3a58' }
const TONE_FILL: Record<Tone, string> = { success: '#3fa463', warning: '#e0a43a', subtle: '#8a93a6', suggestion: '#8fa3d6' }
const ON_FILL = '#141a24'
// The dim rules between the band's parts, and the width of its label columns.
const RULE = '#3a4660'
const LABEL_W = 10
const SETTING_W = 11
// The footer's ground: a shade darker than the band's, so the commands read as its own part.
const FOOT = '#1c2433'
// The completion's rows: the band has half the terminal in fullscreen, so the list stays short
// and the human narrows it by typing.
const MAX_HITS = 6
// The Settings tab's check steps: rows before "+ n more", and what a click on a queue sets next.
const MAX_STEPS = 6
const QUEUE_W = 9
const SIZE_W = 11
const NEXT_QUEUE: Record<BandQueue, BandQueue> = { short: 'mid', mid: 'long', long: 'short' }
const NEXT_SIZE: Record<BandSize, BandSize> = { small: 'medium', medium: 'large', large: 'small' }
// What one click adds or takes away, and the flag of factory settings that does it.
const VM_STEPS = { cores: { by: 1, flag: '--vm-cores' }, memoryGb: { by: 2, flag: '--vm-memory' }, minFreeDiskGb: { by: 10, flag: '--vm-free-disk' } } as const
const KEYS = 'ctrl+x tab focus · digits or ↑↓ ⏎ pick · ctrl+x ctrl+a collapse'

const dataAtom = atom({ plugin: 'factory-band', key: 'data' } as const, null)
const errorAtom = atom({ plugin: 'factory-band', key: 'error' } as const, null)
const tabAtom = atom({ plugin: 'factory-band', key: 'tab' } as const, null)
const pendingAtom = atom({ plugin: 'factory-band', key: 'pending' } as const, null)
const draftsAtom = atom({ plugin: 'factory-band', key: 'drafts' } as const, {})
const picksAtom = atom({ plugin: 'factory-band', key: 'picks' } as const, {})
const hintAtom = atom({ plugin: 'factory-band', key: 'hint' } as const, null)
// The prompt's draft while it reads like a /factory command (else null), for the footer.
const draftAtom = atom({ plugin: 'factory-band', key: 'draft' } as const, null)
// The first command row the completion shows: it follows the focus (followFocus).
const offsetAtom = atom({ plugin: 'factory-band', key: 'offset' } as const, 0)
// Whether the Settings or the VMs tab shows every check step: only until the tab changes.
const allStepsAtom = atom({ plugin: 'factory-band', key: 'allSteps' } as const, false)
const notesAtom = atom({ plugin: 'factory-band', key: 'notes' } as const, [])

// What only this load needs: the project folder, the poll in flight, the undo timer, what was
// written last (so an unchanged poll redraws nothing).
let root: string | null = null
let isPolling = false
let undoTimer: { cancel: () => void } | null = null
let lastText = ''
let vmClicks: Promise<void> = Promise.resolve()
let lastStatus: string | undefined = undefined

// ---- text: every agent- or board-written string is clipped before it is drawn

// Bidi controls can make agent-written text read in another order than it runs: never drawn.
const BIDI = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g

/** One line, no control, bidi or invisible characters, at most `n` characters. */
const clip = (text: string, n: number): string => {
  const line = text.replace(BIDI, '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return line.length > n ? `${line.slice(0, Math.max(1, n - 1))}…` : line
}

// A command the human runs with one click (a setup's Run, ▶) is drawn whole, never cut: past
// these limits the band offers no click for it and the human answers in the chat.
const CODE_MAX = 400
const CODE_LINES = 8

/** A command's lines as they run: no control or bidi characters, nothing cut. */
const codeLines = (text: string): string[] =>
  text.replace(BIDI, '').split(/\r\n|\r|\n/).map((l) => l.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' '))

const codeFits = (q: BandQuestion): boolean =>
  q.code === undefined || (q.code.length <= CODE_MAX && codeLines(q.code).length <= CODE_LINES)

/** The options the band offers: no Run for a command it cannot draw whole. */
const shownOption = (q: BandQuestion, label: string): boolean => codeFits(q) || label !== 'Run'

// An option key takes the color of what it does: go on green, send back amber, wait grey;
// a plain pick (an artboard, a question's answer) the band's blue.
type Tone = 'success' | 'warning' | 'subtle' | 'suggestion'
const toneOf = (label: string): Tone =>
  label === 'Approve' || label === 'Run' ? 'success'
    : label === 'Rework' || label === 'Change' ? 'warning'
      : label === 'Not now' ? 'subtle' : 'suggestion'

const str = (x: unknown): string => (typeof x === 'string' ? x : '')
const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : [])
const rec = (x: unknown): Record<string, unknown> => (typeof x === 'object' && x !== null && !Array.isArray(x) ? (x as Record<string, unknown>) : {})

const queueOf = (x: unknown): BandQueue | null => (x === 'short' || x === 'mid' || x === 'long' ? x : null)

const stepsOf = (x: unknown): BandStep[] => list(x).slice(0, 200).map(rec).flatMap((r) => {
  const queue = queueOf(r.queue)
  return typeof r.component === 'string' && r.component && (r.kind === 'test' || r.kind === 'e2e') && queue
    ? [{ component: r.component, kind: r.kind, queue, time: typeof r.time === 'string' ? r.time : null, fits: queueOf(r.fits) }] : []
})

const rerunsOf = (x: unknown): BandRerun[] => list(x).slice(0, 200).map(rec).flatMap((r) =>
  typeof r.component === 'string' && r.component && typeof r.command === 'string' && r.command
    ? [{ component: r.component, command: r.command, on: r.on === true, own: r.own === true }] : [])

const sizeOf = (x: unknown): BandSize | null => (x === 'small' || x === 'medium' || x === 'large' ? x : null)
const num = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) ? x : 0)

function vmsOf(x: unknown): BandVms {
  const m = rec(rec(x).machine), p = rec(rec(x).project)
  const value = (v: unknown): BandValue => { const r = rec(v); return { n: num(r.n), least: num(r.least), most: typeof r.most === 'number' ? r.most : null, isDefault: r.isDefault === true } }
  const used = (v: unknown) => ({ ...value(v), used: num(rec(v).used) })
  const sized: BandSized[] = list(p.steps).slice(0, 200).map(rec).flatMap((r) => {
    const size = sizeOf(r.size)
    return typeof r.component === 'string' && r.component && (r.kind === 'test' || r.kind === 'e2e') && size
      ? [{ component: r.component, kind: r.kind, size, time: typeof r.time === 'string' ? r.time : null, fits: sizeOf(r.fits) }] : []
  })
  return {
    isOld: false,
    machine: typeof m.error === 'string' ? { error: m.error } : {
      cores: used(m.cores), memoryGb: used(m.memoryGb), minFreeDiskGb: value(m.minFreeDiskGb), freeDiskGb: typeof m.freeDiskGb === 'number' ? m.freeDiskGb : null,
      running: num(m.running), waiting: num(m.waiting), keepsRoom: m.keepsRoom === true, layersGb: num(m.layersGb),
    },
    project: typeof p.on !== 'boolean' ? null : { on: p.on, network: str(p.network), buildSize: sizeOf(p.buildSize) ?? 'large', layersGb: num(p.layersGb), steps: sized },
  }
}

/** `factory band --json` checked field by field: anything off is dropped, never drawn raw. */
function checkData(raw: unknown): BandData {
  const r = rec(raw)
  const empty: BandData = { manager: false, summary: '', now: '', idle: null, staging: null, settings: null, vms: null, questions: [], undelivered: [], commands: [] }
  if (r.manager !== true) return empty
  if (typeof r.error === 'string') return { ...empty, manager: true, error: r.error }
  const s = rec(r.settings)
  const auto = rec(s.auto)
  const night = rec(s.night)
  const settings: BandSettings | null = r.settings === undefined ? null : {
    auto: { on: auto.on === true, left: typeof auto.left === 'number' ? auto.left : null, mode: auto.mode === 'supervised' || auto.mode === 'autonomous' ? auto.mode : 'standard' },
    night: typeof night.merged === 'number' && typeof night.total === 'number' ? { merged: night.merged, total: night.total } : null,
    maxParallel: typeof s.maxParallel === 'number' ? s.maxParallel : 1,
    preset: str(s.preset),
    presetSource: str(s.presetSource),
    presets: list(s.presets).filter((p): p is string => typeof p === 'string').slice(0, 20),
    resume: s.resume === true,
    steps: Array.isArray(s.steps) ? stepsOf(s.steps) : null,
    reruns: rerunsOf(s.reruns),
  }
  const idle = rec(r.idle)
  const staging = rec(r.staging)
  const questions: BandQuestion[] = list(r.questions).slice(0, 50).map((x) => {
    const q = rec(x)
    const options = list(q.options).map(rec).map((o) => ({
      label: str(o.label),
      note: o.note === 'required' || o.note === 'optional' ? o.note : 'none',
    } as const)).filter((o) => o.label)
    const links = list(q.links).map(rec).map((l) => ({
      label: str(l.label),
      kind: l.kind === 'url' || l.kind === 'terminal' || l.kind === 'run' ? l.kind : 'file',
      target: str(l.target),
    } as const)).filter((l) => l.target)
    return {
      id: str(q.id), job: typeof q.job === 'string' ? q.job : null, tab: str(q.tab) || 'manager',
      kind: str(q.kind), title: str(q.title), body: str(q.body), since: str(q.since),
      options, note: { placeholder: str(rec(q.note).placeholder) }, links,
      ...(Array.isArray(q.steps) ? { steps: list(q.steps).map(str) } : {}),
      ...(typeof q.code === 'string' ? { code: q.code } : {}),
      ...(q.chatOnly === true ? { chatOnly: true } : {}),
    }
  }).filter((q) => q.id)
  return {
    manager: true, summary: str(r.summary), now: str(r.now),
    idle: r.idle ? { minutes: typeof idle.minutes === 'number' ? idle.minutes : null, reasons: list(idle.reasons).map(str) } : null,
    staging: str(staging.text) ? { text: str(staging.text), tone: staging.tone === 'error' || staging.tone === 'warning' ? staging.tone : 'info' } : null,
    settings, vms: r.vms === undefined ? null : vmsOf(r.vms), questions, undelivered: list(r.undelivered).map(str).filter(Boolean),
    commands: list(r.commands).slice(0, 30).map(rec)
      .filter((c) => typeof c.name === 'string' && typeof c.args === 'string' && typeof c.text === 'string')
      // Clipped here: a name also goes into the prompt and into element keys.
      .map((c) => ({ name: clip(str(c.name), 40), args: clip(str(c.args), 60), text: clip(str(c.text), 120) })),
  }
}

const autoText = (s: BandSettings | null): string =>
  !s ? 'auto ?' : s.night ? `night ${s.night.merged}/${s.night.total}` : !s.auto.on ? 'auto off' : `${s.auto.mode} ${s.auto.left === null ? '∞' : s.auto.left}`

/** The status line: `factory: <n> open · <mode> <left|∞>`, `… · auto off` or `… · night <merged>/<all>`, also while the band is collapsed. */
const statusOf = (d: BandData | null): string | undefined =>
  !d || !d.manager ? undefined : d.error ? 'factory: board broken' : `factory: ${d.questions.length} open · ${autoText(d.settings)}`

/** The header's autopilot badge: the night run's progress, else the mode with the budget left, endless, or off; amber on the last job. */
const badgeOf = (s: BandSettings | null): { text: string; tone: Tone } | null =>
  !s ? null
    : s.night ? { text: `night ● ${s.night.merged}/${s.night.total}`, tone: 'success' }
    : !s.auto.on ? { text: 'auto ○ off', tone: 'subtle' }
      : s.auto.left === null ? { text: `auto ● ${s.auto.mode} · ∞ endless`, tone: 'success' }
        : { text: `auto ● ${s.auto.mode} · ${s.auto.left} left`, tone: s.auto.left === 1 ? 'warning' : 'success' }

/** What the switch stands at; at night at none of its three. */
const modeOf = (s: BandSettings): 'off' | 'supervised' | 'standard' | 'night' => s.night ? 'night' : !s.auto.on ? 'off' : s.auto.mode === 'supervised' ? 'supervised' : 'standard'
const MODE_TEXT = { off: 'you start each job and look at what it changes', supervised: 'jobs start alone, you look at what they change', standard: 'jobs start and merge alone', night: 'a night run decides alone' }

// ---- the footer's completion

/** A draft the footer completes: `/factory…`, or a start of it (`/f`, `/fac`). */
const isFactoryDraft = (d: string): boolean => d.startsWith('/factory') || (d.length >= 2 && '/factory'.startsWith(d))

/**
 * The commands a draft matches, and the word typed after `/factory`; null for the short footer.
 * `/factory rework 012` still matches `rework`: the name is typed whole and its args follow.
 */
function matches(d: string, cmds: BandCommand[]): { word: string; list: BandCommand[] } | null {
  if (!isFactoryDraft(d) || !(d.length <= 8 || d.startsWith('/factory '))) return null
  const word = d.slice(9).trimStart()
  if (!word) return { word, list: cmds }
  return { word, list: cmds.filter((c) => c.name && c.name !== '<feature>' && (c.name.startsWith(word) || word.startsWith(`${c.name} `))) }
}

/** The command names that fit in `room` columns, ` · more…` when some do not. */
function fitNames(names: string[], room: number): string {
  const all = names.join(' · ')
  if (all.length <= room) return all
  let out = ''
  for (const n of names) {
    const next = out ? `${out} · ${n}` : n
    if (next.length + ' · more…'.length > room) break
    out = next
  }
  return `${out} · more…`
}

async function setDraft($: $, text: string): Promise<void> {
  // Only the head is needed to match a command: the rest of what the human typed is not kept.
  const draft = isFactoryDraft(text) ? text.slice(0, 64) : null
  if ((await read($, draftAtom)) === draft) return
  await update($, draftAtom, () => draft)
  await update($, offsetAtom, () => 0)
}

/** Where the window over `n` matches may start: never past the last full window. */
const clampOffset = (offset: number, n: number) => Math.max(0, Math.min(offset, n - MAX_HITS))

/**
 * Keeps the focused command row off the window's edge, so the row after it (or before it) is
 * drawn and the arrows and Tab walk on into it: the window follows the focus through the list.
 */
async function followFocus($: $, element: string): Promise<void> {
  const data = await read($, dataAtom)
  const hits = data ? matches((await read($, draftAtom)) ?? '', data.commands)?.list ?? [] : []
  const at = hits.findIndex((c) => `cmd:${c.name}` === element)
  if (at < 0) return
  const offset = await read($, offsetAtom)
  const next = clampOffset(Math.min(Math.max(offset, at - (MAX_HITS - 2)), at - 1), hits.length)
  if (next !== offset) await update($, offsetAtom, () => next)
}

/** A click on a command: `/factory <name> ` goes into the prompt, the human types the rest. */
async function fillCommand($: $, name: string): Promise<void> {
  const text = name && name !== '<feature>' ? `/factory ${name} ` : '/factory '
  const r = await $.prompt.fill({ text, mode: 'replace' })
  if (r.isFilled) await setDraft($, text)
}

// ---- the poll

async function setHint($: $, text: string, isError = false): Promise<void> {
  const hint: BandHint = { text, at: await $.clock.now(), isError }
  await update($, hintAtom, () => hint)
}

/** Runs `factory band --json` and keeps what it answered; a failure keeps the last good data. */
async function poll($: $): Promise<void> {
  if (isPolling || root === null) return
  isPolling = true
  try {
    const board = await $.fs.stat(`${root}/factory/board.json`).catch(() => null)
    let data: BandData | null = null
    let error: string | null = null
    if (board) {
      // Both cost a look at every check result: only while their tab is open.
      const tab = await read($, tabAtom)
      const more = tab === 'settings' ? ['--steps'] : tab === 'vms' ? ['--vms'] : []
      const ask = (flags: string[]) => $.process.run(['factory', 'band', '--json', ...flags], { timeoutMs: RUN_MS }).catch((e: unknown) => {
        error = `factory band failed: ${e instanceof Error ? e.message : String(e)}`
        return null
      })
      let r = await ask(more)
      // Wrong usage: a factory older than this band does not know the flag.
      if (more.length && r?.exitCode === 2) r = await ask([])
      if (r && r.exitCode === 0) {
        try { data = checkData(JSON.parse(r.stdout)) } catch { error = 'factory band failed: its answer is no JSON' }
        // Asked and not answered: there is nothing to wait for.
        if (tab === 'settings' && data?.settings) data.settings.steps ??= []
        if (tab === 'vms' && data) data.vms ??= { isOld: true, machine: null, project: null }
      } else if (r) {
        error = `factory band failed (exit ${r.exitCode}): ${r.stderr || r.stdout}`
      }
    }
    if (error === null) {
      const text = JSON.stringify(data)
      if (text !== lastText) {
        lastText = text
        await update($, dataAtom, () => data)
      }
    }
    if ((await read($, errorAtom)) !== error) await update($, errorAtom, () => error)
    const status = statusOf(error === null ? data : await read($, dataAtom))
    if (status !== lastStatus) {
      lastStatus = status
      $.ui.status(status)
    }
    const now = await $.clock.now()
    const hint = await read($, hintAtom)
    if (hint && now - hint.at > HINT_MS) await update($, hintAtom, () => null)
    // A send whose timer a reload took away is dropped, never sent late.
    const pending = await read($, pendingAtom)
    if (pending && !undoTimer && now - pending.at > UNDO_MS) {
      await update($, pendingAtom, () => null)
      await setHint($, `${pending.id} was not sent (the band reloaded): send it again`, true)
    }
  } finally {
    isPolling = false
  }
}

// ---- answers

const isAsked = (id: string) => /^q\d+$/.test(id)
const artboardKey = (id: string) => `${id} artboard`
const isDesignRework = (q: BandQuestion, label: string) => q.kind === 'Design pick' && label === 'Rework'
const artboards = (q: BandQuestion) => q.options.filter((o) => o.note === 'none').map((o) => o.label)

/** What `factory answer` gets for the human's pick and note, or why it cannot be sent yet. */
function planAnswer(q: BandQuestion, picks: Record<string, string>, drafts: Record<string, string>): { words: string[]; note: string | null } | { error: string } {
  if (q.chatOnly) return { error: `${q.id}: answer it in the chat` }
  const draft = (drafts[q.id] ?? '').trim()
  if (!q.options.length) return draft ? { words: [draft], note: null } : { error: `${q.id}: type the answer first` }
  const option = q.options.find((o) => o.label === picks[q.id] && shownOption(q, o.label))
  if (!option) return { error: `${q.id}: pick an option first` }
  if (option.note === 'required' && !draft) return { error: `${option.label} needs a note: type it in the field` }
  // A q<n> answer takes a note with any option; a decision's plain option refuses one, so a
  // note such as "B, but bigger" is never dropped: it belongs to Change or Rework.
  if (draft && option.note === 'none' && !isAsked(q.id)) {
    const other = q.options.find((o) => o.note !== 'none')?.label
    return { error: `${option.label} takes no note: pick ${other ?? 'another option'} or clear the note` }
  }
  const note = draft || null
  if (isDesignRework(q, option.label)) {
    const v = picks[artboardKey(q.id)]
    if (!v || !artboards(q).includes(v)) return { error: 'Rework: pick the artboard to build on' }
    return { words: [option.label, v], note }
  }
  return { words: [option.label], note }
}

/** `factory answer` by argv, as the human's own (--human: also in a night run); a word or note that starts with a dash cannot pass as a flag. */
function answerArgv(p: BandPending): string[] {
  const note = p.note === null ? [] : [`--note=${p.note}`]
  return [p.id, ...p.words].some((w) => w.startsWith('-'))
    ? ['factory', 'answer', ...note, '--human', '--json', '--', p.id, ...p.words]
    : ['factory', 'answer', p.id, ...p.words, ...note, '--human', '--json']
}

const answerText = (p: BandPending) => `${p.words.join(' ')}${p.note ? `: ${p.note}` : ''}`

async function send($: $, id: string): Promise<void> {
  const data = await read($, dataAtom)
  const q = data?.questions.find((x) => x.id === id)
  if (!q) return
  if (await read($, pendingAtom)) return setHint($, 'one answer is on its way: wait for it or undo it (u)', true)
  const plan = planAnswer(q, await read($, picksAtom), await read($, draftsAtom))
  if ('error' in plan) return setHint($, plan.error, true)
  const pending: BandPending = { id, words: plan.words, note: plan.note, at: await $.clock.now() }
  await update($, pendingAtom, () => pending)
  undoTimer?.cancel()
  undoTimer = $.clock.after(UNDO_MS, () => void fire($, pending.at))
}

/**
 * A press on an option (or a design Rework's artboard) is the answer: it sends at once, with
 * its undo time, when nothing is missing; an option that needs a note only stays picked and
 * says so, and Enter in the note then sends it.
 */
async function choose($: $, id: string, key: string, label: string): Promise<void> {
  await update($, picksAtom, (all) => ({ ...all, [key]: label }))
  const q = (await read($, dataAtom))?.questions.find((x) => x.id === id)
  if (!q) return
  const plan = planAnswer(q, await read($, picksAtom), await read($, draftsAtom))
  if ('error' in plan) return setHint($, plan.error, !/needs a note|pick the artboard/.test(plan.error))
  await send($, id)
}

async function undo($: $): Promise<void> {
  undoTimer?.cancel()
  undoTimer = null
  const pending = await read($, pendingAtom)
  await update($, pendingAtom, () => null)
  if (pending) await setHint($, `${pending.id}: not sent`)
}

/** The send after its undo time: runs `factory answer`, then tells the manager one of two ways. */
async function fire($: $, at: number): Promise<void> {
  undoTimer = null
  const p = await read($, pendingAtom)
  if (!p || p.at !== at) return
  await update($, pendingAtom, () => null)
  let failed = ''
  const r = await $.process.run(answerArgv(p), { timeoutMs: ANSWER_MS }).catch((e: unknown) => {
    failed = e instanceof Error ? e.message : String(e)
    return null
  })
  // A rejection is no proof that nothing ran: the board may have changed, a setup may go on.
  if (!r) {
    await setHint($, `${p.id}: still running or timed out – check factory status (${clip(failed, 80)})`, true)
    return void poll($)
  }
  let out: Record<string, unknown> = {}
  try { out = rec(JSON.parse(r.stdout)) } catch { /* the error below says it */ }
  if (r.exitCode !== 0 || typeof out.id !== 'string') {
    const why = str(out.error) || r.stderr || r.stdout || `factory answer failed (exit ${r.exitCode})`
    await setHint($, `${p.id}: ${clip(why, 300)}`, true)
    return void poll($)
  }
  // One line, clipped: this text reaches the manager as the human's answer.
  const answer = clip(str(out.answer) || answerText(p), 200)
  const ran = typeof out.ran === 'string' ? clip(out.ran, 120) : null
  const what = ran ?? (typeof out.file === 'string' ? `wrote ${clip(out.file, 120)}` : 'nothing ran')
  await setHint($, `${p.id}: ${answer} (${what})${typeof out.warning === 'string' ? ` – warning: ${clip(out.warning, 200)}` : ''}`)
  await update($, picksAtom, (all) => Object.fromEntries(Object.entries(all).filter(([k]) => k !== p.id && k !== artboardKey(p.id))))
  await update($, draftsAtom, (all) => Object.fromEntries(Object.entries(all).filter(([k]) => k !== p.id)))
  if (out.managerTurn === true) {
    void $.prompt.submit({ text: `[factory band] ${p.id} answered: ${answer} (${what}) – go on` })
  } else {
    const note = `the human answered ${p.id} in the factory band: ${answer} (${ran ? `${ran} ran` : what})`
    await update($, notesAtom, (all) => [...all, note].slice(-20))
  }
  void poll($)
}

// ---- other clicks

/** A settings or app command: its first line (or error) goes to the hint line, then a poll. */
async function runCommand($: $, argv: string[]): Promise<void> {
  const r = await $.process.run(argv, { timeoutMs: SETTING_MS }).catch((e: unknown) => ({
    exitCode: 1, stdout: '', stderr: e instanceof Error ? e.message : String(e),
  }))
  const said = (r.exitCode === 0 ? r.stdout : r.stderr || r.stdout).trim().split('\n')[0] ?? ''
  await setHint($, `${argv.join(' ')}: ${clip(said, 200) || (r.exitCode === 0 ? 'done' : 'failed')}`, r.exitCode !== 0)
  void poll($)
}

/**
 * A click on − or + of the VMs tab. It counts from what the band shows by then, and the number moves at once: a second quick click
 * goes on from it, and the commands run one after the other.
 */
async function stepVm($: $, key: keyof typeof VM_STEPS, way: 1 | -1): Promise<void> {
  const { by, flag } = VM_STEPS[key]
  let to: number | null = null
  await update($, dataAtom, (data) => {
    const machine = data?.vms?.machine
    if (!data?.vms || !machine || 'error' in machine) return data
    const v = machine[key]
    to = Math.max(v.least, Math.min(v.most ?? Infinity, v.n + way * by))
    return to === v.n ? data : { ...data, vms: { ...data.vms, machine: { ...machine, [key]: { ...v, n: to, isDefault: false } } } }
  })
  if (to === null) return
  // The next poll draws what is really set, also when the command failed.
  lastText = ''
  const argv = ['factory', 'settings', flag, String(to)]
  vmClicks = vmClicks.then(() => runCommand($, argv))
  await vmClicks
}

/** Shows a tab. The Settings and the VMs tab need data the last poll did not ask for. */
async function openTab($: $, tab: string): Promise<void> {
  await update($, tabAtom, () => tab)
  await update($, allStepsAtom, () => false)
  if (tab === 'settings' || tab === 'vms') void poll($)
}

/** Shows a herdr terminal by name, as the factory panel does: its address from `hc ls`. */
async function focusTerminal($: $, name: string): Promise<void> {
  const r = await $.process.run(['hc', 'ls', '--json'], { timeoutMs: RUN_MS }).catch(() => null)
  let address: string | null = null
  try {
    const found = list(rec(JSON.parse(r?.stdout ?? '')).terminals).map(rec)
      .find((t) => t.name === name && t.state === 'live')
    address = typeof found?.address === 'string' ? found.address : null
  } catch { /* no terminal list: said below */ }
  if (!address) return setHint($, `terminal ${clip(name, 60)} is not running`, true)
  const done = await $.process.run(['herdr-app', 'do', 'agent.focus', JSON.stringify({ terminal: address })], { timeoutMs: RUN_MS }).catch(() => null)
  await setHint($, done?.exitCode === 0 ? `showing ${clip(name, 60)}` : `herdr-app could not show ${clip(name, 60)}`, done?.exitCode !== 0)
}

// ---- links: only a path inside the project or the job's worktree, or an http(s) URL, is a link

/** `/a/./b/../c` → `/a/c`; never above `/`. */
function normalize(path: string): string {
  const out: string[] = []
  for (const part of path.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return `/${out.join('/')}`
}

const within = (dir: string, path: string) => path === dir || path.startsWith(`${dir}/`)

/** `file://<abs path>[:line]` for a path inside the project or the job's worktree, else null. */
function fileHref(target: string, job: string | null): string | null {
  if (root === null) return null
  const m = /^(.*?)(?::(\d+))?$/.exec(target)
  const path = m?.[1] ?? ''
  if (!path || /[\u0000-\u001f]/.test(path) || /^[a-z][a-z0-9+.-]*:/i.test(path)) return null
  const top = normalize(root)
  const full = normalize(path.startsWith('/') ? path : `${top}/${path}`)
  const repoName = top.split('/').pop() ?? ''
  // A job's worktree is `<worktree base>/<repo folder name>/factory-<job>` (src/repo.js jobPaths).
  const parts = full.split('/')
  const inWorktree = job !== null && /^[\w.-]+$/.test(job) && path.startsWith('/') &&
    parts.some((p, i) => p === repoName && parts[i + 1] === `factory-${job}`)
  if (!within(top, full) && !inWorktree) return null
  // Each segment encoded (`%` too): a URL parser must not read `%2e%2e` as `..`.
  return `file://${full.split('/').map(encodeURIComponent).join('/')}${m?.[2] ? `:${m[2]}` : ''}`
}

const isUrl = (target: string) => /^https?:\/\/[^\s]+$/i.test(target) && target.length <= 2000

// ---- drawing

function age(since: string, now: number): string {
  const t = Date.parse(since)
  if (Number.isNaN(t)) return ''
  const min = Math.max(0, Math.round((now - t) / 60000))
  return min < 1 ? 'just now' : min < 120 ? `${min} min` : `${Math.round(min / 60)} h`
}

const tabLabel = (tab: string) => (tab === 'manager' ? 'Manager' : tab.startsWith('lead-') ? `Lead ${tab.slice(5)}` : tab)

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    // Every Claude Code session of the project loads the band; only herdr terminals poll.
    if (await $.env.get('HC_TERMINAL_ID')) {
      root = e.cwd
      $.clock.every(POLL_MS, () => void poll($))
      $.clock.after(0, () => void poll($))
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (root !== null) $.clock.after(0, () => void poll($))
    return r
  })

  // The note for the manager rides with the human's next prompt when no turn was started for it.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind !== 'composer' && e.origin.kind !== 'bridge') return next(e)
    const notes = await read($, notesAtom)
    if (!notes.length) return next(e)
    const r = await next({ ...e, context: [...(e.context ?? []), ...notes] })
    if (!r.drop) await update($, notesAtom, (all) => all.filter((n) => !notes.includes(n)))
    return r
  })

  // The draft, for the footer's completion: typing comes as prompt.edit, a clear, history or a
  // fill as prompt.change, a plugin's fill also as prompt.fill. All pass on unchanged; only a
  // /factory draft is kept.
  on('prompt.edit', async ($, e, next) => {
    const r = await next(e)
    if (root !== null) await setDraft($, r.text)
    return r
  })
  on('prompt.change', async ($, e, next) => {
    if (root !== null) await setDraft($, e.text)
    return next(e)
  })
  on('prompt.fill', async ($, e, next) => {
    const r = await next(e)
    if (root !== null && r.isFilled) await setDraft($, e.mode === 'replace' ? e.text : (await $.prompt.read()).text)
    return r
  })

  on('ui.focus', async ($, e, next) => {
    if (e.component === 'AbovePrompt' && e.element?.startsWith('cmd:')) await followFocus($, e.element)
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const data = await read($, dataAtom)
    if (!data || !data.manager || e.props.hasSurvey) return next(e)
    const error = await read($, errorAtom)
    const hint = await read($, hintAtom)
    const pending = await read($, pendingAtom)
    const picks = await read($, picksAtom)
    const drafts = await read($, draftsAtom)
    const chosenTab = await read($, tabAtom)
    const allSteps = await read($, allStepsAtom)
    const draft = await read($, draftAtom)
    const offsetWanted = await read($, offsetAtom)
    const now = await $.clock.now()
    const { Box, Button, Input, Link, Text } = $.ui.resolve(e)
    const width = Math.max(30, e.props.bodyColumns)
    const n = data.questions.length

    // The band sits on a dark grey-blue ground in a dim blue frame, so it stands apart from the
    // chat. The engine does not say whether the theme is light or dark: the ground is for dark ones.
    const frame = (...children: RenderChildren[]) => (
      <Box key="band" flexDirection="column" borderStyle="round" borderColor="suggestion" borderDimColor
        backgroundColor={GROUND} paddingX={1}>
        {children}
      </Box>
    )
    const s = data.settings
    const tabs: string[] = []
    for (const q of data.questions) if (!tabs.includes(q.tab)) tabs.push(q.tab)
    const askerTabs = tabs.length ? tabs : ['open']
    const active = chosenTab === 'settings' || chosenTab === 'vms' ? chosenTab
      : chosenTab !== null && askerTabs.includes(chosenTab) ? chosenTab : askerTabs[0] ?? 'open'
    const shown = data.questions.filter((q) => q.tab === active).slice(0, MAX_CARDS)

    // Tabs, the autopilot badge and the open count share the header row (the canvas's layout).
    const tabButton = (t: string, label: string) => (
      <Button key={`tab:${t}`} label={label} plain onPress={() => openTab($, t)}>
        {t === active ? <Text bold underline color="suggestion">{label}</Text> : <Text dimColor>{label}</Text>}
      </Button>
    )
    const badge = badgeOf(s)
    const header = (
      <Box flexDirection="row" justifyContent="space-between" gap={1}>
        <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
          <Text bold color="suggestion">◆ Factory</Text>
          <Text color={RULE}>│</Text>
          {askerTabs.map((t) => tabButton(t, t === 'open' ? 'Open'
            : `${clip(tabLabel(t), 30)} ● ${data.questions.filter((q) => q.tab === t).length}`))}
          {tabButton('settings', 'Settings')}
          {tabButton('vms', 'VMs')}
        </Box>
        <Box flexDirection="row" columnGap={1}>
          {badge ? (
            <Button key="badge:auto" label={badge.text} plain onPress={() => openTab($, 'settings')}>
              <Text bold color={badge.tone} backgroundColor={TONE_BG[badge.tone]}>{` ${badge.text} `}</Text>
            </Button>
          ) : null}
          {n ? <Text bold color="warning" backgroundColor={TONE_BG.warning}>{` ${n} open `}</Text>
            : <Text color="success" backgroundColor={TONE_BG.success}> nothing open </Text>}
        </Box>
      </Box>
    )
    if (data.error) return frame(header, <Text color="error">{clip(data.error, width)}</Text>)

    // Each part is a row: a dim label column, then its content; a dim rule between parts.
    const inner = Math.max(10, width - 4)
    const rule = (key: string) => <Text key={key} color={RULE} wrap="truncate-end">{'─'.repeat(inner)}</Text>
    const section = (key: string, label: string, ...children: RenderChildren[]) => (
      <Box key={key} flexDirection="row">
        <Box width={LABEL_W} flexShrink={0}><Text dimColor>{label}</Text></Box>
        <Box flexDirection="column" flexGrow={1} flexShrink={1}>{children}</Box>
      </Box>
    )

    // A setting's keys are chips (a filled cell, no brackets); one row per setting.
    const chip = (key: string, text: string, onPress: () => unknown, color?: string) => (
      <Button key={key} label={text} plain onPress={onPress}>
        <Text backgroundColor={CHIP} color={color}>{` ${text} `}</Text>
      </Button>
    )
    const row = (key: string, label: string, ...rest: RenderChildren[]) => (
      <Box key={key} flexDirection="row" flexWrap="wrap" columnGap={1}>
        <Box width={SETTING_W} flexShrink={0}><Text dimColor>{label}</Text></Box>
        {rest}
      </Box>
    )
    const budget = (st: BandSettings): RenderChildren[] => {
      if (!st.auto.on) return [<Text dimColor>autopilot is off: no job starts by itself</Text>]
      const left = st.auto.left
      if (left === null) {
        const limit = Math.max(1, st.maxParallel)
        return [
          chip('set:limit', `limit to ${limit} ${limit === 1 ? 'job' : 'jobs'}`, () => runCommand($, ['factory', 'auto', 'on', '--jobs', String(limit)])),
          <Text bold color={ON_FILL} backgroundColor={TONE_FILL.suggestion}> ∞ endless </Text>,
          <Text dimColor>until you turn it off</Text>,
        ]
      }
      return [
        left > 1 ? chip('set:left-', '−', () => runCommand($, ['factory', 'auto', 'on', '--jobs', String(left - 1)])) : null,
        <Text bold color="suggestion">{`${left} ${left === 1 ? 'job' : 'jobs'} left`}</Text>,
        chip('set:left+', '+', () => runCommand($, ['factory', 'auto', 'on', '--jobs', String(left + 1)])),
        chip('set:left-inf', '∞ endless', () => runCommand($, ['factory', 'auto', 'on'])),
      ]
    }
    // A name or command the band cannot draw whole gets no click: the human would not see what it changes.
    const whole = (text: string, n: number) => clip(text, n) === text
    const steps = s?.steps ?? []
    const reruns = s?.reruns ?? []
    const nameOf = (component: string, kind: string) => `${clip(component, 60)} ${kind}`
    const valueW = Math.max(20, width - LABEL_W - SETTING_W - 5)
    const nameW = Math.min(valueW, Math.max(0, ...steps.map((st) => nameOf(st.component, st.kind).length), ...reruns.map((r) => nameOf(r.component, 'e2e').length)) + 1)
    const nameBox = (component: string, kind: string) => <Box width={nameW} flexShrink={0}><Text wrap="wrap">{nameOf(component, kind)}</Text></Box>
    // The value's own box, so what wraps in it stays right of the label.
    const valueRow = (key: string, label: string, ...rest: RenderChildren[]) => (
      <Box key={key} flexDirection="row">
        <Box width={SETTING_W + 1} flexShrink={0}><Text dimColor>{label}</Text></Box>
        <Box width={valueW} flexDirection="row" flexWrap="wrap" columnGap={2}>{rest}</Box>
      </Box>
    )
    const misfit = (st: BandStep) => st.time !== null && st.fits !== null && st.fits !== st.queue
    const timeOf = (st: BandStep) => !whole(st.component, 60) ? 'change it in factory/project.json'
      : st.time === null ? 'no time yet' : misfit(st) ? `${clip(st.time, 20)}, ${st.fits} fits` : clip(st.time, 20)
    const timeW = Math.max(0, ...steps.map((st) => timeOf(st).length))
    const hidden = allSteps ? [] : steps.slice(MAX_STEPS)
    // Cells of one width: two steps stand side by side where the terminal is wide enough, and the tab stays short.
    const stepCell = (st: BandStep) => {
      const id = `${st.component}.${st.kind}`
      return (
        <Box key={`cell:q:${id}`} flexDirection="row" flexWrap="wrap" width={Math.min(valueW, nameW + QUEUE_W + timeW)} flexShrink={0}>
          {nameBox(st.component, st.kind)}
          <Box width={QUEUE_W} flexShrink={0}>
            {whole(st.component, 60)
              ? chip(`set:q:${id}`, `${st.queue} ▸`, () => runCommand($, ['factory', 'config', '--queue', `${id}=${NEXT_QUEUE[st.queue]}`]))
              : <Text>{st.queue}</Text>}
          </Box>
          <Text color={misfit(st) ? 'warning' : undefined} dimColor={st.time === null}>{timeOf(st)}</Text>
        </Box>
      )
    }
    const rerunRow = (r: BandRerun, i: number) => {
      // Only a command of the human's own is shown: the switch takes no command, and factory works the other one out at each check.
      const isShown = whole(r.component, 60) && (!r.own || whole(r.command, CODE_MAX))
      // Beside the switch where there is room, else below it over the whole width.
      const beside = valueW - nameW - QUEUE_W
      return valueRow(`row:r:${r.component}`, i ? '' : 'rerun',
        <Box flexDirection="row" flexWrap="wrap" width={Math.min(valueW, nameW + QUEUE_W - 2)} flexShrink={0}>
          {nameBox(r.component, 'e2e')}
          <Box width={QUEUE_W - 2} flexShrink={0}>
            {isShown && !r.own
              ? chip(`set:r:${r.component}`, r.on ? '● on' : '○ off', () => runCommand($, ['factory', 'config', '--rerun', `${r.component}.e2e=${r.on ? 'off' : 'on'}`]), r.on ? 'success' : undefined)
              : <Text>{r.on ? 'on' : 'off'}</Text>}
          </Box>
        </Box>,
        <Box flexDirection="column" width={beside >= 40 ? beside : valueW} flexShrink={0}>
          <Text wrap="wrap" dimColor={!isShown}>{!isShown ? 'change it in factory/project.json' : r.own ? `own command: ${r.command}` : 'after a red run only the red tests, before a merge always all'}</Text>
        </Box>)
    }
    const stepRows = s?.steps === null ? [row('row:q', 'queues', <Text dimColor>reading the times …</Text>)] : [
      steps.length ? valueRow('row:q', 'queues', ...(allSteps ? steps : steps.slice(0, MAX_STEPS)).map(stepCell),
        hidden.length ? chip('set:q:more', `+ ${hidden.length} more`, () => update($, allStepsAtom, () => true), hidden.some(misfit) ? 'warning' : undefined) : null) : null,
      ...reruns.map(rerunRow),
    ]
    const settingsBody = s ? [
      row('row:autopilot', 'autopilot',
        ...(['off', 'supervised', 'standard'] as const).map((m) => m === modeOf(s)
          ? <Text bold color={ON_FILL} backgroundColor={m === 'off' ? TONE_FILL.subtle : TONE_FILL.success}>{` ${m} `}</Text>
          // The jobs that are left stay: only how they are worked on changes.
          : chip(`set:auto:${m}`, m, () => runCommand($, ['factory', 'auto', m, ...(m !== 'off' && s.auto.on && s.auto.left !== null ? ['--jobs', String(s.auto.left)] : [])]))),
        <Text dimColor>{MODE_TEXT[modeOf(s)]}</Text>),
      row('row:budget', 'budget', ...budget(s)),
      row('row:parallel', 'parallel',
        s.maxParallel > 1 ? chip('set:par-', '−', () => runCommand($, ['factory', 'config', '--max-parallel', String(s.maxParallel - 1)])) : null,
        <Text>{String(s.maxParallel)}</Text>,
        chip('set:par+', '+', () => runCommand($, ['factory', 'config', '--max-parallel', String(s.maxParallel + 1)])),
        <Text dimColor>jobs at once</Text>),
      ...stepRows,
      row('row:preset', 'preset',
        s.presets.length > 1
          ? chip('set:preset', `${clip(s.preset, 30)} ▸`, () => {
            const after = s.presets[(s.presets.indexOf(s.preset) + 1) % s.presets.length] ?? s.preset
            return runCommand($, ['factory', 'settings', '--preset', after, ...(s.presetSource === 'project' ? ['--project'] : [])])
          })
          : <Text>{clip(s.preset, 30)}</Text>,
        <Text dimColor>{[s.presetSource === 'project' ? 'this project' : '', s.presets.length > 1 ? 'click for the next preset' : ''].filter(Boolean).join(' · ')}</Text>),
      row('row:resume', 'resume',
        chip('set:resume', s.resume ? 'on' : 'off', () => runCommand($, ['factory', 'settings', '--resume', s.resume ? 'off' : 'on']), s.resume ? 'success' : undefined),
        <Text dimColor>start leads again after a reboot</Text>),
    ] : [<Text dimColor>no settings yet</Text>]

    // ---- the VMs tab: what all VMs of this machine may use, then this project's
    const vms = data.vms
    const isBroken = (m: BandMachine | { error: string }): m is { error: string } => 'error' in m
    const vmValue = (key: keyof typeof VM_STEPS, label: string, v: BandValue, unit: string, now: string, more: string) => {
      const reset = () => runCommand($, ['factory', 'settings', VM_STEPS[key].flag, 'default'])
      // A place for each key, so the numbers of the rows stand below each other.
      const key3 = (child: RenderChildren) => <Box width={3} flexShrink={0}>{child}</Box>
      return row(`row:vm:${key}`, label,
        key3(v.n > v.least ? chip(`set:vm:${key}-`, '−', () => stepVm($, key, -1)) : null),
        <Box width={3} flexShrink={0} justifyContent="flex-end"><Text bold>{String(v.n)}</Text></Box>,
        key3(v.most === null || v.n < v.most ? chip(`set:vm:${key}+`, '+', () => stepVm($, key, 1)) : null),
        <Box width={12} flexShrink={0}><Text>{v.most === null ? unit : `of ${v.most}${unit ? ` ${unit}` : ''}`}</Text></Box>,
        <Box width={9} flexShrink={0}>{v.isDefault ? <Text dimColor> default</Text> : chip(`set:vm:${key}=`, 'reset', reset)}</Box>,
        <Box width={17} flexShrink={0}><Text>{now}</Text></Box>,
        <Text dimColor>{more}</Text>)
    }
    const machineBody = !vms ? [] : !vms.machine ? [] : isBroken(vms.machine) ? [<Text color="error" wrap="wrap">{clip(vms.machine.error, 300)}</Text>] : [
      <Text dimColor wrap="truncate-end">all VMs of all projects together may use this much; a change counts at once</Text>,
      vmValue('cores', 'cores', vms.machine.cores, '', `${vms.machine.cores.used} in use`, `VMs: ${vms.machine.running} running, ${vms.machine.waiting} waiting`),
      vmValue('memoryGb', 'memory', vms.machine.memoryGb, 'GB', `${vms.machine.memoryGb.used} GB in use`, vms.machine.keepsRoom ? '2 cores and 4 GB stay free for factory test' : ''),
      vmValue('minFreeDiskGb', 'keep free', vms.machine.minFreeDiskGb, 'GB of disk', vms.machine.freeDiskGb === null ? '' : `${vms.machine.freeDiskGb} GB are free`, `layers of all projects: ${vms.machine.layersGb} GB`),
    ]
    const vmTime = (st: BandSized) => !whole(st.component, 60) ? 'change it in factory/project.json'
      : st.time === null ? 'no time yet' : st.fits !== null && st.fits !== st.size ? `${clip(st.time, 20)}, ${st.fits} fits` : clip(st.time, 20)
    const isTight = (st: BandSized) => st.fits !== null && st.fits !== st.size
    const projectBody = () => {
      const p = vms?.project
      if (!p) return [<Text dimColor>the checks of this project run on this machine: factory vm init writes the first settings for VMs</Text>]
      const names = Math.min(valueW, Math.max(0, ...p.steps.map((st) => nameOf(st.component, st.kind).length)) + 1)
      const times = Math.max(0, ...p.steps.map((st) => vmTime(st).length))
      const more = allSteps ? [] : p.steps.slice(MAX_STEPS)
      const cell = (st: BandSized) => {
        const id = `${st.component}.${st.kind}`
        return (
          <Box key={`cell:s:${id}`} flexDirection="row" flexWrap="wrap" width={Math.min(valueW, names + SIZE_W + times)} flexShrink={0}>
            <Box width={names} flexShrink={0}><Text wrap="wrap">{nameOf(st.component, st.kind)}</Text></Box>
            <Box width={SIZE_W} flexShrink={0}>
              {whole(st.component, 60)
                ? chip(`set:s:${id}`, `${st.size} ▸`, () => runCommand($, ['factory', 'config', '--size', `${id}=${NEXT_SIZE[st.size]}`]))
                : <Text>{st.size}</Text>}
            </Box>
            <Text color={isTight(st) ? 'warning' : undefined} dimColor={st.time === null}>{vmTime(st)}</Text>
          </Box>
        )
      }
      return [
        row('row:vm:on', 'checks',
          chip('set:vm:on', p.on ? '● in VMs' : '○ on this machine', () => runCommand($, ['factory', 'vm', p.on ? 'off' : 'on']), p.on ? 'success' : undefined),
          <Text dimColor>{p.on ? 'off counts at once, also for open jobs' : 'factory vm try shows first whether all checks are green in VMs'}</Text>),
        row('row:vm:network', 'network',
          // `all` opens the human's own network: only factory config does that, never a click too much.
          chip('set:vm:network', `${clip(p.network, 10)} ▸`, () => runCommand($, ['factory', 'config', '--vm', `network=${p.network === 'public' ? 'off' : 'public'}`]), p.network === 'all' ? 'warning' : undefined),
          <Text dimColor>{p.network === 'off' ? 'tests have no network; setup, gate and builds have the internet' : p.network === 'all' ? 'tests reach the internet and your own network' : 'tests reach the internet, not your own network'}</Text>),
        row('row:vm:build', 'build VM',
          chip('set:vm:build', `${p.buildSize} ▸`, () => runCommand($, ['factory', 'config', '--vm', `build=${NEXT_SIZE[p.buildSize]}`])),
          <Text dimColor>for setup, gate and builds</Text>),
        p.steps.length ? valueRow('row:vm:steps', 'test VMs', ...(allSteps ? p.steps : p.steps.slice(0, MAX_STEPS)).map(cell),
          more.length ? chip('set:s:more', `+ ${more.length} more`, () => update($, allStepsAtom, () => true), more.some(isTight) ? 'warning' : undefined) : null) : null,
        row('row:vm:layers', 'layers',
          <Text>{`${p.layersGb} GB`}</Text>,
          p.layersGb > 0 ? chip('set:vm:clean', 'clean', () => runCommand($, ['factory', 'vm', 'clean'])) : null,
          <Text dimColor>saved disks that make checks start warm; after clean the next one builds anew</Text>),
      ]
    }
    const vmsBody = !vms ? [section('section:vms', 'VMs', <Text dimColor>reading the VMs …</Text>)]
      : vms.isOld ? [section('section:vms', 'VMs', <Text color="warning">this factory does not know the VMs tab: update herdr-factory</Text>)]
        : [section('section:machine', 'MACHINE', ...machineBody), rule('rule:vms'), section('section:project', 'PROJECT', ...projectBody())]

    let hotkey = 0
    const linkOf = (q: BandQuestion, l: BandLink, i: number) => {
      const label = clip(l.label || l.target, 40)
      if (l.kind === 'url' && isUrl(l.target)) return <Link href={l.target}>{`↗ ${label}`}</Link>
      if (l.kind === 'file') {
        const href = fileHref(l.target, q.job)
        if (href) return <Link href={href}>{`↗ ${label}`}</Link>
      }
      if (l.kind === 'terminal' && /^[\w.-]+$/.test(l.target)) {
        return <Button key={`link:${q.id}:${i}`} plain dimColor onPress={() => focusTerminal($, l.target)}>{`→ ${label}`}</Button>
      }
      if (l.kind === 'run' && !codeFits(q)) return null
      if (l.kind === 'run' && q.job !== null && /^[\w.-]+$/.test(q.job) && l.target === `factory app ${q.job}`) {
        const job = q.job
        return <Button key={`link:${q.id}:${i}`} plain onPress={() => runCommand($, ['factory', 'app', job])}>{`▶ ${label}`}</Button>
      }
      return <Text dimColor>{label}</Text>
    }

    const card = (q: BandQuestion, index: number) => {
      const isPending = pending?.id === q.id
      const pick = picks[q.id]
      const needsNote = !q.chatOnly && (!q.options.length || isAsked(q.id) || q.options.some((o) => o.note !== 'none'))
      const body = q.body && q.body !== q.title ? clip(q.body, width * 3) : ''
      return (
        <Box key={`card:${q.id}`} flexDirection="column" marginTop={index ? 1 : 0}>
          <Box flexDirection="row" gap={1}>
            <Text bold color={q.kind === 'Question' ? 'suggestion' : 'warning'} backgroundColor={TONE_BG[q.kind === 'Question' ? 'suggestion' : 'warning']}>{` ${clip(q.kind, 30)} `}</Text>
            <Text dimColor>{clip([q.job ?? 'manager', age(q.since, now), q.id].filter(Boolean).join(' · '), width - 34)}</Text>
          </Box>
          <Text bold wrap="truncate-end">{clip(q.title, width)}</Text>
          {body ? <Text maxLines={3}>{body}</Text> : null}
          {q.code !== undefined && codeFits(q) ? codeLines(q.code).map((l, i) => <Text color="subtle">{`${i ? '  ' : '$ '}${l}`}</Text>) : null}
          {!codeFits(q) ? (
            <Text color="warning">{q.kind === 'Manual check'
              ? 'start command too long for the band: start the app from the chat'
              : 'command too long for the band: answer in the chat'}</Text>
          ) : null}
          {(q.steps ?? []).slice(0, 12).map((step, i) => <Text wrap="truncate-end">{`${i + 1}. ${clip(step, width - 4)}`}</Text>)}
          {q.links.length ? (
            <Box flexDirection="row" flexWrap="wrap" columnGap={2}>{q.links.slice(0, 8).map((l, i) => linkOf(q, l, i))}</Box>
          ) : null}
          {q.chatOnly ? <Text dimColor>answer in the chat</Text> : null}
          {isPending ? <Text dimColor>sending, see above</Text> : null}
          {!isPending && !q.chatOnly && q.options.length ? (
            <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
              {q.options.map((o, i) => {
                if (!shownOption(q, o.label)) return null
                hotkey += 1
                const key = hotkey <= 9 ? String(hotkey) : undefined
                return (
                  <Button key={`opt:${q.id}:${i}`} label={clip(o.label, 80)} hotkey={key} plain={key ? true : undefined}
                    onPress={() => choose($, q.id, q.id, o.label)}>
                    {pick === o.label
                      ? <Text bold color={ON_FILL} backgroundColor={TONE_FILL[toneOf(o.label)]}>{` ${clip(o.label, 80)} `}</Text>
                      : <Text bold color={toneOf(o.label)} backgroundColor={TONE_BG[toneOf(o.label)]}>{` ${clip(o.label, 80)} `}</Text>}
                  </Button>
                )
              })}
            </Box>
          ) : null}
          {!isPending && pick && isDesignRework(q, pick) ? (
            <Box flexDirection="row" columnGap={1}>
              <Text dimColor>build on</Text>
              {artboards(q).map((v) => (
                <Button key={`board:${q.id}:${v}`} label={clip(v, 20)} plain onPress={() => choose($, q.id, artboardKey(q.id), v)}>
                  {picks[artboardKey(q.id)] === v
                    ? <Text bold color={ON_FILL} backgroundColor={TONE_FILL.suggestion}>{` ${clip(v, 20)} `}</Text>
                    : <Text bold color="suggestion" backgroundColor={TONE_BG.suggestion}>{` ${clip(v, 20)} `}</Text>}
                </Button>
              ))}
            </Box>
          ) : null}
          {!isPending && needsNote ? (
            <Box flexDirection="row" columnGap={1}>
              <Input key={`note:${q.id}`} label="note ›" placeholder={clip(q.note.placeholder, 60)} value={drafts[q.id] ?? ''} submitLabel="send"
                onInput={(value) => void update($, draftsAtom, (all) => ({ ...all, [q.id]: value }))}
                onSubmit={async (value) => {
                  await update($, draftsAtom, (all) => ({ ...all, [q.id]: value }))
                  await send($, q.id)
                }} />
            </Box>
          ) : null}
          {!isPending && !q.chatOnly ? (
            <Button key={`send:${q.id}`} label="⏎ send" plain onPress={() => send($, q.id)}>
              <Text bold color={ON_FILL} backgroundColor={TONE_FILL[pick ? toneOf(pick) : 'suggestion']}>{pick ? ` ⏎ send ${clip(pick, 20)} ` : ' ⏎ send '}</Text>
            </Button>
          ) : null}
        </Box>
      )
    }

    // While the human types a /factory command the band shows the commands in place of the
    // cards or settings (the canvas's layout): in fullscreen the band has half the terminal.
    const found = data.commands.length ? matches(draft ?? '', data.commands) : null

    // The footer: the /factory commands (Claude Code completes only `/factory` itself) and the
    // keys; while the draft reads like a /factory command, the commands it matches.
    const footer = () => {
      const hintLine = hint ? <Text color={hint.isError ? 'error' : 'subtle'} wrap="truncate-end">{clip(hint.text, inner)}</Text> : null
      const names = data.commands.map((c) => clip(c.name, 30)).filter(Boolean)
      if (!found) {
        return (
          <Box key="footer" flexDirection="column" backgroundColor={FOOT}>
            {names.length ? (
              <Box flexDirection="row" columnGap={1}>
                <Text bold color="suggestion">/factory</Text>
                <Text wrap="truncate-end">{fitNames(names, inner - 10)}</Text>
              </Box>
            ) : null}
            {hintLine ?? (
              <Box flexDirection="row" justifyContent="space-between" columnGap={2}>
                {names.length ? <Text dimColor>type /factory for all commands</Text> : null}
                <Text dimColor wrap="truncate-end">{KEYS}</Text>
              </Box>
            )}
          </Box>
        )
      }
      const { word, list: hits } = found
      const offset = clampOffset(offsetWanted, hits.length)
      const below = hits.length - offset - MAX_HITS
      const moreRow = (key: string, text: string) => <Text key={key} dimColor>{`   ${text}`}</Text>
      // The texts start in one column, as on the canvas.
      const head = (c: BandCommand) => `/factory${c.name ? ` ${c.name}` : ''}${c.args ? ` ${c.args}` : ''}`
      const col = Math.min(48, Math.max(0, ...hits.map((c) => head(c).length))) + 2
      return (
        <Box key="footer" flexDirection="column" backgroundColor={FOOT}>
          <Box flexDirection="row" justifyContent="space-between" columnGap={2}>
            <Text dimColor>{`COMMANDS · ${hits.length} OF ${data.commands.length}`}</Text>
            <Text dimColor>click to fill the prompt</Text>
          </Box>
          {offset > 0 ? moreRow('more:up', `↑ ${offset} more`) : null}
          {hits.length ? hits.slice(offset, offset + MAX_HITS).map((c, i) => {
            const name = c.name
            // Typed whole with its words (`/factory rework 012 …`): shown, not offered, as a fill
            // would replace what follows the name.
            const whole = !name.startsWith(word)
            const typed = whole ? name.length : Math.min(word.length, name.length)
            const line = (lead: string) => (
              <Text backgroundColor={i === 0 ? CHIP : undefined} wrap="truncate-end">
                {lead ? <Text dimColor>{lead}</Text> : null}
                <Text bold color="suggestion">{`/factory${name ? ' ' : ''}${name.slice(0, typed)}`}</Text>
                <Text bold>{name.slice(typed)}</Text>
                <Text dimColor>{c.args ? ` ${c.args}` : ''}</Text>
                <Text dimColor>{`${' '.repeat(Math.max(2, col - head(c).length))}${c.text}`}</Text>
              </Text>
            )
            if (whole) return <Box key={`cmd:${name}`} flexDirection="row">{line('   ')}</Box>
            hotkey += 1
            const key = hotkey <= 9 ? String(hotkey) : undefined
            return (
              <Button key={`cmd:${name}`} label={clip(`/factory ${name}`, 40)} hotkey={key} plain
                onPress={() => fillCommand($, name)}>
                {line(key ? '' : '   ')}
              </Button>
            )
          }) : <Text color="warning">no /factory command starts like that: the text becomes a feature</Text>}
          {below > 0 ? moreRow('more:down', `↓ ${below} more – keep typing or move down`) : null}
          {hintLine}
        </Box>
      )
    }

    return frame(
      header,
      rule('rule:now'),
      section('section:now', 'NOW',
        <Text wrap="truncate-end">{clip(data.now || 'No active jobs.', inner - LABEL_W)}</Text>,
        data.idle ? (
          <Box flexDirection="row" columnGap={1}>
            <Text bold color="warning" backgroundColor={TONE_BG.warning}>{` idle${data.idle.minutes === null ? '' : ` ${data.idle.minutes} min`} `}</Text>
            <Text dimColor wrap="truncate-end">{clip(`no job works – ${data.idle.reasons.join(', ')}`, width - 30)}</Text>
          </Box>
        ) : null,
        data.staging ? (
          <Text {...(data.staging.tone === 'info' ? { dimColor: true } : { color: data.staging.tone })} wrap="truncate-end">{clip(data.staging.text, inner - LABEL_W)}</Text>
        ) : null,
        data.undelivered.length ? (
          <Text color="warning" wrap="truncate-end">
            {clip(`not delivered: ${data.undelivered.join(', ')} – factory answer <id> --resend`, inner - LABEL_W)}
          </Text>
        ) : null,
        error ? <Text color="error" wrap="truncate-end">{clip(error, inner - LABEL_W)}</Text> : null,
        pending ? (
          <Box flexDirection="row" gap={1}>
            <Text color="warning" wrap="truncate-end">{`sending ${clip(pending.id, 40)}: ${clip(answerText(pending), width - 60)} … u undo`}</Text>
            <Button key="undo" label="Undo" hotkey="u" plain onPress={() => undo($)}><Text backgroundColor={CHIP}> Undo </Text></Button>
          </Box>
        ) : null),
      found ? null : rule('rule:body'),
      found ? null : active === 'settings'
        ? section('section:settings', 'SETTINGS', ...settingsBody)
        : active === 'vms' ? vmsBody : section('section:open', 'OPEN', ...(shown.length ? shown.map(card) : [<Text dimColor>Nothing waits for you.</Text>])),
      rule('rule:footer'),
      footer(),
    )
  })
}
