import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { ServerConfig, ServerState } from '../types'
import { accountsAct, accountsSnapshot, openAccounts, refreshAccounts, watchAccountsOnWeb } from './accounts'
import { agentsAct, agentsSnapshot, commandsSnapshot, openAgents } from './agents'
import { buildsSnapshot, openBuilds } from './builds'
import { diffSnapshot } from './diff'
import { eventsSnapshot } from './events'
import { errorText } from './shared'
import type { ActionResult, On } from './shared'
import { openTokens, tokensSnapshot } from './tokens'

export const SERVER_PANE = 'ultraview'
const DEFAULT_PORT = 4777
// How often the web page's copy of everything is brought up to date while someone looks.
const PUSH_MS = 250

const DEFAULTS: ServerConfig = { enabled: true, expose: false, port: DEFAULT_PORT, pin: '', allow: [], https: false }

const config = atom({ plugin: 'ultraview', key: 'config' } as const, DEFAULTS, { shape: 'config-1' })
const server = atom(
  { plugin: 'ultraview', key: 'server' } as const,
  { status: 'off', port: 0, urls: [], fingerprint: '', clients: 0, error: '' } as ServerState,
  { shape: 'server-2' },
)

/** An IPv4 or IPv6 address, or an IPv4 range like 192.168.1.0/24. */
export function isAddress(text: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(\/(\d{1,2}))?$/.exec(text)
  if (v4) return v4.slice(1, 5).every(n => Number(n) <= 255) && (v4[6] === undefined || Number(v4[6]) <= 32)
  return /^[0-9a-f:]+$/i.test(text) && text.includes(':')
}

// ---------- the server process ----------

type Child = Awaited<ReturnType<EngineInterface['process']['open']>>['token']

// One server per session, in module variables: a reload ends the child with the module.
let child: Child | undefined
// Each part as last sent, so a push carries only what changed.
const lastSent = new Map<string, string>()
let pushTimer: { cancel: () => void } | undefined

async function send($: EngineInterface, message: object) {
  if (!child) return
  try {
    await $.process.send({ token: child, text: JSON.stringify(message) + '\n' })
  } catch {
    // The server has gone; its read loop reports why.
  }
}

async function sendConfig($: EngineInterface) {
  const c = await read($, config)
  const secret = (await $.store.get('secret')) as string | undefined
  const sessionId = await $.session.id()
  // The certificate for HTTPS mode is kept beside the plugin's other data.
  const dataDir = (await $.process.hookEnv()).CLAUDE_PLUGIN_DATA
  await send($, { t: 'config', expose: c.expose, port: c.port, pin: c.pin, allow: c.allow, https: c.https, secret, sessionId, dataDir })
}

/** One part of the page's state; a part that fails says why rather than taking the rest down. */
async function part(read: Promise<unknown>) {
  try {
    return await read
  } catch (err) {
    return { error: errorText(err) }
  }
}

async function snapshot($: EngineInterface) {
  const c = await read($, config)
  const s = await read($, server)
  return {
    tokens: await part(tokensSnapshot($)),
    accounts: await part(accountsSnapshot($)),
    agents: await part(agentsSnapshot($)),
    commands: await part(commandsSnapshot($)),
    builds: await part(buildsSnapshot($)),
    diff: await part(diffSnapshot($)),
    server: { expose: c.expose, hasPin: c.pin !== '', allow: c.allow, urls: s.urls, clients: s.clients },
  }
}

/** Sends the parts that changed since the last push, and nothing when none did. */
async function push($: EngineInterface) {
  // A slow read skips a tick rather than piling pushes up.
  if (isPushing) return
  isPushing = true
  try {
    const changed: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(await snapshot($))) {
      const text = JSON.stringify(value)
      if (lastSent.get(key) === text) continue
      lastSent.set(key, text)
      changed[key] = value
    }
    if (Object.keys(changed).length > 0) await send($, { t: 'state', data: changed })
  } finally {
    isPushing = false
  }
}
let isPushing = false

/** An action taken on the web page, answered with what came of it. */
async function onAction($: EngineInterface, id: number, name: string, action: string, args: Record<string, unknown>) {
  let result: ActionResult
  try {
    result =
      name === 'accounts'
        ? await accountsAct($, action, args ?? {})
        : name === 'agents'
          ? await agentsAct($, action, args ?? {})
          : { ok: false, note: `Nothing to do in ${name}.` }
  } catch (err) {
    result = { ok: false, note: errorText(err) }
  }
  await send($, { t: 'result', id, ...result })
  await push($)
}

