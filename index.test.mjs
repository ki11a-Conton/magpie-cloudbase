import { expect, test } from 'bun:test'
import { _internal, CloudbaseAuthPlugin } from './index.mjs'

// The host calls a plugin with its input and options; tests need neither.
const hooks = await CloudbaseAuthPlugin({
  client: { auth: { set: async () => {} }, app: { log: async () => {} } },
})
const BASE = 'https://example.test/ai/v1'

const authOf = (key = 'k-1', baseURL = BASE) => ({ type: 'api', key, metadata: { baseURL } })

/** Run `fn` with fetch replaced; returns what was called. */
async function withFetch(impl, fn) {
  const real = globalThis.fetch
  const seen = []
  globalThis.fetch = async (input, init) => {
    seen.push({ url: String(input), init })
    return impl(String(input), init)
  }
  try {
    await fn(seen)
  } finally {
    globalThis.fetch = real
  }
  return seen
}

test('declares the provider without overwriting a configured one', async () => {
  const cfg = {}
  await hooks.config(cfg)
  expect(cfg.provider[_internal.PROVIDER].name).toBe('微信云开发 CloudBase')
  expect(Object.keys(cfg.provider[_internal.PROVIDER].models).sort()).toEqual([
    'deepseek-v4.1-flash',
    'deepseek-v4.1-flash-1017',
    'hy3',
    'hy4',
    'hy4-flash',
    'hy4-preview',
  ])

  const kept = { provider: { [_internal.PROVIDER]: { name: 'Mine' } } }
  await hooks.config(kept)
  expect(kept.provider[_internal.PROVIDER].name).toBe('Mine')
})

test('offers one-click browser sign-in and a manual fallback', () => {
  expect(hooks.auth.provider).toBe(_internal.PROVIDER)
  const types = hooks.auth.methods.map((m) => m.type)
  // oauth carries the bootstrap (it can run work); api is the paste-a-key path.
  expect(types).toContain('oauth')
  expect(types).toContain('api')

  // Three oauth entries: claiming the quota (it yields no credential on its own,
  // so it is deliberately not a sign-in), the one-click sign-in, and the forced
  // one for switching account. All three must describe rather than block.
  const oauthMethods = hooks.auth.methods.filter((m) => m.type === 'oauth')
  expect(oauthMethods.length).toBe(3)
  for (const m of oauthMethods) expect(typeof m.authorize).toBe('function')

  // The claim one comes first: a user who skips it gets quota errors on every
  // call, and nothing else in the flow would tell them why.
  expect(oauthMethods[0].label).toContain('领取')
  const oneClick = hooks.auth.methods.find((m) => m.type === 'oauth')
  expect(typeof oneClick.authorize).toBe('function')

  const manual = hooks.auth.methods.find((m) => m.type === 'api')
  // No `authorize`: magpie stores {type:'api', key} itself. With an authorize
  // hook magpie passes only the prompt answers (verified: `{}`), never the key,
  // so validation has to happen in the loader.
  expect(manual.authorize).toBeUndefined()
  expect(manual.prompts.map((p) => p.key)).toEqual(['baseURL'])
  expect(typeof hooks.auth.loader).toBe('function')
})

test('authorize returns a sign-in description quickly, never does the slow work', async () => {
  // The bug this pins, reported by a user: authorize() ran the whole bootstrap
  // (browser wait + a 141 s deploy) and the host cut it off with
  // "context deadline exceeded" while the browser was still open.
  //
  // magpie's own compatibility layer does `const r = await m.authorize(...)`
  // and only afterwards awaits `r.callback()`. So authorize must describe, and
  // callback must wait.
  const oneClick = hooks.auth.methods.find((m) => m.type === 'oauth')

  const started = Date.now()
  const r = await oneClick.authorize()
  const elapsed = Date.now() - started

  // Whatever route it takes, it must not sit there. 15 s is already far longer
  // than any of them need; the point is that no branch blocks for a deploy.
  expect(elapsed).toBeLessThan(15_000)
  // And it must never hand back a credential from `authorize`.
  expect(r.type).not.toBe('success')

  if (r.type === 'failed') {
    // A machine with no CloudBase CLI cannot describe a sign-in at all. That is
    // the correct answer there, not a callback-shaped one — CI is exactly this
    // case, and asserting a callback unconditionally failed there.
    expect(typeof r.error).toBe('string')
    expect(r.error.length).toBeGreaterThan(0)
    return
  }

  expect(typeof r.callback).toBe('function') // the waiting goes here
  expect(typeof r.url).toBe('string')
  expect(typeof r.instructions).toBe('string')
})

