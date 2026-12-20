import { atom, read, update } from 'claude-code'
import type { EngineInterface, TurnStepInput } from 'claude-code'

import type { AgentCard, AgentStatusWord, BoardLine } from '../types'
import { noteEvent } from './events'
import { clip, elapsed, errorText, oneLine } from './shared'
import type { ActionResult, On, StepWatch } from './shared'

export const AGENTS_PANE = 'ultraview-agents'
const TITLE = 'Agents'
const MAX_LOG = 300 // entries kept per card
const CARD_CHARS = 120_000 // total text kept per card; oldest entries go first
const OUT_MAX = 4000 // one tool output: head and tail kept past this
const TEXT_MAX = 8000 // one block of streamed text or thinking
const MIN_CARD_ROWS = 6
const WEB_LOG = 120 // entries per card sent to the web page

const agents = atom({ plugin: 'ultraview', key: 'agents' } as const, [] as AgentCard[], { shape: 'agents-1' })
// Per-card scroll position. Not stored across sessions.
const scrollTop = atom({ plugin: 'ultraview', key: 'scrollTop' } as const, {} as Record<string, number>)
// The main conversation, logged as a card of its own. Kept apart from the
// subagents so the terminal pane and its clearing never touch it.
export const MAIN = 'main'
const mainCard = atom(
  { plugin: 'ultraview', key: 'main' } as const,
  {
    id: MAIN,
    description: 'Main session',
    type: 'main',
    status: 'idle',
    startedAt: 0,
    tools: 0,
    log: [],
    live: '',
    liveKind: 'none',
  } as AgentCard,
  { shape: 'main-1' },
)
// Agents cleared from the board. The engine keeps listing finished agents, so
// the tick skips these until one runs again.
const dismissed = atom({ plugin: 'ultraview', key: 'dismissed' } as const, {} as Record<string, true>)

// What each card last drew: its wrapped line count and body rows, for the scroll hook.
const geometry = new Map<string, { total: number; rows: number }>()

function summarizeTool(tool: string, input: Record<string, unknown>): string {
  const pick = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : undefined)
  const detail =
    pick('description') && tool === 'Bash'
      ? `${pick('description')}  $ ${pick('command')}`
      : (pick('command') ??
        pick('file_path') ??
        pick('path') ??
        pick('pattern') ??
        pick('url') ??
        pick('query') ??
        pick('description') ??
        pick('prompt') ??
        '')
  return `${tool}${detail ? ' ' + oneLine(detail) : ''}`
}

function wrap(text: string, width: number): string[] {
  const w = Math.max(8, width)
  const out: string[] = []
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\t/g, '  ')
    if (line.length === 0) continue
    // Break at the last space that fits; split a word only when it's longer than a line.
    let rest = line
    while (rest.length > w) {
      const cut = rest.lastIndexOf(' ', w)
      if (cut > 0) {
        out.push(rest.slice(0, cut))
        rest = rest.slice(cut + 1)
      } else {
        out.push(rest.slice(0, w))
        rest = rest.slice(w)
      }
    }
    if (rest.length > 0) out.push(rest)
  }
  return out
}

// The engine's own hand-back tool: the subagent's report, not work it did.
const HANDBACK = 'SubagentHandback'

function fmtTokens(n: number): string {
  if (n < 1000) return `${n} tokens`
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 100_000 ? 1 : 0).replace(/\.0$/, '')}k tokens`
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M tokens`
}

const shortModel = (m: string) => m.replace(/^claude-/, '').replace(/-\d{8}$/, '')

type Usage = {
  model?: string
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}

// Record a model call's size and model on a card.
const withUsage = (c: AgentCard, u: Usage | null | undefined): AgentCard =>
  u
    ? {
        ...c,
        tokens: u.input_tokens + u.output_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens,
        model: u.model || c.model,
      }
    : c

// Each model family gets its own colour on the details line.
const modelColor = (m: string) =>
  /opus/.test(m) ? 'magenta' : /sonnet/.test(m) ? 'blue' : /haiku/.test(m) ? 'green' : /fable/.test(m) ? 'yellow' : 'cyan'

