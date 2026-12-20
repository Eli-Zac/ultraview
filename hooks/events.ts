import type { EngineInterface } from 'claude-code'

import { clip, oneLine } from './shared'
import type { On } from './shared'

/**
 * Moments the web page may sound for, as they happen in the session: a turn
 * ending, Claude Code asking for the person, an API error. The page keeps
 * its own sound settings and plays only what is newer than when it opened;
 * what it can see changing in the figures (usage, builds) it works out itself.
 */
export type EventKind = 'done' | 'attention' | 'api-error' | 'agent-done' | 'agent-failed'
export type SessionEvent = { id: string; kind: EventKind; text: string; at: number }

const KEEP = 20 // the newest kept; a page asks only for what it has not heard
let events: SessionEvent[] = []
let count = 0

export async function noteEvent($: EngineInterface, kind: EventKind, text: string) {
  const at = await $.clock.now()
  count += 1
  events = [...events, { id: `${at}-${count}`, kind, text: clip(oneLine(text), 200), at }].slice(-KEEP)
}

export function eventsSnapshot() {
  return events
}

/** Claude Code's own notifications (a permission prompt, waiting for input) are what needs the person. */
export function installEvents(on: On) {
  on('ui.notify', async ($, e, next) => {
    const r = await next(e)
    await noteEvent($, 'attention', e.text || e.title || 'Claude Code needs you.')
    return r
  })
}