/** Keeps the page's copy fresh while anyone has it open, and stops when nobody does. */
function clientsChanged($: EngineInterface, n: number) {
  watchAccountsOnWeb(n > 0)
  if (n > 0 && !pushTimer) {
    // Fresh account figures for someone who just opened the page.
    void refreshAccounts($)
    pushTimer = $.clock.every(PUSH_MS, () => void push($))
    void push($)
  } else if (n === 0 && pushTimer) {
    pushTimer.cancel()
    pushTimer = undefined
  }
}

/** Lines from the server, as they come; a line may arrive in pieces. */
async function listen($: EngineInterface, token: Child) {
  let pending = ''
  let lastError = ''
  // The server's own code changed (an update): it closes itself, and is started again from the new code.
  let isStale = false
  for (;;) {
    let piece
    try {
      piece = await $.process.read({ token })
    } catch {
      break
    }
    if ('exit' in piece) break
    if (!('text' in piece)) continue
    if (piece.stream === 'stderr') {
      lastError = piece.text.trim().split('\n').pop() ?? lastError
      continue
    }
    pending += piece.text
    let nl: number
    while ((nl = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, nl)
      pending = pending.slice(nl + 1)
      let m: any
      try {
        m = JSON.parse(line)
      } catch {
        continue
      }
      if (m.t === 'listening') {
        await update($, server, (s): ServerState => ({ ...s, status: 'listening', port: m.port, urls: m.urls, fingerprint: String(m.fingerprint || ''), error: '' }))
      } else if (m.t === 'error') {
        await update($, server, (s): ServerState => ({ ...s, status: 'error', error: String(m.message) }))
      } else if (m.t === 'clients') {
        await update($, server, (s): ServerState => ({ ...s, clients: m.n }))
        clientsChanged($, m.n)
      } else if (m.t === 'secret') {
        // Kept so the devices signed in stay signed in when the server starts again.
        await $.store.set('secret', String(m.secret))
      } else if (m.t === 'action') {
        void onAction($, m.id, m.section, m.action, m.args)
      } else if (m.t === 'stale') {
        isStale = true
      }
    }
  }
  if (child === token) {
    child = undefined
    pushTimer?.cancel()
    pushTimer = undefined
    if (isStale) return start($)
    await update($, server, (s): ServerState => ({
      ...s,
      status: s.status === 'off' ? 'off' : 'error',
      clients: 0,
      error: s.status === 'off' ? '' : lastError || 'The web server stopped.',
    }))
  }
}

async function start($: EngineInterface) {
  if (child) return
  lastSent.clear()
  await update($, server, (s): ServerState => ({ ...s, status: 'starting', error: '', urls: [] }))
  try {
    const opened = await $.process.open({ argv: ['node', `${$.plugin.root}/server/server.js`] })
    child = opened.token
  } catch (err) {
    await update($, server, (s): ServerState => ({
      ...s,
      status: 'error',
      error: `Could not start Node.js (${errorText(err)}). Ultraview's web page needs Node.js on the PATH.`,
    }))
    return
  }
  void listen($, child)
  await sendConfig($)
}

async function stop($: EngineInterface) {
  await update($, server, (s): ServerState => ({ ...s, status: 'off', clients: 0, urls: [], error: '' }))
  const token = child
  child = undefined
  pushTimer?.cancel()
  pushTimer = undefined
  // Not awaited: closing waits for the server to exit, and a button gets only ten seconds.
  if (token) void $.process.close({ token }).catch(() => {})
}

// ---------- settings ----------

async function setConfig($: EngineInterface, change: (c: ServerConfig) => ServerConfig) {
  const next = change(await read($, config))
  await update($, config, () => next)
  await $.store.set('config', next)
  if (next.enabled && !child) await start($)
  else if (!next.enabled && child) await stop($)
  else await sendConfig($)
}

async function askPin($: EngineInterface) {
  const random = String(Math.floor(100000 + Math.random() * 900000))
  let answer: string
  try {
    answer = await $.ui.ask('What PIN should the web page ask for? Type your own under Other.', {
      options: ['Cancel', `Use ${random}`],
      header: 'PIN',
    })
  } catch {
    return
  }
  if (answer === 'Cancel') return
  const pin = answer === `Use ${random}` ? random : answer.trim()
  if (pin.length < 4 || pin.length > 64) {
    $.ui.toast('A PIN needs 4 to 64 characters.')
    return
  }
  await setConfig($, c => ({ ...c, pin }))
  $.ui.toast(`PIN set to ${pin}.`)
}

/** The range of the first network address the server listens on, like 192.168.1.0/24. */
function localRange(urls: string[]): string | undefined {
  for (const url of urls) {
    const m = /^http:\/\/(\d+)\.(\d+)\.(\d+)\.\d+:/.exec(url)
    if (m && m[1] !== '127') return `${m[1]}.${m[2]}.${m[3]}.0/24`
  }
  return undefined
}