// One card per agent id; the first (the one updates land on) wins.
const dedupe = (list: readonly AgentCard[]): AgentCard[] => {
  const seen = new Set<string>()
  return list.filter(c => (seen.has(c.id) ? false : (seen.add(c.id), true)))
}
const hasDuplicates = (list: readonly AgentCard[]) => new Set(list.map(c => c.id)).size !== list.length

const isActive = (st: AgentStatusWord) => st === 'running' || st === 'waiting' || st === 'idle'

async function clearFinished($: EngineInterface) {
  const gone = (await read($, agents)).filter(c => !isActive(c.status)).map(c => c.id)
  if (gone.length > 0) {
    await update($, dismissed, m => {
      const out = { ...m }
      for (const id of gone) out[id] = true
      return out
    })
  }
  await update($, agents, list => list.filter(c => isActive(c.status)))
  return gone.length
}

function undismiss($: EngineInterface, id: string) {
  return update($, dismissed, m => {
    if (!m[id]) return m
    const out = { ...m }
    delete out[id]
    return out
  })
}

// Switch the main view to an agent's transcript, or back to the main conversation.
async function viewAgent($: EngineInterface, agentId: string | undefined) {
  const r = await $.ui.view(agentId === undefined ? {} : { agentId })
  if (r.deny) $.ui.toast(`Agents: can't open that agent (${r.deny})`)
}

function mapStatus(s: string): AgentStatusWord {
  switch (s) {
    case 'waiting':
      return 'waiting'
    case 'idle':
      return 'idle'
    case 'completed':
      return 'done'
    case 'failed':
      return 'failed'
    case 'killed':
      return 'killed'
    default:
      return 'running'
  }
}

function newCard(id: string, now: number, fields: Partial<AgentCard> = {}): AgentCard {
  return {
    id,
    description: 'subagent',
    type: 'agent',
    status: 'running',
    startedAt: now,
    tools: 0,
    log: [],
    live: '',
    liveKind: 'none',
    ...fields,
  }
}

/** A card that has just started running begins a new run: its clock and streamed count start over. */
const withRun = (before: AgentCard | undefined, after: AgentCard, now: number): AgentCard =>
  after.status === 'running' && before?.status !== 'running' ? { ...after, runAt: now, streamed: 0, outDone: 0 } : after

async function patch($: EngineInterface, id: string, fn: (c: AgentCard) => AgentCard, create?: Partial<AgentCard>) {
  const now = await $.clock.now()
  if (id === MAIN) {
    await update($, mainCard, c => withRun(c, fn(c), now))
    return
  }
  await update($, agents, list => {
    const i = list.findIndex(c => c.id === id)
    if (i === -1) return [...list, withRun(undefined, fn(newCard(id, now, create)), now)]
    const next = list.slice()
    next[i] = withRun(list[i], fn(list[i]!), now)
    return next
  })
}

/** A message sent while Claude works, as the log shows it until Claude takes it up. */
const promptLine = (text: string) => `> ${clip(text.trim(), 600)}`
const QUEUED = '⏳ queued: '
const queuedLine = (text: string) => QUEUED + clip(text.trim(), 600)

const pushLog = (c: AgentCard, line: BoardLine): AgentCard => {
  let log = [...c.log, line].slice(-MAX_LOG)
  let size = log.reduce((n, l) => n + l.text.length, 0)
  while (size > CARD_CHARS && log.length > 1) {
    size -= log[0]!.text.length
    log = log.slice(1)
  }
  return { ...c, log }
}

// A tool's output as the agent read it; very long output keeps its head and tail.
function shapeOutput(text: string): string {
  const t = text.replace(/\r\n?/g, '\n').replace(/\s+$/, '')
  if (t.length <= OUT_MAX) return t
  const half = Math.floor(OUT_MAX / 2)
  return `${t.slice(0, half)}\n… ${t.length - OUT_MAX} characters cut …\n${t.slice(-half)}`
}

