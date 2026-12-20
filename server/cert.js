'use strict'
// A self-signed certificate for the dashboard's HTTPS mode, made with Node's
// own crypto: an EC P-256 key, and an X.509 v3 certificate written out in DER
// by hand (Node reads certificates but does not make them). It names this
// computer's host name and addresses, so a browser that has accepted it once
// treats the page as secure, and lets it use the microphone.

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const VALID_DAYS = 365
const RENEW_DAYS = 30 // made again when this close to running out

// ---------- DER ----------

function len(n) {
  if (n < 0x80) return Buffer.from([n])
  const bytes = []
  while (n > 0) {
    bytes.unshift(n & 0xff)
    n >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}
const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), len(body.length), body])
const seq = (...items) => tlv(0x30, Buffer.concat(items))
const set = (...items) => tlv(0x31, Buffer.concat(items))
const explicit = (n, body) => tlv(0xa0 + n, body)
const octets = body => tlv(0x04, body)
const bits = body => tlv(0x03, Buffer.concat([Buffer.from([0]), body]))
const utf8 = text => tlv(0x0c, Buffer.from(text, 'utf8'))
const bool = value => tlv(0x01, Buffer.from([value ? 0xff : 0]))

function integer(bytes) {
  let b = Buffer.from(bytes)
  while (b.length > 1 && b[0] === 0 && b[1] < 0x80) b = b.subarray(1)
  if (b[0] >= 0x80) b = Buffer.concat([Buffer.from([0]), b])
  return tlv(0x02, b)
}

function oid(text) {
  const parts = text.split('.').map(Number)
  const out = [parts[0] * 40 + parts[1]]
  for (const p of parts.slice(2)) {
    const chunk = [p & 0x7f]
    for (let v = p >> 7; v > 0; v >>= 7) chunk.unshift((v & 0x7f) | 0x80)
    out.push(...chunk)
  }
  return tlv(0x06, Buffer.from(out))
}

/** UTCTime up to 2049, GeneralizedTime after, as RFC 5280 asks. */
function time(date) {
  const iso = date.toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z'
  return date.getUTCFullYear() < 2050 ? tlv(0x17, Buffer.from(iso.slice(2))) : tlv(0x18, Buffer.from(iso))
}

function ipBytes(ip) {
  if (ip.includes('.')) return Buffer.from(ip.split('.').map(Number))
  const [head, tail = ''] = ip.split('::')
  const h = head ? head.split(':') : []
  const t = tail ? tail.split(':') : []
  const groups = [...h, ...Array(8 - h.length - t.length).fill('0'), ...t]
  return Buffer.concat(groups.map(g => Buffer.from(g.padStart(4, '0'), 'hex')))
}

// ---------- the certificate ----------

function make(names, ips) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const ecdsaSha256 = seq(oid('1.2.840.10045.4.3.2'))
  const name = seq(set(seq(oid('2.5.4.3'), utf8('Ultraview'))))
  const now = new Date(Date.now() - 60 * 60 * 1000)
  const until = new Date(now.getTime() + VALID_DAYS * 24 * 60 * 60 * 1000)
  const altNames = seq(...names.map(n => tlv(0x82, Buffer.from(n))), ...ips.map(ip => tlv(0x87, ipBytes(ip))))
  const extensions = seq(
    seq(oid('2.5.29.19'), bool(true), octets(seq())), // basicConstraints: not a CA
    seq(oid('2.5.29.15'), bool(true), octets(tlv(0x03, Buffer.from([0x07, 0x80])))), // keyUsage: digitalSignature
    seq(oid('2.5.29.37'), octets(seq(oid('1.3.6.1.5.5.7.3.1')))), // extKeyUsage: serverAuth
    seq(oid('2.5.29.17'), octets(altNames)), // subjectAltName
  )
  const tbs = seq(
    explicit(0, integer([2])),
    integer(crypto.randomBytes(16)),
    ecdsaSha256,
    name,
    seq(time(now), time(until)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    explicit(3, extensions),
  )
  const signature = crypto.sign('sha256', tbs, { key: privateKey, dsaEncoding: 'der' })
  const der = seq(tbs, ecdsaSha256, bits(signature))
  const pem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`
  return { cert: pem, key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }
}

/**
 * The certificate kept in `dir`, made again when it is missing, runs out
 * soon, or does not name every one of `names` and `ips` (a new network
 * address, say). Returns `{ cert, key, fingerprint }`.
 */
function certificateFor(dir, names, ips) {
  const certFile = path.join(dir, 'https-cert.pem')
  const keyFile = path.join(dir, 'https-key.pem')
  try {
    const cert = fs.readFileSync(certFile, 'utf8')
    const key = fs.readFileSync(keyFile, 'utf8')
    const x = new crypto.X509Certificate(cert)
    const alt = (x.subjectAltName || '').split(', ')
    // Addresses compared as bytes: Node writes ::1 out as 0:0:0:0:0:0:0:1.
    const altIps = new Set(alt.filter(a => a.startsWith('IP Address:')).map(a => ipBytes(a.slice(11)).toString('hex')))
    const covers = names.every(n => alt.includes(`DNS:${n}`)) && ips.every(ip => altIps.has(ipBytes(ip).toString('hex')))
    const fresh = new Date(x.validTo).getTime() - Date.now() > RENEW_DAYS * 24 * 60 * 60 * 1000
    if (covers && fresh) return { cert, key, fingerprint: x.fingerprint256 }
  } catch {}
  const made = make(names, ips)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(keyFile, made.key, { mode: 0o600 })
  fs.writeFileSync(certFile, made.cert)
  return { ...made, fingerprint: new crypto.X509Certificate(made.cert).fingerprint256 }
}

module.exports = { certificateFor }
