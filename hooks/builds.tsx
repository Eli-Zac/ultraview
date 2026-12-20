import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { Averages, Build, Builds, Slot } from '../types'
import { clock } from './shared'
import type { On } from './shared'

export const BUILDS_PANE = 'ultraview-builds'
const TITLE = 'Builds'
// The latest Android build and the latest desktop build, each in its half.
const builds = atom({ plugin: 'ultraview', key: 'builds' } as const, { phone: null, pc: null } as Builds, {
  shape: 'builds-1',
})
// Bumped while a build runs, so the elapsed time redraws.
const now = atom({ plugin: 'ultraview', key: 'buildNow' } as const, 0)
// Each half's average build time, from the store's history; 0 for none yet.
const averages = atom({ plugin: 'ultraview', key: 'averages' } as const, { phone: 0, pc: 0 } as Averages)
// How many of each half's latest successful builds the average is over.
const HISTORY = 10

const historyKey = (slot: Slot) => `times-${slot}`

async function loadAverages($: EngineInterface) {
  const mean = async (slot: Slot) => {
    const list = ((await $.store.get(historyKey(slot))) ?? []) as number[]
    return list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0
  }
  const next: Averages = { phone: await mean('phone'), pc: await mean('pc') }
  await update($, averages, () => next)
}

/** Keeps a successful build's time in the history, and the average with it. */
async function remember($: EngineInterface, slot: Slot, ms: number) {
  const list = ((await $.store.get(historyKey(slot))) ?? []) as number[]
  await $.store.set(historyKey(slot), [...list, Math.round(ms)].slice(-HISTORY))
  await loadAverages($)
}

// A cargo command that compiles, or an Android build script run by PowerShell.
const CARGO = /(^|[\s;&|(])cargo\s+(build|b|test|t|check|c|run|r|clippy|ndk|rustc|doc)\b/
const SCRIPT = /(powershell(\.exe)?|pwsh)\b[^;|&]*\b(build-rust|phone\d+)\.ps1/
// What makes a build Android's rather than the desktop's.
const PHONE = /build-rust\.ps1|phone\d+\.ps1|cargo\s+ndk|linux-android/
const PROGRESS = /Building \[[^\]]*\]\s+(\d+)\/(\d+)(?::\s*(.*))?/
const FAILED = /^error(\[E\d+\])?:|could not compile|Rust build failed/
const FINISHED = /^\s*Finished /
// A build script (phoneNN.ps1) has Gradle write phoneNN.log beside it.
const SCRIPT_PATH = /([A-Za-z]:[\\/][^"'\s]*?phone\d+)\.ps1/
// How many tasks Gradle runs to build and install the app, near enough.
const GRADLE_TASKS = 47
const BLUE = '#4fb3ff'
// Longer than any pane is wide: cut to the box it is in.
const RUN = 600

/** Where Gradle's log says the app is. */
function appStage(
  text: string,
): { stage: 'app' | 'install' | 'installed'; tasks: number; failed: boolean; done: boolean; lines: string[] } | null {
  if (!/> Task /.test(text)) return null
  const lines = text.split(/\r?\n/).filter(l => l.trim() !== '')
  const tasks = lines.filter(l => l.startsWith('> Task ')).length
  const installed = /Installed on \d+ device/.test(text)
  const installing = /Task :app:install|Installing APK/.test(text)
  const failed = /BUILD FAILED|What went wrong/.test(text)
  const done = /BUILD (SUCCESSFUL|FAILED)/.test(text)
  return { stage: installed ? 'installed' : installing ? 'install' : 'app', tasks, failed, done, lines }
}

const slash = (path: string) => path.replace(/\\/g, '/')

/** Reads the log's end and what it says about the build. */
function parse(text: string): Pick<Build, 'done' | 'total' | 'building' | 'compiled' | 'tail'> & {
  isFinished: boolean
  hasFailed: boolean
} {
  let done = 0
  let total = 0
  let building = ''
  let compiled = 0
  let isFinished = false
  let hasFailed = false
  const tail: string[] = []
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, '')
    const bar = PROGRESS.exec(line)
    if (bar) {
      done = Number(bar[1])
      total = Number(bar[2])
      building = (bar[3] ?? '').trim()
      continue
    }
    if (line.trim() === '') continue
    if (/^\s*Compiling /.test(line)) compiled++
    if (FAILED.test(line.trim())) hasFailed = true
    if (FINISHED.test(line)) isFinished = true
    tail.push(line)
  }
  return { done, total, building, compiled, tail: tail.slice(-200), isFinished, hasFailed }
}

