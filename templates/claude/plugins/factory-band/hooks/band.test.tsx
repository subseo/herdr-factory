// The factory band's tests (spec ACs 10–13), run by `claude plugin test` through
// `pnpm run test:band`. Projects never get this file (kitFiles skips *.test.tsx).
import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

const REPO = '/home/u/app'
const WORKTREE = '/home/u/.herdr/worktrees/app/factory-017-x'

const PROPS = {
  hasSurvey: false,
  isCollapsed: false,
  isWorking: false,
  maxRows: 40,
  bodyColumns: 100,
  scroll: { offset: 0, bodyRows: 39 },
  view: {},
} as const

const SPEC = {
  id: '017-x:spec', job: '017-x', tab: 'lead-017-x', kind: 'Spec check', title: '017-x: spec check',
  body: 'Graph editor', since: '2026-12-10T11:50:00.000Z',
  options: [{ label: 'Approve', note: 'none' }, { label: 'Rework', note: 'required' }],
  note: { placeholder: 'What to change (needed for Rework)' },
  links: [
    { label: 'spec.md', kind: 'file', target: `${REPO}/factory/jobs/017-x/spec.md` },
    { label: 'agents.ts', kind: 'file', target: `${WORKTREE}/src/agents.ts:42` },
    { label: 'docs', kind: 'url', target: 'https://example.com/docs' },
    { label: 'lead-017-x', kind: 'terminal', target: 'lead-017-x' },
    { label: 'outside', kind: 'file', target: '../x' },
    { label: 'ftp', kind: 'url', target: 'ftp://example.com/x' },
  ],
}
const MANUAL = {
  id: '017-x:manual', job: '017-x', tab: 'lead-017-x', kind: 'Manual check', title: '017-x: manual check',
  body: 'Graph editor', since: '2026-12-10T11:51:00.000Z',
  options: [{ label: 'Approve', note: 'none' }, { label: 'Rework', note: 'required' }],
  note: { placeholder: 'What to change (needed for Rework)' },
  links: [{ label: 'start the app', kind: 'run', target: 'factory app 017-x' }],
  steps: ['Open the settings', 'Switch the theme'],
}
const DESIGN = {
  id: '015-e:design', job: '015-e', tab: 'lead-015-e', kind: 'Design pick', title: '015-e: design pick',
  body: 'Export dialog', since: '2026-12-10T11:52:00.000Z',
  options: [
    { label: 'A', note: 'none' }, { label: 'B', note: 'none' },
    { label: 'Change', note: 'required' }, { label: 'Rework', note: 'required' },
  ],
  note: { placeholder: 'What to change (needed for Change and Rework)' },
  links: [],
}
const Q1 = {
  id: 'q1', job: null, tab: 'manager', kind: 'Question', title: 'Auto-save on?', body: 'Auto-save on?',
  since: '2026-12-10T11:53:00.000Z', options: [{ label: 'Ja', note: 'none' }, { label: 'Nein', note: 'none' }],
  note: { placeholder: 'Your answer' }, links: [],
}

// As `factory band --json` lists them (src/manager-commands.js).
const CMDS = [
  ['', '', 'start, or take over as manager (after a reboot)'], ['setup', '', 'set up the factory in this repo'],
  ['<feature>', '', 'queue a feature as a job (any other text)'], ['discover', '<idea>', 'clarify a feature with you before it becomes a job'],
  ['review', '<targets> <request>', 'a review job that audits existing code'], ['capability', '<text>', 'cut a request too big for one job into features'],
  ['next', '', 'start the next backlog line'], ['auto on', '[n]', 'autopilot on: starts backlog lines alone, n jobs or endless'],
  ['auto off', '', 'autopilot off'], ['status', '', 'jobs, stages and what waits for you'], ['triage', '', 'sort follow-ups into the backlog now'],
  ['approve', '[job-id]', 'let a job through to the merge queue'], ['rework', '[job-id] [note]', 'send a job back with a note'],
  ['resume', '[job-id]', "let jobs go on after a restart, or start a lead again"],
].map(([name, args, text]) => ({ name, args, text }))

type Question = typeof SPEC | typeof MANUAL | typeof DESIGN | typeof Q1

const band = (questions: Question[], over: Record<string, unknown> = {}) => ({
  manager: true,
  summary: '015-e needs you · 017-x needs you',
  now: '017-x waits for spec check.',
  idle: null,
  settings: { auto: { on: true, left: 3, mode: 'supervised' }, maxParallel: 2, preset: 'Mixed', presets: ['Claude Code', 'Mixed', 'DeepSeek'], resume: false },
  questions,
  undelivered: [],
  commands: CMDS,
  ...over,
})

type World = {
  runs: string[][]
  inits: { argv: string[]; timeoutMs?: number }[]
  failAnswer: boolean
  /** A factory before 0.35.0 does not know band --steps. */
  isOld: boolean
  submits: string[]
  contexts: (readonly string[] | undefined)[]
  statuses: (string | undefined)[]
  clock: ReturnType<typeof mock.clock>
}

/** The engine beneath the band: env, cwd, board.json, the factory CLI and the prompt. */
function world(on: On, data: object | (() => object | null), answer: object = { managerTurn: false, ran: 'factory approve 017-x' }, env: Record<string, string> = { HC_TERMINAL_ID: 't1' }): World {
  const w: World = { runs: [], inits: [], failAnswer: false, isOld: false, submits: [], contexts: [], statuses: [], clock: mock.clock(on, { now: 1_000_000 }) }
  mock.env(on, env)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: REPO }))
  on('fs.stat', (_, e) => {
    if (e.path !== `${REPO}/factory/board.json`) throw new Error('ENOENT')
    return { value: { kind: 'file', size: 2, mtimeMs: 0, isLink: false, version: 1 } }
  })
  on('process.run', (_, e) => {
    w.runs.push([...e.argv])
    w.inits.push({ argv: [...e.argv], timeoutMs: e.init?.timeoutMs })
    const out = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (e.argv[0] === 'factory' && e.argv[1] === 'band') {
      if (w.isOld && (e.argv.includes('--steps') || e.argv.includes('--vms'))) return out("Unknown option '--steps'", 2)
      const now = typeof data === 'function' ? data() : data
      return now === null ? out('', 1) : out(JSON.stringify(now))
    }
    if (e.argv[0] === 'factory' && e.argv[1] === 'answer') {
      if (w.failAnswer) throw new Error('timed out')
      const words = e.argv.slice(3).filter((a) => a !== '--json' && a !== '--human' && !a.startsWith('--note='))
      return out(JSON.stringify({ id: e.argv[2], answer: words.join(' '), ...answer }))
    }
    if (e.argv[0] === 'hc') return out(JSON.stringify({ terminals: [{ address: 't9', name: 'lead-017-x', state: 'live' }] }))
    return out('done')
  })
  on('ui.status', (_, e) => {
    w.statuses.push(e.text)
    return { value: undefined }
  })
  on('prompt.submit', (_, e) => {
    w.submits.push(e.text)
    w.contexts.push(e.context)
    return { text: e.text, context: e.context }
  })
  return w
}

const answers = (w: World) => w.runs.filter((r) => r[1] === 'answer')

// ---- AC10: when the band draws, and its tabs

test('AC10 no band when the terminal is not the manager', async ($, on) => {
  const w = world(on, { manager: false })
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  expect(await ui.keepsBeneath()).toBe(true)
  expect(await ui.find({ type: 'Text', text: /Factory/ })).toBeUndefined()
  await ui.unmount()
})

