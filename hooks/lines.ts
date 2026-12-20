// Switch lines, matching how `cswap auto` applies them.
import type { Account, Limits, Usage, UsageWindow } from '../types'

export type Gate = { label: string; window: UsageWindow; line: number }

// An account's own threshold replaces the global one. A weekly threshold, when
// set, covers the 7d and per-model windows of every account.
export function lineFor(a: Account, isWeekly: boolean, limits: Limits) {
  const own = a.threshold ?? limits.threshold

  return isWeekly ? (limits.weeklyThreshold ?? own) : own
}

// Per-model windows only count when autoswitch.model names them.
export function isGatingModel(name: string, limits: Limits) {
  const wanted = limits.models.map(m => m.toLowerCase())

  return wanted.includes('all') || wanted.includes(name.toLowerCase())
}

function gatesFor(a: Account, usage: Usage, limits: Limits): Gate[] {
  const gates: Gate[] = []
  if (usage.fiveHour) {
    gates.push({
      label: '5h',
      window: usage.fiveHour,
      line: lineFor(a, false, limits),
    })
  }
  if (usage.sevenDay) {
    gates.push({
      label: 'weekly',
      window: usage.sevenDay,
      line: lineFor(a, true, limits),
    })
  }
  for (const w of usage.scoped ?? []) {
    if (w.name && isGatingModel(w.name, limits)) {
      gates.push({ label: w.name, window: w, line: lineFor(a, true, limits) })
    }
  }

  return gates
}

export type Status = {
  kind: 'active' | 'ready' | 'unavailable'
  reason: string
}

// What an account can be used for right now. The reason names the windows that
// are at their line; with several, the one that resets last sets the wait.
export function status(a: Account, limits: Limits): Status {
  const usage = a.usage ?? a.lastGoodUsage
  const over = usage
    ? gatesFor(a, usage, limits)
        .filter(g => g.window.pct >= g.line)
        .sort((x, y) =>
          (y.window.resetsAt ?? '').localeCompare(x.window.resetsAt ?? ''),
        )
    : []
  const wait = over[0]?.window.countdown
  const limit =
    over.length > 0
      ? `${over.map(g => g.label).join(' + ')} limit${wait ? `, resets in ${wait}` : ''}`
      : ''
  if (a.active) return { kind: 'active', reason: limit }
  if (a.disabled) return { kind: 'unavailable', reason: 'disabled' }
  const left = room(a, limits)
  if (left !== null && left > 0) return { kind: 'ready', reason: '' }

  return {
    kind: 'unavailable',
    reason: limit || (usage?.rejected ? 'rate limited' : 'usage unknown'),
  }
}

// Room left before the nearest switch line, or null when the account's current
// usage is unknown. Zero or less means it has reached a line.
export function room(a: Account, limits: Limits): number | null {
  const usage = a.usage
  if (!usage) return null
  if (usage.rejected) return 0
  const gates = gatesFor(a, usage, limits)
  if (gates.length === 0) return null

  return Math.min(...gates.map(g => g.line - g.window.pct))
}

// The account to switch to among those below all their lines: 'best' takes the
// one with the most room, 'next' the first after the active one by number.
export function pickTarget(
  accounts: Account[],
  limits: Limits,
  mode: 'best' | 'next',
): Account | undefined {
  const ok = accounts
    .filter(a => !a.active && !a.disabled && (room(a, limits) ?? 0) > 0)
    .sort((a, b) => a.number - b.number)
  if (mode === 'best') {
    return ok.sort((a, b) => room(b, limits)! - room(a, limits)!)[0]
  }
  const current = accounts.find(a => a.active)?.number ?? 0

  return ok.find(a => a.number > current) ?? ok[0]
}
