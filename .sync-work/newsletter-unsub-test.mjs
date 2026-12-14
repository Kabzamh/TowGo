// Smoke test for api/newsletter-unsubscribe.js — the built Vercel handler.
// Run: node .sync-work/newsletter-unsub-test.mjs
import { createHmac } from 'node:crypto'

process.env.NEWSLETTER_SECRET = 'test-secret-value'

const mod = await import('./app/api/newsletter-unsubscribe.js')
const handler = mod.default

let passed = 0
let failed = 0
function check(name, ok, extra = '') {
  if (ok) {
    passed++
    console.log(`  PASS | ${name}`)
  } else {
    failed++
    console.log(`  FAIL | ${name}${extra ? ` — ${extra}` : ''}`)
  }
}

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(k, v) {
      this.headers[k] = v
    },
    end(b) {
      this.body = b
    },
  }
}

const tokenFor = (id) => createHmac('sha256', process.env.NEWSLETTER_SECRET).update(String(id)).digest('hex')

const realFetch = globalThis.fetch
let calls = []
globalThis.fetch = async (url, init) => {
  calls.push({ url, init })
  return { ok: true, status: 204 }
}

// 1. Method guard
{
  const res = mockRes()
  await handler({ method: 'POST', url: '/api/newsletter-unsubscribe?id=1&t=' + tokenFor(1) }, res)
  check('POST → 405', res.statusCode === 405, String(res.statusCode))
}

// 2. Missing/bogus token → friendly invalid page, 200, html
{
  const res = mockRes()
  await handler({ method: 'GET', url: '/api/newsletter-unsubscribe?id=1&t=' + 'f'.repeat(64) }, res)
  check('wrong token → invalid page', res.statusCode === 200 && String(res.body).includes('not valid'))
  check('wrong token → text/html', res.headers['Content-Type'] === 'text/html; charset=utf-8')
  check('wrong token → no RPC call', calls.length === 0)
}

// 3. Valid token → RPC called correctly → unsubscribed page
{
  calls = []
  const res = mockRes()
  await handler({ method: 'GET', url: `/api/newsletter-unsubscribe?id=42&t=${tokenFor(42)}` }, res)
  const call = calls[0]
  check('valid token → unsubscribed page', res.statusCode === 200 && String(res.body).includes("You're unsubscribed"))
  check('valid token → RPC url', !!call && call.url.endsWith('/rpc/newsroom_subscription_unsubscribe'), call?.url)
  check('valid token → p_id body', !!call && call.init.body === '{"p_id":42}', call?.init?.body)
  check('valid token → anon auth header', !!call && call.init.headers.apikey?.length > 20)
}

// 4. RPC failure → "something went wrong" page
{
  calls = []
  globalThis.fetch = async () => ({ ok: false, status: 500 })
  const res = mockRes()
  await handler({ method: 'GET', url: `/api/newsletter-unsubscribe?id=42&t=${tokenFor(42)}` }, res)
  check('rpc 500 → retry page', String(res.body).includes('Something went wrong'))
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 204 }
  }
}

// 5. Network error → retry page
{
  globalThis.fetch = async () => {
    throw new Error('boom')
  }
  const res = mockRes()
  await handler({ method: 'GET', url: `/api/newsletter-unsubscribe?id=42&t=${tokenFor(42)}` }, res)
  check('network error → retry page', String(res.body).includes('Something went wrong'))
  globalThis.fetch = realFetch
}

// 6. Missing env secret → invalid page (never verifies)
{
  const saved = process.env.NEWSLETTER_SECRET
  const tok = tokenFor(42)
  delete process.env.NEWSLETTER_SECRET
  const res = mockRes()
  await handler({ method: 'GET', url: `/api/newsletter-unsubscribe?id=42&t=${tok}` }, res)
  check('no secret → invalid page', String(res.body).includes('not valid'))
  process.env.NEWSLETTER_SECRET = saved
}

console.log(`\nRESULT: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