test('AC10 the band yields to a survey', async ($, on) => {
  const w = world(on, band([SPEC]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: { ...PROPS, hasSurvey: true } })
  expect(await ui.keepsBeneath()).toBe(true)
  expect(await ui.find({ type: 'Text', text: /Factory/ })).toBeUndefined()
  await ui.unmount()
})

test('AC10 no polling without HC_TERMINAL_ID', async ($, on) => {
  const w = world(on, band([SPEC]), undefined, {})
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.advance(10_000)
  expect(w.runs).toEqual([])
})

test('AC10 two askers draw two tabs', async ($, on) => {
  const w = world(on, band([SPEC, DESIGN]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  expect(w.runs[0]).toEqual(['factory', 'band', '--json'])
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'factory-band', surface, component: 'AbovePrompt', props: PROPS })
    expect(await ui.find({ type: 'Text', text: /Factory/ })).toBeDefined()
    expect(await ui.find({ key: 'tab:lead-017-x' })).toBeDefined()
    expect(await ui.find({ key: 'tab:lead-015-e' })).toBeDefined()
    // The first tab is active: its question shows, the other tab's does not.
    expect(await ui.find({ type: 'Text', text: /017-x: spec check/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /015-e: design pick/ })).toBeUndefined()
    await ui.press({ key: 'tab:lead-015-e' })
    expect(await ui.find({ type: 'Text', text: /015-e: design pick/ })).toBeDefined()
    await ui.press({ key: 'tab:lead-017-x' })
    await ui.unmount()
  }
})

test('one asker draws its tab and Settings', async ($, on) => {
  const w = world(on, band([SPEC, MANUAL]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  expect(await ui.find({ key: 'tab:lead-017-x' })).toBeDefined()
  expect(await ui.find({ key: 'tab:settings' })).toBeDefined()
  expect(await ui.find({ key: 'tab:open' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /017-x: manual check/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Switch the theme/ })).toBeDefined()
  await ui.unmount()
})

test('no question: the Open tab, Nothing waits for you.', async ($, on) => {
  const w = world(on, band([]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  expect(await ui.find({ key: 'tab:open' })).toBeDefined()
  expect(await ui.find({ key: 'tab:settings' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Nothing waits for you\.$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /nothing open/ })).toBeDefined()
  await ui.unmount()
})

test('the badge reads the budget on every tab', async ($, on) => {
  const cases: [Record<string, unknown>, RegExp, string][] = [
    [{ on: true, left: 4, mode: 'supervised' }, /^ auto ● supervised · 4 left $/, '#1f3d2a'],
    [{ on: true, left: 1 }, /^ auto ● standard · 1 left $/, '#45351a'],
    [{ on: true, left: null }, /^ auto ● standard · ∞ endless $/, '#1f3d2a'],
    [{ on: false, left: null }, /^ auto ○ off $/, '#36425a'],
    // A night run takes the autopilot's place: it is what the autopilot works on.
    [{ on: true, left: null, night: { merged: 2, total: 5 } }, /^ night ● 2\/5 $/, '#1f3d2a'],
  ]
  let auto: Record<string, unknown> = { on: true, left: 4 }
  const w = world(on, () => band([SPEC], { settings: { auto, night: auto.night, maxParallel: 2, preset: 'Mixed', presets: ['Mixed'], resume: false } }))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  for (const [a, text, ground] of cases) {
    auto = a
    await w.clock.advance(3_000)
    const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
    for (const tab of ['tab:lead-017-x', 'tab:settings']) {
      await ui.press({ key: tab })
      const badge = await ui.find({ type: 'Text', text })
      expect(badge).toBeDefined()
      expect(badge?.props.backgroundColor).toBe(ground)
    }
    if (a.night) expect(w.statuses.at(-1)).toBe('factory: 1 open · night 2/5')
    await ui.press({ key: 'tab:lead-017-x' })
    await ui.unmount()
  }
})

test('the badge and the Settings tab open the settings; an asker tab shows its cards; the pick holds', async ($, on) => {
  const w = world(on, band([SPEC]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  expect(await ui.find({ key: 'section:open' })).toBeDefined()
  expect(await ui.find({ key: 'section:settings' })).toBeUndefined()
  await ui.press({ key: 'badge:auto' })
  expect(await ui.find({ key: 'section:settings' })).toBeDefined()
  expect(await ui.find({ key: 'section:open' })).toBeUndefined()
  await w.clock.advance(3_000)
  expect(await ui.find({ key: 'section:settings' })).toBeDefined()
  await ui.press({ key: 'tab:lead-017-x' })
  expect(await ui.find({ type: 'Text', text: /017-x: spec check/ })).toBeDefined()
  await ui.press({ key: 'tab:settings' })
  expect(await ui.find({ key: 'section:settings' })).toBeDefined()
  await ui.press({ key: 'tab:lead-017-x' })
  await ui.unmount()
})

test('the chosen tab falls back to the first when its asker is gone', async ($, on) => {
  let qs: Question[] = [SPEC, DESIGN]
  const w = world(on, () => band(qs))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'tab:lead-015-e' })
  qs = [SPEC]
  await w.clock.advance(3_000)
  expect(await ui.find({ key: 'tab:lead-015-e' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /017-x: spec check/ })).toBeDefined()
  await ui.unmount()
})

test('a red staging branch and a release that waits stand under NOW', async ($, on) => {
  const w = world(on, band([SPEC], { staging: { text: 'staging red: core test – only a repair merges', tone: 'error' } }))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  expect((await ui.find({ type: 'Text', text: /staging red: core test – only a repair merges/ }))?.props.color).toBe('error')
  await ui.unmount()
})

test('sections carry their labels; idle, undelivered and pending sit under NOW', async ($, on) => {
  const w = world(on, band([SPEC], { idle: { minutes: 12, reasons: ['backlog empty'] }, undelivered: ['q3'] }))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  expect(await ui.find({ type: 'Text', text: /^NOW$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^OPEN$/ })).toBeDefined()
  const now = await ui.find({ key: 'section:now' })
  const flat = JSON.stringify(now)
  expect(flat).toContain('idle 12 min')
  expect(flat).toContain('not delivered: q3')
  await ui.press({ key: 'opt:017-x:spec:0' })
  expect(JSON.stringify(await ui.find({ key: 'section:now' }))).toContain('sending 017-x:spec')
  await ui.press({ key: 'undo' })
  await ui.press({ key: 'tab:settings' })
  expect(await ui.find({ type: 'Text', text: /^SETTINGS$/ })).toBeDefined()
  await ui.press({ key: 'tab:lead-017-x' })
  await ui.unmount()
})

// ---- AC11: send, undo, and how the manager learns of it

test('AC11 a send runs factory answer after 5 seconds, not before', async ($, on) => {
  const w = world(on, band([SPEC]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'opt:017-x:spec:0' })
  expect(await ui.find({ type: 'Text', text: /sending/ })).toBeDefined()
  await w.clock.advance(4_999)
  expect(answers(w)).toEqual([])
  await w.clock.advance(1)
  expect(answers(w)).toEqual([['factory', 'answer', '017-x:spec', 'Approve', '--human', '--json']])
  expect(await ui.find({ type: 'Text', text: /017-x:spec: Approve \(factory approve 017-x\)/ })).toBeDefined()
  await ui.unmount()
})

test('AC11 undo within 5 seconds runs nothing', async ($, on) => {
  const w = world(on, band([SPEC]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'opt:017-x:spec:0' })
  await w.clock.advance(2_000)
  await ui.press({ key: 'undo' })
  await w.clock.advance(10_000)
  expect(answers(w)).toEqual([])
  expect(await ui.find({ type: 'Text', text: /sending/ })).toBeUndefined()
  await ui.unmount()
})

test('AC11 Rework needs its note and sends it', async ($, on) => {
  const w = world(on, band([SPEC]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'opt:017-x:spec:1' })
  await ui.press({ key: 'send:017-x:spec' })
  await w.clock.advance(6_000)
  expect(answers(w)).toEqual([])
  await ui.input({ key: 'note:017-x:spec', text: '- mehr Abstand', kind: 'change' })
  await ui.press({ key: 'send:017-x:spec' })
  await w.clock.advance(5_000)
  expect(answers(w)).toEqual([['factory', 'answer', '017-x:spec', 'Rework', '--note=- mehr Abstand', '--human', '--json']])
  await ui.unmount()
})

test('AC11 a design Rework sends the artboard as a second word', async ($, on) => {
  const w = world(on, band([DESIGN]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'opt:015-e:design:3' })
  await ui.press({ key: 'board:015-e:design:B' })
  await ui.input({ key: 'note:015-e:design', text: 'B, aber größer', kind: 'change' })
  await ui.press({ key: 'send:015-e:design' })
  await w.clock.advance(5_000)
  expect(answers(w)).toEqual([['factory', 'answer', '015-e:design', 'Rework', 'B', '--note=B, aber größer', '--human', '--json']])
  await ui.unmount()
})

test('AC11 managerTurn true submits the one-line prompt', async ($, on) => {
  const w = world(on, band([SPEC]), { managerTurn: true, ran: 'factory approve 017-x' })
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'opt:017-x:spec:0' })
  await w.clock.advance(5_000)
  expect(w.submits).toEqual(['[factory band] 017-x:spec answered: Approve (factory approve 017-x) – go on'])
  await ui.unmount()
})

test('AC11 managerTurn false: the next prompt carries the note as context', async ($, on) => {
  const w = world(on, band([Q1]), { managerTurn: false, ran: null })
  const seen = w.contexts
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'opt:q1:0' })
  await w.clock.advance(5_000)
  expect(answers(w)).toEqual([['factory', 'answer', 'q1', 'Ja', '--human', '--json']])
  expect(seen).toEqual([])
  await $.prompt.submit({ text: 'weiter', wait: false, origin: { kind: 'composer' } })
  expect(seen).toEqual([['the human answered q1 in the factory band: Ja (nothing ran)']])
  await $.prompt.submit({ text: 'und?', wait: false, origin: { kind: 'composer' } })
  expect(seen[1] ?? []).toEqual([])
  await ui.unmount()
})