// The poller of the build being watched in each half; one each.
const stops: Partial<Record<Slot, () => void>> = {}

/**
 * Follows a build's logs into the pane until it ends. Started with the
 * build, and again after a reload (which stops every timer) for a build
 * still running. Returns the poll, for a last look when the command ends.
 */
function watch($: EngineInterface, slot: Slot, id: string, log: string, started: number, from = 0) {
  stops[slot]?.()
  let size = -1
  let appSize = -1
  let changedAt = started
  const poll = async (isEnd: boolean) => {
    const at = await $.clock.now()
    const current = (await read($, builds))[slot]
    if (!current || current.id !== id || current.status !== 'running') return
    // The clock runs even before the log exists.
    await update($, now, () => at)
    let text = ''
    try {
      const stat = await $.fs.stat(log)
      if (stat.size !== size) {
        size = stat.size
        // When it was written, not seen: a reload must not restart the wait.
        changedAt = Math.max(changedAt, stat.mtimeMs)
      }
      // A log another build wrote first: only this build's part of it.
      const offset = Math.max(from, stat.size - 256 * 1024)
      text = await $.fs.read(log, { offset, length: stat.size - offset })
    } catch {
      return
    }
    const seen = parse(text)
    // A build script's app part: Gradle's log, once it is this run's.
    let app: ReturnType<typeof appStage> = null
    if (current.appLog) {
      try {
        const stat = await $.fs.stat(current.appLog)
        if (stat.mtimeMs >= started - 1000) {
          if (stat.size !== appSize) {
            appSize = stat.size
            changedAt = Math.max(changedAt, stat.mtimeMs)
          }
          app = appStage(await $.fs.read(current.appLog))
        }
      } catch {
        // Not written yet: still on the Rust part.
      }
    }
    const idle = at - changedAt
    const failed = seen.hasFailed || !!app?.failed
    // A background build ends when its log says so and goes quiet. A build
    // script ends when Gradle says so; until then it is installing.
    const quiet = current.appLog ? 10 * 60 * 1000 : slot === 'phone' ? 60 * 1000 : 4000
    const isDone = isEnd || !!app?.done || (seen.hasFailed && idle > 4000) || (seen.isFinished && idle > quiet)
    // Silent this long without a last word: killed, not finished.
    const isStopped = !isDone && idle > 20 * 60 * 1000
    const isOver = isDone || isStopped
    const ended = failed ? ('failed' as const) : isStopped ? ('stopped' as const) : ('ok' as const)
    await update($, builds, all => {
      const b = all[slot]
      if (!b || b.id !== id) return all
      return {
        ...all,
        [slot]: {
          ...b,
          done: seen.done,
          total: seen.total,
          building: seen.building,
          compiled: seen.compiled,
          tail: app ? [...seen.tail.slice(-20), ...app.lines].slice(-200) : seen.tail,
          stage: app?.stage ?? 'rust',
          tasks: app?.tasks ?? 0,
          ...(isOver ? { status: ended, endedAt: isStopped ? changedAt : at, building: '' } : {}),
        },
      }
    })
    await update($, now, () => at)
    if (isOver) {
      stopThis()
      // A build that got through counts toward the average; one cut short
      // would only drag it down.
      if (ended === 'ok') await remember($, slot, at - current.startedAt)
    }
  }
  const timer = $.clock.every(700, () => void poll(false))
  const stopThis = () => {
    timer.cancel()
    if (stops[slot] === stopThis) delete stops[slot]
  }
  stops[slot] = stopThis
  return poll
}

/** What a half shows: its heading, how far along it is and in what colour. */
function describe(b: Build, at: number) {
  const ended = b.status !== 'running'
  const took = (ended ? b.endedAt : Math.max(at, b.startedAt)) - b.startedAt
  const full = ended && b.status === 'ok'
  // Past Rust, an Android build makes the app and installs it: in blue, by Gradle's tasks.
  const stage = b.stage ?? 'rust'
  const onApp = stage !== 'rust'
  const shown = onApp ? { done: Math.min(b.tasks, GRADLE_TASKS), total: GRADLE_TASKS } : { done: b.done, total: b.total }
  const pct = full ? 100 : shown.total > 0 ? Math.floor((shown.done / shown.total) * 100) : 0
  const color =
    b.status === 'failed' ? 'error' : b.status === 'stopped' ? 'warning' : b.status === 'ok' ? 'success' : onApp ? BLUE : 'claude'
  const head =
    b.status === 'failed'
      ? 'Failed'
      : b.status === 'stopped'
        ? 'Stopped'
      : b.status === 'ok'
        ? stage === 'installed'
          ? 'Installed'
          : 'Finished'
        : stage === 'install'
          ? 'Installing on the phone'
          : stage === 'installed'
            ? 'Installed'
            : stage === 'app'
              ? 'Building the app'
              : 'Building Rust'
  const detail = onApp
    ? stage === 'app'
      ? `Gradle task ${shown.done} of about ${GRADLE_TASKS}`
      : stage === 'install'
        ? 'Sending the app to the phone'
        : 'On the phone'
    : `${b.total > 0 ? `${b.done}/${b.total} units` : ended ? 'done' : 'waiting for cargo'}${
        b.compiled > 0 ? ` · ${b.compiled} compiled` : ''
      }${b.building ? ` · ${b.building}` : ''}`
  return { took, full, pct, color, head, detail, hasBar: shown.total > 0 || full }
}

