'use strict'
// The dashboard page. State streams in from /api/events; each card is drawn
// again only when its own part of the state changed, so open diffs, scroll
// positions and half-typed messages stay put.

// ---------- helpers ----------

/** Makes an element. Text goes in as text, never as markup. */
function h(tag, attrs, ...children) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'class') el.className = v
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (k === 'style') el.style.cssText = v
    else el.setAttribute(k, v === true ? '' : v)
  }
  for (const c of children.flat(Infinity)) {
    if (c === undefined || c === null || c === false) continue
    el.append(c instanceof Node ? c : document.createTextNode(String(c)))
  }
  return el
}

function svg(tag, attrs, ...children) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag)
  for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v)
  for (const c of children.flat()) if (c) el.append(c)
  return el
}

const fmt = n => {
  n = Number(n) || 0
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  if (n >= 1e4) return `${(n / 1e3).toFixed(0)}k`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`
  return String(Math.round(n))
}

/**
 * A number whose digits roll vertically to each new value. `key` names the
 * figure: a pane is drawn afresh on each update, so the figure it showed last
 * is remembered by key and each digit rolls on from there.
 */
const rolled = new Map()
function roll(key, text) {
  text = String(text)
  const before = rolled.get(key) ?? text
  rolled.set(key, text)
  // Line the old text up with the new from the right, where the units are.
  const old = before.padStart(text.length).slice(-text.length)
  const moves = []
  const el = h('span', { class: 'roll' }, h('span', { class: 'sr-only' }, text))
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch < '0' || ch > '9') {
      el.append(h('span', { 'aria-hidden': 'true' }, ch))
      continue
    }
    const to = Number(ch)
    const from = old[i] >= '0' && old[i] <= '9' ? Number(old[i]) : to
    const strip = h('span', { class: 'roll-strip' }, [...'0123456789'].map(d => h('span', {}, d)))
    strip.style.setProperty('--d', from)
    el.append(h('span', { class: 'roll-digit', 'aria-hidden': 'true' }, strip))
    if (from !== to) moves.push([strip, to])
  }
  // Two frames: the first lays the digits out where they were, the second rolls them.
  if (moves.length) requestAnimationFrame(() => requestAnimationFrame(() => moves.forEach(([s, d]) => s.style.setProperty('--d', d))))
  return el
}

function toast(text, isBad) {
  const el = h('div', { class: `toast${isBad ? ' bad' : ''}` }, text)
  document.getElementById('toasts').append(el)
  setTimeout(() => el.remove(), 4500)
}

async function act(section, action, args, button) {
  if (button) button.disabled = true
  try {
    const res = await fetch('/api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ultraview': '1' },
      body: JSON.stringify({ section, action, args: args || {} }),
    })
    const r = await res.json()
    if (r.note || r.error) toast(r.note || r.error, !r.ok)
    return r
  } catch {
    toast('Could not reach Claude Code.', true)
    return { ok: false }
  } finally {
    if (button) button.disabled = false
  }
}

/**
 * Draws a card again, keeping what the person was in the middle of: text
 * typed into a field, which field had focus, open details and scroll spots.
 */
function redraw(id, build) {
  const body = document.querySelector(`#${id} .body`)
  const kept = new Map()
  for (const el of body.querySelectorAll('[data-keep]')) {
    kept.set(el.dataset.keep, {
      value: el.value,
      open: el.open,
      top: el.scrollTop,
      stuck: el.scrollHeight - el.scrollTop - el.clientHeight < 8,
      focused: el === document.activeElement,
    })
  }
  body.replaceChildren(build())
  for (const el of body.querySelectorAll('[data-keep]')) {
    const k = kept.get(el.dataset.keep)
    if (el.dataset.follow !== undefined && (!k || k.stuck)) {
      el.scrollTop = el.scrollHeight
      continue
    }
    if (!k) continue
    if (el.tagName === 'INPUT') el.value = k.value
    if (el.tagName === 'DETAILS') el.open = k.open
    el.scrollTop = k.top
    if (k.focused) el.focus()
  }
}

// ---------- tokens ----------

const KINDS = [
  ['input', 'Input', 'var(--input)'],
  ['cacheRead', 'Cache read', 'var(--cache-read)'],
  ['cacheWrite', 'Cache write', 'var(--cache-write)'],
  ['output', 'Output', 'var(--output)'],
]

function drawTokens(t) {
  if (!t || t.error) return h('div', { class: 'empty' }, t?.error || 'No figures yet.')
  const total = KINDS.reduce((n, [k]) => n + (t.totals[k] || 0), 0)
  const pct = Math.max(0, Math.min(100, t.meter.contextPercent || 0))
  const ctxColor = pct >= 85 ? 'var(--bad)' : pct >= 60 ? 'var(--warn)' : 'var(--input)'
  const recent = t.recent || []
  const max = Math.max(1, ...recent.map(r => r.sent + r.output))
  const w = 100 / Math.max(recent.length, 30)
  const chart = svg(
    'svg',
    { class: 'chart', viewBox: '0 0 100 64', preserveAspectRatio: 'none', role: 'img', 'aria-label': 'Tokens per request' },
    recent.map((r, i) => {
      const sent = (r.sent / max) * 62
      const out = (r.output / max) * 62
      const x = i * w
      const tip = svg('title', {})
      tip.textContent = `${r.model}${r.isAgent ? ' (subagent)' : ''}\nsent ${fmt(r.sent)} · out ${fmt(r.output)}`
      return svg(
        'g',
        {},
        tip,
        svg('rect', { x: x + w * 0.1, y: 64 - sent - out, width: w * 0.8, height: Math.max(0.5, sent), fill: '#87af87' }),
        svg('rect', { x: x + w * 0.1, y: 64 - out, width: w * 0.8, height: out, fill: '#af87d7' }),
      )
    }),
  )
  const todayTotal = KINDS.reduce((n, [k]) => n + (t.today[k] || 0), 0)
  const cacheHit = total > 0 ? Math.round(((t.totals.cacheRead || 0) / Math.max(1, total - (t.totals.output || 0))) * 100) : 0
  return h(
    'div',
    { class: 'stats' },
    h(
      'div',
      { class: 'pair' },
      box(
        'tokens',
        h('div', { class: 'huge' }, roll('tokens', fmt(total + (t.live.outEst || 0)))),
        h('div', { class: 'muted small' }, roll('requests', String(t.totals.requests)), ' requests'),
        // Always one line, so the boxes below never move as a reply starts and ends.
        t.live.active > 0
          ? h('div', { class: 'small streaming' }, '● streaming', t.live.outEst ? [' ~', roll('streaming', fmt(t.live.outEst)), ' out'] : null)
          : h('div', { class: 'small muted' }, '○ idle'),
      ),
      // The cost box keeps the same three lines as the tokens box beside it.
      box('est. cost', h('div', { class: 'huge cost' }, roll('cost', `$${(t.usd || 0).toFixed(2)}`)), h('div', { class: 'muted small' }, 'this session'), h('div', { class: 'muted small' }, `$${((t.usd || 0) / Math.max(1, t.totals.requests)).toFixed(3)} a request`)),
    ),
    box(
      'breakdown',
      h('div', { class: 'bar thick' }, total > 0 ? KINDS.map(([k, , c]) => h('span', { style: `width:${((t.totals[k] || 0) / total) * 100}%;background:${c}` })) : null),
      h('div', { class: 'legend small' }, KINDS.map(([k, label, c]) => h('div', {}, h('span', {}, h('i', { style: `background:${c}` }), label), h('span', {}, fmt(t.totals[k]))))),
      h('div', { class: 'small muted' }, 'cache hit ', h('span', { class: 'hit' }, roll('cache-hit', `${cacheHit}%`)), ' of tokens sent'),
    ),
    box(
      'context window',
      h(
        'div',
        { class: 'spread' },
        h('div', { class: 'huge', style: `color:${ctxColor}` }, t.meter.contextWindow ? roll('context', `${pct}%`) : '–'),
        h('div', { class: 'muted small', style: 'text-align:right' }, t.meter.contextWindow ? [roll('context-tokens', fmt(t.meter.contextTokens)), ` / ${fmt(t.meter.contextWindow)}`] : 'no reading yet'),
      ),
      h('div', { class: 'bar thick' }, h('span', { style: `width:${pct}%;background:${ctxColor}` })),
      contextGraph(recent.filter(r => !r.isAgent), t.meter.contextWindow, ctxColor),
    ),
    box(
      'per request',
      h('div', { class: 'small muted keys' }, h('span', {}, h('i', { style: 'background:#87af87' }), 'context sent'), h('span', {}, h('i', { style: 'background:#af87d7' }), 'output')),
      recent.length ? chart : h('div', { class: 'empty small' }, 'Waiting for the first request…'),
      { grow: true },
    ),
    box('today · all sessions', h('div', { class: 'spread' }, h('div', { class: 'mid' }, roll('today', fmt(todayTotal)), h('span', { class: 'muted small' }, ' tokens')), h('div', { class: 'mid' }, roll('today-requests', String(t.today.requests)), h('span', { class: 'muted small' }, ' requests')))),
  )
}

