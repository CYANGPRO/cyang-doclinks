import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { setTimeout as pause } from 'node:timers/promises'
import { sendDispatch, verifyDispatch } from '../../src/lib/queueDispatch.ts'
const { Miniflare, Response: RuntimeResponse } = createRequire(import.meta.url)('miniflare')
const config = JSON.parse(readFileSync(new URL('wrangler.jsonc', import.meta.url), 'utf8'))
const script = readFileSync(new URL(config.main, import.meta.url), 'utf8')
const [consumer] = config.queues.consumers
const hostname = 'https://doclinks-queue-wake.yangx541.workers.dev'
const callback = 'https://www.cyang.io/api/dispatch'
const secret = randomBytes(32).toString('hex').toUpperCase()
const mac = (data, key = secret) => createHmac('sha256', key).update(data).digest('hex')

async function fixture(t, mode = 'true', key = secret) {
  const calls = []
  const errors = []
  const failures = new Map()
  const previousFetch = globalThis.fetch
  const vars = {
    DOCLINKS_DISPATCH_ENABLED: mode === 'true' ? '1' : mode,
    DOCLINKS_DISPATCH_SECRET: secret,
    DOCLINKS_DISPATCH_URL: hostname,
    VERCEL_ENV: 'production',
  }
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]))
  Object.assign(process.env, vars)
  const mf = new Miniflare({
    modules: true,
    script,
    compatibilityDate: config.compatibility_date,
    bindings: { DISPATCH_ENABLED: mode, DISPATCH_SECRET: key },
    queueProducers: { [config.queues.producers[0].binding]: config.queues.producers[0].queue },
    queueConsumers: {
      [consumer.queue]: {
        maxBatchSize: consumer.max_batch_size,
        maxBatchTimeout: consumer.max_batch_timeout,
        maxRetries: consumer.max_retries,
      },
    },
    kvNamespaces: [config.kv_namespaces[0].binding],
    outboundService: async (req) => {
      const text = await req.text()
      const r = new Request(req.url, {
        method: req.method,
        headers: Object.fromEntries(req.headers),
        body: text,
      })
      const job = await verifyDispatch(r)
      if (!job || req.url !== callback || text !== JSON.stringify({ job })) {
        errors.push('Unverified or unexpected callback')
        return new RuntimeResponse(null, { status: 403 })
      }
      calls.push(job)
      if (failures.has(job)) return failures.get(job)()
      return RuntimeResponse.json({ ok: true })
    },
  })
  t.after(async () => {
    await mf.dispose()
    globalThis.fetch = previousFetch
    for (const [k, v] of Object.entries(old))
      if (v == null) delete process.env[k]
      else process.env[k] = v
    assert.deepEqual(errors, [])
  })
  await mf.ready
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(url).origin, hostname)
    assert.equal(init.redirect, 'error')
    const { method, headers, body } = init
    const res = await mf.dispatchFetch(url, { method, headers, body })
    return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers })
  }
  const getStatus = async () => (await mf.dispatchFetch(hostname + '/status')).json()
  const post = async (path, body, opts = {}) => {
    const time = String(opts.time ?? Date.now())
    const input = [
      opts.version ?? 'doclinks-v1',
      opts.direction ?? 'to-worker',
      opts.path ?? path,
      time,
      opts.body ?? body,
    ].join('\n')
    const r = await mf.dispatchFetch(hostname + path, {
      method: 'POST',
      headers: {
        'Content-Type': opts.type ?? 'application/json',
        'X-Dispatch-Time': time,
        'X-Dispatch-Signature': mac(input, opts.key),
      },
      body,
    })
    await r.text()
    return r.status
  }
  const worker = await mf.getWorker()
  const queue = async (...bodies) =>
    worker.queue(
      consumer.queue,
      bodies.map((body, i) => ({ id: 'msg' + i, body, timestamp: new Date(), attempts: 1 })),
    )
  return { calls, mf, failures, getStatus, queue, post }
}

async function until(predicate) {
  for (let i = 0; i < 60; i++) {
    if (await predicate()) return
    await pause(100)
  }
  assert.fail('Local queue did not reach expected state')
}

test('disabled mode rejects signed calls and drains old timing hints without touching the site', async (t) => {
  const { post, queue, calls, getStatus } = await fixture(t, 'false')
  assert.deepEqual(await getStatus(), { enabled: false, probeOK: false, queue: true, kv: true })
  assert.equal(await post('/probe', '{}'), 503)
  assert.equal(await post('/signal', '{"job":"scan"}'), 503)
  const r = await queue({ job: 'scan' }, { job: 'webhooks' }, { job: 'probe' })
  assert.deepEqual(r.explicitAcks.sort(), ['msg0', 'msg1', 'msg2'])
  assert.deepEqual(r.retryMessages, [])
  assert.deepEqual(calls, [])
})

test('an invalid secret keeps both dispatch and the probe off', async (t) => {
  const { post, getStatus, queue, calls } = await fixture(t, 'true', 'invalid')
  assert.equal((await getStatus()).enabled, false)
  assert.equal(await post('/probe', '{}'), 403)
  await queue({ job: 'probe' }, { job: 'webhooks' })
  assert.deepEqual(calls, [])
})