async function addAddress($: EngineInterface, given?: string) {
  let address = given?.trim()
  if (!address) {
    const range = localRange((await read($, server)).urls)
    try {
      address = (
        await $.ui.ask('Which address may open the web page? Type an address or range under Other.', {
          options: ['Cancel', ...(range ? [`Everyone on ${range}`] : [])],
          header: 'Allow',
        })
      ).trim()
    } catch {
      return
    }
    if (address === 'Cancel') return
    if (range && address === `Everyone on ${range}`) address = range
  }
  if (!isAddress(address)) {
    $.ui.toast(`"${address}" is not an IP address or IPv4 range.`)
    return
  }
  const to = address
  await setConfig($, c => ({ ...c, allow: c.allow.includes(to) ? c.allow : [...c.allow, to] }))
}

function removeAddress($: EngineInterface, address: string) {
  return setConfig($, c => ({ ...c, allow: c.allow.filter(a => a !== address) }))
}

function openServerPane($: EngineInterface) {
  return $.ui.open({ id: SERVER_PANE, title: 'Ultraview', focus: true })
}

/** Registers the command, and serves the web page if the settings say to. */
export async function startWeb($: EngineInterface) {
  await $.command.register({
    name: 'ultraview',
    description:
      'Open the Ultraview control pane (args: tokens | accounts | agents | builds | open | start | stop | expose on|off | https on|off | pin <pin>|off | allow <ip> | deny <ip>)',
  })
  const stored = (await $.store.get('config')) as Partial<ServerConfig> | undefined
  await update($, config, () => ({ ...DEFAULTS, ...stored }))
  child = undefined
  if ((await read($, config)).enabled) await start($)
}

/** The other panes, by name, as the command and the control pane open them. */
async function openPane($: EngineInterface, name: string) {
  if (name === 'tokens') await openTokens($)
  else if (name === 'accounts') await openAccounts($)
  else if (name === 'agents') await openAgents($)
  else if (name === 'builds') await openBuilds($)
}

const PANES = [
  { name: 'tokens', label: 'Tokens', hotkey: '1' },
  { name: 'accounts', label: 'Accounts', hotkey: '2' },
  { name: 'agents', label: 'Agents', hotkey: '3' },
  { name: 'builds', label: 'Builds', hotkey: '4' },
]

