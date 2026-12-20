import { atom, read, update } from 'claude-code'
import type { EngineInterface, TurnStepInput } from 'claude-code'

import type { Live, Meter, Sample, Spent, Totals } from '../types'
import { fmt } from './shared'
import type { On, StepWatch } from './shared'
import { ROWS, TokenStream } from './stream'

export const TOKENS_PANE = 'ultraview-tokens'
const CANVAS = 'stream'
const FRAME_MS = 40
const CHARS_PER_TOKEN = 4
const LIVE_STEP = 20
const KEEP = 300

const COLORS = {
  input: '#4fc3f7',
  cacheRead: '#81c784',
  cacheWrite: '#ffb74d',
  output: '#ce93d8',
  warn: '#ef5350',
} as const

const ZERO: Totals = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, requests: 0 }

const samples = atom({ plugin: 'ultraview', key: 'samples' } as const, [] as Sample[], { shape: 'samples-1' })
const totals = atom({ plugin: 'ultraview', key: 'totals' } as const, ZERO, { shape: 'totals-1' })
const live = atom({ plugin: 'ultraview', key: 'live' } as const, { active: 0, outEst: 0 } as Live, { shape: 'live-1' })
const meter = atom(
  { plugin: 'ultraview', key: 'meter' } as const,
  { contextTokens: 0, contextWindow: 0, contextPercent: 0, usd: 0 } as Meter,
  { shape: 'meter-1' },
)
const spent = atom({ plugin: 'ultraview', key: 'spent' } as const, { base: 0, seen: 0 } as Spent, { shape: 'spent-1' })
const tookOver = atom({ plugin: 'ultraview', key: 'tookOver' } as const, false)

/** A value the token-visualiser plugin stored, whether or not it came wrapped with its shape. */
function unwrap<T>(stored: unknown): T | undefined {
  if (stored && typeof stored === 'object' && 'shape' in stored && 'value' in stored) {
    return (stored as { value: T }).value
  }
  return stored as T | undefined
}

/**
 * Carries a session's figures over from the token-visualiser plugin this
 * replaces, once per conversation. That plugin counted every request this
 * one did while both ran, so its figures replace these when they hold more.
 */
async function takeOver($: EngineInterface) {
  if (await read($, tookOver)) return
  const theirTotals = unwrap<Totals>((await $.state.get({ plugin: 'token-visualiser', key: 'totals' })).value)
  if (!theirTotals || theirTotals.requests === 0) return
  if (theirTotals.requests >= (await read($, totals)).requests) {
    const theirSpent = unwrap<Spent>((await $.state.get({ plugin: 'token-visualiser', key: 'spent' })).value)
    const theirSamples = unwrap<Sample[]>((await $.state.get({ plugin: 'token-visualiser', key: 'samples' })).value)
    await update($, totals, () => theirTotals, { lasts: 'transcript' })
    if (theirSpent) await update($, spent, () => theirSpent, { lasts: 'transcript' })
    if (theirSamples) await update($, samples, () => theirSamples.slice(-KEEP))
  }
  await update($, tookOver, () => true, { lasts: 'transcript' })
}

// The animation lives in module variables: a reload starts it over, empty.
const stream = new TokenStream()
let timer: { cancel: () => void } | undefined

function animate($: EngineInterface) {
  if (timer || stream.cols === 0) return
  const t = $.clock.every(FRAME_MS, () => {
    stream.step()
    void $.ui.blit({ requestId: TOKENS_PANE, key: CANVAS, cells: stream.cells() }).catch(() => {})
    if (!stream.isBusy) {
      t.cancel()
      if (timer === t) timer = undefined
    }
  })
  timer = t
}

export function openTokens($: EngineInterface) {
  return $.ui.open({ id: TOKENS_PANE, title: 'Tokens' })
}

const addTotals = (a: Totals, b: Totals): Totals => ({
  input: a.input + b.input,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  output: a.output + b.output,
  requests: a.requests + b.requests,
})

