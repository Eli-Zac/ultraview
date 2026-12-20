import type { EngineInterface, Register, TurnStepChunk, TurnStepResult } from 'claude-code'

/** The hook adder `register` is handed. */
export type On = Parameters<Register>[0]

/** A result shown to whoever asked for an action, in the pane or on the web. */
export type ActionResult = { ok: boolean; note: string }

/**
 * What a section does along one model request. A mod hooks `turn.step` once,
 * so the register hook runs each section's watch: `chunk` for each piece as it
 * streams, `close` when the stream ends however it ends, `end` with the result.
 */
export type StepWatch = {
  chunk?: (chunk: TurnStepChunk) => void | Promise<void>
  close?: () => void
  end?: (result: TurnStepResult) => Promise<void>
}

/** A token count in a few characters: 950, 1.2k, 34k, 1.20M. */
export const fmt = (n: number): string => {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  if (n >= 1e4) return `${(n / 1e3).toFixed(0)}k`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`
  return String(Math.round(n))
}

/** Minutes and seconds, 12:05. */
export const clock = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** 45s, 3m05s, 1h02m. */
export const elapsed = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}

export const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()
export const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err))