/** The pane and command that manage the web page. */
export function installWeb(on: On) {
  on('command.run', { command: 'ultraview' }, async ($, e) => {
    const [word = '', ...rest] = e.args.trim().split(/\s+/)
    const arg = rest.join(' ')
    const pane = PANES.find(p => p.name === word.toLowerCase())
    if (pane) {
      await openPane($, pane.name)
      return { text: `${pane.label} pane opened.` }
    }
    switch (word.toLowerCase()) {
      case '':
        await openServerPane($)
        return { text: 'Ultraview opened.' }
      case 'open':
        if (!child) return { text: 'The web server is not running: /ultraview start' }
        await send($, { t: 'open' })
        return { text: 'Opening the dashboard in your browser.' }
      case 'start':
        await setConfig($, c => ({ ...c, enabled: true }))
        return { text: 'Web server starting.' }
      case 'stop':
        await setConfig($, c => ({ ...c, enabled: false }))
        return { text: 'Web server stopped.' }
      case 'expose': {
        const expose = arg === 'on' || arg === 'true' || arg === 'yes'
        await setConfig($, c => ({ ...c, expose }))
        return { text: expose ? 'The dashboard is open to your network.' : 'The dashboard is open to this computer only.' }
      }
      case 'https': {
        const https = arg === 'on' || arg === 'true' || arg === 'yes'
        await setConfig($, c => ({ ...c, https }))
        return { text: https ? 'Serving over HTTPS: accept the certificate warning once on each device.' : 'Serving over plain HTTP.' }
      }
      case 'pin':
        if (arg === '') {
          await askPin($)
          return { text: 'PIN updated.' }
        }
        if (arg === 'off' || arg === 'clear') {
          await setConfig($, c => ({ ...c, pin: '' }))
          return { text: 'PIN cleared.' }
        }
        if (arg.length < 4 || arg.length > 64) return { text: 'A PIN needs 4 to 64 characters.' }
        await setConfig($, c => ({ ...c, pin: arg }))
        return { text: 'PIN set.' }
      case 'allow':
        await addAddress($, arg)
        return { text: `Allowed: ${(await read($, config)).allow.join(', ') || 'any address'}` }
      case 'deny':
        await removeAddress($, arg)
        return { text: `Allowed: ${(await read($, config)).allow.join(', ') || 'any address'}` }
      default:
        return { text: `Unknown: ${word}. Try /ultraview, /ultraview tokens, /ultraview expose on, /ultraview pin 1234.` }
    }
  })

  on('ui.render', { component: 'Pane', requestId: SERVER_PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const c = await read($, config)
    const s = await read($, server)
    const listening = s.status === 'listening'
    const local = s.urls.find(u => u.includes('localhost'))
    const network = s.urls.filter(u => !u.includes('localhost') && !u.includes('127.0.0.1'))
    const isOpenToAll = c.expose && c.pin === '' && c.allow.length === 0

    const look =
      s.status === 'listening'
        ? { icon: '●', color: 'success', word: 'Serving' }
        : s.status === 'starting'
          ? { icon: '◌', color: 'suggestion', word: 'Starting' }
          : s.status === 'error'
            ? { icon: '✗', color: 'error', word: 'Stopped with an error' }
            : { icon: '○', color: 'inactive', word: 'Off' }

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text>
            <Text color={look.color} bold>{`${look.icon} ${look.word}`}</Text>
            {listening ? <Text dimColor>{`  ·  ${s.clients} viewer${s.clients === 1 ? '' : 's'}`}</Text> : null}
          </Text>
          {s.error ? <Text color="error">{s.error}</Text> : null}
          {listening && local ? <Text>{`This computer:  ${local}`}</Text> : null}
          {listening && c.expose
            ? network.map(u => <Text>{`Your network:   ${u}`}</Text>)
            : null}
          <Box flexDirection="row" gap={3}>
            <Button label={c.enabled ? 'stop' : 'start'} hotkey="s" plain onPress={() => void setConfig($, x => ({ ...x, enabled: !x.enabled }))} />
            {listening ? <Button label="open in browser" hotkey="o" plain onPress={() => void send($, { t: 'open' })} /> : null}
          </Box>
        </Box>

        <Box flexDirection="column">
          <Text bold>Network</Text>
          <Text>
            {c.expose ? 'Open to your network' : 'This computer only'}
            <Text dimColor>{c.expose ? '  (other devices can connect)' : '  (nothing else can connect)'}</Text>
          </Text>
          <Button
            label={c.expose ? 'keep to this computer' : 'expose to network'}
            hotkey="e"
            plain
            onPress={() => void setConfig($, x => ({ ...x, expose: !x.expose }))}
          />
          <Text>
            {c.https ? 'HTTPS' : 'HTTP'}
            <Text dimColor>{c.https ? '  (own certificate: accept its warning once per device; the microphone works everywhere)' : '  (the microphone works only on this computer)'}</Text>
          </Text>
          {c.https && s.fingerprint ? <Text dimColor>{`Certificate SHA-256: ${s.fingerprint}`}</Text> : null}
          <Button label={c.https ? 'use plain HTTP' : 'use HTTPS'} hotkey="h" plain onPress={() => void setConfig($, x => ({ ...x, https: !x.https }))} />
          {isOpenToAll ? (
            <Text color="warning">⚠ Anyone on your network can see and control this session. Set a PIN or allow only some addresses.</Text>
          ) : null}
        </Box>

        <Box flexDirection="column">
          <Text bold>PIN</Text>
          <Text>
            {c.pin ? `Set (${'•'.repeat(c.pin.length)})` : 'None'}
            <Text dimColor>  asked of every device but this computer</Text>
          </Text>
          <Box flexDirection="row" gap={3}>
            <Button label={c.pin ? 'change PIN' : 'set PIN'} hotkey="p" plain onPress={() => void askPin($)} />
            {c.pin ? <Button label="clear PIN" hotkey="x" plain onPress={() => void setConfig($, x => ({ ...x, pin: '' }))} /> : null}
          </Box>
        </Box>

        <Box flexDirection="column">
          <Text bold>Allowed addresses</Text>
          {c.allow.length === 0 ? (
            <Text dimColor>Any address on your network (this computer is always let in).</Text>
          ) : (
            c.allow.map(a => (
              <Box flexDirection="row" gap={2}>
                <Text>{a}</Text>
                <Button key={`deny-${a}`} label="remove" plain dimColor onPress={() => void removeAddress($, a)} />
              </Box>
            ))
          )}
          <Button label="add address" hotkey="a" plain onPress={() => void addAddress($)} />
        </Box>

        <Box flexDirection="column">
          <Text bold>Panes</Text>
          <Box flexDirection="row" gap={3} flexWrap="wrap">
            {PANES.map(p => (
              <Button key={`open-${p.name}`} label={p.label} hotkey={p.hotkey} plain onPress={() => void openPane($, p.name)} />
            ))}
          </Box>
        </Box>
      </Box>
    )
  })
}

/** Ends the server when the session does. */
export function installStop(on: On) {
  on('session.end', async ($, e, next) => {
    if (child) await stop($)
    return next(e)
  })
}