test('probe status requires a signed site round trip through the real queue', async (t) => {
  const { getStatus, post, calls, failures, mf } = await fixture(t, 'probe')
  assert.equal(await sendDispatch('scan'), false)
  assert.equal(await post('/signal', '{"job":"scan"}'), 503)
  assert.equal(await post('/signal', '{"job":"webhooks"}'), 503)
  const gate = Promise.withResolvers()
  failures.set('probe', async () => {
    await gate.promise
    return RuntimeResponse.json({ ok: true })
  })
  try {
    assert.equal(await sendDispatch('probe'), true)
    await until(() => calls.length > 0)
    assert.equal((await getStatus()).probeOK, false)
  } finally {
    gate.resolve()
  }
  await until(async () => (await getStatus()).probeOK)
  assert.deepEqual(calls, ['probe'])
  assert.deepEqual(await getStatus(), { enabled: false, queue: true, kv: true, probeOK: true })
  const kv = await mf.getKVNamespace('PROBE')
  const receipt = JSON.parse(await kv.get('probe/v1'))
  assert.deepEqual(Object.keys(receipt).sort(), ['proof', 'time'])
  await kv.put('probe/v1', JSON.stringify({ ...receipt, proof: '0'.repeat(64) }))
  assert.equal((await getStatus()).probeOK, false)
  const time = String(Date.now() - 1201000)
  await kv.put('probe/v1', JSON.stringify({ time, proof: mac('doclinks-probe-v1:' + time) }))
  assert.equal((await getStatus()).probeOK, false)
})

test('timestamps, exact payloads and signatures prevent unwanted wake-ups', async (t) => {
  const { post, calls } = await fixture(t)
  const body = '{"job":"scan"}'
  for (const o of [
    { time: Date.now() - 121000 },
    { time: Date.now() + 121000 },
    { body: '{}' },
    { direction: 'to-site' },
    { path: '/probe' },
    { version: 'embers-v1' },
    { key: 'a'.repeat(64) },
    { type: 'text/plain' },
  ])
    assert.equal(await post('/signal', body, o), 403)
  for (const raw of [
    '{"job":"probe"}',
    '{"job":"scan","id":"private"}',
    '{"job":"mail"}',
    '{"job":"scan","job":"webhooks"}',
    'null',
    '',
  ])
    assert.equal(await post('/signal', raw), 400)
  assert.equal(await post('/probe', body), 400)
  assert.equal(await post('/signal', 'x'.repeat(65)), 403)
  assert.equal(await post('/signal?extra=1', body), 404)
  assert.equal(await post('/other', body), 404)
  assert.deepEqual(calls, [])
})

test('the actual site helper and Queue deliver both approved jobs and coalesce a burst', async (t) => {
  const { calls, getStatus } = await fixture(t)
  assert.equal((await getStatus()).enabled, true)
  assert.ok(
    (await Promise.all(['scan', 'scan', 'webhooks', 'webhooks'].map(sendDispatch))).every(Boolean),
  )
  await until(() => calls.length >= 2)
  await pause(200)
  assert.deepEqual(calls.sort(), ['scan', 'webhooks'])
})

test('one failed group retries independently, while success and invalid hints are acknowledged', async (t) => {
  const { queue, failures, calls } = await fixture(t)
  failures.set('scan', () => new RuntimeResponse(null, { status: 503 }))
  const result = await queue(
    { job: 'scan' },
    { job: 'webhooks' },
    { job: 'scan' },
    { job: 'webhooks' },
    { job: 'scan', id: 'private' },
    { job: 'bogus' },
    null,
  )
  assert.equal(result.outcome, 'ok')
  assert.deepEqual(result.explicitAcks.sort(), ['msg1', 'msg3', 'msg4', 'msg5', 'msg6'])
  assert.deepEqual(result.retryMessages.map((m) => m.msgId).sort(), ['msg0', 'msg2'])
  assert.deepEqual(calls.sort(), ['scan', 'webhooks'])
  failures.clear()
  const retried = await queue({ job: 'scan' }, { job: 'scan' })
  assert.deepEqual(retried.explicitAcks.sort(), ['msg0', 'msg1'])
  assert.deepEqual(retried.retryMessages, [])
  assert.equal(calls.filter((j) => j === 'scan').length, 2)
})

test('redirects and invalid acknowledgements trigger retries and cannot mark a probe successful', async (t) => {
  const { getStatus, queue, failures } = await fixture(t, 'probe')
  for (const reply of [
    () =>
      new RuntimeResponse(null, {
        status: 302,
        headers: { location: 'https://redirect.invalid/' },
      }),
    () => RuntimeResponse.json({ ok: false }),
    () => RuntimeResponse.json({ ok: true, other: 'unexpected' }),
    () => new RuntimeResponse('{"ok":true}', { headers: { 'content-type': 'text/plain' } }),
    () => RuntimeResponse.json({ text: 'x'.repeat(300) }),
  ]) {
    failures.set('probe', reply)
    const r = await queue({ job: 'probe' })
    assert.deepEqual(r.retryMessages, [{ msgId: 'msg0' }])
    assert.deepEqual(r.explicitAcks, [])
    assert.equal((await getStatus()).probeOK, false)
  }
})

test('production settings are required on both sides and configuration adds no scheduled events', async (t) => {
  const { calls } = await fixture(t)
  assert.equal(config.triggers, undefined)
  assert.equal(config.queues.producers[0].queue, consumer.queue)
  assert.equal(consumer.max_concurrency, 1)
  assert.equal(consumer.max_retries, 3)
  process.env.VERCEL_ENV = 'preview'
  assert.equal(await sendDispatch('probe'), false)
  assert.equal(await sendDispatch('scan'), false)
  process.env.VERCEL_ENV = 'production'
  process.env.DOCLINKS_DISPATCH_URL = 'https://unexpected.invalid'
  assert.equal(await sendDispatch('webhooks'), false)
  assert.deepEqual(calls, [])
})