// Move the streaming buffer into the log as a finished line.
const settleLive = (c: AgentCard): AgentCard => {
  if (c.liveKind === 'none' || c.live.trim() === '') return { ...c, live: '', liveKind: 'none' }
  const kind = c.liveKind === 'think' ? 'think' : 'text'
  return { ...pushLog(c, { kind, text: c.live.trim().slice(-TEXT_MAX) }), live: '', liveKind: 'none' }
}

// Module-level buffers for streaming text (flushed to state on a throttle).
const buf = new Map<string, { kind: 'text' | 'think'; text: string }>()
// Characters of tool-call arguments streamed since the last flush: output the model wrote, not shown as text.
const inputChars = new Map<string, number>()
let lastFlush = 0

async function flush($: EngineInterface, id: string, force = false) {
  const now = await $.clock.now()
  if (!force && now - lastFlush < 120) return
  lastFlush = now
  const b = buf.get(id)
  const args = inputChars.get(id) ?? 0
  buf.delete(id)
  inputChars.delete(id)
  if (!b && args === 0) return
  await patch($, id, c => {
    let card = c
    if (b && card.liveKind !== 'none' && card.liveKind !== b.kind) card = settleLive(card)
    const streamed = (card.streamed ?? 0) + (b?.text.length ?? 0) + args
    return b
      ? { ...card, liveKind: b.kind, live: (card.live + b.text).slice(-TEXT_MAX), streamed }
      : { ...card, streamed }
  })
}

/** Active agents first (oldest first), then finished ones (newest first). */
function ordered(all: readonly AgentCard[]) {
  const list = dedupe(all)
  const active = list.filter(c => isActive(c.status)).sort((a, b) => a.startedAt - b.startedAt)
  const done = list
    .filter(c => !isActive(c.status))
    .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))
  return { active, done }
}

// Which cards show and how tall each is, for a pane body of `paneRows` rows.
function layout(all: readonly AgentCard[], paneRows: number) {
  const { active, done } = ordered(all)
  const list = [...active, ...done]
  const hasHeader = done.length > 0
  const rows = hasHeader ? paneRows - 1 : paneRows
  const fit = Math.max(1, Math.floor(rows / MIN_CARD_ROWS))
  let shown = list
  let room = rows
  if (list.length > fit) {
    shown = list.slice(0, fit)
    // Reserve one row for the "+n more" footer.
    while (shown.length > 1 && shown.length * MIN_CARD_ROWS > rows - 1) shown = shown.slice(0, -1)
    room = rows - 1
  }
  // Split the height evenly; hand the remainder out one row at a time.
  const base = Math.floor(room / Math.max(1, shown.length))
  const extra = room - base * shown.length
  const heights = shown.map((_, i) => base + (i < extra ? 1 : 0))
  return { active, done, shown, heights, hidden: list.length - shown.length, hasHeader }
}

const paneRowsOf = (bodyRows: number | undefined) => Math.max(MIN_CARD_ROWS + 1, bodyRows ?? 24)

export function openAgents($: EngineInterface) {
  return $.ui.open({ id: AGENTS_PANE, title: TITLE })
}

/** The main session first, then the subagents as the pane orders them. */
export async function agentsSnapshot($: EngineInterface) {
  const { active, done } = ordered(await read($, agents))
  const now = await $.clock.now()
  return [await read($, mainCard), ...active, ...done].map(c => ({
    ...c,
    isActive: isActive(c.status),
    elapsed: elapsed((c.endedAt ?? now) - c.startedAt),
    // Whole seconds into the current run, so the page's working line changes once a second.
    runSec: c.status === 'running' && c.runAt ? Math.floor((now - c.runAt) / 1000) : 0,
    tooling: (c.tooling ?? []).map(t => ({ tool: t.tool, label: t.label, sec: Math.floor((now - t.at) / 1000) })),
    compactSec: c.compactAt ? Math.floor((now - c.compactAt) / 1000) : 0,
    model: c.model ? shortModel(c.model) : undefined,
    log: c.log.slice(-WEB_LOG),
  }))
}

// The commands the person can run, for the web page's completions. Read again at most this often.
const COMMANDS_MS = 30_000
let commands: { at: number; list: { name: string; description: string }[] } = { at: -Infinity, list: [] }

