// A particle canvas for the terminal's Raster: every request's tokens become
// particles. Input, cache reads and cache writes fly left -> right into the
// model (the glowing core on the right); output flies back out right -> left.
// Each frame fades the canvas a little, so particles leave trails.
//
// Pixels are half a cell tall: each cell draws '▀' with the top pixel as its
// foreground and the bottom pixel as its background.

export type Kind = 'input' | 'cacheRead' | 'cacheWrite' | 'output'

export const ROWS = 10
const BG = [13, 17, 23] as const
const FADE = 0.8
const HALF_BLOCK = 0x2580
const SPACE = 0x20

const RGB: Record<Kind, readonly [number, number, number]> = {
  input: [79, 195, 247],
  cacheRead: [129, 199, 132],
  cacheWrite: [255, 183, 77],
  output: [206, 147, 216],
}

type Particle = {
  x: number
  y: number
  vx: number
  phase: number
  amp: number
  rgb: readonly [number, number, number]
  bright: number
}

type Pending = { kind: Kind; left: number }

export class TokenStream {
  cols = 0
  private px = 0
  private py = ROWS * 2
  private buf = new Float32Array(0)
  private parts: Particle[] = []
  private queue: Pending[] = []
  private heat = 0
  private t = 0

  /** Sizes the canvas; a change of width clears it. */
  resize(cols: number) {
    if (cols === this.cols) return
    this.cols = cols
    this.px = cols
    this.buf = new Float32Array(this.px * this.py * 3)
    for (let i = 0; i < this.px * this.py; i++) {
      this.buf[i * 3] = BG[0]
      this.buf[i * 3 + 1] = BG[1]
      this.buf[i * 3 + 2] = BG[2]
    }
    this.parts = []
  }

  /** How many particles a count of tokens becomes: log-scaled so a 200k-token
   * cache read doesn't drown a 300-token answer. */
  static particlesFor(tokens: number): number {
    if (tokens <= 0) return 0
    return Math.min(70, Math.max(1, Math.ceil(3.2 * Math.log2(1 + tokens / 40))))
  }

  /** Queues one request's tokens. Input kinds first, output after. */
  feed(u: Record<Kind, number>) {
    for (const kind of ['cacheRead', 'cacheWrite', 'input', 'output'] as const) {
      const n = TokenStream.particlesFor(u[kind])
      if (n > 0) this.queue.push({ kind, left: n })
    }
  }

  /** Queues `n` particles of one kind, merging into a waiting run of it. */
  emit(kind: Kind, n: number) {
    if (n <= 0) return
    const tail = this.queue[this.queue.length - 1]
    if (tail && tail.kind === kind) tail.left += n
    else this.queue.push({ kind, left: n })
  }

  /** True while there is anything left to draw. */
  get isBusy(): boolean {
    return this.queue.length > 0 || this.parts.length > 0 || this.heat > 0.02 || !this.isFaded()
  }

  private isFaded(): boolean {
    // Sample a handful of pixels rather than the whole buffer.
    // The core's two columns on the right always glow: leave them out.
    const n = this.px * this.py
    for (let i = 0; i < n; i += 7) {
      if (i % this.px >= this.px - 2) continue
      const o = i * 3
      if (
        Math.abs(this.buf[o]! - BG[0]) > 2 ||
        Math.abs(this.buf[o + 1]! - BG[1]) > 2 ||
        Math.abs(this.buf[o + 2]! - BG[2]) > 2
      )
        return false
    }
    return true
  }