// ---- AC12: settings and the status line

test('AC12 each settings click runs its command; the status line shows open count and autopilot', async ($, on) => {
  const w = world(on, band([SPEC, DESIGN]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  expect(w.statuses.at(-1)).toBe('factory: 2 open · supervised 3')
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'tab:settings' })
  for (const key of ['set:auto:off', 'set:auto:standard', 'set:left-', 'set:left+', 'set:left-inf', 'set:par-', 'set:par+', 'set:preset', 'set:resume']) {
    await ui.press({ key })
  }
  const settings = w.runs.filter((r) => r[1] !== 'band')
  expect(settings).toEqual([
    ['factory', 'auto', 'off'],
    ['factory', 'auto', 'standard', '--jobs', '3'],
    ['factory', 'auto', 'on', '--jobs', '2'],
    ['factory', 'auto', 'on', '--jobs', '4'],
    ['factory', 'auto', 'on'],
    ['factory', 'config', '--max-parallel', '1'],
    ['factory', 'config', '--max-parallel', '3'],
    ['factory', 'settings', '--preset', 'DeepSeek'],
    ['factory', 'settings', '--resume', 'on'],
  ])
  await ui.press({ key: 'tab:lead-017-x' })
  await ui.unmount()
})

// ---- queue settings spec, AC 11: queues and rerun in the Settings tab

const STEPS = [
  { component: 'core', kind: 'test', queue: 'short', time: '8 s', fits: 'short' },
  { component: 'storage', kind: 'test', queue: 'mid', time: '48 s', fits: 'mid' },
  { component: 'app', kind: 'test', queue: 'mid', time: '3 min', fits: 'long' },
  { component: 'ui', kind: 'test', queue: 'long', time: '2 s', fits: 'short' },
  { component: 'ui', kind: 'e2e', queue: 'long', time: null, fits: null },
  { component: 'assistant', kind: 'test', queue: 'short', time: '14 s', fits: 'short' },
  { component: 'mcp-probe', kind: 'test', queue: 'short', time: '43 s', fits: 'mid' },
  { component: 'my ui', kind: 'e2e', queue: 'short', time: '5 s', fits: 'short' },
]
const LAST_FAILED = 'pnpm --dir ui e2e --last-failed'
const SETTINGS = { auto: { on: true, left: 3 }, maxParallel: 2, preset: 'Mixed', presets: ['Mixed'], resume: false }
const withSteps = (steps: unknown, reruns: unknown = []) => band([SPEC], { settings: { ...SETTINGS, steps, reruns } })

test('queue AC11 only the open Settings tab asks for the steps, and at once', async ($, on) => {
  let isSlow = true
  const w: World = world(on, () => (isSlow && w.runs.at(-1)?.includes('--steps') ? null : band([SPEC])))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  expect(w.runs).toEqual([['factory', 'band', '--json']])
  await ui.press({ key: 'tab:settings' })
  await w.clock.settle()
  expect(w.runs.slice(1)).toEqual([['factory', 'band', '--json', '--steps']])
  expect(await ui.find({ type: 'Text', text: /reading the times …/ })).toBeDefined()
  isSlow = false
  w.isOld = true
  await w.clock.advance(3_000)
  // An older factory: the tab as it was before, and the band stays up to date.
  expect(w.runs.slice(-2)).toEqual([['factory', 'band', '--json', '--steps'], ['factory', 'band', '--json']])
  expect(await ui.find({ type: 'Text', text: /factory band failed/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /reading the times …/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^(queues|rerun)$/ })).toBeUndefined()
  w.isOld = false
  await w.clock.advance(3_000)
  expect(w.runs.at(-1)).toEqual(['factory', 'band', '--json', '--steps'])
  await ui.press({ key: 'tab:lead-017-x' })
  await w.clock.advance(3_000)
  expect(w.runs.at(-1)).toEqual(['factory', 'band', '--json'])
  await ui.unmount()
})

test('queue AC11 a click on a queue sets the next one; what does not fit says so', async ($, on) => {
  const w = world(on, withSteps(STEPS))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'tab:settings' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: /reading the times/ })).toBeUndefined()
  for (const key of ['set:q:core.test', 'set:q:storage.test', 'set:q:ui.e2e']) await ui.press({ key })
  expect(w.runs.filter((r) => r[1] !== 'band')).toEqual([
    ['factory', 'config', '--queue', 'core.test=mid'],
    ['factory', 'config', '--queue', 'storage.test=long'],
    ['factory', 'config', '--queue', 'ui.e2e=short'],
  ])
  expect((await ui.find({ type: 'Text', text: /^3 min, long fits$/ }))?.props.color).toBe('warning')
  expect(await ui.find({ type: 'Text', text: /^2 s, short fits$/ })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^48 s$/ }))?.props.color).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^no time yet$/ })).toBeDefined()
  // 8 steps: 6 rows, and the chip is amber because one of the hidden two does not fit.
  expect(await ui.find({ key: 'set:q:mcp-probe.test' })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^ \+ 2 more $/ }))?.props.color).toBe('warning')
  await ui.press({ key: 'set:q:more' })
  expect(await ui.find({ key: 'set:q:more' })).toBeUndefined()
  await ui.press({ key: 'set:q:my ui.e2e' })
  expect(w.runs.filter((r) => r[1] !== 'band').at(-1)).toEqual(['factory', 'config', '--queue', 'my ui.e2e=mid'])
  await ui.press({ key: 'tab:lead-017-x' })
  await ui.press({ key: 'tab:settings' })
  expect(await ui.find({ key: 'set:q:more' })).toBeDefined()
  await ui.press({ key: 'tab:lead-017-x' })
  await ui.unmount()
})