/** A labelled box, its name set into its top border. The last argument may be `{ grow: true }` to fill the room left. */
function box(title, ...children) {
  const last = children[children.length - 1]
  const opts = last && !(last instanceof Node) && !Array.isArray(last) && typeof last === 'object' ? children.pop() : {}
  return h('div', { class: `box${opts.grow ? ' grow' : ''}` }, h('div', { class: 'box-title' }, title), children)
}

/** How full the context was at each recent request of the main session, as a filled line. */
function contextGraph(points, window, color) {
  // An empty graph keeps its height until there is something to draw.
  if (points.length < 2 || !window) return h('div', { class: 'spark' })
  const n = points.length
  const ys = points.map(p => 40 - Math.min(1, p.sent / window) * 38)
  const line = ys.map((y, i) => `${((i / (n - 1)) * 100).toFixed(2)},${y.toFixed(2)}`).join(' ')
  return svg(
    'svg',
    { class: 'spark', viewBox: '0 0 100 40', preserveAspectRatio: 'none', role: 'img', 'aria-label': 'Context use over recent requests' },
    svg('polygon', { points: `0,40 ${line} 100,40`, fill: color, 'fill-opacity': '0.15' }),
    svg('polyline', { points: line, fill: 'none', stroke: color, 'stroke-width': '1.5', 'vector-effect': 'non-scaling-stroke' }),
  )
}

// ---------- accounts ----------

const LOOKS = { active: ['IN USE', 'good'], ready: ['READY', 'blue'], unavailable: ['UNAVAILABLE', 'bad'] }

function drawAccounts(a) {
  if (!a) return h('div', { class: 'empty' }, 'No figures yet.')
  const cards = (a.cards || []).slice().sort((x, y) => Number(y.active) - Number(x.active) || x.number - y.number)
  const busy = !!a.busy
  return h(
    'div',
    { class: 'stack' },
    a.error ? h('div', { class: 'small', style: 'color:var(--bad)' }, a.error) : null,
    !a.error && cards.length === 0 ? h('div', { class: 'empty' }, 'Loading accounts…') : null,
    a.limits && cards.length ? h('div', { class: 'muted small' }, `Switch at 5h ${a.limits.threshold}% · weekly ${a.limits.weeklyThreshold ?? a.limits.threshold}%`) : null,
    h(
      'div',
      {},
      cards.map(c => {
        const [word, tone] = LOOKS[c.state.kind] || ['?', 'dim']
        return h(
          'div',
          { class: `account${c.active ? ' active' : ''}` },
          h(
            'div',
            { class: 'spread' },
            h('div', { class: 'row' }, h('span', { class: `pill ${tone}` }, word), c.state.reason ? h('span', { class: 'small muted' }, c.state.reason) : null),
            h(
              'div',
              { class: 'row' },
              h('button', { class: 'btn quiet', disabled: busy, onclick: e => act('accounts', c.disabled ? 'enable' : 'disable', { number: c.number }, e.currentTarget) }, c.disabled ? 'Enable' : 'Disable'),
              h('button', { class: 'btn', disabled: busy || c.active, onclick: e => act('accounts', 'switch', { number: c.number }, e.currentTarget) }, 'Switch'),
            ),
          ),
          h('div', { style: 'margin-top:6px' }, h('span', { class: 'muted mono' }, `${c.number}  `), h('strong', {}, c.alias || c.email), c.plan ? h('span', { style: 'color:var(--accent)' }, `  ${c.plan.label}`) : null),
          c.windows.map(w => {
            const color = w.line === null ? 'var(--blue)' : w.pct >= w.line ? 'var(--bad)' : w.pct >= w.line - 10 ? 'var(--warn)' : 'var(--good)'
            return h(
              'div',
              { class: `usage${c.isStale ? ' stale' : ''}` },
              h('span', { class: 'muted' }, w.label),
              h('div', { class: 'bar' }, h('span', { style: `width:${Math.min(100, w.pct)}%;background:${color}` }), w.line !== null ? h('i', { class: 'line', style: `left:calc(${w.line}% - 1px)` }) : null),
              h('span', { class: 'mono', style: 'text-align:right' }, roll(`usage-${c.number}-${w.label}`, `${Math.round(w.pct)}%`)),
            )
          }),
          c.isStale ? h('div', { class: 'small muted', style: 'margin-top:4px' }, `Usage ${c.usageStatus}`) : null,
        )
      }),
    ),
    a.busy ? h('div', { class: 'small', style: 'color:var(--blue)' }, `◌ ${a.busy}…`) : null,
    h(
      'div',
      { class: 'row' },
      [['best', 'Best'], ['next', 'Next'], ['auto', 'Auto once'], ['refresh', 'Refresh']].map(([action, label]) =>
        h('button', { class: 'btn', disabled: busy, onclick: e => act('accounts', action, {}, e.currentTarget) }, label),
      ),
    ),
    a.updatedAt ? h('div', { class: 'muted small' }, `Updated ${new Date(a.updatedAt).toLocaleTimeString()}`) : null,
  )
}

// ---------- agents ----------