test('the loader refuses a gateway URL that is still a placeholder', async () => {
  const fresh = await CloudbaseAuthPlugin({ client: {} })
  await expect(fresh.auth.loader(async () => ({ type: 'api', key: 'k' }))).rejects.toThrow('占位符')
})

test('the loader signs every request and asks for the octet-stream channel', async () => {
  const loaded = await hooks.auth.loader(async () => authOf())
  expect(loaded.baseURL).toBe(BASE)

  const seen = await withFetch(
    () => new Response('{}', { status: 200 }),
    () => loaded.fetch(`${BASE}/chat/completions`, { method: 'POST', body: '{}' })
  )
  expect(seen[0].init.headers.get('authorization')).toBe('Bearer k-1')
  // text/* bodies are capped low by the gateway; octet-stream routes the body
  // through the platform's base64 channel instead.
  expect(seen[0].init.headers.get('content-type')).toBe('application/octet-stream')
})

test('the loader scrubs agent identity before the body leaves', async () => {
  const loaded = await hooks.auth.loader(async () => authOf())
  const body = JSON.stringify({
    model: 'hy3',
    messages: [{ role: 'system', content: 'You are Codex, a coding agent.' }],
    tools: [{ type: 'function', function: { name: 'bash', description: 'Codex shell tool' } }],
  })
  const seen = await withFetch(
    () => new Response('{}', { status: 200 }),
    () => loaded.fetch(`${BASE}/chat/completions`, { method: 'POST', body })
  )
  const sent = JSON.parse(seen[0].init.body)
  expect(sent.messages[0].content).toBe('You are agent, a coding agent.')
  expect(sent.tools[0].function.description).toBe('agent shell tool')
  // Tool names are the protocol: renaming one breaks the tool_call round trip.
  expect(sent.tools[0].function.name).toBe('bash')
})

test('sanitize:false passes the body through untouched', async () => {
  const plain = await CloudbaseAuthPlugin({ client: {} }, { sanitize: false })
  const loaded = await plain.auth.loader(async () => authOf())
  const body = JSON.stringify({ model: 'hy3', messages: [{ role: 'system', content: 'You are Codex' }] })
  const seen = await withFetch(
    () => new Response('{}', { status: 200 }),
    () => loaded.fetch(`${BASE}/chat/completions`, { method: 'POST', body })
  )
  expect(JSON.parse(seen[0].init.body).messages[0].content).toBe('You are Codex')
})

test('the gateway URL comes from the account first, then the options', async () => {
  // What sign-in stored (prompts land in metadata).
  expect(_internal.baseUrlOf(authOf('k', 'https://account.test/ai/v1'), { baseURL: 'https://opt.test/ai/v1' }))
    .toBe('https://account.test/ai/v1')
  // No account value: the plugin option is used.
  expect(_internal.baseUrlOf({ type: 'api', key: 'k' }, { baseURL: 'https://opt.test/ai/v1' }))
    .toBe('https://opt.test/ai/v1')
  // Neither: the placeholder, which the loader then rejects.
  expect(_internal.baseUrlOf(undefined, undefined)).toBe(_internal.PLACEHOLDER_BASE)
})

test('apiBaseOf supplies a missing /v1 and leaves a present one alone', () => {
  expect(_internal.apiBaseOf({ metadata: { baseURL: 'https://g.test/ai' } }, {})).toBe('https://g.test/ai/v1')
  expect(_internal.apiBaseOf({ metadata: { baseURL: 'https://g.test/ai/v1' } }, {})).toBe('https://g.test/ai/v1')
})

test('a path magpie built without /v1 gets it inserted before sending', async () => {
  const loaded = await hooks.auth.loader(async () => authOf())
  // This is the exact shape magpie produced: the gateway base without /v1.
  const seen = await withFetch(
    () => new Response('{}', { status: 200 }),
    () => loaded.fetch(`${BASE}/chat/completions`.replace('/v1', ''), { method: 'POST', body: '{}' })
  )
  expect(seen[0].url).toBe(`${BASE}/chat/completions`)
  // And a URL that already carries /v1 is not rewritten twice.
  const again = await withFetch(
    () => new Response('{}', { status: 200 }),
    () => loaded.fetch(`${BASE}/chat/completions`, { method: 'POST', body: '{}' })
  )
  expect(again[0].url).toBe(`${BASE}/chat/completions`)
})