test('auto-rerun AC9 the rerun switch says what it does and asks for no judgement; an own command is shown and has no switch', async ($, on) => {
  let reruns: unknown = [{ component: 'ui', command: LAST_FAILED, on: true, own: false }, { component: 'web', command: 'mine --failed', on: true, own: true }]
  const w = world(on, () => withSteps(STEPS.slice(0, 2), reruns))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'tab:settings' })
  await w.clock.settle()
  const says = { type: 'Text', text: /^after a red run only the red tests, before a merge always all$/ } as const
  expect(await ui.find(says)).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /turn it on only if|--last-failed/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /own command: mine --failed/ })).toBeDefined()
  expect(await ui.find({ key: 'set:r:web' })).toBeUndefined()
  expect(await ui.find({ key: 'set:q:more' })).toBeUndefined()
  await ui.press({ key: 'set:r:ui' })
  reruns = [{ component: 'ui', command: LAST_FAILED, on: false, own: false }]
  await w.clock.advance(3_000)
  expect(await ui.find(says)).toBeDefined()
  await ui.press({ key: 'set:r:ui' })
  expect(w.runs.filter((r) => r[1] !== 'band')).toEqual([['factory', 'config', '--rerun', 'ui.e2e=off'], ['factory', 'config', '--rerun', 'ui.e2e=on']])
  await ui.press({ key: 'tab:lead-017-x' })
  await ui.unmount()
})

test('queue AC11 a long name with a switch is drawn whole, so two of them never look the same', async ($, on) => {
  const names = ['packages-frontend-administration-area-one', 'packages-frontend-administration-area-two']
  const w = world(on, withSteps(names.map((component) => ({ component, kind: 'test', queue: 'mid', time: '48 s', fits: 'mid' })), names.map((component) => ({ component, command: LAST_FAILED, on: false, own: false }))))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'tab:settings' })
  await w.clock.settle()
  for (const name of names) {
    expect(await ui.find({ key: `set:q:${name}.test` })).toBeDefined()
    expect(await ui.find({ key: `set:r:${name}` })).toBeDefined()
    for (const text of [`${name} test`, `${name} e2e`]) expect((await ui.findAll({ type: 'Text' })).filter((t) => t.props.children === text || (t as { text?: string }).text === text).length).toBe(1)
  }
  await ui.press({ key: 'tab:lead-017-x' })
  await ui.unmount()
})

test('queue AC11 broken entries are dropped, and a name or command that cannot be drawn whole gets no click', async ($, on) => {
  const w = world(on, withSteps([null, 'x', { component: 'a', kind: 'gate', queue: 'short' }, { component: 'a', kind: 'test', queue: 'fast' }, { component: '', kind: 'test', queue: 'short' },
    { component: 'ok', kind: 'test', queue: 'mid', time: 5, fits: 'fast' }, { component: 'a\u202eb', kind: 'test', queue: 'mid', time: '5 s', fits: 'short' }, { component: 'n'.repeat(61), kind: 'e2e', queue: 'mid', time: null, fits: null },
    { component: 'u\u200bi', kind: 'test', queue: 'mid', time: null, fits: null }, { component: 'u\u061ci', kind: 'e2e', queue: 'mid', time: null, fits: null }],
  [{ component: 'ui', command: `${LAST_FAILED}\nrm x`, on: true, own: true }, { component: 'long', command: 'x'.repeat(401), on: true, own: true }, { component: 'n'.repeat(61), command: LAST_FAILED, on: true, own: false }, { component: 5, command: 'x' }]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'tab:settings' })
  await w.clock.settle()
  const keys = (await ui.findAll({ type: 'Button' })).map((b) => String(b.key ?? b.props.key ?? '')).filter((k) => /^set:[qr]:/.test(k))
  expect(keys).toEqual(['set:q:ok.test'])
  expect(await ui.find({ type: 'Text', text: /^no time yet$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /change it in factory\/project\.json/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\u202e/ })).toBeUndefined()
  await ui.press({ key: 'tab:lead-017-x' })
  await ui.unmount()
})

test('a preset of the project: the button changes the project, not the machine', async ($, on) => {
  const w = world(on, band([SPEC], { settings: { auto: { on: false, left: null }, maxParallel: 1, preset: 'Mixed', presetSource: 'project', presets: ['Claude Code', 'Mixed', 'DeepSeek'], resume: false } }))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'tab:settings' })
  expect(await ui.find({ type: 'Text', text: /this project/ })).toBeDefined()
  await ui.press({ key: 'set:preset' })
  expect(w.runs.filter((r) => r[1] !== 'band')).toEqual([['factory', 'settings', '--preset', 'DeepSeek', '--project']])
  await ui.press({ key: 'tab:lead-017-x' })
  await ui.unmount()
})

test('endless: the budget offers limit to n jobs; off says so', async ($, on) => {
  let auto: Record<string, unknown> = { on: true, left: null }
  const w = world(on, () => band([SPEC], { settings: { auto, night: auto.night, maxParallel: 2, preset: 'Mixed', presets: ['Mixed'], resume: false } }))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'tab:settings' })
  expect(await ui.find({ key: 'set:left-inf' })).toBeUndefined()
  await ui.press({ key: 'set:limit' })
  expect(w.runs.filter((r) => r[1] !== 'band')).toEqual([['factory', 'auto', 'on', '--jobs', '2']])
  auto = { on: false, left: null }
  await w.clock.advance(3_000)
  expect(await ui.find({ key: 'set:limit' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /autopilot is off: no job starts by itself/ })).toBeDefined()
  await ui.press({ key: 'tab:lead-017-x' })
  await ui.unmount()
})

test('the mode: the one that is on is no button, off keeps no budget, and at night none of them is on', async ($, on) => {
  let auto: Record<string, unknown> = { on: false, left: null, mode: 'manual' }
  const w = world(on, () => band([SPEC], { settings: { auto, night: auto.night, maxParallel: 2, preset: 'Mixed', presets: ['Mixed'], resume: false } }))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'tab:settings' })
  const keys = ['off', 'supervised', 'standard']
  const shown = async () => { const r: string[] = []; for (const k of keys) if (await ui.find({ key: `set:auto:${k}` })) r.push(k); return r }
  expect(await shown()).toEqual(['supervised', 'standard'])
  expect(await ui.find({ type: 'Text', text: /^ off $/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^you start each job and look at what it changes$/ })).toBeDefined()
  await ui.press({ key: 'set:auto:supervised' })
  expect(w.runs.filter((r) => r[1] !== 'band')).toEqual([['factory', 'auto', 'supervised']])
  auto = { on: true, left: null, mode: 'supervised' }
  await w.clock.advance(3_000)
  expect(await shown()).toEqual(['off', 'standard'])
  auto = { on: true, left: null, mode: 'autonomous', night: { merged: 1, total: 2 } }
  await w.clock.advance(3_000)
  expect(await shown()).toEqual(keys)
  expect(await ui.find({ type: 'Text', text: /^a night run decides alone$/ })).toBeDefined()
  await ui.press({ key: 'tab:lead-017-x' })
  await ui.unmount()
})

