import type { EngineInterface } from 'claude-code'

import { errorText } from './shared'

// What changed in the session's working copy, for the web page alone: the
// terminal has its own diff view. Read again at most this often.
const EVERY_MS = 5000
// A file's patch past this is left out; the page says so.
const PATCH_MAX = 200_000

type DiffView = {
  base: string
  files: { path: string; renamedFrom: string | null; added: number; removed: number; isBinary: boolean; isUntracked: boolean; patch?: string; isCut?: boolean }[]
  error: string
  at: number
}

let folder = ''
let last: DiffView = { base: '', files: [], error: '', at: 0 }
let reading: Promise<void> | undefined

async function readDiff($: EngineInterface) {
  try {
    const copy = await $.vcs.detect({ path: folder || '.' })
    if (!copy) {
      last = { base: '', files: [], error: 'This folder is not under version control.', at: Date.now() }
      return
    }
    const got = await $.vcs.diff({ path: copy.root, vcs: copy.vcs, base: 'head' })
    if (got.unknown !== undefined) {
      last = { base: '', files: [], error: got.unknown ?? 'The changes could not be read.', at: Date.now() }
      return
    }
    last = {
      base: got.base,
      files: got.files.map(f =>
        f.patch && f.patch.length > PATCH_MAX ? { ...f, patch: undefined, isCut: true } : { ...f },
      ),
      error: '',
      at: Date.now(),
    }
  } catch (err) {
    last = { ...last, error: errorText(err), at: Date.now() }
  }
}

export async function diffSnapshot($: EngineInterface) {
  if (Date.now() - last.at > EVERY_MS && !reading) {
    reading = readDiff($).finally(() => {
      reading = undefined
    })
  }
  return last
}

export function startDiff(cwd: string) {
  folder = cwd
}