  /** Advances one frame. */
  step() {
    if (this.px === 0) return
    this.t++
    const w = this.px
    const h = this.py

    // Fade towards the backdrop.
    for (let i = 0; i < w * h; i++) {
      const o = i * 3
      this.buf[o] = BG[0] + (this.buf[o]! - BG[0]) * FADE
      this.buf[o + 1] = BG[1] + (this.buf[o + 1]! - BG[1]) * FADE
      this.buf[o + 2] = BG[2] + (this.buf[o + 2]! - BG[2]) * FADE
    }

    // Emit: a few particles a frame from the head of the queue.
    const head = this.queue[0]
    if (head) {
      const burst = Math.min(head.left, 3)
      for (let i = 0; i < burst; i++) this.spawn(head.kind)
      head.left -= burst
      if (head.left <= 0) this.queue.shift()
    }

    // Move and paint.
    const coreX = w - 2
    const next: Particle[] = []
    for (const p of this.parts) {
      p.x += p.vx
      const y = p.y + Math.sin(p.phase + this.t * 0.25) * p.amp
      const inbound = p.vx > 0
      if (inbound && p.x >= coreX) {
        this.heat = Math.min(1, this.heat + 0.04)
        continue
      }
      if (!inbound && p.x < 0) continue
      this.plot(Math.round(p.x), Math.round(y), p.rgb, p.bright)
      next.push(p)
    }
    this.parts = next

    // The model's core: a pulsing column on the right, hotter while busy.
    this.heat *= 0.94
    const pulse = 0.35 + 0.65 * this.heat + 0.1 * Math.sin(this.t * 0.3)
    const mid = h / 2
    for (let y = 0; y < h; y++) {
      const fall = 1 - Math.abs(y - mid) / mid
      const g = Math.max(0, fall) * pulse
      this.plot(w - 1, y, [255, 240, 200], g)
      this.plot(w - 2, y, [255, 200, 120], g * 0.6)
    }
  }

  private spawn(kind: Kind) {
    const w = this.px
    const h = this.py
    const out = kind === 'output'
    const speed = (w / 26) * (0.7 + Math.random() * 0.6) * (kind === 'cacheRead' ? 1.35 : 1)
    this.parts.push({
      x: out ? w - 3 : 0,
      y: 1 + Math.random() * (h - 3),
      vx: out ? -speed : speed,
      phase: Math.random() * Math.PI * 2,
      amp: 0.4 + Math.random() * 1.4,
      rgb: RGB[kind],
      bright: kind === 'cacheRead' ? 0.6 : 1,
    })
  }

  private plot(x: number, y: number, rgb: readonly [number, number, number], a: number) {
    if (x < 0 || y < 0 || x >= this.px || y >= this.py) return
    const o = (y * this.px + x) * 3
    const k = Math.max(0, Math.min(1, a))
    this.buf[o] = Math.min(255, this.buf[o]! * (1 - k) + rgb[0] * k)
    this.buf[o + 1] = Math.min(255, this.buf[o + 1]! * (1 - k) + rgb[1] * k)
    this.buf[o + 2] = Math.min(255, this.buf[o + 2]! * (1 - k) + rgb[2] * k)
  }

  /** The canvas as a Raster's `cells`. */
  cells(): string {
    const cols = this.cols
    const words = new Uint32Array(cols * ROWS * 3)
    const color = (o: number) =>
      ((this.buf[o]! & 255) << 16) | ((this.buf[o + 1]! & 255) << 8) | (this.buf[o + 2]! & 255)
    const isBg = (o: number) =>
      Math.abs(this.buf[o]! - BG[0]) < 3 &&
      Math.abs(this.buf[o + 1]! - BG[1]) < 3 &&
      Math.abs(this.buf[o + 2]! - BG[2]) < 3
    const bg = (BG[0] << 16) | (BG[1] << 8) | BG[2]
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < cols; c++) {
        const top = ((r * 2) * this.px + c) * 3
        const bot = ((r * 2 + 1) * this.px + c) * 3
        const i = (r * cols + c) * 3
        if (isBg(top) && isBg(bot)) {
          words[i] = SPACE
          words[i + 1] = bg
          words[i + 2] = bg
        } else {
          words[i] = HALF_BLOCK
          words[i + 1] = color(top)
          words[i + 2] = color(bot)
        }
      }
    }
    return toBase64(new Uint8Array(words.buffer))
  }
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
function toBase64(bytes: Uint8Array): string {
  let out = ''
  let i = 0
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]! + B64[(n >> 6) & 63]! + B64[n & 63]!
  }
  const rest = bytes.length - i
  if (rest === 1) {
    const n = bytes[i]! << 16
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]! + '=='
  } else if (rest === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8)
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]! + B64[(n >> 6) & 63]! + '='
  }
  return out
}
