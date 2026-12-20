#!/usr/bin/env node
// Ultraview's web server. The mod starts it and talks to it over its pipes,
// one JSON message a line: the mod sends the settings ("config"), the
// dashboard's state ("state"), action results ("result") and "open"; the
// server sends where it listens ("listening"), "error", how many pages are
// open ("clients") and the actions people take on the page ("action").
'use strict'

const http = require('http')
const https = require('https')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawn } = require('child_process')
const { certificateFor } = require('./cert')

const PUBLIC = path.join(__dirname, 'public')
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
}
const COOKIE = 'ultraview'
// Ports tried after the one asked for, when another program (or another session) has it.
const PORT_TRIES = 10
// Wrong PINs one address may try in a window before it is turned away.
const LOGIN_TRIES = 5
const LOGIN_WINDOW_MS = 10 * 60 * 1000
const ACTION_TIMEOUT_MS = 120 * 1000
const BODY_MAX = 64 * 1024

let config = { expose: false, port: 4777, pin: '', allow: [] }
let state = {}
let server = null
let listening = { host: '', port: 0, https: false }
// Signs the sign-in cookie; the mod keeps it, so a sign-in outlasts a restart of this server.
let secret = ''
let sessionNow = '' // this session's id, for its pasted pictures
const failures = new Map()
const streams = new Set()
const waiting = new Map()
let nextAction = 1

const say = message => process.stdout.write(JSON.stringify(message) + '\n')

// ---------- addresses ----------

// ---------- the session's name ----------

// Claude Code writes the session's name into its transcript: a name the
// person gave it (`custom-title`) wins over one it made up (`ai-title`).
// Transcripts grow to hundreds of megabytes, so only the end is read each
// time; the whole file once, should the end not name it.
const TITLE_MS = 5000
const TAIL_BYTES = 4 * 1024 * 1024
let titleFile = ''
let title = ''
let titleTimer = null

function findTranscript(id) {
  const root = path.join(os.homedir(), '.claude', 'projects')
  try {
    for (const dir of fs.readdirSync(root)) {
      const file = path.join(root, dir, `${id}.jsonl`)
      if (fs.existsSync(file)) return file
    }
  } catch {}
  return ''
}

/** The newest name in some transcript text: the person's own if any, else the made-up one. */
function titleIn(text) {
  const custom = [...text.matchAll(/"type":"custom-title","customTitle":"((?:[^"\\]|\\.)*)"/g)].pop()
  const made = [...text.matchAll(/"type":"ai-title","aiTitle":"((?:[^"\\]|\\.)*)"/g)].pop()
  const raw = custom?.[1] ?? made?.[1]
  if (raw === undefined) return ''
  try {
    return JSON.parse(`"${raw}"`)
  } catch {
    return raw
  }
}

function setTitle(next) {
  if (!next || next === title) return
  title = next
  state = { ...state, session: { title } }
  broadcast(`data: ${JSON.stringify({ session: { title } })}\n\n`)
}

function readTitle() {
  if (!titleFile) return
  fs.stat(titleFile, (err, st) => {
    if (err) return
    const start = Math.max(0, st.size - TAIL_BYTES)
    const chunks = []
    fs.createReadStream(titleFile, { start })
      .on('data', c => chunks.push(c))
      .on('error', () => {})
      .on('end', () => {
        const found = titleIn(Buffer.concat(chunks).toString('utf8'))
        if (found) setTitle(found)
        else if (!title && start > 0) readWholeTitle()
      })
  })
}

function readWholeTitle() {
  let carry = ''
  let found = ''
  fs.createReadStream(titleFile, { encoding: 'utf8' })
    .on('data', c => {
      const text = carry + c
      const cut = text.lastIndexOf('\n')
      found = titleIn(text.slice(0, cut + 1)) || found
      carry = text.slice(cut + 1)
    })
    .on('error', () => {})
    .on('end', () => setTitle(titleIn(carry) || found))
}

/**
 * A picture pasted into this session's prompt, by its number: Claude Code
 * keeps them as <temp>/claude/<folder>/<session id>/images/<n>.png. Null when
 * it is not there (pasted in another session, or cleaned up since).
 */
function pastedImage(n) {
  if (!/^[\w-]+$/.test(sessionNow) || !/^\d{1,6}$/.test(n)) return null
  const root = path.join(os.tmpdir(), 'claude')
  let folders = []
  try {
    folders = fs.readdirSync(root)
  } catch {
    return null
  }
  for (const f of folders) {
    const file = path.join(root, f, sessionNow, 'images', `${n}.png`)
    if (fs.existsSync(file)) return file
  }
  return null
}