// A figure lower than the last one means the engine started counting again.
export const spend = (s: Spent, usd: number): Spent =>
  usd < s.seen ? { base: s.base + s.seen, seen: usd } : { base: s.base, seen: usd }

function noteCost($: EngineInterface, usd: number) {
  return update($, spent, s => spend(s, usd), { lasts: 'transcript' })
}

const SPARK = '▁▂▃▄▅▆▇█'
export const sparkline = (values: number[]): string => {
  if (values.length === 0) return ''
  const max = Math.max(...values, 1)
  return values.map(v => SPARK[Math.min(7, Math.floor((v / max) * 7.999))]).join('')
}

const sumOf = (t: Totals) => t.input + t.cacheRead + t.cacheWrite + t.output

const dayKey = (ms: number) => {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `day:${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

async function today($: EngineInterface): Promise<Totals> {
  try {
    return ((await $.store.get(dayKey(await $.clock.now()))) as Totals | undefined) ?? ZERO
  } catch {
    return ZERO
  }
}

async function refreshStatus($: EngineInterface) {
  const t = await read($, totals)
  const m = await read($, meter)
  const lv = await read($, live)
  const ctx = m.contextWindow > 0 ? ` · ctx ${m.contextPercent}%` : ''
  const streaming = lv.active > 0 ? ' ▸' : ''
  $.ui.status(`◆ ${fmt(sumOf(t) + lv.outEst)} tok${ctx}${streaming}`)
}

export async function tokensSnapshot($: EngineInterface) {
  const list = await read($, samples)
  const sp = await read($, spent)
  return {
    totals: await read($, totals),
    meter: await read($, meter),
    live: await read($, live),
    usd: sp.base + sp.seen,
    today: await today($),
    recent: list.slice(-60).map(s => ({
      at: s.at,
      sent: s.input + s.cacheRead + s.cacheWrite,
      output: s.output,
      model: s.model,
      isAgent: s.isAgent,
    })),
  }
}

export async function startTokens($: EngineInterface) {
  try {
    await takeOver($)
  } catch {
    // Nothing to carry over: the token-visualiser plugin never ran here.
  }
  try {
    const u = await $.session.usage()
    await update($, meter, m => ({
      ...m,
      contextTokens: u.context.tokens ?? 0,
      contextWindow: u.context.window,
      contextPercent: u.context.percent ?? 0,
      usd: u.cost?.usd ?? 0,
    }))
    if (u.cost) await noteCost($, u.cost.usd)
  } catch {
    // figures arrive with the first measurement instead
  }
  await refreshStatus($)
}

/**
 * Follows one model request, main thread and subagents. The animation runs
 * live: the inbound burst fires as the request goes out (sized from the last
 * request's context), output particles stream with the reply, and the API's
 * exact counts replace the estimate when the response ends.
 */
export async function watchTokens($: EngineInterface, e: TurnStepInput): Promise<StepWatch> {
  const prior = (await read($, samples)).at(-1)
  let shownInbound = false
  if (prior) {
    stream.emit('cacheRead', TokenStream.particlesFor(prior.cacheRead + prior.cacheWrite))
    stream.emit('input', TokenStream.particlesFor(prior.input))
    shownInbound = true
    animate($)
  }
  void update($, live, l => ({ ...l, active: l.active + 1 })).catch(() => {})

  let chars = 0
  let est = 0
  let flushed = 0
  let emitted = 0
  const flush = () => {
    const delta = est - flushed
    flushed = est
    void update($, live, l => ({ ...l, outEst: l.outEst + delta }))
      .then(() => refreshStatus($))
      .catch(() => {})
  }

  return {
    chunk(chunk) {
      if (chunk.kind === 'text' || chunk.kind === 'thinking') chars += chunk.text.length
      else if (chunk.kind === 'input') chars += chunk.json.length
      else return
      est = Math.round(chars / CHARS_PER_TOKEN)
      const want = TokenStream.particlesFor(est)
      if (want > emitted) {
        stream.emit('output', want - emitted)
        emitted = want
        animate($)
      }
      if (est - flushed >= LIVE_STEP) flush()
    },

    close() {
      const back = flushed
      void update($, live, l => ({
        active: Math.max(0, l.active - 1),
        outEst: Math.max(0, l.outEst - back),
      })).catch(() => {})
    },

    async end(r) {
      const u = r.usage
      if (!u) return
      const s: Sample = {
        at: await $.clock.now(),
        input: u.input_tokens,
        cacheRead: u.cache_read_input_tokens,
        cacheWrite: u.cache_creation_input_tokens,
        output: u.output_tokens,
        model: u.model,
        isAgent: e.agentId !== undefined,
      }
      if (!shownInbound) {
        stream.emit('cacheRead', TokenStream.particlesFor(s.cacheRead))
        stream.emit('cacheWrite', TokenStream.particlesFor(s.cacheWrite))
        stream.emit('input', TokenStream.particlesFor(s.input))
      }
      stream.emit('output', TokenStream.particlesFor(s.output) - emitted)
      animate($)
      await update($, samples, list => [...list, s].slice(-KEEP))
      await update($, totals, t => addTotals(t, { ...s, requests: 1 }), { lasts: 'transcript' })
      try {
        const key = dayKey(s.at)
        const prev = ((await $.store.get(key)) as Totals | undefined) ?? ZERO
        await $.store.set(key, addTotals(prev, { ...s, requests: 1 }))
      } catch {
        // the daily tally is a nicety
      }
      await refreshStatus($)
    },
  }
}

export function installTokens(on: On) {
  // Context fill and cost, pushed by the engine after each turn.
  on('session.measure', async ($, e, next) => {
    await update($, meter, m => ({
      contextTokens: e.context.tokens ?? m.contextTokens,
      contextWindow: e.context.window || m.contextWindow,
      contextPercent: e.context.percent ?? m.contextPercent,
      usd: e.cost?.usd ?? m.usd,
    }))
    if (e.cost) await noteCost($, e.cost.usd)
    await refreshStatus($)
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: TOKENS_PANE }, async ($, e) => {
    const els = $.ui.resolve(e)
    const { Box, Text, Button } = els
    const list = await read($, samples)
    const t = await read($, totals)
    const m = await read($, meter)
    const lv = await read($, live)
    const sp = await read($, spent)
    const day = await today($)

    const cols = Math.max(20, (e.props.bodyColumns ?? 40) - 2)
    const barW = Math.max(10, cols - 2)
    const total = sumOf(t)

    // Composition bar: how this session's tokens split by kind.
    const parts = [
      { n: t.input, color: COLORS.input },
      { n: t.cacheRead, color: COLORS.cacheRead },
      { n: t.cacheWrite, color: COLORS.cacheWrite },
      { n: t.output, color: COLORS.output },
    ]
    const widths = parts.map(p => (total > 0 ? Math.round((p.n / total) * barW) : 0))
    const drift = barW - widths.reduce((a, b) => a + b, 0)
    if (total > 0) {
      const big = widths.indexOf(Math.max(...widths))
      widths[big] = Math.max(0, (widths[big] ?? 0) + drift)
    }

    const pct = Math.max(0, Math.min(100, m.contextPercent))
    const filled = Math.round((pct / 100) * barW)
    const ctxColor = pct >= 85 ? COLORS.warn : pct >= 60 ? COLORS.cacheWrite : COLORS.input

    // Rate over the last five minutes.
    const now = await $.clock.now()
    const recent = list.filter(s => now - s.at <= 5 * 60_000)
    const recentTokens = recent.reduce((n, s) => n + s.input + s.cacheWrite + s.output, 0)
    const spanMin = recent.length > 0 ? Math.max(1, (now - (recent[0]?.at ?? now)) / 60_000) : 1
    const outRate = recent.reduce((n, s) => n + s.output, 0) / spanMin

    const spark = list.slice(-barW)
    const last = list[list.length - 1]

    // The particle canvas: the terminal is the one surface with a Raster.
    const Raster = 'Raster' in els ? els.Raster : undefined
    if (Raster) stream.resize(cols)
    const replay = () => {
      for (const s of list.slice(-5)) {
        stream.feed({ input: s.input, cacheRead: s.cacheRead, cacheWrite: s.cacheWrite, output: s.output })
        animate($)
      }
    }

    return (
      <Box flexDirection="column">
        {Raster && (
          <Box flexDirection="column">
            <Raster key={CANVAS} columns={cols} rows={ROWS} cells={stream.cells()} />
            <Box flexDirection="row" justifyContent="space-between">
              <Text dimColor>
                <Text color={COLORS.input}>●</Text> in <Text color={COLORS.cacheRead}>●</Text> cache{' '}
                <Text color={COLORS.cacheWrite}>●</Text> write → model → <Text color={COLORS.output}>●</Text> out
              </Text>
              {list.length > 0 && <Button plain hotkey="r" label="replay" dimColor onPress={replay} />}
            </Box>
            <Text> </Text>
          </Box>
        )}
        <Text bold>
          {fmt(total + lv.outEst)} tokens · {t.requests} requests
        </Text>
        {lv.active > 0 && <Text color={COLORS.output}>● streaming · ~{fmt(lv.outEst)} output tokens so far</Text>}
        <Box flexDirection="row">
          {total === 0 ? (
            <Text dimColor>{'░'.repeat(barW)}</Text>
          ) : (
            parts.map((p, i) => <Text color={p.color}>{'█'.repeat(widths[i] ?? 0)}</Text>)
          )}
        </Box>
        <Text color={COLORS.input}>■ input        {fmt(t.input)}</Text>
        <Text color={COLORS.cacheRead}>■ cache read   {fmt(t.cacheRead)}</Text>
        <Text color={COLORS.cacheWrite}>■ cache write  {fmt(t.cacheWrite)}</Text>
        <Text color={COLORS.output}>■ output       {fmt(t.output + lv.outEst)}</Text>
        <Text> </Text>
        <Text bold>Context window</Text>
        {m.contextWindow > 0 ? (
          <Box flexDirection="column">
            <Box flexDirection="row">
              <Text color={ctxColor}>{'█'.repeat(filled)}</Text>
              <Text dimColor>{'░'.repeat(barW - filled)}</Text>
            </Box>
            <Text>
              {pct}% · {fmt(m.contextTokens)} / {fmt(m.contextWindow)}
            </Text>
          </Box>
        ) : (
          <Text dimColor>No reading yet.</Text>
        )}
        <Text> </Text>
        <Text bold>Per request (context sent)</Text>
        {spark.length === 0 ? (
          <Text dimColor>Waiting for the first request…</Text>
        ) : (
          <Text color={COLORS.cacheRead}>{sparkline(spark.map(s => s.input + s.cacheRead + s.cacheWrite))}</Text>
        )}
        <Text bold>Per request (output)</Text>
        {spark.length === 0 ? (
          <Text dimColor>—</Text>
        ) : (
          <Text color={COLORS.output}>{sparkline(spark.map(s => s.output))}</Text>
        )}
        <Text> </Text>
        <Text>
          Rate (5 min): {fmt(outRate)} out/min · {fmt(recentTokens / spanMin)} new/min
        </Text>
        {last && (
          <Text dimColor>
            Last: {last.model}
            {last.isAgent ? ' (subagent)' : ''} · in {fmt(last.input + last.cacheRead + last.cacheWrite)} · out{' '}
            {fmt(last.output)}
          </Text>
        )}
        <Text>Cost ≈ ${(sp.base + sp.seen).toFixed(2)} (estimate)</Text>
        <Text dimColor>
          Today, all sessions: {fmt(sumOf(day))} · {day.requests} requests
        </Text>
      </Box>
    )
  })
}