/** The slash commands of this session, in the order Claude Code's own completions list them. */
export async function commandsSnapshot($: EngineInterface) {
  const now = await $.clock.now()
  if (now - commands.at > COMMANDS_MS) {
    const all = await $.command.list()
    commands = { at: now, list: all.map(c => ({ name: c.name, description: oneLine(c.description) })) }
  }
  return commands.list
}

export async function agentsAct($: EngineInterface, action: string, args: Record<string, unknown>): Promise<ActionResult> {
  if (action === 'command') {
    const text = String(args.text ?? '').trim()
    const m = /^\/(\S+)\s*([\s\S]*)$/.exec(text)
    if (!m) return { ok: false, note: 'A command starts with /.' }
    // Queued until the session is idle, so not waited on.
    void $.command.run({ command: m[1]!, args: m[2] }).catch(err => $.ui.toast(`/${m[1]}: ${errorText(err)}`))
    await patch($, MAIN, c => pushLog(c, { kind: 'info', text: `> ${clip(text, 600)}` }))
    return { ok: true, note: `/${m[1]} queued.` }
  }
  if (action === 'clear') {
    const n = await clearFinished($)
    return { ok: true, note: `Cleared ${n} finished agent${n === 1 ? '' : 's'}.` }
  }
  if (action === 'message') {
    const agentId = String(args.agentId ?? '')
    const text = String(args.text ?? '').trim()
    if (!agentId || !text) return { ok: false, note: 'An agent and a message are both needed.' }
    try {
      // The main session takes it as a prompt, joining the turn under way if there is one.
      if (agentId === MAIN) await $.prompt.submit({ text, asUser: true, wait: false })
      else await $.session.send({ to: { agentId }, text })
      if (agentId !== MAIN) await patch($, agentId, c => pushLog(c, { kind: 'info', text: `✉ ${clip(text, 300)}` }))
      // Waiting while Claude is busy, else straight into the log: a prompt a plugin sends may not pass the prompt hook.
      else await patch($, MAIN, c => pushLog(c, { kind: 'info', text: c.status === 'running' ? queuedLine(text) : promptLine(text) }))
      return { ok: true, note: 'Message sent.' }
    } catch (err) {
      return { ok: false, note: `Could not send: ${errorText(err)}` }
    }
  }
  return { ok: false, note: `Unknown agent action: ${action}` }
}

/** Each second, refreshes elapsed timers and syncs statuses with the engine's agent list. */
export async function startAgents($: EngineInterface) {
  const now = await $.clock.now()
  await update($, mainCard, c => (c.startedAt ? c : { ...c, startedAt: now }))
  $.clock.every(1000, () => {
    void (async () => {
      const list = await read($, agents)
      let live: Awaited<ReturnType<typeof $.agent.list>> = []
      try {
        live = await $.agent.list()
      } catch {
        live = []
      }
      const now = await $.clock.now()
      const known = new Set(list.map(c => c.id))
      const hidden = await read($, dismissed)
      // A cleared agent stays off the board unless it starts running again.
      const fresh = live.filter(a => !known.has(a.id) && !(hidden[a.id] && !isActive(mapStatus(a.status))))
      for (const a of fresh) if (hidden[a.id]) await undismiss($, a.id)
      const changed = live.some(a => list.some(c => c.id === a.id && c.status !== mapStatus(a.status)))
      if (fresh.length > 0 || changed || hasDuplicates(list)) {
        await update($, agents, cur => {
          // Re-check against the current list: an agent.spawn may have added the
          // card while we were waiting on the engine.
          let out = dedupe(cur).map(c => {
            const a = live.find(x => x.id === c.id)
            if (!a) return c
            const st = mapStatus(a.status)
            if (st === c.status) return c
            return { ...c, status: st, endedAt: isActive(st) ? undefined : (c.endedAt ?? now) }
          })
          for (const a of fresh) {
            if (out.some(c => c.id === a.id)) continue
            out = [
              ...out,
              newCard(a.id, now, {
                description: a.description || a.name || 'subagent',
                type: a.type,
                status: mapStatus(a.status),
              }),
            ]
          }
          return out
        })
      }
      if (list.some(c => isActive(c.status))) $.ui.invalidate('ui.render')
    })()
  })
}