const STATUS = {
  running: ['Running', 'good'],
  waiting: ['Waiting', 'warn'],
  idle: ['Idle', 'blue'],
  done: ['Done', 'dim'],
  failed: ['Failed', 'bad'],
  killed: ['Stopped', 'bad'],
}

// ---------- an agent's log, laid out as Claude Code's terminal lays it out ----------

const OUT_LINES = 3 // lines of a tool's output shown before "+n lines"

/** `**bold**` and `code` inside a line, as elements; everything else as text. */
function inline(text) {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/).flatMap(part =>
    part.startsWith('**') && part.endsWith('**') && part.length > 4
      ? [h('strong', {}, part.slice(2, -2))]
      : part.startsWith('`') && part.endsWith('`') && part.length > 2
        ? [h('code', {}, part.slice(1, -1))]
        : withImages(part),
  )
}

// ---------- pasted pictures ----------
// "[Image #12]" in a message shows the picture while the pointer is over it;
// a click opens it whole. One preview serves the page.

const preview = h('img', { class: 'image-preview', alt: '', hidden: true })
document.body.append(preview)

function placePreview(e) {
  const pad = 14
  const w = preview.offsetWidth || 360
  const ht = preview.offsetHeight || 240
  const x = e.clientX + pad + w > innerWidth ? e.clientX - pad - w : e.clientX + pad
  const y = Math.min(Math.max(8, e.clientY - ht / 2), innerHeight - ht - 8)
  preview.style.transform = `translate(${Math.max(8, x)}px, ${y}px)`
}

// The gallery: a message's pictures in an overlay, one at a time. Arrow keys
// or the buttons step through them; Escape, close or a click outside shuts it.
// Each picture is { src, label }.
const gallery = { list: [], at: 0, el: null }

function openGallery(list, at) {
  gallery.list = list
  gallery.at = Math.max(0, at)
  if (!gallery.el) {
    gallery.el = h('div', { class: 'overlay', hidden: true, onclick: e => e.target === gallery.el && closeGallery() })
    document.body.append(gallery.el)
  }
  drawGallery()
  gallery.el.hidden = false
}

function closeGallery() {
  if (gallery.el) gallery.el.hidden = true
}

function stepGallery(by) {
  const n = gallery.list.length
  gallery.at = (gallery.at + by + n) % n
  drawGallery()
}

function drawGallery() {
  const { list, at } = gallery
  const pic = list[at]
  const many = list.length > 1
  gallery.el.replaceChildren(
    h(
      'div',
      { class: 'overlay-box gallery-box', role: 'dialog', 'aria-label': 'Pictures' },
      h('h1', {}, `${pic.label}${many ? ` · ${at + 1}/${list.length}` : ''}`),
      h(
        'div',
        { class: 'gallery-stage' },
        h('img', { src: pic.src, alt: pic.label, onerror: e => e.currentTarget.replaceWith(h('div', { class: 'empty' }, 'This picture is no longer kept.')) }),
      ),
      many
        ? h(
            'div',
            { class: 'gallery-strip' },
            list.map((p, i) => h('button', { class: `thumb${i === at ? ' sel' : ''}`, type: 'button', title: p.label, onclick: () => ((gallery.at = i), drawGallery()) }, h('img', { src: p.src, alt: '' }))),
          )
        : null,
      h(
        'div',
        { class: 'spread' },
        h('span', {}, many ? [h('button', { class: 'btn', type: 'button', onclick: () => stepGallery(-1) }, '← prev'), ' ', h('button', { class: 'btn', type: 'button', onclick: () => stepGallery(1) }, 'next →')] : null),
        h('button', { class: 'btn', type: 'button', onclick: closeGallery }, 'close'),
      ),
    ),
  )
}

addEventListener('keydown', e => {
  if (!gallery.el || gallery.el.hidden) return
  if (e.key === 'Escape') closeGallery()
  else if (e.key === 'ArrowLeft' && gallery.list.length > 1) stepGallery(-1)
  else if (e.key === 'ArrowRight' && gallery.list.length > 1) stepGallery(1)
})