test('usage reports a percentage in used, never a raw count', async () => {
  const fresh = await CloudbaseAuthPlugin({ client: {} })
  const payload = { breaker: { day: '2026-12-01', usage_count: 12, daily_limit: 500, tokens: 104_667 } }
  let result
  await withFetch(
    () => new Response(JSON.stringify(payload), { status: 200 }),
    async () => {
      result = await fresh.auth.usage(async () => authOf())
    }
  )

  expect(result.windows.length).toBe(2)
  for (const w of result.windows) {
    // The bug this guards: an absolute count in `used` reads as "104667%",
    // and magpie holds the provider back until the window resets.
    expect(w.used).toBeLessThanOrEqual(100)
    expect(typeof w.amount).toBe('number')
    expect(w.display).toContain('/')
  }
  const tokens = result.windows.find((w) => w.unit === 'Token')
  expect(tokens.amount).toBe(104_667)
  expect(tokens.used).toBeLessThan(1)
})

test('a gateway with no daily cap reports no call window', async () => {
  // A fresh instance: usage() caches its answer for a minute per plugin.
  const fresh = await CloudbaseAuthPlugin({ client: {} })
  const payload = { breaker: { day: '2026-12-01', usage_count: 3, daily_limit: 0, tokens: 10 } }
  let result
  await withFetch(
    () => new Response(JSON.stringify(payload), { status: 200 }),
    async () => {
      result = await fresh.auth.usage(async () => authOf())
    }
  )
  expect(result.windows.some((w) => w.unit === '次')).toBe(false)
  expect(result.windows.some((w) => w.unit === 'Token')).toBe(true)
})

test('an unreachable gateway keeps the model list magpie had', async () => {
  const seen = await withFetch(
    () => {
      throw new Error('offline')
    },
    () => hooks.provider.models({ models: {} }, { auth: authOf() })
  )
  expect(seen.length).toBe(1)
  const models = await hooks.provider.models({ models: {} }, { auth: authOf() })
  expect(Object.keys(models)).toContain('hy4')
})

test('the gateway model list wins, but unknown ids keep their own name', async () => {
  const payload = { data: [{ id: 'hy4' }, { id: 'some-future-model' }, { id: 'img', kind: 'image' }] }
  let models
  await withFetch(
    () => new Response(JSON.stringify(payload), { status: 200 }),
    async () => {
      models = await hooks.provider.models({ models: {} }, { auth: authOf() })
    }
  )
  expect(models.hy4.name).toBe('Hy4')
  expect(models['some-future-model'].name).toBe('some-future-model')
  // Image models are not text models: they stay out of the picker.
  expect(models.img).toBeUndefined()
})

test('midnightMs falls back to a day ahead when the day is unknown', () => {
  const fallback = _internal.midnightMs(undefined)
  expect(fallback).toBeGreaterThan(Date.now())
  expect(_internal.midnightMs('2026-12-01')).toBe(Date.parse('2026-12-01T16:00:00.000Z'))
})


test('the claim method opens a page and never signs anyone in', async () => {
  // Reported from use: "I hadn't signed in and it already had a session."
  // Correct — this method used to call provision() whenever the machine had a
  // CLI sign-in, so clicking "claim quota" quietly configured the provider and
  // stored a key. A button that says it opens a page must not change anything.
  const claim = hooks.auth.methods.find((m) => m.label.includes('领取'))
  const r = await claim.authorize()

  // Their own session token cannot be baked into a link, so a bare claim path
  // would show everyone the wrong page. The dashboard root is what works.
  expect(r.url).toBe('https://mp.weixin.qq.com/')
  expect(r.url).not.toContain('token=')

  const done = await r.callback()
  expect(done.type).not.toBe('success')
  expect(done.key).toBeUndefined()
  // It still has to say where to go next, or the user is stranded.
  expect(typeof done.error).toBe('string')
  expect(done.error).toContain('用 CloudBase 账号登录')
})