/** Streams an agent's model output onto its card, the main conversation's onto its own. */
export async function watchAgent($: EngineInterface, e: TurnStepInput): Promise<StepWatch> {
  const id = e.agentId ?? MAIN
  // While compacting, the summary's own request (an id no agent list names) counts toward the compacting line, not a card.
  if (e.agentId !== undefined && (await read($, mainCard)).compactAt && !(await read($, agents)).some(c => c.id === e.agentId)) {
    return {
      async chunk(chunk) {
        const n = chunk.kind === 'text' || chunk.kind === 'thinking' ? chunk.text.length : chunk.kind === 'input' ? chunk.json.length : 0
        if (n > 0) await update($, mainCard, c => ({ ...c, compactChars: (c.compactChars ?? 0) + n }))
      },
      async end() {},
    }
  }
  // A step takes up whatever was waiting in the queue: those lines become prompts.
  const taken = (c: AgentCard): AgentCard =>
    id === MAIN ? { ...c, log: c.log.map(l => (l.text.startsWith(QUEUED) ? { ...l, text: '> ' + l.text.slice(QUEUED.length) } : l)) } : c
  await patch($, id, c => ({ ...taken(c), model: e.model || c.model, status: id === MAIN ? 'running' : c.status }))
  return {
    async chunk(chunk) {
      if (chunk.kind === 'text' || chunk.kind === 'thinking') {
        const kind = chunk.kind === 'text' ? 'text' : 'think'
        const b = buf.get(id)
        if (b && b.kind === kind) b.text += chunk.text
        else {
          if (b) await flush($, id, true)
          buf.set(id, { kind, text: chunk.text })
        }
        await flush($, id)
      } else if (chunk.kind === 'input') {
        inputChars.set(id, (inputChars.get(id) ?? 0) + chunk.json.length)
        await flush($, id)
      } else if (chunk.kind === 'tool') {
        await flush($, id, true)
        await patch($, id, c => settleLive(c))
      } else if (chunk.kind === 'stop') {
        await flush($, id, true)
        // The API's own count replaces the estimate for this step.
        await patch($, id, c => ({
          ...withUsage(settleLive(c), chunk.usage),
          outDone: (c.outDone ?? 0) + (chunk.usage?.output_tokens ?? 0),
          streamed: chunk.usage ? 0 : c.streamed,
        }))
      }
    },
    async end(result) {
      await flush($, id, true)
      await patch($, id, c => withUsage(settleLive(c), result.usage))
      inputChars.delete(id)
    },
  }
}

