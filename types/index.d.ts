// ---------- tokens ----------

export type Sample = {
  at: number
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  model: string
  isAgent: boolean
}

export type Totals = {
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
  requests: number
}

export type Meter = {
  contextTokens: number
  contextWindow: number
  contextPercent: number
  usd: number
}

/** Cost over the whole conversation. The engine's own figure starts over
 *  when Claude Code restarts after a crash. */
export type Spent = {
  /** What earlier runs of Claude Code cost. */
  base: number
  /** The engine's latest figure for this run. */
  seen: number
}

export type Live = {
  /** Model requests streaming right now. */
  active: number
  /** Output tokens streamed so far across them, estimated from characters. */
  outEst: number
}

// ---------- accounts (cswap) ----------

export type UsageWindow = {
  pct: number
  countdown?: string
  resetsAt?: string
  clock?: string
  name?: string
}

export type Limits = {
  threshold: number
  weeklyThreshold: number | null
  models: string[]
}

export type Usage = {
  rejected?: object
  fiveHour?: UsageWindow
  sevenDay?: UsageWindow
  scoped?: UsageWindow[]
  spend?: { used: number; limit: number; pct: number; currency: string }
}

export type Account = {
  number: number
  email: string
  alias?: string
  active: boolean
  disabled?: boolean
  threshold?: number
  usageStatus: string
  usage: Usage | null
  lastGoodUsage?: Usage
  lastGoodAgeSeconds?: number
  plan?: { label: string }
}

export type AccountsView = {
  accounts: Account[]
  limits: Limits | null
  error: string
  note: string
  busy: string
  updatedAt: number
}

// ---------- agents ----------

export type LineKind = 'tool' | 'out' | 'err' | 'text' | 'think' | 'info'
export type BoardLine = { kind: LineKind; text: string }
export type AgentStatusWord = 'running' | 'waiting' | 'idle' | 'done' | 'failed' | 'killed'
export type AgentCard = {
  id: string
  description: string
  type: string
  model?: string
  status: AgentStatusWord
  startedAt: number
  endedAt?: number
  tools: number
  /** Tokens in the agent's latest model call: input (cached or not) plus output. */
  tokens?: number
  log: BoardLine[]
  live: string
  liveKind: 'text' | 'think' | 'none'
  /** When the current run began (it last went from idle to running); absent before the first. */
  runAt?: number
  /** Characters streamed in the current run, for the working line's token estimate. */
  streamed?: number
  /** Output tokens the API reported for the run's finished steps; `streamed` covers the step under way. */
  outDone?: number
  /** Tool calls under way now, oldest first: the tool's name, its one-line label and when it began. */
  tooling?: { tool: string; label: string; at: number }[]
  /** When the conversation began compacting; absent otherwise. */
  compactAt?: number
  /** Characters the summary has streamed so far, for the compacting line's token estimate. */
  compactChars?: number
}

// ---------- builds ----------

export type Build = {
  /** The tool call that ran it. */
  id: string
  /** The command, shortened, to name it. */
  label: string
  /** Where cargo's stderr is copied. */
  log: string
  startedAt: number
  /** Set once it has ended. */
  endedAt: number
  /** 'stopped': ended before cargo said how it went. */
  status: 'running' | 'ok' | 'failed' | 'stopped'
  /** The background task running it, for TaskStop. */
  taskId?: string
  /** Cargo's own bar: units done of all. */
  done: number
  total: number
  /** What it is building now. */
  building: string
  /** Crates that have been compiled. */
  compiled: number
  /** The end of the log, progress lines left out. */
  tail: string[]
  /** Where an Android build is: Rust, then the app (Gradle), then installing. */
  stage: 'rust' | 'app' | 'install' | 'installed'
  /** Gradle tasks run so far, while the app builds. */
  tasks: number
  /** Gradle's own log, for a build script that writes one beside it. */
  appLog: string
}

/** Which half of the builds pane a build shows in. */
export type Slot = 'phone' | 'pc'

/** The latest build of each kind. */
export type Builds = { phone: Build | null; pc: Build | null }

/** Each half's average build time in ms, over its latest successful builds; 0 for none. */
export type Averages = { phone: number; pc: number }

// ---------- the web server ----------

/** How the dashboard is served; kept in the store, across sessions. */
export type ServerConfig = {
  /** Serve the dashboard while a session runs. */
  enabled: boolean
  /** Listen on every network interface, not only this computer. */
  expose: boolean
  port: number
  /** Asked of every visitor but this computer; empty for none. */
  pin: string
  /** Addresses (or IPv4 ranges like 192.168.1.0/24) let in from the network; empty lets in any. */
  allow: string[]
  /** Serve over HTTPS with a certificate of its own, so other devices may use the microphone. */
  https: boolean
}

/** What the server process last said about itself. */
export type ServerState = {
  status: 'off' | 'starting' | 'listening' | 'error'
  port: number
  urls: string[]
  /** The SHA-256 fingerprint of the certificate served, for checking the browser's warning; empty over HTTP. */
  fingerprint: string
  clients: number
  error: string
}

declare module 'claude-code' {
  interface PluginState {
    ultraview: {
      /** The main conversation's own log, shown first among the agents on the web page. */
      main: Shaped<AgentCard>
      samples: Shaped<Sample[]>
      totals: Shaped<Totals>
      meter: Shaped<Meter>
      spent: Shaped<Spent>
      live: Shaped<Live>
      accounts: Shaped<AccountsView>
      accountsOpen: boolean
      agents: Shaped<AgentCard[]>
      /** Per agent id: the first wrapped line a scrolled-back card shows. Absent = following live output. */
      scrollTop: Record<string, number>
      /** Agent ids cleared with Clear completed; the tick doesn't bring these back while they stay finished. */
      dismissed: Record<string, true>
      builds: Shaped<Builds>
      buildNow: number
      averages: Averages
      config: Shaped<ServerConfig>
      server: Shaped<ServerState>
    }
  }
}