// Where the logs go: the plugin's data folder, kept across updates.
let logDir = ''

export function openBuilds($: EngineInterface) {
  return $.ui.open({ id: BUILDS_PANE, title: TITLE })
}

export async function buildsSnapshot($: EngineInterface) {
  const all = await read($, builds)
  const avg = await read($, averages)
  const at = await $.clock.now()
  const half = (slot: Slot) => {
    const b = all[slot]
    if (!b) return null
    const d = describe(b, at)
    return {
      label: b.label,
      status: b.status,
      stage: b.stage,
      head: d.head,
      detail: d.detail,
      pct: d.hasBar ? d.pct : null,
      elapsed: clock(d.took),
      average: avg[slot] > 0 ? clock(avg[slot]) : null,
      tail: b.tail.slice(-60),
    }
  }
  return { android: half('phone'), desktop: half('pc') }
}

export async function startBuilds($: EngineInterface) {
  try {
    logDir = slash(`${(await $.process.hookEnv()).CLAUDE_PLUGIN_DATA}/logs`)
  } catch {
    logDir = slash(`${$.plugin.root}/logs`)
  }
  // The mod has no call that makes a folder; Node, which serves the web page, can.
  try {
    await $.process.run(['node', '-e', 'require("fs").mkdirSync(process.argv[1], { recursive: true })', logDir])
  } catch {}
  await loadAverages($)
  // A reload stopped the watching of any build still running: on again.
  const all = await read($, builds)
  for (const slot of ['phone', 'pc'] as const) {
    const b = all[slot]
    if (b && b.status === 'running') watch($, slot, b.id, b.log, b.startedAt)
  }
}