export function installAgents(on: On) {
  // A subagent starts.
  on('agent.spawn', async ($, e, next) => {
    const r = await next(e)
    if (r.agentId) {
      const id = r.agentId
      const now = await $.clock.now()
      await undismiss($, id)
      const resumed = e.resume !== undefined
      const prompt = oneLine(e.prompt)
      await update($, agents, list => {
        const i = list.findIndex(c => c.id === id)
        if (i !== -1) {
          // A message woke a finished agent: keep its card, tool count and title.
          const prev = list[i]!
          const out = list.slice()
          out[i] = pushLog(
            { ...settleLive(prev), status: 'running', endedAt: undefined, model: r.model ?? prev.model },
            { kind: 'info', text: (resumed ? '↪ ' : '') + clip(prompt, 300) },
          )
          return out
        }
        const card = newCard(id, now, {
          description: e.description || clip(prompt, 60),
          type: e.subagentType || 'general-purpose',
          model: r.model,
          log: prompt ? [{ kind: 'info', text: (resumed ? '↪ ' : '') + clip(prompt, 300) }] : [],
        })
        return [...list, card]
      })
      void openAgents($)
    }
    return r
  })

  // The conversation is summarised: the main card shows "Compacting conversation…" until it ends.
  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined || e.trigger === 'precompute') return next(e)
    const now = await $.clock.now()
    await update($, mainCard, c => ({ ...c, compactAt: now, compactChars: 0 }))
    try {
      return await next(e)
    } finally {
      await update($, mainCard, c => ({ ...c, compactAt: undefined, compactChars: undefined }))
    }
  })

  // A turn begins: the working line's clock and count start with it, as Claude Code's own do.
  on('turn.start', async ($, e, next) => {
    const now = await $.clock.now()
    await patch($, e.agentId ?? MAIN, c => ({ ...c, runAt: now, streamed: 0, outDone: 0 }))
    return next(e)
  })

  // What the person asks the main session.
  on('prompt.submit', async ($, e, next) => {
    // Fires when the message is typed, even if Claude is busy and it only joins the queue. Queued, it is
    // shown waiting and turns into a prompt line when Claude's next step takes it; a message the person
    // pulls back to edit never gets that far and is dropped when the turn ends.
    if (e.text.trim()) {
      const line = promptLine(e.text)
      const waiting = queuedLine(e.text)
      await patch($, MAIN, c => {
        // Already logged when it was sent from the page.
        if (c.log.slice(-3).some(l => l.text === line || l.text === waiting)) return c
        return pushLog(settleLive(c), { kind: 'info', text: c.status === 'running' ? waiting : line })
      })
    }
    return next(e)
  })

  // Tool calls, in a subagent or the main session.
  on('tool.call', async ($, e, next) => {
    const id = e.agentId ?? MAIN
    const input = e as unknown as Record<string, unknown>
    if ((e.tool as string) === HANDBACK) {
      // Show the report as the agent's answer, not as a tool call with output.
      await patch($, id, c => settleLive(c))
      const ran = await next(e)
      const fromInput = ['report', 'text', 'message', 'content'].map(k => input[k]).find(v => typeof v === 'string')
      const report = (ran.text ?? (fromInput as string | undefined) ?? '').trim()
      if (report) await patch($, id, c => pushLog(c, { kind: 'text', text: report.slice(-TEXT_MAX) }))
      return ran
    }
    const label = clip(summarizeTool(e.tool, input), 400)
    await patch($, id, c =>
      pushLog({ ...settleLive(c), tools: c.tools + 1, status: 'running' }, { kind: 'tool', text: '▸ ' + label }),
    )
    const began = await $.clock.now()
    await patch($, id, c => ({ ...c, tooling: [...(c.tooling ?? []), { tool: e.tool, label, at: began }] }))
    let ran: Awaited<ReturnType<typeof next>>
    try {
      ran = await next(e)
    } finally {
      // Off the running list the moment the call ends, whether it returned or threw.
      await patch($, id, c => {
        const list = c.tooling ?? []
        const i = list.findIndex(t => t.at === began && t.label === label)
        return { ...c, tooling: i === -1 ? list : list.filter((_, j) => j !== i) }
      })
    }
    if (ran.deny !== undefined) {
      await patch($, id, c => pushLog(c, { kind: 'err', text: `✗ refused: ${shapeOutput(ran.deny)}` }))
    } else if (ran.isError) {
      const why = ran.text ?? (typeof ran.result === 'string' ? ran.result : '')
      await patch($, id, c => pushLog(c, { kind: 'err', text: `✗ ${shapeOutput(why) || e.tool + ' failed'}` }))
    } else if (ran.text && ran.text.trim() !== '') {
      const out = shapeOutput(ran.text)
      await patch($, id, c => pushLog(c, { kind: 'out', text: out }))
    }
    return ran
  })

  // A turn ends: a subagent's finishes it, the main session's waits for the person.
  on('turn.complete', async ($, e, next) => {
    const id = e.agentId
    if (e.reason === 'error') await noteEvent($, 'api-error', id === undefined ? 'The main session hit an API error.' : 'A subagent hit an API error.')
    if (id === undefined) {
      buf.delete(MAIN)
      // Still queued at the end: never delivered (pulled back to edit), so not logged as sent.
      await patch($, MAIN, c => ({ ...withUsage(settleLive(c), e.usage), log: c.log.filter(l => !l.text.startsWith(QUEUED)), status: 'idle' }))
      if (e.reason === 'answer') await noteEvent($, 'done', 'Claude finished.')
    } else {
      const name = (await read($, agents)).find(c => c.id === id)?.description ?? 'A subagent'
      if (e.reason === 'answer') await noteEvent($, 'agent-done', `${name} finished.`)
      else if (e.reason !== 'error') await noteEvent($, 'agent-failed', `${name} stopped.`)
      buf.delete(id)
      const now = await $.clock.now()
      const status: AgentStatusWord = e.reason === 'answer' ? 'done' : e.reason === 'aborted' ? 'killed' : 'failed'
      await patch($, id, c => {
        let card = settleLive(c)
        const ans = e.answer.trim()
        const last = card.log[card.log.length - 1]
        const said = (t: string) => oneLine(t).slice(-50)
        if (ans && !(last && last.kind === 'text' && oneLine(ans).endsWith(said(last.text)))) {
          card = pushLog(card, { kind: 'text', text: ans.slice(-TEXT_MAX) })
        }
        return { ...withUsage(card, e.usage), status, endedAt: now }
      })
    }
    return next(e)
  })

  // The wheel over a card scrolls that card's own history. Scrolling down past
  // the newest line goes back to following live output.
  on('ui.scroll', { component: 'Pane', requestId: AGENTS_PANE }, async ($, e, next) => {
    if (!e.pointer) return next(e)
    const L = layout(await read($, agents), paneRowsOf(e.bodyRows))
    let row = e.pointer.row - (L.hasHeader ? 1 : 0)
    const i = L.heights.findIndex(h => (row < h ? true : ((row -= h), false)))
    const card = i === -1 ? undefined : L.shown[i]
    const g = card && geometry.get(card.id)
    if (!card || !g || g.total <= g.rows) return {}
    const id = card.id
    await update($, scrollTop, m => {
      const follow = g.total - g.rows
      const top = (m[id] ?? follow) + e.by
      const out = { ...m }
      if (top > follow) delete out[id]
      else out[id] = Math.max(0, top)
      return out
    })
    return {}
  })

  on('ui.render', { component: 'Pane', requestId: AGENTS_PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const list = await read($, agents)
    const scrolled = await read($, scrollTop)
    const now = await $.clock.now()

    const paneRows = paneRowsOf(e.props.scroll?.bodyRows ?? e.viewport?.rows)
    const cols = Math.max(20, e.props.bodyColumns ?? e.viewport?.columns ?? 50)

    if (list.length === 0) {
      return (
        <Box flexDirection="column" height={paneRows}>
          <Text bold>Agents</Text>
          <Text dimColor>No subagents yet. They appear here as soon as one starts.</Text>
        </Box>
      )
    }

    const { active, done, shown, heights, hidden, hasHeader } = layout(list, paneRows)

    // Header row with the clear button, only while something finished is on the board.
    const header = hasHeader ? (
      <Box flexDirection="row">
        <Text dimColor>{`${active.length} running · ${done.length} finished  `}</Text>
        <Button key="clear-completed" label="Clear completed" hotkey="c" onPress={() => clearFinished($)} />
      </Box>
    ) : null

    const statusLook = (c: AgentCard) => {
      switch (c.status) {
        case 'running':
          return { icon: '●', color: 'green' }
        case 'waiting':
          return { icon: '◐', color: 'yellow' }
        case 'idle':
          return { icon: '○', color: 'cyan' }
        case 'done':
          return { icon: '✓', color: 'gray' }
        case 'failed':
          return { icon: '✗', color: 'red' }
        case 'killed':
          return { icon: '■', color: 'red' }
      }
    }

    const viewing = e.props.view?.agentId

    const cards = shown.map((c, i) => {
      const cardH = heights[i]!
      const inner = cols - 4 // border + padding
      const isViewed = viewing === c.id
      const viewLabel = isViewed ? 'Back' : 'View'
      const head = inner - (viewLabel.length + 5) // room left beside the "[ View ]" button
      const bodyRows = Math.max(0, cardH - 5) // two border rows, title, details and rule lines
      const look = statusLook(c)
      const isOn = isActive(c.status)
      const took = elapsed((c.endedAt ?? now) - c.startedAt)
      // The details line: model and tokens first, so they stay when it's cut short.
      const modelName = c.model ? shortModel(c.model) : 'model …'
      const rest = [`${c.tools} tool${c.tools === 1 ? '' : 's'}`, took, c.type].join(' · ')
      const descMax = Math.max(8, head - 2)

      // Every line of the card's history, wrapped to the card's width.
      const all: { kind: BoardLine['kind']; text: string }[] = []
      const entries: BoardLine[] =
        c.liveKind !== 'none' && c.live.trim() !== ''
          ? [...c.log, { kind: c.liveKind === 'think' ? 'think' : 'text', text: c.live }]
          : c.log
      for (const ent of entries) {
        if (ent.kind === 'tool') all.push({ kind: 'tool', text: clip(ent.text, inner) })
        else if (ent.kind === 'out' || ent.kind === 'err') {
          for (const t of wrap(ent.text, inner - 2)) all.push({ kind: ent.kind, text: '  ' + t })
        } else for (const t of wrap(ent.text, inner)) all.push({ kind: ent.kind, text: t })
      }
      geometry.set(c.id, { total: all.length, rows: bodyRows })

      // Follow the newest lines, or show where the person scrolled to (one row
      // then goes to the "newer lines" bar).
      const top = scrolled[c.id]
      const isBack = top !== undefined && all.length > bodyRows && bodyRows >= 2
      const windowRows = isBack ? bodyRows - 1 : bodyRows
      const start = isBack
        ? Math.min(Math.max(0, top), all.length - windowRows)
        : Math.max(0, all.length - bodyRows)
      const lines = all.slice(start, start + windowRows)
      const newer = all.length - (start + lines.length)

      return (
        <Box
          flexDirection="column"
          height={cardH}
          borderStyle="round"
          borderColor={isViewed ? 'magenta' : isOn ? look.color : 'gray'}
          paddingX={1}
          overflow="hidden"
        >
          <Box flexDirection="row">
            <Text color={look.color} bold>
              {look.icon}{' '}
            </Text>
            <Text bold={isOn} dimColor={!isOn} wrap="truncate-end">
              {clip(c.description, descMax)}
            </Text>
            <Box flexGrow={1} />
            <Button key={`view-${c.id}`} label={viewLabel} onPress={() => viewAgent($, isViewed ? undefined : c.id)} />
          </Box>
          <Box flexDirection="row" overflow="hidden">
            <Text> </Text>
            <Text bold inverse={isOn} color={c.model ? modelColor(c.model) : 'gray'} dimColor={!isOn}>
              {` ${modelName} `}
            </Text>
            {c.tokens !== undefined && (
              <Text bold color="yellow" dimColor={!isOn}>
                {`  ${fmtTokens(c.tokens)}`}
              </Text>
            )}
            <Text color="gray" wrap="truncate-end">
              {`  ${rest}`}
            </Text>
          </Box>
          <Text color="gray" dimColor wrap="truncate-end">
            {'─'.repeat(Math.max(0, inner))}
          </Text>
          {lines.map(l => (
            <Text
              wrap="truncate-end"
              color={l.kind === 'tool' ? 'cyan' : l.kind === 'info' ? 'yellow' : l.kind === 'err' ? 'red' : undefined}
              dimColor={l.kind === 'think' || l.kind === 'out' || !isOn}
              italic={l.kind === 'think'}
            >
              {l.text}
            </Text>
          ))}
          {isBack && (
            <Box flexDirection="row">
              <Text color="magenta">{`↓ ${newer} newer line${newer === 1 ? '' : 's'}  `}</Text>
              <Button
                key={`latest-${c.id}`}
                label="Latest"
                onPress={() =>
                  update($, scrollTop, m => {
                    const out = { ...m }
                    delete out[c.id]
                    return out
                  })
                }
              />
            </Box>
          )}
        </Box>
      )
    })

    return (
      <Box flexDirection="column" height={paneRows}>
        {header}
        {cards}
        {hidden > 0 && <Text dimColor>{`+${hidden} more`}</Text>}
      </Box>
    )
  })
}