const PASTE_MAX = 20 * 1024 * 1024
const PICTURE_TYPES = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
const pasteDir = () => path.join(config.dataDir || path.join(os.tmpdir(), 'ultraview'), 'pastes')

/** The picture's kind by its first bytes, never by what the browser said; null for anything else. */
function pictureType(b) {
  if (b.length > 8 && b.readUInt32BE(0) === 0x89504e47) return 'png'
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg'
  if (b.length > 6 && b.toString('latin1', 0, 4) === 'GIF8') return 'gif'
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  return null
}

function watchTitle(sessionId) {
  if (/^[\w-]+$/.test(sessionId || '')) sessionNow = sessionId
  if (!/^[\w-]+$/.test(sessionId || '') || titleFile.endsWith(`${sessionId}.jsonl`)) return
  titleFile = findTranscript(sessionId)
  clearInterval(titleTimer)
  readTitle()
  titleTimer = setInterval(readTitle, TITLE_MS)
  titleTimer.unref()
}

const bare = ip => (ip || '').replace(/^::ffff:/, '')
const isLoopback = ip => ip === '::1' || /^127\./.test(ip)

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number)
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
}

function matches(ip, rule) {
  const range = /^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/.exec(rule)
  if (range) {
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return false
    const bits = Number(range[2])
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0
    return (ipv4ToInt(ip) & mask) === (ipv4ToInt(range[1]) & mask)
  }
  return ip.toLowerCase() === rule.toLowerCase()
}

/** This computer's own addresses, IPv4 first. */
function ownAddresses() {
  const out = []
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (!a.internal) out.push({ address: a.address, v4: a.family === 'IPv4' || a.family === 4 })
  }
  return out.sort((a, b) => Number(b.v4) - Number(a.v4)).map(a => a.address)
}

/**
 * The Host a page asked for must be this computer, so a web site elsewhere
 * cannot point a name of its own at it (DNS rebinding) and read the page
 * through the visitor's browser.
 */
function isOwnHost(host) {
  if (!host) return false
  const name = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase()
  if (name === 'localhost' || name === '127.0.0.1' || name === '::1') return true
  if (name === os.hostname().toLowerCase() || name === `${os.hostname().toLowerCase()}.local`) return true
  return ownAddresses().some(a => a.toLowerCase() === name)
}

// ---------- requests ----------

function cookies(req) {
  const out = {}
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim())
  }
  return out
}

function send(res, status, body, type = 'application/json; charset=utf-8', headers = {}) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
    ...headers,
  })
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
}

function readBody(req) {
  return readBytes(req, BODY_MAX).then(b => JSON.parse(b.toString('utf8') || '{}'))
}

