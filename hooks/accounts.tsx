import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { Account, AccountsView, Limits, UsageWindow } from '../types'
import { isGatingModel, lineFor, pickTarget, status } from './lines'
import type { Status } from './lines'
import { errorText } from './shared'
import type { ActionResult, On } from './shared'

// The Claude accounts that the cswap command line tool switches between.
export const ACCOUNTS_PANE = 'ultraview-accounts'
const REFRESH_MS = 60_000

const view = atom(
  { plugin: 'ultraview', key: 'accounts' } as const,
  { accounts: [], limits: null, error: '', note: '', busy: '', updatedAt: 0 } as AccountsView,
  { shape: 'accounts-1' },
)
const isOpen = atom({ plugin: 'ultraview', key: 'accountsOpen' } as const, false)

// Whether the web page is being looked at: it wants fresh figures too.
let isWatchedOnWeb = false
export const watchAccountsOnWeb = (on: boolean) => {
  isWatchedOnWeb = on
}

// Runs cswap with --json and returns the parsed document, throwing on failure.
async function cswapJson($: EngineInterface, args: string[]) {
  const ran = await $.process.run(['cswap', ...args, '--json'], { timeoutMs: 90_000 })
  let data: any
  try {
    data = JSON.parse(ran.stdout)
  } catch {
    throw new Error(ran.stderr.trim() || `cswap exited ${ran.exitCode}`)
  }
  if (data.error) throw new Error(data.error.message)
  return data
}