// A picture named in a message: "[Image #12]", pasted in the terminal, or
// "[Image: …/pastes/<name>]", pasted in this page's message box.
const PICTURE_TAG = /(\[Image #\d{1,6}\]|\[Image: [^\]\n]*?[\\/]pastes[\\/][0-9a-f]{18}\.(?:png|jpg|gif|webp)\])/

function pictureOf(tag) {
  const n = /^\[Image #(\d+)\]$/.exec(tag)?.[1]
  if (n) return { src: `/api/image/${n}`, label: `image #${n}`, text: tag }
  const name = /([0-9a-f]{18}\.(?:png|jpg|gif|webp))\]$/.exec(tag)?.[1]
  return name ? { src: `/api/paste/${name}`, label: 'pasted image', text: '[Pasted image]' } : null
}

/** Text with each picture tag made a link that previews the picture, and opens its message's gallery. */
function withImages(text) {
  return text.split(PICTURE_TAG).map(part => {
    const pic = pictureOf(part)
    if (!pic) return part
    return h(
      'a',
      {
        class: 'image-ref',
        href: pic.src,
        'data-src': pic.src,
        'data-label': pic.label,
        onclick: e => {
          e.preventDefault()
          preview.hidden = true
          // Every picture named in the same message, in the order written.
          const refs = [...(e.currentTarget.closest('.e') || e.currentTarget.parentNode).querySelectorAll('.image-ref')]
          const all = refs.filter((a, i) => refs.findIndex(b => b.dataset.src === a.dataset.src) === i).map(a => ({ src: a.dataset.src, label: a.dataset.label }))
          openGallery(all, all.findIndex(p => p.src === pic.src))
        },
        onmouseenter: e => {
          preview.onerror = () => (preview.hidden = true)
          preview.onload = () => placePreview(e)
          preview.src = pic.src
          preview.hidden = false
          placePreview(e)
        },
        onmousemove: placePreview,
        onmouseleave: () => (preview.hidden = true),
      },
      pic.text,
    )
  })
}

/** A reply: paragraphs, bullet and numbered lists, headings and fenced code. */
function prose(text) {
  const out = []
  let fence = null
  for (const line of text.split('\n')) {
    if (line.trim().startsWith('```')) {
      if (fence) {
        out.push(h('pre', {}, fence.join('\n')))
        fence = null
      } else fence = []
      continue
    }
    if (fence) {
      fence.push(line)
      continue
    }
    // A table row keeps its columns: the face is monospace, so the bars line up as written.
    if (line.trim().startsWith('|')) {
      out.push(h('div', { class: 'tbl' }, line))
      continue
    }
    const bullet = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(line)
    const heading = /^#{1,6}\s+(.*)$/.exec(line)
    if (bullet) out.push(h('div', { class: 'li', style: `padding-left:${bullet[1].length + 2}ch` }, h('span', { class: 'bullet' }, /\d/.test(bullet[2]) ? bullet[2] : '-'), inline(bullet[3])))
    else if (heading) out.push(h('div', { class: 'hd' }, inline(heading[1])))
    else if (line.trim() === '') out.push(h('div', { class: 'gap' }))
    else out.push(h('div', {}, inline(line)))
  }
  if (fence) out.push(h('pre', {}, fence.join('\n')))
  return out
}

/** A tool call's line: `● Bash(what it ran)`, one line, the rest on hover. */
function toolLine(text) {
  const body = text.replace(/^▸\s*/, '')
  const space = body.indexOf(' ')
  const name = space === -1 ? body : body.slice(0, space)
  const args = space === -1 ? '' : body.slice(space + 1).trim()
  return h('div', { class: 'e tool', title: body }, h('span', { class: 'dot' }, '●'), h('span', { class: 'call' }, h('strong', {}, name), args ? h('span', { class: 'args' }, `(${args})`) : null))
}

/** A tool's output under its call: a few lines, then how many more. */
function outputLines(text, isError) {
  const lines = text.replace(/^✗\s*/, '').split('\n')
  const shown = lines.slice(0, OUT_LINES)
  return h(
    'div',
    { class: `e out${isError ? ' err' : ''}`, title: lines.length > OUT_LINES ? text : null },
    h('span', { class: 'elbow' }, '⎿'),
    h('div', { class: 'out-body' }, shown.map(l => h('div', {}, l || ' ')), lines.length > OUT_LINES ? h('div', { class: 'more' }, `… +${lines.length - OUT_LINES} lines`) : null),
  )
}

/** A background task's notice, which arrives as a prompt of tags: one line saying how it ended. */
function taskNotice(text) {
  const tag = name => (new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text) || [])[1]?.trim() || ''
  const status = tag('status')
  const summary = tag('summary') || `Task ${tag('task-id')} ${status}`
  const failed = status === 'failed' || /exit code [1-9]/.test(summary)
  return h(
    'div',
    { class: `e task${failed ? ' err' : ''}`, title: tag('output-file') || null },
    h('span', { class: 'dot' }, failed ? '✗' : '✓'),
    h('div', {}, summary),
  )
}

function logEntry(l) {
  if (l.kind === 'tool') return toolLine(l.text)
  if (l.kind === 'out') return outputLines(l.text, false)
  if (l.kind === 'err') return outputLines(l.text, true)
  if (l.kind === 'think') return h('div', { class: 'e think' }, h('span', { class: 'dot' }, '✻'), h('div', {}, l.text))
  if (l.kind === 'info' && l.text.startsWith('> ') && l.text.includes('<task-notification>')) return taskNotice(l.text)
  if (l.kind === 'info' && l.text.startsWith('> ')) return h('div', { class: 'e prompt' }, h('span', { class: 'caret' }, '>'), h('div', {}, ...withImages(l.text.slice(2))))
  if (l.kind === 'info') return h('div', { class: 'e info' }, h('span', { class: 'dot' }, '→'), h('div', {}, l.text))
  return h('div', { class: 'e text' }, h('span', { class: 'dot' }, '●'), h('div', { class: 'prose' }, prose(l.text)))
}

// The agents pane shows one agent at a time, chosen by its tab; the main
// session is always the first tab. Half-typed messages are kept per agent.
let agentTab = 'main'
let lastAgents = []
const drafts = new Map()

function pickAgent(id) {
  agentTab = id
  drawAgents(lastAgents)
}

/**
 * Brings the agents pane up to date in place. It is never rebuilt while
 * shown: the log keeps its elements and only gains, loses or changes the
 * lines that did, so a scroll, a drag of its bar or a text selection in it
 * goes on undisturbed while Claude writes. It follows the newest line only
 * when it was already at the bottom.
 */
function drawAgents(list) {
  lastAgents = Array.isArray(list) ? list : []
  const body = document.querySelector('#agents .body')
  if (lastAgents.length === 0) {
    body.replaceChildren(h('div', { class: 'empty' }, 'No session yet.'))
    return
  }
  const c = lastAgents.find(x => x.id === agentTab) || lastAgents[0]
  agentTab = c.id
  showComposer(c)

  let pane = body.querySelector(':scope > .agent-pane')
  if (!pane) {
    pane = h('div', { class: 'agent-pane' }, h('div', { class: 'tabs', role: 'tablist' }), h('article', { class: 'agent' }, h('header', {}), h('div', { class: 'log' }), h('div', { class: 'working' })))
    body.replaceChildren(pane)
    followLog(pane.querySelector('.log'))
  }
  const tabs = pane.querySelector('.tabs')
  const across = tabs.scrollLeft
  tabs.replaceChildren(...agentTabs(c))
  tabs.scrollLeft = across
  const article = pane.querySelector('.agent')
  article.className = `agent${c.isActive ? ' on' : ''}`
  article.querySelector('header').replaceChildren(...agentHeader(c))

  const log = article.querySelector('.log')
  const entries = c.liveKind !== 'none' && c.live ? [...c.log, { kind: c.liveKind === 'think' ? 'think' : 'text', text: c.live }] : c.log
  const otherAgent = log.dataset.agent !== c.id
  if (otherAgent) {
    log.replaceChildren()
    log.dataset.stuck = '1'
  }
  log.dataset.agent = c.id
  patchLog(log, entries.length ? entries : [{ kind: 'info', text: 'Nothing yet.' }])
  if (log.dataset.stuck) log.scrollTop = log.scrollHeight
  drawWorking(article.querySelector('.working'), c)
}

/**
 * Keeps a log at its newest line for as long as the person has not scrolled
 * up. Whether it is following is remembered from their scrolling, not
 * measured at each update: the working line under the log grows and shrinks
 * it, which would otherwise read as scrolled up and stop the following.
 */
function followLog(log) {
  log.dataset.stuck = '1'
  log.addEventListener('scroll', () => {
    if (log.scrollHeight - log.scrollTop - log.clientHeight < 8) log.dataset.stuck = '1'
    else delete log.dataset.stuck
  })
  new ResizeObserver(() => {
    if (log.dataset.stuck) log.scrollTop = log.scrollHeight
  }).observe(log)
}

// The line Claude Code shows while it works: a verb, how long, how much has streamed.
// Its row is always there, empty when idle, so nothing moves as a run starts or ends.
const WORKING_VERBS = ['Precipitating', 'Cogitating', 'Pondering', 'Ruminating', 'Churning', 'Percolating', 'Noodling', 'Simmering', 'Conjuring', 'Marinating', 'Brewing', 'Tinkering', 'Whirring', 'Spelunking', 'Musing']

function duration(sec) {
  const m = Math.floor(sec / 60)
  const hr = Math.floor(m / 60)
  return hr ? `${hr}h ${m % 60}m` : m ? `${m}m ${sec % 60}s` : `${sec}s`
}

// "Running 1 shell command · 20s…" and what it runs, while tool calls are under way.
function toolingLines(c) {
  const list = c.tooling || []
  if (!list.length) return []
  const shell = list.every(t => t.tool === 'Bash')
  const what = list.length === 1 ? (shell ? 'shell command' : 'tool') : shell ? 'shell commands' : 'tools'
  const oldest = Math.max(...list.map(t => t.sec))
  return [
    h('div', {}, `Running ${list.length} ${what} · ${duration(oldest)}…`),
    ...list.map(t => h('div', { class: 'muted tooling-item' }, `└ ${t.label}`)),
  ]
}

function drawWorking(el, c) {
  // Compacting the conversation shows its own line, as Claude Code does.
  const compacting = Boolean(c.compactAt)
  const tools = toolingLines(c)
  if (!compacting && c.status !== 'running') return el.replaceChildren(...tools)
  // One verb per run, kept while it lasts.
  const verb = compacting ? 'Compacting conversation' : WORKING_VERBS[(c.runAt || 0) % WORKING_VERBS.length]
  const tokens = Math.round((compacting ? c.compactChars || 0 : c.streamed || 0) / 4) + (compacting ? 0 : c.outDone || 0)
  const parts = [duration(compacting ? c.compactSec || 0 : c.runSec || 0), tokens ? `↓ ${fmt(tokens)} tokens` : null].filter(Boolean)
  el.replaceChildren(
    h('div', {}, h('span', { class: 'spark-glyph' }, '✻'), ` ${verb}… `, h('span', { class: 'muted' }, `(${parts.join(' · ')})`)),
    ...tools,
  )
}

/** Makes the log's lines match `entries`, reusing every line that has not changed. */
function patchLog(log, entries) {
  const spare = new Map()
  for (const el of log.children) {
    const same = spare.get(el.logKey) || []
    same.push(el)
    spare.set(el.logKey, same)
  }
  const wanted = entries.map(e => {
    const key = `${e.kind}\u0000${e.text}`
    const el = spare.get(key)?.shift() || Object.assign(logEntry(e), { logKey: key })
    return el
  })
  const keep = new Set(wanted)
  for (const el of [...log.children]) if (!keep.has(el)) el.remove()
  wanted.forEach((el, i) => {
    if (log.children[i] !== el) log.insertBefore(el, log.children[i] || null)
  })
}

function agentHeader(c) {
  const [word, tone] = STATUS[c.status] || ['?', 'dim']
  return [
    h('div', { class: 'spread' }, h('div', { class: 'title' }, c.description), h('span', { class: `pill ${tone}` }, word)),
    h('div', { class: 'small muted' }, [c.model, c.tokens ? `${fmt(c.tokens)} tokens in context` : null, `${c.tools} tool${c.tools === 1 ? '' : 's'}`, c.elapsed, c.id === 'main' ? null : c.type].filter(Boolean).join(' · ')),
  ]
}

function agentTabs(c) {
  const finished = lastAgents.filter(x => x.id !== 'main' && !x.isActive).length
  const list = lastAgents.map(x =>
    h(
      'button',
      {
        class: `tab${x.id === c.id ? ' sel' : ''}${x.isActive ? '' : ' off'}`,
        role: 'tab',
        'aria-selected': String(x.id === c.id),
        title: x.description,
        onclick: () => pickAgent(x.id),
      },
      h('span', { class: `mark ${(STATUS[x.status] || [])[1] || 'dim'}` }, x.status === 'running' ? '●' : x.isActive ? '○' : x.status === 'done' ? '✓' : '✗'),
      x.id === 'main' ? 'main' : x.description,
    ),
  )
  if (finished) list.push(h('button', { class: 'btn quiet clear', onclick: e => act('agents', 'clear', {}, e.currentTarget) }, `clear ${finished} finished`))
  return list
}

// ---------- the message box under the agents ----------
// It lives outside the part drawn again on each update, so the cursor, the
// selection and a half-typed word are never disturbed while state streams in.

const composer = document.getElementById('agent-input')
const completionList = document.getElementById('completions')
let composerFor = null // the agent whose tab the box writes to
let commandList = []
let matches = []
let picked = 0

/** Points the box at the chosen tab, keeping each tab's half-typed text apart. */
function showComposer(c) {
  if (composerFor === c.id) return
  if (composerFor !== null) drafts.set(composerFor, composer.value)
  composerFor = c.id
  composer.value = drafts.get(c.id) || ''
  fitComposer()
  composer.placeholder = c.id === 'main' ? 'Prompt the main session, or / for commands…' : 'Message this agent…'
  updateCompletions()
}

/** While a command name is being typed on the main tab, the commands that start with it. */
function updateCompletions() {
  const m = composerFor === 'main' ? /^\/(\S*)$/.exec(composer.value) : null
  if (!m) {
    matches = []
  } else {
    const q = m[1].toLowerCase()
    const starts = commandList.filter(c => c.name.toLowerCase().startsWith(q))
    const within = q ? commandList.filter(c => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q)) : []
    matches = [...starts, ...within].slice(0, 8)
  }
  picked = Math.min(picked, Math.max(0, matches.length - 1))
  completionList.hidden = matches.length === 0
  completionList.replaceChildren(
    ...matches.map((c, i) =>
      h(
        'div',
        { class: `option${i === picked ? ' sel' : ''}`, role: 'option', 'aria-selected': String(i === picked), onmousedown: e => (e.preventDefault(), complete(i)) },
        h('span', { class: 'pointer' }, i === picked ? '❯' : ' '),
        h('span', { class: 'name' }, `/${c.name}`),
        h('span', { class: 'desc' }, c.description),
      ),
    ),
  )
}

