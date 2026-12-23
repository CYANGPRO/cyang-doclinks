// This Worker sends wake-ups only. The existing site claims the authoritative
// database rows, calls the scanner and delivers webhooks.
const origin = 'https://www.cyang.io'
const callback = '/api/dispatch'
const receiptKey = 'probe/v1'
const ttl = 1200
const encoder = new TextEncoder()
const hex = (bytes) =>
  Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
const bytes = (mac) => Uint8Array.from(mac.match(/../g), (s) => parseInt(s, 16))
const signed = (direction, path, time, body) =>
  encoder.encode(['doclinks-v1', direction, path, time, body].join('\n'))
const reply = (body, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
const reject = (status) => reply({ ok: false }, status)
const enabled = (env) => env.DISPATCH_ENABLED === 'true' && validKey(env)
const validKey = (env) => /^[0-9a-fA-F]{64}$/.test(env.DISPATCH_SECRET || '')
const canProbe = (env) => enabled(env) || (env.DISPATCH_ENABLED === 'probe' && validKey(env))
const supported = (job) => job === 'scan' || job === 'webhooks'
const permitted = (env, job) => (job === 'probe' ? canProbe(env) : supported(job) && enabled(env))

function key(env) {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(env.DISPATCH_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )
}

async function readSmall(body, limit) {
  if (!body) throw Error('Missing body')
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let raw = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return raw + decoder.decode()
    if ((limit -= value.length) < 0) {
      await reader.cancel()
      throw Error('Body too large')
    }
    raw += decoder.decode(value, { stream: true })
  }
}

async function authenticate(req, env, path) {
  const time = req.headers.get('X-Dispatch-Time') || ''
  const mac = req.headers.get('X-Dispatch-Signature') || ''
  if (
    !validKey(env) ||
    !/^\d{13}$/.test(time) ||
    Math.abs(Date.now() - Number(time)) >= 120000 ||
    !/^[0-9a-f]{64}$/.test(mac) ||
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers.get('Content-Type') || '')
  )
    return null
  const raw = await readSmall(req.body, 64)
  if (
    !(await crypto.subtle.verify(
      'HMAC',
      await key(env),
      bytes(mac),
      signed('to-worker', path, time, raw),
    ))
  )
    return null
  return raw
}

async function wakeSite(env, job) {
  const time = String(Date.now())
  const body = JSON.stringify({ job })
  const mac = await crypto.subtle.sign(
    'HMAC',
    await key(env),
    signed('to-site', callback, time, body),
  )
  const res = await fetch(origin + callback, {
    method: 'POST',
    redirect: 'manual',
    body,
    headers: {
      'Content-Type': 'application/json',
      'X-Dispatch-Time': time,
      'X-Dispatch-Signature': hex(mac),
    },
    signal: AbortSignal.timeout(job === 'probe' ? 8000 : job === 'scan' ? 130000 : 70000),
  })
  if (
    res.status !== 200 ||
    !/^application\/json(?:\s*;|$)/i.test(res.headers.get('Content-Type') || '')
  )
    throw Error('Site refused')
  const data = JSON.parse(await readSmall(res.body, 256))
  if (data?.ok !== true || Object.keys(data).length !== 1) throw Error('Missing acknowledgement')
}

const proofInput = (time) => encoder.encode('doclinks-probe-v1:' + time)
async function markProbe(env) {
  const time = String(Date.now())
  const proof = hex(await crypto.subtle.sign('HMAC', await key(env), proofInput(time)))
  await env.PROBE.put(receiptKey, JSON.stringify({ time, proof }), { expirationTtl: ttl })
}

async function probeOK(env) {
  if (!canProbe(env)) return false
  const receipt = await env.PROBE.get(receiptKey, 'json')
  if (
    !receipt ||
    !/^\d{13}$/.test(receipt.time) ||
    !/^[a-f0-9]{64}$/.test(receipt.proof) ||
    Math.abs(Date.now() - Number(receipt.time)) >= ttl * 1000
  )
    return false
  return crypto.subtle.verify(
    'HMAC',
    await key(env),
    bytes(receipt.proof),
    proofInput(receipt.time),
  )
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url)
    const path = url.pathname
    if (url.search) return reject(404)
    if (path === '/status' && req.method === 'GET')
      return reply({
        enabled: enabled(env),
        queue: !!env.WAKEUPS,
        kv: !!env.PROBE,
        probeOK: await probeOK(env).catch(() => false),
      })
    if (req.method !== 'POST' || (path !== '/signal' && path !== '/probe')) return reject(404)
    const raw = await authenticate(req, env, path).catch(() => null)
    if (raw === null) return reject(403)
    if (path === '/probe' ? raw !== '{}' : !/^{"job":"(scan|webhooks)"}$/.test(raw))
      return reject(400)
    const job = path === '/probe' ? 'probe' : JSON.parse(raw).job
    if (!permitted(env, job)) return reject(503)
    try {
      await env.WAKEUPS.send({ job })
      return reply({ ok: true })
    } catch {
      return reject(503)
    }
  },

  async queue(batch, env) {
    // Group only within this batch. Repeated signals in later batches must
    // still wake the site in case more rows were added during the first call.
    const groups = new Map()
    for (const message of batch.messages) {
      const hint = message.body
      if (
        !hint ||
        typeof hint !== 'object' ||
        Object.keys(hint).length !== 1 ||
        !permitted(env, hint.job)
      ) {
        message.ack()
        continue
      }
      if (!groups.has(hint.job)) groups.set(hint.job, [])
      groups.get(hint.job).push(message)
    }
    await Promise.all(
      Array.from(groups, async ([job, messages]) => {
        try {
          await wakeSite(env, job)
          if (job === 'probe') await markProbe(env)
          for (const m of messages) m.ack()
        } catch {
          console.warn('Queue callback failed', job)
          for (const m of messages) m.retry()
        }
      }),
    )
  },
}