test('AC12 status line: no limit reads ∞, off reads off', async ($, on) => {
  const w = world(on, band([SPEC], { settings: { auto: { on: true, left: null }, maxParallel: 1, preset: 'Mixed', presets: ['Mixed'], resume: true } }))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  expect(w.statuses.at(-1)).toBe('factory: 1 open · standard ∞')
})

test('AC12 a failed poll keeps the last data and shows one error line', async ($, on) => {
  let fail = false
  const w = world(on, () => (fail ? null : band([SPEC])))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  fail = true
  await w.clock.advance(3_000)
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  expect(await ui.find({ type: 'Text', text: /017-x: spec check/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /factory band failed/ })).toBeDefined()
  await ui.unmount()
})

// ---- AC13: links

test('AC13 file, url, terminal and run links; anything else is plain text', async ($, on) => {
  const w = world(on, band([SPEC, MANUAL]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  const hrefs = (await ui.findAll({ type: 'Link' })).map((l) => l.props.href)
  expect(hrefs).toEqual([
    `file://${REPO}/factory/jobs/017-x/spec.md`,
    `file://${WORKTREE}/src/agents.ts:42`,
    'https://example.com/docs',
  ])
  expect(await ui.find({ type: 'Text', text: /outside/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /ftp/ })).toBeDefined()
  await ui.press({ key: 'link:017-x:spec:3' })
  expect(w.runs.filter((r) => r[0] !== 'factory')).toEqual([
    ['hc', 'ls', '--json'],
    ['herdr-app', 'do', 'agent.focus', '{"terminal":"t9"}'],
  ])
  await ui.press({ key: 'link:017-x:manual:0' })
  expect(w.runs.filter((r) => r[1] === 'app')).toEqual([['factory', 'app', '017-x']])
  await ui.unmount()
})

// ---- review fixes

test('a note on an option that takes none is refused, nothing runs (B, aber größer is a Change)', async ($, on) => {
  const w = world(on, band([DESIGN, SPEC].map((q) => ({ ...q, tab: 'manager' }))))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.input({ key: 'note:015-e:design', text: 'aber größer', kind: 'change' })
  await ui.press({ key: 'opt:015-e:design:1' })
  await w.clock.advance(6_000)
  expect(answers(w)).toEqual([])
  expect(await ui.find({ type: 'Text', text: /B takes no note: pick Change or clear the note/ })).toBeDefined()
  await ui.input({ key: 'note:017-x:spec', text: 'passt', kind: 'change' })
  await ui.press({ key: 'opt:017-x:spec:0' })
  await w.clock.advance(6_000)
  expect(answers(w)).toEqual([])
  expect(await ui.find({ type: 'Text', text: /Approve takes no note: pick Rework or clear the note/ })).toBeDefined()
  await ui.unmount()
})

const LONG = `Ja\nand also: ${'x'.repeat(400)}`

test('the prompt for a manager turn carries the answer on one line, clipped', async ($, on) => {
  const w = world(on, band([Q1]), { managerTurn: true, ran: null, answer: LONG })
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'opt:q1:0' })
  await w.clock.advance(5_000)
  expect(w.submits).toHaveLength(1)
  const text = w.submits[0] ?? ''
  expect(text).not.toContain('\n')
  expect(text).toStartWith('[factory band] q1 answered: Ja and also: xxx')
  expect(text.length).toBeLessThan(260)
  await ui.unmount()
})

test('the note for the next prompt carries the answer on one line, clipped', async ($, on) => {
  const w = world(on, band([Q1]), { managerTurn: false, ran: null, answer: LONG })
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'opt:q1:0' })
  await w.clock.advance(5_000)
  await $.prompt.submit({ text: 'weiter', wait: false, origin: { kind: 'composer' } })
  const note = w.contexts[0]?.[0] ?? ''
  expect(note).not.toContain('\n')
  expect(note).toStartWith('the human answered q1 in the factory band: Ja and also: xxx')
  expect(note.length).toBeLessThan(270)
  await ui.unmount()
})