function readBytes(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', c => {
      size += c.length
      if (size > max) {
        reject(new Error('too large'))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

const sameText = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest()
  const y = crypto.createHash('sha256').update(String(b)).digest()
  return crypto.timingSafeEqual(x, y)
}

/**
 * A sign-in cookie: a random part and its signature under the secret and the
 * current PIN, so a new PIN signs every device out with nothing stored here.
 */
function signature(nonce) {
  return crypto.createHmac('sha256', secret).update(`${nonce}:${config.pin}`).digest('hex')
}

function newToken() {
  const nonce = crypto.randomBytes(16).toString('hex')
  return `${nonce}.${signature(nonce)}`
}

function validToken(token) {
  const [nonce, sig] = String(token || '').split('.')
  return !!nonce && !!sig && sameText(sig, signature(nonce))
}

/** Who may in, and whether they still owe the PIN. */
function admit(req) {
  const ip = bare(req.socket.remoteAddress)
  const local = isLoopback(ip)
  if (!isOwnHost(req.headers.host)) return { status: 403, why: 'This page answers only to this computer’s own names and addresses.' }
  if (!local && !config.expose) return { status: 403, why: 'The dashboard is not open to the network.' }
  if (!local && config.allow.length > 0 && !config.allow.some(rule => matches(ip, rule))) {
    return { status: 403, why: `${ip} is not on the allowed list.` }
  }
  const needsPin = !local && config.pin !== ''
  const signedIn = !needsPin || validToken(cookies(req)[COOKIE])
  return { status: 200, ip, needsPin, signedIn }
}

function tooManyTries(ip) {
  const now = Date.now()
  const list = (failures.get(ip) || []).filter(t => now - t < LOGIN_WINDOW_MS)
  failures.set(ip, list)
  return list.length >= LOGIN_TRIES
}

function broadcast(text) {
  for (const res of streams) res.write(text)
}

function countClients() {
  say({ t: 'clients', n: streams.size })
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x')
  const who = admit(req)
  if (who.status !== 200) return send(res, who.status, { error: who.why })

  const file = FILES[url.pathname]
  if (req.method === 'GET' && file) {
    return fs.readFile(path.join(PUBLIC, file[0]), (err, data) =>
      err ? send(res, 500, { error: 'missing file' }) : send(res, 200, data, file[1]),
    )
  }

  if (url.pathname === '/api/session' && req.method === 'GET') {
    return send(res, 200, { needsPin: who.needsPin, signedIn: who.signedIn })
  }

  if (url.pathname === '/api/login' && req.method === 'POST') {
    if (req.headers['x-ultraview'] !== '1') return send(res, 400, { error: 'bad request' })
    if (!who.needsPin) return send(res, 200, { ok: true })
    if (tooManyTries(who.ip)) return send(res, 429, { error: 'Too many wrong PINs. Try again in a few minutes.' })
    let body
    try {
      body = await readBody(req)
    } catch {
      return send(res, 400, { error: 'bad request' })
    }
    if (!sameText(body.pin ?? '', config.pin)) {
      failures.get(who.ip).push(Date.now())
      return send(res, 401, { error: 'Wrong PIN.' })
    }
    failures.delete(who.ip)
    return send(res, 200, { ok: true }, undefined, {
      'Set-Cookie': `${COOKIE}=${newToken()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${listening.https ? '; Secure' : ''}`,
    })
  }

  if (!who.signedIn) return send(res, 401, { error: 'PIN needed.' })

  if (url.pathname === '/api/events' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    })
    res.write(`data: ${JSON.stringify(state)}\n\n`)
    streams.add(res)
    countClients()
    const ping = setInterval(() => res.write(': ping\n\n'), 20000)
    req.on('close', () => {
      clearInterval(ping)
      streams.delete(res)
      countClients()
    })
    return
  }

  const image = /^\/api\/image\/(\d{1,6})$/.exec(url.pathname)
  if (image && req.method === 'GET') {
    const file = pastedImage(image[1])
    if (!file) return send(res, 404, { error: 'not found' })
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' })
    return fs.createReadStream(file).pipe(res)
  }

  // A picture pasted into the web page's message box, kept as a file Claude can read.
  if (url.pathname === '/api/paste' && req.method === 'POST') {
    if (req.headers['x-ultraview'] !== '1') return send(res, 400, { error: 'bad request' })
    let bytes
    try {
      bytes = await readBytes(req, PASTE_MAX)
    } catch {
      return send(res, 413, { error: 'The picture is over 20 MB.' })
    }
    const ext = pictureType(bytes)
    if (!ext) return send(res, 415, { error: 'Only PNG, JPEG, GIF and WebP pictures can be pasted.' })
    const name = `${crypto.randomBytes(9).toString('hex')}.${ext}`
    fs.mkdirSync(pasteDir(), { recursive: true })
    fs.writeFileSync(path.join(pasteDir(), name), bytes)
    return send(res, 200, { name, path: path.join(pasteDir(), name) })
  }

  const pasted = /^\/api\/paste\/([0-9a-f]{18}\.(png|jpg|gif|webp))$/.exec(url.pathname)
  if (pasted && req.method === 'GET') {
    const file = path.join(pasteDir(), pasted[1])
    if (!fs.existsSync(file)) return send(res, 404, { error: 'not found' })
    res.writeHead(200, { 'Content-Type': PICTURE_TYPES[pasted[2]], 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' })
    return fs.createReadStream(file).pipe(res)
  }

  if (url.pathname === '/api/action' && req.method === 'POST') {
    // A header a plain form or another site's page cannot send without asking first.
    if (req.headers['x-ultraview'] !== '1') return send(res, 400, { error: 'bad request' })
    let body
    try {
      body = await readBody(req)
    } catch {
      return send(res, 400, { error: 'bad request' })
    }
    const id = nextAction++
    const result = await new Promise(resolve => {
      const timer = setTimeout(() => {
        waiting.delete(id)
        resolve({ ok: false, note: 'Claude Code did not answer in time.' })
      }, ACTION_TIMEOUT_MS)
      waiting.set(id, r => {
        clearTimeout(timer)
        resolve(r)
      })
      say({ t: 'action', id, section: String(body.section || ''), action: String(body.action || ''), args: body.args || {} })
    })
    return send(res, 200, result)
  }

  send(res, 404, { error: 'not found' })
}

// ---------- listening ----------

const scheme = () => (listening.https ? 'https' : 'http')

function urlsFor(port) {
  const urls = [`${scheme()}://localhost:${port}`]
  if (config.expose) for (const a of ownAddresses()) urls.push(a.includes(':') ? `${scheme()}://[${a}]:${port}` : `${scheme()}://${a}:${port}`)
  return urls
}

/**
 * The certificate for HTTPS mode, naming this computer's names and addresses;
 * null, with the reason said, when it cannot be made.
 */
function tls() {
  try {
    const names = ['localhost', os.hostname(), `${os.hostname()}.local`].filter((n, i, all) => n && all.indexOf(n) === i)
    const ips = ['127.0.0.1', '::1', ...ownAddresses()].filter((a, i, all) => !a.includes('%') && all.indexOf(a) === i)
    return certificateFor(config.dataDir || path.join(os.tmpdir(), 'ultraview'), names, ips)
  } catch (err) {
    say({ t: 'error', message: `Could not make the HTTPS certificate: ${err.message}` })
    return null
  }
}

function listen() {
  const host = config.expose ? '0.0.0.0' : '127.0.0.1'
  const same = server && listening.host === host && listening.https === config.https && listening.port >= config.port && listening.port < config.port + PORT_TRIES
  if (same) return say({ t: 'listening', port: listening.port, urls: urlsFor(listening.port), https: listening.https })
  const old = server
  server = null
  for (const res of streams) res.end()
  streams.clear()
  const begin = () => tryPort(host, config.port, 0)
  if (old) old.close(begin)
  else begin()
}

function tryPort(host, port, tries) {
  const serve = (req, res) => {
    handle(req, res).catch(err => {
      process.stderr.write(`${err && err.stack ? err.stack : err}\n`)
      if (!res.headersSent) send(res, 500, { error: 'server error' })
    })
  }
  const cert = config.https ? tls() : null
  const isHttps = !!cert
  const s = isHttps ? https.createServer({ cert: cert.cert, key: cert.key }, serve) : http.createServer(serve)
  s.on('error', err => {
    if (err.code === 'EADDRINUSE' && tries + 1 < PORT_TRIES) return tryPort(host, port + 1, tries + 1)
    say({ t: 'error', message: `Could not listen on port ${port}: ${err.message}` })
  })
  s.listen(port, host, () => {
    server = s
    listening = { host, port, https: config.https && isHttps }
    say({ t: 'listening', port, urls: urlsFor(port), https: listening.https, fingerprint: cert ? cert.fingerprint : '' })
  })
}

function openBrowser() {
  const url = `${scheme()}://localhost:${listening.port}`
  const [cmd, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]]
  spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref()
}