export function installBuilds(on: On) {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (!CARGO.test(e.command) && !SCRIPT.test(e.command)) return next(e)
    const slot: Slot = PHONE.test(e.command) ? 'phone' : 'pc'
    const started = await $.clock.now()
    // A command that already carries the wrapper (auto mode sends a changed
    // command again as changed) runs untouched and is watched in its log.
    const named = /CC_CARGO_LOG="([^"]+)"/.exec(e.command)?.[1]
    const resent = named && e.command.includes('tee.sh') ? named : undefined
    const log = named ?? `${logDir || slash(`${$.plugin.root}/logs`)}/${e.tool_use_id}.log`
    const tee = slash(`${$.plugin.root}/bin/tee.sh`)
    let from = 0
    if (!named) {
      try {
        await $.fs.write(log, '')
      } catch {
        return next(e)
      }
    } else {
      // The log may still hold an earlier build's lines, its "Finished"
      // too: read on from where this one starts.
      try {
        from = (await $.fs.stat(log)).size
      } catch {}
    }
    // Cargo draws its bar only to a terminal unless told; the functions send
    // its stderr through tee.sh, which keeps the command's output as it was.
    const wrap = (name: string) =>
      `${name}() { command ${name} "$@" 2> >(bash "${tee}"); local s=$?; wait $! 2>/dev/null; return $s; }`
    const setup = [
      `export CARGO_TERM_PROGRESS_WHEN=always CARGO_TERM_PROGRESS_WIDTH=200 CC_CARGO_LOG="${log}"`,
      wrap('cargo'),
      ...(SCRIPT.test(e.command) ? [wrap('powershell'), wrap('powershell.exe')] : []),
    ].join('; ')
    const label = e.command
      // Every wrapping function in front, not only the first.
      .replace(/^export CARGO_TERM_PROGRESS_WHEN.*return \$s; \}; /, '')
      .replace(/^cd [^&;]+(&&|;)\s*/, '')
      .replace(/\s+/g, ' ')
      .slice(0, 120)
    await update($, builds, all => ({
      ...all,
      [slot]: {
        id: e.tool_use_id,
        label,
        log,
        startedAt: started,
        endedAt: 0,
        status: 'running' as const,
        done: 0,
        total: 0,
        building: '',
        compiled: 0,
        tail: [],
        stage: 'rust' as const,
        tasks: 0,
        appLog: (() => {
          const script = SCRIPT_PATH.exec(e.command)?.[1]
          return script ? slash(`${script}.log`) : ''
        })(),
      },
    }))
    void openBuilds($)

    const poll = watch($, slot, e.tool_use_id, log, started, from)
    const ran = await next(resent ? e : { ...e, command: `${setup}; ${e.command}` })
    // A command still running in the background has not ended: the poller
    // follows its log until it says it finished. Only a command that really
    // returned ends the build here.
    const result = 'result' in ran ? (ran.result as { backgroundTaskId?: string } | undefined) : undefined
    const taskId = result?.backgroundTaskId
    if (taskId) {
      await update($, builds, all => (all[slot]?.id === e.tool_use_id ? { ...all, [slot]: { ...all[slot], taskId } } : all))
    } else if (!e.run_in_background) await poll(true)
    return ran
  })

  // A build killed with its task writes nothing more: end it here.
  on('tool.call', { tool: 'TaskStop' }, async ($, e, next) => {
    const ran = await next(e)
    const id = e.task_id ?? e.shell_id
    if (!id || !('result' in ran)) return ran
    const at = await $.clock.now()
    for (const slot of ['phone', 'pc'] as const) {
      const b = (await read($, builds))[slot]
      if (b?.status !== 'running' || b.taskId !== id) continue
      stops[slot]?.()
      await update($, builds, all => ({ ...all, [slot]: { ...b, status: 'stopped' as const, endedAt: at, building: '' } }))
    }
    return ran
  })

  on('ui.render', { component: 'Pane', requestId: BUILDS_PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const all = await read($, builds)
    const at = await read($, now)
    const avg = await read($, averages)
    const rows = e.viewport?.rows ?? 30
    // Each half: a title, the status line, the command, the bar, the units,
    // then as much of the log as fits.
    const half = Math.max(8, Math.floor((rows - 1) / 2))
    const room = Math.max(2, half - 6)

    const section = (name: string, slot: Slot, b: Build | null) => {
      if (!b) {
        return (
          <Box flexDirection="column" height={half}>
            <Text bold>{name}</Text>
            <Text dimColor>No {name.toLowerCase()} build yet.</Text>
          </Box>
        )
      }
      const d = describe(b, at)
      return (
        <Box flexDirection="column" height={half}>
          <Box flexDirection="row">
            <Text bold>{name} </Text>
            <Text bold color={d.color}>
              · {d.head} · {clock(d.took)}
            </Text>
            {avg[slot] > 0 ? <Text dimColor> (avg {clock(avg[slot])})</Text> : null}
          </Box>
          {/* As wide as the pane: the filled part a share of it, each part a
              long run wrapped at its box's edge, the rows past the first hidden. */}
          <Box flexDirection="row" width="100%" height={1}>
            <Box flexGrow={1} flexDirection="row" height={1} overflow="hidden">
              <Box width={`${d.full ? 100 : d.pct}%`} flexShrink={0} height={1} overflow="hidden">
                <Text wrap="wrap" color={d.color}>
                  {'█'.repeat(RUN)}
                </Text>
              </Box>
              <Box flexGrow={1} height={1} overflow="hidden">
                <Text wrap="wrap" color={d.color}>
                  {'░'.repeat(RUN)}
                </Text>
              </Box>
            </Box>
            <Text color={d.color}> {d.hasBar ? `${String(d.pct).padStart(3)}%` : '    '}</Text>
          </Box>
          <Text dimColor wrap="truncate-end">
            {d.detail}
          </Text>
          <Text dimColor wrap="truncate-end">
            {b.label}
          </Text>
          {b.tail.slice(-room).map(line => (
            <Text
              wrap="truncate-end"
              color={FAILED.test(line.trim()) ? 'error' : /^warning/.test(line.trim()) ? 'warning' : undefined}
              dimColor={/^\s*(Compiling|Checking|Fresh|Running|Downloaded)/.test(line)}
            >
              {line}
            </Text>
          ))}
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        {section('Android', 'phone', all.phone)}
        <Box width="100%" height={1} overflow="hidden">
          <Text wrap="wrap" dimColor>
            {'─'.repeat(RUN)}
          </Text>
        </Box>
        {section('Desktop', 'pc', all.pc)}
      </Box>
    )
  })
}