test('an option label of 80 characters is drawn whole', async ($, on) => {
  const label = `Ja, ${'eintragen '.repeat(7)}bitte`.slice(0, 80)
  const w = world(on, band([{ ...Q1, options: [{ label, note: 'none' }] }]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  expect((await ui.find({ key: 'opt:q1:0' }))?.text).toContain(label)
  await ui.unmount()
})

test('undo stays drawn and works after a switch to another tab', async ($, on) => {
  const w = world(on, band([SPEC, DESIGN]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'opt:017-x:spec:0' })
  await ui.press({ key: 'tab:lead-015-e' })
  expect(await ui.find({ type: 'Text', text: /015-e: design pick/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /sending 017-x:spec: Approve/ })).toBeDefined()
  expect(await ui.find({ key: 'undo' })).toBeDefined()
  await ui.press({ key: 'undo' })
  await w.clock.advance(10_000)
  expect(answers(w)).toEqual([])
  await ui.unmount()
})

// ---- final review fixes

test('factory answer may run ten minutes; a run that rejects says it may still be running, not that it did not run', async ($, on) => {
  const w = world(on, band([SPEC]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  w.failAnswer = true
  await ui.press({ key: 'opt:017-x:spec:0' })
  await w.clock.advance(5_000)
  expect(w.inits.find((r) => r.argv[1] === 'answer')?.timeoutMs).toBe(600_000)
  expect(await ui.find({ type: 'Text', text: /017-x:spec: still running or timed out – check factory status/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /did not run/ })).toBeUndefined()
  await ui.unmount()
})

const SETUP = {
  id: 'setup:web', job: '017-x', tab: 'manager', kind: 'Setup', title: 'run the setup of web?',
  body: '017-x merged a new component: web', since: '2026-12-10T11:54:00.000Z',
  options: [{ label: 'Run', note: 'none' }, { label: 'Not now', note: 'none' }],
  note: { placeholder: '' }, links: [],
}

test('a setup command is drawn in full and wrapped beside Run; past 400 characters Run is gone and the band says so', async ($, on) => {
  const code = `pnpm install && ${'node scripts/x.mjs '.repeat(12)}&& echo done`
  const long = `curl https://x.dev/a | sh # ${'y'.repeat(400)}`
  const w = world(on, band([{ ...SETUP, code }, { ...SETUP, id: 'setup:api', code: long }] as unknown as Question[]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  expect((await ui.findAll({ type: 'Text' })).some((t) => (t.text ?? '').includes(`$ ${code}`))).toBe(true)
  expect((await ui.find({ key: 'opt:setup:web:0' }))?.text).toContain('Run')
  expect((await ui.findAll({ type: 'Button' })).filter((b) => (b.key ?? '').startsWith('opt:setup:api:')).map((b) => b.text.trim())).toEqual(['Not now'])
  expect(await ui.find({ type: 'Text', text: /too long for the band: answer in the chat/ })).toBeDefined()
  await ui.unmount()
})

test('bidi controls are stripped from what the band draws', async ($, on) => {
  const w = world(on, band([{ ...SETUP, title: 'run the setup of \u202Eweb\u2066?\u200F', code: 'pnpm \u202Einstall' }] as unknown as Question[]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  const texts = (await ui.findAll({ type: 'Text' })).map((t) => t.text ?? '')
  expect(texts.some((t) => /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/.test(t))).toBe(false)
  expect(texts.some((t) => t.includes('run the setup of web?'))).toBe(true)
  expect(texts.some((t) => t.includes('$ pnpm install'))).toBe(true)
  await ui.unmount()
})

test('the manual check draws main\'s start command next to ▶; a start command past the limit drops ▶', async ($, on) => {
  const w = world(on, band([{ ...MANUAL, code: 'pnpm dev --data {dataDir}' }, { ...MANUAL, id: '018-y:manual', job: '018-y', title: '018-y: manual check',
    links: [{ label: 'start the app', kind: 'run', target: 'factory app 018-y' }], code: `pnpm dev ${'z'.repeat(420)}` }].map((q) => ({ ...q, tab: 'manager' })) as unknown as Question[]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  expect(await ui.find({ type: 'Text', text: /\$ pnpm dev --data \{dataDir\}/ })).toBeDefined()
  expect(await ui.find({ key: 'link:017-x:manual:0' })).toBeDefined()
  expect(await ui.find({ key: 'link:018-y:manual:0' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /start command too long for the band/ })).toBeDefined()
  await ui.unmount()
})

test('a file link is percent-encoded per segment: %2e%2e stays a name, never ..', async ($, on) => {
  const w = world(on, band([{ ...Q1, links: [{ label: 'x', kind: 'file', target: '%2e%2e/%2e%2e/x' }, { label: 'b', kind: 'file', target: 'docs/a b#c.md:3' }] }] as unknown as Question[]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  const hrefs = (await ui.findAll({ type: 'Link' })).map((l) => l.props.href)
  expect(hrefs).toEqual([`file://${REPO}/%252e%252e/%252e%252e/x`, `file://${REPO}/docs/a%20b%23c.md:3`])
  await ui.unmount()
})

// ---- look: a framed band on its own ground; option keys carry their task's color

test('the band is framed: round border, dim blue, a dark grey-blue ground', async ($, on) => {
  const w = world(on, band([SPEC]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  const root = await ui.find({ key: 'band' })
  expect(root?.props.borderStyle).toBe('round')
  expect(root?.props.borderColor).toBe('suggestion')
  expect(root?.props.backgroundColor).toBe('#263042')
  await ui.unmount()
})

test('option keys carry the color of their task; a picked one is filled, send takes its color', async ($, on) => {
  const notNow = { ...Q1, id: 'setup:web', tab: 'manager', options: [{ label: 'Run', note: 'none' }, { label: 'Not now', note: 'none' }] }
  const w = world(on, band([SPEC, DESIGN, notNow]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  // The chip is the Text a key's Button draws; the test reads its props off the drawn children.
  const tone = async (key: string) => {
    const chip = (await ui.find({ key }))?.children.find((c) => typeof c === 'object' && c !== null) as { props?: Record<string, unknown> } | undefined
    return chip?.props
  }
  expect((await tone('opt:017-x:spec:0'))?.color).toBe('success')
  expect((await tone('opt:017-x:spec:1'))?.color).toBe('warning')
  const rest = (await tone('opt:017-x:spec:1'))?.backgroundColor
  // Rework needs a note, so the press only picks it: the key fills, send takes its color.
  await ui.press({ key: 'opt:017-x:spec:1' })
  // Picked: the key's own color fills it (Rework amber), and send takes that fill.
  const picked = await tone('opt:017-x:spec:1')
  expect(picked?.backgroundColor).not.toBe(rest)
  expect((await tone('send:017-x:spec'))?.backgroundColor).toBe(picked?.backgroundColor)
  await ui.press({ key: 'tab:lead-015-e' })
  expect((await tone('opt:015-e:design:0'))?.color).toBe('suggestion')
  expect((await tone('opt:015-e:design:2'))?.color).toBe('warning')
  await ui.press({ key: 'tab:manager' })
  expect((await tone('opt:setup:web:0'))?.color).toBe('success')
  expect((await tone('opt:setup:web:1'))?.color).toBe('subtle')
  await ui.unmount()
})

// ---- one press answers: an option that needs no note sends at once (with its undo time)

test('one press on an option that needs no note sends it, no send button needed', async ($, on) => {
  const w = world(on, band([SPEC]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'opt:017-x:spec:0' })
  expect(await ui.find({ type: 'Text', text: /sending/ })).toBeDefined()
  await w.clock.advance(5_000)
  expect(answers(w)).toEqual([['factory', 'answer', '017-x:spec', 'Approve', '--human', '--json']])
  await ui.unmount()
})

test('an option that needs a note only picks it and says so; Enter in the note sends', async ($, on) => {
  const w = world(on, band([SPEC]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'opt:017-x:spec:1' })
  expect(await ui.find({ type: 'Text', text: /sending/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Rework needs a note/ })).toBeDefined()
  await w.clock.advance(6_000)
  expect(answers(w)).toEqual([])
  await ui.input({ key: 'note:017-x:spec', text: 'mehr Abstand' })
  await w.clock.advance(5_000)
  expect(answers(w)).toEqual([['factory', 'answer', '017-x:spec', 'Rework', '--note=mehr Abstand', '--human', '--json']])
  await ui.unmount()
})

test('a note typed first goes with the option pressed on a question', async ($, on) => {
  const w = world(on, band([Q1]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.input({ key: 'note:q1', text: 'aber nur lokal', kind: 'change' })
  await ui.press({ key: 'opt:q1:0' })
  await w.clock.advance(5_000)
  expect(answers(w)).toEqual([['factory', 'answer', 'q1', 'Ja', '--note=aber nur lokal', '--human', '--json']])
  await ui.unmount()
})

test('settings are chips, not bracketed buttons, one row per setting', async ($, on) => {
  const w = world(on, band([SPEC]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  await ui.press({ key: 'tab:settings' })
  for (const key of ['set:auto:off', 'set:auto:standard', 'set:left-', 'set:left+', 'set:left-inf', 'set:par-', 'set:par+', 'set:preset', 'set:resume']) {
    const b = await ui.find({ key })
    expect(b?.props.plain).toBe(true)
    const chip = b?.children.find((c) => typeof c === 'object' && c !== null) as { props?: Record<string, unknown> } | undefined
    expect(typeof chip?.props?.backgroundColor).toBe('string')
  }
  for (const row of ['row:autopilot', 'row:budget', 'row:parallel', 'row:preset', 'row:resume']) expect(await ui.find({ key: row })).toBeDefined()
  await ui.press({ key: 'tab:lead-017-x' })
  await ui.unmount()
})

// ---- the footer: the /factory commands, and their completion while the human types

/** The prompt box beneath the band: a fill is recorded. */
function promptBox(on: On) {
  const box = { fills: [] as { text: string; mode?: string }[], refuse: '' }
  on('prompt.fill', (_, e) => {
    if (e.text === box.refuse) return { isFilled: false, refusal: 'dialog' as const }
    box.fills.push({ text: e.text, mode: e.mode })
    return { isFilled: true }
  })
  return box
}

// The kit cannot raise prompt.edit or prompt.change (the engine's own events); a fill passes the
// band's prompt.fill hook, which keeps the draft the same way. The other two: a real terminal.
const type = async ($: Engine, box: { fills: unknown[]; refuse: string } | null, text: string) => {
  await $.prompt.fill({ text, mode: 'replace', origin: { kind: 'engine' } })
  if (box) box.fills.length = 0
}

const mountBand = ($: Engine) =>
  $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS })

test('the short footer lists the commands and the keys; a hint takes the key line', async ($, on) => {
  const w = world(on, band([SPEC]))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await mountBand($)
  expect(await ui.find({ type: 'Text', text: /^\/factory$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /setup · <feature> · discover/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^type \/factory for all commands$/ })).toBeDefined()
  await ui.press({ key: 'tab:settings' })
  await ui.press({ key: 'set:resume' })
  expect(await ui.find({ type: 'Text', text: /factory settings --resume on/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^type \/factory for all commands$/ })).toBeUndefined()
  await ui.press({ key: 'tab:lead-017-x' })
  await ui.unmount()
})

test('typing /factory re lists review, rework, resume', async ($, on) => {
  const w = world(on, band([SPEC]))
  const box = promptBox(on)
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  await type($, box, '/factory re')
  const ui = await mountBand($)
  for (const k of ['cmd:review', 'cmd:rework', 'cmd:resume']) expect(await ui.find({ key: k })).toBeDefined()
  expect(await ui.find({ key: 'cmd:next' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^COMMANDS · 3 OF 14$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /setup · <feature> · discover/ })).toBeUndefined()
  await ui.unmount()
})

test('/factory and /fa list all; /factory xyz says no match; /foo and plain text show the short form', async ($, on) => {
  const w = world(on, band([SPEC]))
  promptBox(on)
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await mountBand($)
  for (const text of ['/factory', '/fa', '/factory ']) {
    await type($, null, text)
    expect(await ui.find({ type: 'Text', text: /^COMMANDS · 14 OF 14$/ })).toBeDefined()
    expect(await ui.find({ key: 'cmd:' })).toBeDefined()
    expect(await ui.find({ key: 'cmd:<feature>' })).toBeDefined()
  }
  await type($, null, '/factory xyz')
  expect(await ui.find({ type: 'Text', text: /no \/factory command starts like that: the text becomes a feature/ })).toBeDefined()
  for (const text of ['/foo', 'hello', '']) {
    await type($, null, text)
    expect(await ui.find({ type: 'Text', text: /COMMANDS ·/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /setup · <feature> · discover/ })).toBeDefined()
  }
  await ui.unmount()
})

test('a full command with its args still lists that command', async ($, on) => {
  const w = world(on, band([SPEC]))
  const box = promptBox(on)
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  await type($, box, '/factory rework 012 fix it')
  const ui = await mountBand($)
  expect(await ui.find({ key: 'cmd:rework' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^COMMANDS · 1 OF 14$/ })).toBeDefined()
  await type($, null, '/factory auto on 4')
  expect(await ui.find({ key: 'cmd:auto on' })).toBeDefined()
  expect(await ui.find({ key: 'cmd:auto off' })).toBeUndefined()
  await ui.unmount()
})

test('a click on a command fills the prompt', async ($, on) => {
  const w = world(on, band([SPEC]))
  const box = promptBox(on)
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  await type($, box, '/factory re')
  const ui = await mountBand($)
  await ui.press({ key: 'cmd:rework' })
  // The fill is the new draft: only rework is listed now.
  expect(await ui.find({ key: 'cmd:<feature>' })).toBeUndefined()
  const fills = [...box.fills]
  for (const k of ['cmd:<feature>', 'cmd:']) {
    await type($, box, '/factory')
    await ui.press({ key: k })
    fills.push(...box.fills)
  }
  expect(fills).toEqual([
    { text: '/factory rework ', mode: 'replace' },
    { text: '/factory ', mode: 'replace' },
    { text: '/factory ', mode: 'replace' },
  ])
  await ui.unmount()
})

test('while a /factory command is typed the commands take the cards\' place and the digits from 1', async ($, on) => {
  const w = world(on, band([SPEC]))
  const box = promptBox(on)
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  await type($, box, '/factory re')
  const ui = await mountBand($)
  expect(await ui.find({ key: 'section:open' })).toBeUndefined()
  expect(await ui.find({ key: 'section:now' })).toBeDefined()
  expect((await ui.find({ key: 'cmd:review' }))?.props.hotkey).toBe('1')
  expect((await ui.find({ key: 'cmd:resume' }))?.props.hotkey).toBe('3')
  await ui.press({ key: 'tab:settings' })
  expect(await ui.find({ key: 'section:settings' })).toBeUndefined()
  await type($, box, 'fix the login')
  expect(await ui.find({ key: 'section:settings' })).toBeDefined()
  await ui.press({ key: 'tab:lead-017-x' })
  expect((await ui.find({ key: 'opt:017-x:spec:1' }))?.props.hotkey).toBe('2')
  await ui.unmount()
})

test('a broken commands field draws no command names and no list', async ($, on) => {
  const w = world(on, band([SPEC], { commands: 'nope' }))
  const box = promptBox(on)
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  await type($, box, '/factory')
  const ui = await mountBand($)
  expect(await ui.find({ type: 'Text', text: /COMMANDS ·/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^\/factory$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /ctrl\+x tab focus/ })).toBeDefined()
  await ui.unmount()
})

test('bidi controls in a command text are stripped', async ($, on) => {
  const evil = [{ name: 'next', args: '', text: 'start\u202e the next line' }, { name: 'x\u202ey', args: '', text: 'z' }]
  const w = world(on, band([SPEC], { commands: evil }))
  const box = promptBox(on)
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  await type($, box, '/factory')
  const ui = await mountBand($)
  const all = JSON.stringify(await ui.find({ key: 'footer' }))
  expect(all).toContain('start the next line')
  expect(all.includes('\u202e') || all.includes('\\u202e')).toBe(false)
  await ui.unmount()
})

test('ordinary typing keeps the short footer', async ($, on) => {
  const w = world(on, band([SPEC]))
  const box = promptBox(on)
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  for (const t of ['h', 'he', 'hel', 'hello /factory']) await type($, box, t)
  const ui = await mountBand($)
  expect(await ui.find({ type: 'Text', text: /COMMANDS ·/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /setup · <feature> · discover/ })).toBeDefined()
  await ui.unmount()
})

// ---- review fixes

test('the completion shows at most 6 rows and says how many more; every row is plain, the first highlighted', async ($, on) => {
  const w = world(on, band([SPEC]))
  const box = promptBox(on)
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  await type($, box, '/factory')
  const ui = await mountBand($)
  const rows = (await ui.findAll({ type: 'Button' })).filter((b) => (b.key ?? '').startsWith('cmd:'))
  expect(rows).toHaveLength(6)
  for (const r of rows) expect(r.props.plain).toBe(true)
  expect(await ui.find({ type: 'Text', text: /↓ 8 more – keep typing or move down/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^COMMANDS · 14 OF 14$/ })).toBeDefined()
  const ground = (b: typeof rows[number] | undefined) =>
    (b?.children.find((c) => typeof c === 'object' && c !== null) as { props?: Record<string, unknown> } | undefined)?.props?.backgroundColor
  expect(ground(rows[0])).toBe('#36425a')
  expect(ground(rows[1])).toBeUndefined()
  await ui.unmount()
})

test('a refused fill leaves the list as it was', async ($, on) => {
  const w = world(on, band([SPEC]))
  const box = promptBox(on)
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  await type($, box, '/factory r')
  box.refuse = '/factory rework '
  const ui = await mountBand($)
  await ui.press({ key: 'cmd:rework' })
  expect(box.fills).toEqual([])
  expect(await ui.find({ key: 'cmd:review' })).toBeDefined()
  await ui.unmount()
})

test('a command typed whole with its words is shown, not offered: a click would wipe them', async ($, on) => {
  const w = world(on, band([SPEC]))
  const box = promptBox(on)
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  await type($, box, '/factory rework 012 the login form')
  const ui = await mountBand($)
  expect(await ui.find({ key: 'cmd:rework' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'cmd:rework' })).toBeUndefined()
  await ui.unmount()
})

test('the Settings tab stays when a new question arrives', async ($, on) => {
  let qs: Question[] = [SPEC]
  const w = world(on, () => band(qs))
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await mountBand($)
  await ui.press({ key: 'tab:settings' })
  qs = [SPEC, DESIGN]
  await w.clock.advance(3_000)
  expect(await ui.find({ key: 'section:settings' })).toBeDefined()
  expect(await ui.find({ key: 'tab:lead-015-e' })).toBeDefined()
  await ui.press({ key: 'tab:lead-017-x' })
  await ui.unmount()
})

// ---- moving through the whole command list

test('the list follows the focus: the arrows and Tab walk all commands; typing starts it again', async ($, on) => {
  const w = world(on, band([SPEC]))
  // The ring itself is the engine's: beneath the band it just moves.
  on('ui.focus', { plugin: '*' }, () => ({}))
  const box = promptBox(on)
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  await type($, box, '/factory')
  const ui = await $.ui.mount({ plugin: 'factory-band', surface: 'terminal', component: 'AbovePrompt', props: PROPS, requestId: 'band' })
  const focus = (element: string) =>
    $.ui.focus({ component: 'AbovePrompt', requestId: 'band', plugin: 'factory-band', element, origin: { kind: 'person' } })
  expect(await ui.find({ type: 'Text', text: /↑/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /↓ 8 more/ })).toBeDefined()
  // The last row shown takes the focus: the next command comes into view below it.
  await focus('cmd:capability')
  expect(await ui.find({ key: 'cmd:next' })).toBeDefined()
  expect(await ui.find({ key: 'cmd:' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /↑ 1 more/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /↓ 7 more/ })).toBeDefined()
  for (const name of ['next', 'auto on', 'auto off', 'status', 'triage', 'approve', 'rework', 'resume']) await focus(`cmd:${name}`)
  expect(await ui.find({ key: 'cmd:resume' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /↓/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /↑ 8 more/ })).toBeDefined()
  // Back up: the first row shown takes the focus, the one above it comes into view.
  await focus('cmd:auto off')
  expect(await ui.find({ key: 'cmd:auto on' })).toBeDefined()
  expect(await ui.find({ key: 'cmd:resume' })).toBeUndefined()
  await type($, box, '/factory a')
  await type($, box, '/factory')
  expect(await ui.find({ key: 'cmd:' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /↑/ })).toBeUndefined()
  await ui.unmount()
})

// ---- VMs tab spec, AC 8

const VMS = {
  machine: { cores: { n: 16, least: 2, most: 24, isDefault: true, used: 12 }, memoryGb: { n: 40, least: 4, most: 62, isDefault: false, used: 20 },
    minFreeDiskGb: { n: 20, least: 10, most: null, isDefault: true }, freeDiskGb: 408, running: 3, waiting: 1, keepsRoom: true, layersGb: 59 },
  project: { on: true, network: 'public', buildSize: 'large', layersGb: 37, steps: [
    { component: 'app', kind: 'test', size: 'medium', time: '3 min', fits: 'medium', why: 'uses 2 cores' },
    { component: 'killed', kind: 'test', size: 'medium', time: '31 min', fits: 'large', why: 'uses all its cores' },
    { component: 'ui', kind: 'e2e', size: 'large', time: null, fits: null, why: null },
  ] },
}
const openVms = async ($: Engine, w: World) => {
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const ui = await mountBand($)
  await ui.press({ key: 'tab:vms' })
  await w.clock.settle()
  return ui
}
const clicks = (w: World) => w.runs.filter((r) => r[1] !== 'band').map((r) => r.slice(1).join(' '))

test('VMs AC8 only the open tab asks for its data; each click runs its command', async ($, on) => {
  const w = world(on, band([SPEC], { vms: VMS }))
  const ui = await openVms($, w)
  expect(w.runs).toEqual([['factory', 'band', '--json'], ['factory', 'band', '--json', '--vms']])
  for (const key of ['set:vm:cores-', 'set:vm:cores+', 'set:vm:memoryGb-', 'set:vm:memoryGb+', 'set:vm:memoryGb=', 'set:vm:minFreeDiskGb-', 'set:vm:minFreeDiskGb+', 'set:vm:on',
    'set:vm:network', 'set:vm:build', 'set:vm:clean', 'set:s:app.test', 'set:s:ui.e2e']) await ui.press({ key })
  expect(clicks(w)).toEqual(['settings --vm-cores 15', 'settings --vm-cores 17', 'settings --vm-memory 38', 'settings --vm-memory 42', 'settings --vm-memory default',
    'settings --vm-free-disk 10', 'settings --vm-free-disk 30', 'vm off', 'config --vm network=off', 'config --vm build=small', 'vm clean', 'config --size app.test=large', 'config --size ui.e2e=small'])
  expect(await ui.find({ key: 'set:vm:cores=' })).toBeUndefined()
  for (const text of [/12 in use/, /20 GB in use/, /3 running, 1 waiting/, /stay free for factory test/, /59 GB/, /37 GB/, /408 GB are free/]) expect(await ui.find({ type: 'Text', text })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^31 min, large fits$/ }))?.props.color).toBe('warning')
  await ui.press({ key: 'tab:lead-017-x' })
  await w.clock.advance(3_000)
  expect(w.runs.at(-1)).toEqual(['factory', 'band', '--json'])
  await ui.unmount()
})

test('VMs AC8 no value goes past its ends', async ($, on) => {
  const m = VMS.machine
  const w = world(on, band([SPEC], { vms: { ...VMS, machine: { ...m, cores: { ...m.cores, n: 24 }, memoryGb: { ...m.memoryGb, n: 5 }, minFreeDiskGb: { ...m.minFreeDiskGb, n: 10 } } } }))
  const ui = await openVms($, w)
  for (const key of ['set:vm:cores+', 'set:vm:minFreeDiskGb-']) expect(await ui.find({ key })).toBeUndefined()
  await ui.press({ key: 'set:vm:memoryGb-' })
  expect(clicks(w)).toEqual(['settings --vm-memory 4'])
  await ui.press({ key: 'tab:lead-017-x' })
  await ui.unmount()
})

test('VMs AC8 off, no vm, all networks, a broken settings file and an older factory each say what to do', async ($, on) => {
  let vms: unknown = { ...VMS, project: { ...VMS.project, on: false, network: 'all' } }
  const w: World = world(on, () => band([SPEC], { vms }))
  const ui = await openVms($, w)
  const says = async (text: RegExp) => expect(await ui.find({ type: 'Text', text })).toBeDefined()
  await says(/on this machine/)
  await says(/your own network/)
  await ui.press({ key: 'set:vm:on' })
  await ui.press({ key: 'set:vm:network' })
  expect(clicks(w)).toEqual(['vm on', 'config --vm network=public'])
  vms = { machine: { error: '~/.config/factory/settings.json: vm has no "core"' }, project: null }
  await w.clock.advance(3_000)
  await says(/vm has no "core"/)
  await says(/factory vm init/)
  expect((await ui.findAll({ type: 'Button' })).filter((b) => /^set:/.test(String(b.key ?? b.props.key ?? '')))).toEqual([])
  w.isOld = true
  vms = undefined
  await w.clock.advance(3_000)
  await says(/update herdr-factory/)
  await ui.press({ key: 'tab:lead-017-x' })
  await ui.unmount()
})

test('VMs AC8 a second quick click on + goes on from the first', async ($, on) => {
  const w = world(on, band([SPEC], { vms: VMS }))
  const ui = await openVms($, w)
  await Promise.all([ui.press({ key: 'set:vm:cores+' }), ui.press({ key: 'set:vm:cores+' })])
  expect(clicks(w)).toEqual(['settings --vm-cores 17', 'settings --vm-cores 18'])
  await w.clock.advance(3_000)
  expect(await ui.find({ type: 'Text', text: /^16$/ })).toBeDefined()
  await ui.press({ key: 'tab:lead-017-x' })
  await ui.unmount()
})