// Runs a cswap command that has no JSON output.
async function cswapText($: EngineInterface, args: string[]) {
  const ran = await $.process.run(['cswap', ...args], { timeoutMs: 90_000 })
  const out = (ran.stdout.trim() || ran.stderr.trim()).replace(/\x1b\[[0-9;]*m/g, '')
  if (ran.exitCode !== 0) throw new Error(out || `cswap exited ${ran.exitCode}`)
  return out
}

async function readLimits($: EngineInterface): Promise<Limits> {
  const data = await cswapJson($, ['config', 'list'])
  const value = (key: string) => data.settings.find((s: { key: string }) => s.key === key)?.value
  const model = value('autoswitch.model')
  return {
    threshold: value('autoswitch.threshold') ?? 90,
    weeklyThreshold: value('autoswitch.weeklyThreshold') ?? null,
    models: String(model ?? '')
      .split(',')
      .map(m => m.trim())
      .filter(Boolean),
  }
}

export async function refreshAccounts($: EngineInterface) {
  try {
    const limits = await readLimits($)
    const data = await cswapJson($, ['list'])
    const now = await $.clock.now()
    await update($, view, v => ({ ...v, accounts: data.accounts as Account[], limits, error: '', updatedAt: now }))
  } catch (err) {
    const message = errorText(err)
    await update($, view, v => ({
      ...v,
      error: /ENOENT|not found|cannot start/i.test(message) ? 'cswap is not installed or not on the PATH.' : message,
    }))
  }
}

// One action at a time: show it as busy, run it, report it, reload the list.
async function act($: EngineInterface, label: string, work: () => Promise<string>): Promise<ActionResult> {
  if ((await read($, view)).busy) return { ok: false, note: 'Another account action is still running.' }
  await update($, view, v => ({ ...v, busy: label, note: '' }))
  let note = ''
  let ok = true
  try {
    note = await work()
  } catch (err) {
    ok = false
    note = `Failed: ${errorText(err)}`
  }
  await refreshAccounts($)
  await update($, view, v => ({ ...v, busy: '', note }))
  return { ok, note: note || 'Done.' }
}

async function switchTo($: EngineInterface, args: string[]) {
  const data = await cswapJson($, ['switch', ...args])
  return [data.message, ...(data.warnings ?? [])].filter(Boolean).join('\n')
}

// A manual switch that stays under the switch lines, on freshly read usage.
// (`cswap switch --strategy` only skips accounts that are fully used up.)
async function switchWithinLines($: EngineInterface, mode: 'best' | 'next') {
  const limits = await readLimits($)
  const data = await cswapJson($, ['list'])
  const target = pickTarget(data.accounts as Account[], limits, mode)
  if (!target) return 'Stayed put: no other account is known to be below its threshold.'
  return switchTo($, [String(target.number)])
}

// `cswap auto --once` reports its outcome in the exit code.
async function autoOnce($: EngineInterface) {
  const ran = await $.process.run(['cswap', 'auto', '--once'], { timeoutMs: 90_000 })
  const outcome: Record<number, string> = {
    0: 'Auto: switched account.',
    2: 'Auto: no switch needed.',
    3: 'Auto: wanted to switch, but no account has room.',
  }
  return outcome[ran.exitCode] ?? `Auto failed: ${ran.stderr.trim()}`
}

/** The actions both the pane and the web page offer, by name. */
function runAction($: EngineInterface, action: string, number?: number): Promise<ActionResult> {
  const n = String(number ?? '')
  switch (action) {
    case 'switch':
      return act($, `Switching to ${n}`, () => switchTo($, [n]))
    case 'enable':
    case 'disable':
      return act($, `Updating ${n}`, () => cswapText($, [action, n]))
    case 'best':
      return act($, 'Switching to best', () => switchWithinLines($, 'best'))
    case 'next':
      return act($, 'Rotating', () => switchWithinLines($, 'next'))
    case 'auto':
      return act($, 'Checking limits', () => autoOnce($))
    case 'refresh':
      return act($, 'Refreshing', async () => '')
    default:
      return Promise.resolve({ ok: false, note: `Unknown account action: ${action}` })
  }
}

export async function openAccounts($: EngineInterface) {
  await update($, view, v => ({ ...v, busy: '' }))
  await update($, isOpen, () => true)
  await $.ui.open({ id: ACCOUNTS_PANE, title: 'Accounts', focus: true, columns: 64 })
  void refreshAccounts($)
}

// Red at the switch line, yellow within 10 points of it.
function colorFor(pct: number, line: number) {
  if (pct >= line) return 'error' as const
  if (pct >= line - 10) return 'warning' as const
  return 'success' as const
}

// A usage bar split around the switch line's marker, when there is one.
function bar(pct: number, width: number, line: number | null) {
  const clamp = (n: number) => Math.max(0, Math.min(width, Math.round(n)))
  const filled = clamp((pct / 100) * width)
  const cells = '━'.repeat(filled) + '─'.repeat(width - filled)
  const at = line === null ? width : Math.min(width - 1, clamp((line / 100) * width))
  const part = (from: number, to: number) => ({
    full: cells.slice(from, to).replace(/─/g, ''),
    empty: cells.slice(from, to).replace(/━/g, ''),
  })
  return { before: part(0, at), marker: line === null ? '' : '┃', after: part(at + 1, width) }
}

// How each state looks, in the order the cards are listed.
const LOOKS = {
  active: { icon: '●', word: 'IN USE', color: 'success', rank: 0 },
  ready: { icon: '✓', word: 'READY', color: 'suggestion', rank: 1 },
  unavailable: { icon: '✗', word: 'UNAVAILABLE', color: 'error', rank: 2 },
} as const

const DEFAULT_LIMITS: Limits = { threshold: 90, weeklyThreshold: null, models: [] }

export async function accountsSnapshot($: EngineInterface) {
  const v = await read($, view)
  const limits = v.limits ?? DEFAULT_LIMITS
  return {
    ...v,
    limits,
    // The lines and states worked out here, so the page shows what the pane does.
    cards: v.accounts.map(a => {
      const usage = a.usage ?? a.lastGoodUsage ?? null
      const windows: (UsageWindow & { label: string; line: number | null })[] = []
      if (usage?.fiveHour) windows.push({ ...usage.fiveHour, label: '5h', line: lineFor(a, false, limits) })
      if (usage?.sevenDay) windows.push({ ...usage.sevenDay, label: '7d', line: lineFor(a, true, limits) })
      for (const w of usage?.scoped ?? []) {
        windows.push({
          ...w,
          label: w.name ?? 'model',
          line: isGatingModel(w.name ?? '', limits) ? lineFor(a, true, limits) : null,
        })
      }
      return { ...a, state: status(a, limits), windows, isStale: !a.usage }
    }),
  }
}

export function accountsAct($: EngineInterface, action: string, args: Record<string, unknown>): Promise<ActionResult> {
  return runAction($, action, typeof args.number === 'number' ? args.number : undefined)
}

/** Reads the accounts again each minute while the pane or the web page shows them. */
export async function startAccounts($: EngineInterface) {
  $.clock.every(REFRESH_MS, async () => {
    if (isWatchedOnWeb || (await read($, isOpen))) await refreshAccounts($)
  })
  if (await read($, isOpen)) void refreshAccounts($)
}

export function installAccounts(on: On) {
  on('ui.close', async ($, e, next) => {
    if (e.id === ACCOUNTS_PANE) await update($, isOpen, () => false)
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: ACCOUNTS_PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const v = await read($, view)
    const width = Math.max(30, Math.min(66, e.props.bodyColumns))
    // The card's border and padding, then the label, percent and countdown.
    const barWidth = Math.max(8, width - 4 - 4 - 5 - 10)
    const limits = v.limits ?? DEFAULT_LIMITS

    // `line` is null for a window that does not trigger switching.
    const usageRow = (label: string, w: UsageWindow, isStale: boolean, line: number | null) => {
      const { before, marker, after } = bar(w.pct, barWidth, line)
      const color = line === null ? ('suggestion' as const) : colorFor(w.pct, line)
      return (
        <Text wrap="truncate-end">
          <Text dimColor>{label.slice(0, 3).padEnd(4)}</Text>
          <Text color={color} dimColor={isStale}>{before.full}</Text>
          <Text color="subtle">{before.empty}</Text>
          <Text color="text" dimColor>{marker}</Text>
          <Text color={color} dimColor={isStale}>{after.full}</Text>
          <Text color="subtle">{after.empty}</Text>
          <Text color={color} bold={!isStale} dimColor={isStale}>
            {`${Math.round(w.pct)}%`.padStart(5)}
          </Text>
          <Text dimColor>{w.countdown ? `  ${w.countdown}` : ''}</Text>
        </Text>
      )
    }

    const accountCard = (a: Account) => {
      const usage = a.usage ?? a.lastGoodUsage
      const isStale = !a.usage
      const age = Math.round((a.lastGoodAgeSeconds ?? 0) / 60)
      const state: Status = status(a, limits)
      const look = LOOKS[state.kind]
      const details = [a.alias ? a.email : '', a.threshold !== undefined ? `own line ${a.threshold}%` : ''].filter(
        Boolean,
      )
      return (
        <Box
          key={`account-${a.number}`}
          flexDirection="column"
          borderStyle="round"
          borderColor={look.color}
          paddingX={1}
          width={width}
        >
          <Box flexDirection="row" justifyContent="space-between" gap={1}>
            <Box flexShrink={1}>
              <Text wrap="truncate-end">
                <Text color={look.color} inverse bold>
                  {` ${look.icon} ${look.word} `}
                </Text>
                {state.reason ? (
                  <Text color={state.kind === 'active' ? 'warning' : look.color}>{`  ${state.reason}`}</Text>
                ) : (
                  ''
                )}
              </Text>
            </Box>
            <Box flexDirection="row" gap={2} flexShrink={0}>
              <Button
                key={`toggle-${a.number}`}
                label={a.disabled ? 'enable' : 'disable'}
                plain
                dimColor
                onPress={() => runAction($, a.disabled ? 'enable' : 'disable', a.number)}
              />
              {a.active ? (
                <Text color="subtle">[ switch ]</Text>
              ) : (
                <Button
                  key={`switch-${a.number}`}
                  label="switch"
                  hotkey={a.number <= 9 ? String(a.number) : undefined}
                  onPress={() => runAction($, 'switch', a.number)}
                />
              )}
            </Box>
          </Box>
          <Text wrap="truncate-end">
            <Text dimColor>{`${a.number}  `}</Text>
            <Text bold>{a.alias ?? a.email}</Text>
            {a.plan ? <Text color="claude">{`  ${a.plan.label}`}</Text> : ''}
          </Text>
          {details.length > 0 ? (
            <Text wrap="truncate-end" dimColor>
              {details.join('  ·  ')}
            </Text>
          ) : null}
          {usage?.fiveHour ? usageRow('5h', usage.fiveHour, isStale, lineFor(a, false, limits)) : null}
          {usage?.sevenDay ? usageRow('7d', usage.sevenDay, isStale, lineFor(a, true, limits)) : null}
          {(usage?.scoped ?? []).map(w =>
            usageRow(
              w.name ?? 'model',
              w,
              isStale,
              isGatingModel(w.name ?? '', limits) ? lineFor(a, true, limits) : null,
            ),
          )}
          {usage?.spend ? (
            <Text dimColor>{`spend ${usage.spend.used}/${usage.spend.limit} ${usage.spend.currency}`}</Text>
          ) : null}
          {isStale ? (
            <Text dimColor wrap="truncate-end">
              {usage ? `! Usage ${a.usageStatus}, last reading ${age}m ago` : `! Usage ${a.usageStatus}`}
            </Text>
          ) : null}
        </Box>
      )
    }

    // A section title with a rule out to the cards' width.
    const heading = (title: string, color: 'success' | 'inactive') => (
      <Text color={color} bold wrap="truncate-end">
        {`━━ ${title} ${'━'.repeat(Math.max(0, width - title.length - 4))}`}
      </Text>
    )
    const tool = (name: string, hotkey: string, label: string) => (
      <Button key={name} label={label} hotkey={hotkey} plain onPress={() => runAction($, name)} />
    )
    const weekly = limits.weeklyThreshold ?? limits.threshold

    return (
      <Box flexDirection="column">
        {v.limits ? (
          <Box paddingX={1}>
            <Text dimColor wrap="truncate-end">
              {`┃ switch threshold: 5h ${limits.threshold}%  ·  weekly ${weekly}%`}
            </Text>
          </Box>
        ) : null}
        {v.error ? <Text color="error">{`✗ ${v.error}`}</Text> : null}
        {v.accounts.length === 0 && !v.error ? <Text dimColor>Loading accounts...</Text> : null}
        {v.accounts.length > 0 ? (
          <Box flexDirection="row" gap={3} paddingX={1} flexWrap="wrap">
            {(['active', 'ready', 'unavailable'] as const).map(kind => {
              const matches = v.accounts.filter(a => status(a, limits).kind === kind)
              const names = matches.map(a => a.alias ?? a.email).join(', ')
              return (
                <Text key={`summary-${kind}`} color={LOOKS[kind].color} bold>
                  {kind === 'active'
                    ? `${LOOKS[kind].icon} In use: ${names || 'none'}`
                    : `${LOOKS[kind].icon} ${matches.length} ${kind}`}
                </Text>
              )
            })}
          </Box>
        ) : null}
        {v.accounts.length > 0 ? (
          <Box flexDirection="column" marginTop={1}>
            {heading('CURRENTLY IN USE', 'success')}
            <Box flexDirection="column">{v.accounts.filter(a => a.active).map(accountCard)}</Box>
          </Box>
        ) : null}
        {v.accounts.length > 0 && !v.accounts.some(a => a.active) ? (
          <Text dimColor> No managed account is in use.</Text>
        ) : null}
        {v.accounts.some(a => !a.active) ? (
          <Box flexDirection="column" marginTop={3}>
            {heading('OTHER ACCOUNTS', 'inactive')}
            <Box flexDirection="column">
              {v.accounts
                .filter(a => !a.active)
                .sort(
                  (a, b) =>
                    LOOKS[status(a, limits).kind].rank - LOOKS[status(b, limits).kind].rank || a.number - b.number,
                )
                .map(accountCard)}
            </Box>
          </Box>
        ) : null}
        <Box flexDirection="column" paddingX={1} marginTop={1}>
          {v.busy ? <Text color="suggestion">{`◌ ${v.busy}...`}</Text> : null}
          {v.note ? <Text color={v.note.startsWith('Failed') ? 'error' : undefined}>{v.note}</Text> : null}
          {v.updatedAt ? (
            <Text dimColor>
              {`↻ Auto-refreshes every ${REFRESH_MS / 1000}s, last at ${new Date(v.updatedAt).toLocaleTimeString()}`}
            </Text>
          ) : null}
          <Text dimColor>Add or sign in to accounts: cswap login</Text>
        </Box>
        <Box flexDirection="column" marginTop={1}>
          <Text color="subtle" wrap="truncate-end">
            {'─'.repeat(width)}
          </Text>
          <Box flexDirection="row" gap={3} flexWrap="wrap" paddingX={1}>
            {tool('best', 'b', 'best')}
            {tool('next', 'n', 'next')}
            {tool('auto', 'a', 'auto once')}
            {tool('refresh', 'r', 'refresh')}
          </Box>
          <Box paddingX={1}>
            <Text dimColor>1-9: switch to that account number</Text>
          </Box>
        </Box>
      </Box>
    )
  })
}

