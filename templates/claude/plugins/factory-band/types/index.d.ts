// The band's state: the last `factory band --json`, the human's picks and drafts, a send that waits
// for its undo time, the hint line and notes for the manager's next prompt.

/** One option of a question, as `factory band --json` lists it. */
export type BandOption = { label: string; note: 'none' | 'optional' | 'required' }

/** A link of a question: a file, a URL, a herdr terminal or `factory app <job>`. */
export type BandLink = { label: string; kind: 'file' | 'url' | 'terminal' | 'run'; target: string }

/** One open question to the human. */
export type BandQuestion = {
  id: string
  job: string | null
  tab: string
  kind: string
  title: string
  body: string
  since: string
  options: BandOption[]
  note: { placeholder: string }
  links: BandLink[]
  steps?: string[]
  code?: string
  chatOnly?: boolean
}

/** The recurring settings the band shows and changes. */
export type BandSettings = {
  auto: { on: boolean; left: number | null; mode: 'supervised' | 'standard' | 'autonomous' }
  /** The night run that is on: its merged lines of all. */
  night: { merged: number; total: number } | null
  maxParallel: number
  preset: string
  /** "project": this repo has its own preset; "machine": the active one. */
  presetSource: string
  presets: string[]
  resume: boolean
  /** The check steps, only while the Settings tab is open; null until they are read. */
  steps: BandStep[] | null
  reruns: BandRerun[]
}

/** A test or e2e step: where it waits, its usual time and the queue that fits (null: too few runs yet). */
export type BandStep = { component: string; kind: 'test' | 'e2e'; queue: BandQueue; time: string | null; fits: BandQueue | null }
export type BandQueue = 'short' | 'mid' | 'long'

export type BandSize = 'small' | 'medium' | 'large'
/** A value of this machine: from `least` to `most` (null: no end); `isDefault`: nobody has set it. */
export type BandValue = { n: number; least: number; most: number | null; isDefault: boolean }
/** What all VMs of this machine may use, and use now. */
export type BandMachine = {
  cores: BandValue & { used: number }
  memoryGb: BandValue & { used: number }
  minFreeDiskGb: BandValue
  freeDiskGb: number | null
  running: number
  waiting: number
  /** Is a place kept for single tests (factory test)? Not when the share is small. */
  keepsRoom: boolean
  layersGb: number
}
/** How this project uses VMs. */
export type BandVmProject = { on: boolean; network: string; buildSize: BandSize; layersGb: number; steps: BandSized[] }
/** A test or e2e step with the size of its VM, its usual time and the size that fits (null: too few runs yet). */
export type BandSized = { component: string; kind: 'test' | 'e2e'; size: BandSize; time: string | null; fits: BandSize | null }
/** The VMs tab. `isOld`: this factory does not know it. */
export type BandVms = { isOld: boolean; machine: BandMachine | { error: string } | null; project: BandVmProject | null }

/** The command that repeats only an e2e step's red tests. `own`: the project wrote it itself, the band does not switch it. */
export type BandRerun = { component: string; command: string; on: boolean; own: boolean }

/** A manager command the footer lists: `/factory <name> <args>` and what it does. */
export type BandCommand = { name: string; args: string; text: string }

/** What `factory band --json` answered last, checked. */
export type BandData = {
  manager: boolean
  error?: string
  summary: string
  now: string
  idle: { minutes: number | null; reasons: string[] } | null
  /** What somebody has to know of the staging branch and a release; null: nothing, or no staging. */
  staging: { text: string; tone: 'error' | 'warning' | 'info' } | null
  settings: BandSettings | null
  /** Only while the VMs tab is open; null until it is read. */
  vms: BandVms | null
  questions: BandQuestion[]
  undelivered: string[]
  commands: BandCommand[]
}

/** A send that waits for its undo time: `words` and `note` become `factory answer`'s argv. */
export type BandPending = { id: string; words: string[]; note: string | null; at: number }

/** The hint line: the last command's text or error, and when it was set. */
export type BandHint = { text: string; at: number; isError: boolean }

declare module 'claude-code' {
  interface PluginState {
    'factory-band': {
      data: BandData | null
      error: string | null
      tab: string | null
      pending: BandPending | null
      drafts: Record<string, string>
      picks: Record<string, string>
      hint: BandHint | null
      notes: string[]
      draft: string | null
      offset: number
      allSteps: boolean
    }
  }
}