function complete(i) {
  const c = matches[i]
  if (!c) return
  composer.value = `/${c.name} `
  fitComposer()
  drafts.set(composerFor, composer.value)
  picked = 0
  updateCompletions()
  composer.focus()
}

/** Grows the box upwards with what is typed, to a third of the pane, then scrolls. */
function fitComposer() {
  composer.style.height = 'auto'
  composer.style.height = `${composer.scrollHeight}px`
}

composer.addEventListener('input', () => {
  drafts.set(composerFor, composer.value)
  picked = 0
  updateCompletions()
  fitComposer()
})

// Enter sends and Shift+Enter starts a new line, as in Claude Code; completions take Enter first.
composer.addEventListener('keydown', e => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || matches.length > 0) return
  e.preventDefault()
  document.getElementById('agent-form').requestSubmit()
})

composer.addEventListener('keydown', e => {
  if (matches.length === 0) return
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault()
    picked = (picked + (e.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length
    updateCompletions()
  } else if (e.key === 'Tab' || (e.key === 'Enter' && composer.value.trim() !== `/${matches[picked].name}`)) {
    e.preventDefault()
    complete(picked)
  } else if (e.key === 'Escape') {
    matches = []
    completionList.hidden = true
  }
})

composer.addEventListener('blur', () => (completionList.hidden = true))
composer.addEventListener('focus', updateCompletions)

let sending = false

document.getElementById('agent-form').addEventListener('submit', async e => {
  e.preventDefault()
  const typed = composer.value.trim()
  // One send at a time: a second Enter or click while the first is on its way must not send it again.
  if (sending || (!typed && attached.length === 0) || composerFor === null) return
  const to = composerFor
  const isCommand = to === 'main' && typed.startsWith('/') && attached.length === 0
  // Pictures go as paths Claude opens with Read: a mod sends text alone.
  const text = [typed, ...attached.map(a => `[Image: ${a.path}]`)].filter(Boolean).join('\n')
  const pictures = attached
  sending = true
  // The box empties at once; a failed send puts the words and pictures back.
  composer.value = ''
  fitComposer()
  attached = []
  drawAttached()
  updateCompletions()
  const r = await act('agents', isCommand ? 'command' : 'message', { agentId: to, text }, e.submitter)
  sending = false
  if (r.ok) {
    drafts.delete(to)
    for (const a of pictures) URL.revokeObjectURL(a.url)
  } else if (composerFor === to && composer.value === '') {
    composer.value = typed
    attached = pictures
    drawAttached()
    fitComposer()
  }
})

// ---------- pictures pasted into the message box ----------
// Ctrl+V pastes from the clipboard as in any page; Alt+V, as in the terminal,
// reads the clipboard directly. Each picture is stored by the server at once
// and shown above the box until the message is sent or it is taken off.

const attachedList = document.getElementById('attachments')
let attached = [] // { name, path, url }

function drawAttached() {
  attachedList.hidden = attached.length === 0
  attachedList.replaceChildren(
    ...attached.map((a, i) =>
      h(
        'span',
        { class: 'attachment' },
        h('img', { src: a.url, alt: '', onclick: () => openGallery(attached.map((x, j) => ({ src: x.url, label: `pasted image ${j + 1}` })), i) }),
        `image ${i + 1}`,
        h('button', { class: 'btn quiet', type: 'button', title: 'Take this picture off', onclick: () => ((attached = attached.filter(x => x !== a)), URL.revokeObjectURL(a.url), drawAttached()) }, '×'),
      ),
    ),
  )
}

function clearAttached() {
  for (const a of attached) URL.revokeObjectURL(a.url)
  attached = []
  drawAttached()
}

async function attachPicture(blob) {
  try {
    const res = await fetch('/api/paste', { method: 'POST', headers: { 'Content-Type': blob.type || 'application/octet-stream', 'X-Ultraview': '1' }, body: blob })
    const r = await res.json()
    if (!res.ok) return toast(r.error || 'The picture could not be pasted.', true)
    attached = [...attached, { name: r.name, path: r.path, url: URL.createObjectURL(blob) }]
    drawAttached()
  } catch {
    toast('Could not reach Claude Code.', true)
  }
}

composer.addEventListener('paste', e => {
  const pictures = [...(e.clipboardData?.items || [])].filter(i => i.kind === 'file' && i.type.startsWith('image/')).map(i => i.getAsFile())
  if (pictures.length === 0) return
  e.preventDefault()
  for (const p of pictures) attachPicture(p)
})

composer.addEventListener('keydown', async e => {
  if (!(e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyV')) return
  e.preventDefault()
  if (!navigator.clipboard?.read) return toast('This browser cannot read the clipboard here: paste with Ctrl+V.', true)
  try {
    let found = false
    for (const item of await navigator.clipboard.read()) {
      const type = item.types.find(t => t.startsWith('image/'))
      if (!type) continue
      found = true
      attachPicture(await item.getType(type))
    }
    if (!found) toast('No picture on the clipboard.', true)
  } catch {
    toast('The browser did not allow reading the clipboard: paste with Ctrl+V.', true)
  }
})

// ---------- builds ----------

function drawBuilds(b) {
  if (!b || (!b.android && !b.desktop)) return h('div', { class: 'empty' }, 'No builds yet. Cargo builds Claude runs show here.')
  const half = (name, x) => {
    if (!x) return h('div', { class: 'build' }, h('strong', {}, name), h('div', { class: 'muted small' }, `No ${name.toLowerCase()} build yet.`))
    const tone = x.status === 'failed' ? 'bad' : x.status === 'ok' ? 'good' : x.stage !== 'rust' ? 'blue' : 'warn'
    const color = { bad: 'var(--bad)', good: 'var(--good)', blue: 'var(--blue)', warn: 'var(--accent)' }[tone]
    return h(
      'div',
      { class: 'build' },
      h('div', { class: 'spread' }, h('div', { class: 'row' }, h('strong', {}, name), h('span', { class: `pill ${tone}` }, x.head)), h('span', { class: 'mono' }, x.elapsed, x.average ? h('span', { class: 'muted' }, ` (avg ${x.average})`) : null)),
      h('div', { class: 'row', style: 'margin-top:8px;flex-wrap:nowrap' }, h('div', { class: 'bar', style: 'flex:1' }, h('span', { style: `width:${x.pct ?? 0}%;background:${color}` })), h('span', { class: 'mono', style: 'width:40px;text-align:right' }, x.pct === null ? '' : `${x.pct}%`)),
      h('div', { class: 'small muted', style: 'margin-top:6px' }, x.detail),
      h('div', { class: 'mono muted', style: 'margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, x.label),
      h(
        'div',
        { class: 'tail', 'data-keep': `tail-${name}`, 'data-follow': '' },
        x.tail.map(line => {
          const t = line.trim()
          const kind = /^error(\[E\d+\])?:|could not compile/.test(t) ? 'err' : /^warning/.test(t) ? 'warn' : /^(Compiling|Checking|Fresh|Running|Downloaded)/.test(t) ? 'faint' : ''
          return h('div', { class: kind }, line)
        }),
      ),
    )
  }
  return h('div', {}, half('Android', b.android), half('Desktop', b.desktop))
}

// ---------- diff ----------

function drawDiff(d) {
  if (!d) return h('div', { class: 'empty' }, 'No changes read yet.')
  if (d.error) return h('div', { class: 'empty' }, d.error)
  if (!d.files.length) return h('div', { class: 'empty' }, `No changes against ${d.base || 'the last commit'}.`)
  const added = d.files.reduce((n, f) => n + f.added, 0)
  const removed = d.files.reduce((n, f) => n + f.removed, 0)
  return h(
    'div',
    { class: 'stack' },
    h('div', { class: 'small muted' }, `${d.files.length} file${d.files.length === 1 ? '' : 's'} changed against ${d.base} · `, h('span', { class: 'add' }, `+${added}`), ' ', h('span', { class: 'del' }, `−${removed}`)),
    h(
      'div',
      { class: 'files' },
      d.files.map(f =>
        h(
          'details',
          { 'data-keep': `file-${f.path}` },
          h(
            'summary',
            {},
            h('span', { class: 'path' }, f.renamedFrom ? `${f.renamedFrom} → ${f.path}` : f.path),
            f.isUntracked ? h('span', { class: 'pill blue' }, 'NEW') : null,
            f.isBinary ? h('span', { class: 'pill dim' }, 'BINARY') : null,
            h('span', { class: 'add' }, `+${f.added}`),
            h('span', { class: 'del' }, `−${f.removed}`),
          ),
          f.patch
            ? h(
                'div',
                { class: 'patch' },
                f.patch.split('\n').map(line => h('div', { class: line.startsWith('@@') ? 'h' : line.startsWith('+') ? 'a' : line.startsWith('-') ? 'd' : '' }, line || ' ')),
              )
            : h('div', { class: 'patch' }, h('div', { class: 'muted' }, f.isCut ? 'Too large to show here.' : f.isBinary ? 'A binary file.' : 'No lines to show.')),
        ),
      ),
    ),
  )
}

// ---------- the stream ----------

const CARDS = [
  ['tokens', 'tokens', drawTokens],
  ['accounts', 'accounts', drawAccounts],
  ['agents', 'agents', drawAgents],
  ['builds', 'builds', drawBuilds],
  ['diff', 'diff', drawDiff],
]
const drawn = {}

// ---------- sounds ----------
// Short motifs made in the browser, so there are no sound files. Settings are
// this browser's own: the sound plays on whichever screen shows the dashboard.

const SOUNDS = {
  done: { label: 'Finished task', say: 'Claude finished', notes: [[660, 0], [990, 0.12]], wave: 'sine' },
  attention: { label: 'Needs attention', say: 'Claude needs your attention', notes: [[880, 0], [880, 0.16], [1175, 0.32]], wave: 'triangle' },
  'usage-low': { label: 'Usage running low', say: 'Usage running low', notes: [[740, 0], [587, 0.14]], wave: 'triangle' },
  'usage-limit': { label: 'Usage limit reached', say: 'Usage limit reached', notes: [[587, 0], [440, 0.14], [330, 0.28]], wave: 'square' },
  'api-error': { label: 'API error', say: 'API error', notes: [[330, 0], [220, 0.15]], wave: 'square' },
  'agent-done': { label: 'Subagent finished', say: 'Sub-agent finished', notes: [[1320, 0]], wave: 'sine' },
  'agent-failed': { label: 'Subagent stopped or failed', say: 'Sub-agent stopped', notes: [[440, 0], [330, 0.13]], wave: 'triangle' },
  'build-done': { label: 'Build finished', say: 'Build finished', notes: [[523, 0], [659, 0.1], [784, 0.2]], wave: 'sine' },
  'build-failed': { label: 'Build failed', say: 'Build failed', notes: [[392, 0], [262, 0.16]], wave: 'square' },
}
const SETTINGS_KEY = 'ultraview.sound'
const QUIET_BY_DEFAULT = ['agent-done'] // frequent enough to be noise unless asked for

function loadSound() {
  const saved = (() => {
    try {
      return JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')
    } catch {
      return {}
    }
  })()
  const kinds = {}
  for (const k of Object.keys(SOUNDS)) kinds[k] = saved.kinds?.[k] ?? !QUIET_BY_DEFAULT.includes(k)
  return { on: saved.on ?? true, voice: saved.voice ?? true, volume: saved.volume ?? 60, kinds }
}
let sound = loadSound()
const saveSound = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(sound))

let audio = null
const lastPlayed = {}
// A browser lets a page make sound only after the person has touched it once.
for (const type of ['pointerdown', 'keydown']) addEventListener(type, () => audio?.state === 'suspended' && audio.resume(), { passive: true })

function play(kind, { test = false } = {}) {
  const s = SOUNDS[kind]
  if (!s || (!test && (!sound.on || !sound.kinds[kind]))) return
  const now = performance.now()
  if (!test && now - (lastPlayed[kind] || 0) < 1500) return // one sound for a burst of the same thing
  lastPlayed[kind] = now
  audio = audio || new AudioContext()
  if (audio.state === 'suspended') audio.resume()
  const peak = (sound.volume / 100) * (s.wave === 'square' ? 0.08 : 0.22)
  for (const [freq, at] of s.notes) {
    const t = audio.currentTime + at
    const osc = audio.createOscillator()
    const gain = audio.createGain()
    osc.type = s.wave
    osc.frequency.value = freq
    gain.gain.setValueAtTime(0.0001, t)
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + 0.012)
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.22)
    osc.connect(gain).connect(audio.destination)
    osc.start(t)
    osc.stop(t + 0.25)
  }
  if (sound.voice) speak(s.say, s.notes[s.notes.length - 1][1] + 0.3)
}

/** Says a line in the browser's own voice, after the chime, at the sound's volume. */
function speak(text, afterSeconds) {
  if (!text || !window.speechSynthesis) return
  setTimeout(() => {
    const line = new SpeechSynthesisUtterance(text)
    line.volume = Math.min(1, sound.volume / 100)
    line.rate = 1.05
    speechSynthesis.cancel() // the newest news wins over a line still being said
    speechSynthesis.speak(line)
  }, afterSeconds * 1000)
}

// ---------- what to sound for ----------
// Events the mod reports come with ids; usage and builds are worked out here
// from how their figures change. The first state seen is the baseline: a page
// that just opened makes no sound for what already happened.

const heardEvents = new Set()
let eventsBaseline = false
const usageLevels = new Map()
const buildStates = new Map()

function hear(state) {
  if (Array.isArray(state.events)) {
    for (const ev of state.events) {
      if (heardEvents.has(ev.id)) continue
      heardEvents.add(ev.id)
      if (eventsBaseline) play(ev.kind)
    }
    eventsBaseline = true
  }
  if (state.accounts?.cards) {
    for (const c of state.accounts.cards) {
      if (!c.active) continue
      for (const w of c.windows || []) {
        const key = `${c.number}-${w.label}`
        const level = w.pct >= 100 ? 2 : w.pct >= (w.line ?? 90) - 10 ? 1 : 0
        const before = usageLevels.get(key)
        usageLevels.set(key, level)
        if (before !== undefined && level > before) play(level === 2 ? 'usage-limit' : 'usage-low')
      }
    }
  }
  if ('builds' in state) {
    for (const half of ['android', 'desktop']) {
      const now = state.builds?.[half]?.status ?? 'none'
      const before = buildStates.get(half)
      buildStates.set(half, now)
      if (before !== undefined && before !== now) {
        if (now === 'ok') play('build-done')
        else if (now === 'failed') play('build-failed')
      }
    }
  }
}

// ---------- the settings box ----------

function drawSettings() {
  document.getElementById('sound-on').textContent = sound.on ? 'on' : 'off'
  document.getElementById('voice-on').textContent = sound.voice ? 'on' : 'off'
  document.getElementById('volume').value = sound.volume
  document.getElementById('event-list').replaceChildren(
    ...Object.entries(SOUNDS).map(([k, s]) =>
      h(
        'div',
        { class: `event-row${sound.on ? '' : ' muted-all'}` },
        h(
          'button',
          {
            class: `check${sound.kinds[k] ? ' on' : ''}`,
            type: 'button',
            role: 'switch',
            'aria-checked': String(sound.kinds[k]),
            onclick: () => {
              sound.kinds[k] = !sound.kinds[k]
              saveSound()
              drawSettings()
            },
          },
          sound.kinds[k] ? '[x]' : '[ ]',
          ' ',
          s.label,
        ),
        h('button', { class: 'btn quiet', type: 'button', onclick: () => play(k, { test: true }) }, '▶ test'),
      ),
    ),
  )
}

function setAll(on) {
  for (const k of Object.keys(SOUNDS)) sound.kinds[k] = on
  saveSound()
  drawSettings()
}

document.getElementById('open-settings').addEventListener('click', () => {
  drawSettings()
  void listMicrophones()
  document.getElementById('settings').hidden = false
})
document.getElementById('close-settings').addEventListener('click', () => (document.getElementById('settings').hidden = true))
document.getElementById('settings').addEventListener('click', e => e.target.id === 'settings' && (e.target.hidden = true))
addEventListener('keydown', e => e.key === 'Escape' && (document.getElementById('settings').hidden = true))
document.getElementById('sound-on').addEventListener('click', () => {
  sound.on = !sound.on
  saveSound()
  drawSettings()
})
document.getElementById('voice-on').addEventListener('click', () => {
  sound.voice = !sound.voice
  saveSound()
  drawSettings()
})
document.getElementById('volume').addEventListener('input', e => {
  sound.volume = Number(e.target.value)
  saveSound()
})
document.getElementById('volume').addEventListener('change', () => play('done', { test: true }))
document.getElementById('all-on').addEventListener('click', () => setAll(true))
document.getElementById('all-off').addEventListener('click', () => setAll(false))

// ---------- speaking a prompt ----------
// The browser's own speech recognition writes into the message box. Browsers
// allow the microphone only on a secure page: localhost on this computer, or HTTPS.

const micButton = document.getElementById('mic')
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition
let listening = null

function stopMic() {
  listening?.stop()
}

micButton.addEventListener('click', () => {
  if (listening) return stopMic()
  if (!window.isSecureContext) {
    return toast(`The microphone works only on a secure page. On this computer open http://localhost:${location.port || 80}; another device needs HTTPS.`, true)
  }
  if (!Recognition) return toast('This browser has no speech recognition. Chrome and Edge do.', true)
  const rec = new Recognition()
  rec.lang = navigator.language || 'en-US'
  rec.continuous = true
  rec.interimResults = true
  const base = composer.value
  const lead = base && !/\s$/.test(base) ? ' ' : ''
  rec.onresult = e => {
    let said = ''
    for (const r of e.results) said += r[0].transcript
    composer.value = base + lead + said.trimStart()
    drafts.set(composerFor, composer.value)
    fitComposer()
  }
  rec.onerror = e => {
    if (e.error === 'no-speech' || e.error === 'aborted') return
    // The words are worked out by the browser maker's online service; Brave and some others ship without it.
    if (e.error === 'network') return toast(navigator.brave ? 'Brave has no speech service, so it cannot turn speech into text. Use Chrome or Edge for the mic.' : 'The browser could not reach its speech service. Check the connection, or try Chrome or Edge.', true)
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') return toast('The microphone is blocked for this page: allow it in the address bar.', true)
    toast(`Microphone: ${e.error}`, true)
  }
  let stream = null
  rec.onend = () => {
    listening = null
    stream?.getTracks().forEach(t => t.stop())
    micButton.classList.remove('rec')
    micButton.textContent = 'mic'
    micButton.setAttribute('aria-pressed', 'false')
    composer.focus()
  }
  listening = rec
  micButton.classList.add('rec')
  micButton.textContent = '● rec'
  micButton.setAttribute('aria-pressed', 'true')
  const chosen = localStorage.getItem(MIC_KEY) || ''
  if (!chosen) return rec.start()
  // The chosen microphone is handed to recognition as a track, which newer
  // Chrome and Edge take; an older browser listens on the system default.
  navigator.mediaDevices
    .getUserMedia({ audio: { deviceId: { exact: chosen } } })
    .then(s => {
      stream = s
      try {
        rec.start(s.getAudioTracks()[0])
      } catch {
        s.getTracks().forEach(t => t.stop())
        stream = null
        toast('This browser listens on the system microphone only.', true)
        rec.start()
      }
    })
    .catch(() => {
      toast('The chosen microphone is not available: using the system one.', true)
      rec.start()
    })
})

// ---------- choosing the microphone ----------

const MIC_KEY = 'ultraview.mic'
const micSelect = document.getElementById('mic-device')

/** Lists the microphones; their names show only once the page may use one, so it asks once. */
async function listMicrophones() {
  if (!navigator.mediaDevices?.enumerateDevices) {
    micSelect.replaceChildren(h('option', { value: '' }, 'Not available on this page (needs HTTPS)'))
    micSelect.disabled = true
    return
  }
  let devices = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput')
  if (devices.length && devices.every(d => !d.label)) {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true })
      s.getTracks().forEach(t => t.stop())
      devices = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput')
    } catch {
      // Not allowed: the list shows without names.
    }
  }
  const chosen = localStorage.getItem(MIC_KEY) || ''
  micSelect.disabled = false
  micSelect.replaceChildren(
    h('option', { value: '' }, 'System default'),
    ...devices.filter(d => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications').map((d, i) => h('option', { value: d.deviceId, selected: d.deviceId === chosen }, d.label || `Microphone ${i + 1}`)),
  )
}