// ---------- the mod's messages ----------

function onMessage(m) {
  if (m.t === 'config') {
    config = {
      expose: !!m.expose,
      port: Number(m.port) || 4777,
      pin: String(m.pin || ''),
      allow: Array.isArray(m.allow) ? m.allow.map(String) : [],
      https: !!m.https,
      dataDir: typeof m.dataDir === 'string' ? m.dataDir : '',
    }
    watchTitle(m.sessionId)
    if (/^[0-9a-f]{64}$/.test(m.secret || '')) secret = m.secret
    else if (!secret) {
      secret = crypto.randomBytes(32).toString('hex')
      say({ t: 'secret', secret })
    }
    // A changed rule applies to pages already open too: they connect again and are let in, or not, anew.
    for (const res of streams) res.end()
    streams.clear()
    countClients()
    listen()
  } else if (m.t === 'state') {
    // The mod sends only the parts that changed; a page that connects gets them all.
    state = { ...state, ...m.data }
    broadcast(`data: ${JSON.stringify(m.data)}\n\n`)
  } else if (m.t === 'result') {
    const resolve = waiting.get(m.id)
    waiting.delete(m.id)
    if (resolve) resolve({ ok: !!m.ok, note: String(m.note || '') })
  } else if (m.t === 'open') {
    if (listening.port) openBrowser()
  }
}

let pending = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', text => {
  pending += text
  let nl
  while ((nl = pending.indexOf('\n')) >= 0) {
    const line = pending.slice(0, nl)
    pending = pending.slice(nl + 1)
    try {
      onMessage(JSON.parse(line))
    } catch (err) {
      process.stderr.write(`bad message: ${err.message}\n`)
    }
  }
})
// The session ended or the mod reloaded: nothing is left to serve.
process.stdin.on('end', () => process.exit(0))

// This server's own code changed (an update, or an edit while developing):
// the mod reloads only for its hooks, so the server says it is out of date,
// lets go of its port and exits, and the mod starts it again from the new code.
// The page's event stream reconnects by itself.
let staleTimer = null
try {
  fs.watch(__dirname, (_, file) => {
    if (!/^(server|cert)\.js$/.test(file || '')) return
    clearTimeout(staleTimer)
    staleTimer = setTimeout(() => {
      say({ t: 'stale' })
      for (const res of streams) res.end()
      streams.clear()
      if (server) server.close(() => process.exit(0))
      else process.exit(0)
      setTimeout(() => process.exit(0), 3000).unref()
    }, 400)
  })
} catch {
  // No watching here: a change waits for the next reload.
}