micSelect.addEventListener('change', () => localStorage.setItem(MIC_KEY, micSelect.value))
navigator.mediaDevices?.addEventListener?.('devicechange', () => !document.getElementById('settings').hidden && listMicrophones())

document.getElementById('agent-form').addEventListener('submit', stopMic)

/** Draws the parts in `state`; an update carries only the parts that changed. */
function show(state) {
  hear(state)
  if (Array.isArray(state.commands)) {
    commandList = state.commands
    if (document.activeElement === composer) updateCompletions()
  }
  if (state.session?.title) {
    document.getElementById('session-title').textContent = state.session.title
    document.title = `${state.session.title} · Ultraview`
  }
  for (const [id, key, draw] of CARDS) {
    if (!(key in state)) continue
    const text = JSON.stringify(state[key] ?? null)
    if (drawn[id] === text) continue
    drawn[id] = text
    if (id === 'agents') draw(state[key]) // patched in place, never rebuilt
    else redraw(id, () => draw(state[key]))
  }
}

function setLink(kind, text) {
  const link = document.getElementById('link')
  link.className = `link ${kind}`
  document.getElementById('link-text').textContent = text
}

let events = null

function connect() {
  events?.close()
  events = new EventSource('/api/events')
  events.onopen = () => setLink('live', 'Live')
  events.onmessage = e => {
    setLink('live', 'Live')
    show(JSON.parse(e.data))
  }
  events.onerror = async () => {
    setLink('lost', 'Reconnecting…')
    // Turned away (a new PIN, or no longer allowed) rather than cut off: ask again.
    try {
      const s = await (await fetch('/api/session')).json()
      if (s.needsPin && !s.signedIn) {
        events.close()
        askPin()
      }
    } catch {}
  }
}

function askPin() {
  document.getElementById('main').hidden = true
  document.getElementById('login').hidden = false
  document.getElementById('pin').focus()
}

document.getElementById('login-form').addEventListener('submit', async e => {
  e.preventDefault()
  const error = document.getElementById('login-error')
  error.textContent = ''
  const res = await fetch('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Ultraview': '1' },
    body: JSON.stringify({ pin: document.getElementById('pin').value }),
  })
  const r = await res.json().catch(() => ({}))
  if (!res.ok) {
    error.textContent = r.error || 'That did not work.'
    return
  }
  document.getElementById('pin').value = ''
  start()
})

async function start() {
  let s
  try {
    s = await (await fetch('/api/session')).json()
  } catch {
    setLink('lost', 'Claude Code is not reachable')
    setTimeout(start, 3000)
    return
  }
  if (s.error) {
    setLink('lost', s.error)
    return
  }
  if (s.needsPin && !s.signedIn) return askPin()
  document.getElementById('login').hidden = true
  document.getElementById('main').hidden = false
  connect()
}

start()
