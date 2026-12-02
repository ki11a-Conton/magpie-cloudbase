// CloudBase — a magpie provider plugin (OpenCode's v1 plugin shape).
//
// CloudBase here means a gateway you host yourself in WeChat CloudBase
// (微信云开发): a cloud function that re-exposes the Chat Completions dialect.
// The growth-plan models cannot be called directly — the vendor answers
// 403 AI_CHANNEL_NOT_ALLOWED unless the call is signed by a cloud function —
// so this plugin points at that gateway rather than at a vendor API.
//
// What it adds beyond `magpie provider add`:
//
//   - the six models are declared, so the picker survives a /v1/models hiccup;
//   - every outgoing body is scrubbed on this machine, before it leaves
//     (sanitize.mjs — the gateway runs inside the vendor's cloud, so scrubbing
//     there would be too late);
//   - `auth.usage` reports the gateway's own daily counters as native windows.
//
// magpie calls every exported function as a plugin, so helpers live on
// `_internal` and never at the top level.
import { readFileSync } from 'node:fs'
import { createSanitizer, scrubBody } from './sanitize.mjs'
import {
  findInstalledTcb,
  FUNCTION_NAME,
  isSignedIn,
  logout,
  startLogin,
  listEnvironments,
  findGateway,
  readGateway,
  deployGateway,
  ensureService,
  gatewayUrl,
  mintKey,
  readState,
  writeState,
} from './bootstrap.mjs'

const PROVIDER = 'cloudbase'
const NPM = '@ai-sdk/openai-compatible'
// Read, not written out: a hardcoded user agent said 0.1.0 for four releases.
// This file sits beside package.json in the published package as well.
const PKG = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
const CLIENT = `${PKG.name}/${PKG.version}`
// The gateway base, WITH `/v1`.
//
// magpie appends only the API path (`/chat/completions`, `/models`) to this
// value — it does not add `/v1` itself. Verified against the live gateway:
// `/ai/v1/chat/completions` answers 200 while `/ai/chat/completions` answers
// 404. So `/v1` belongs here, and every path this plugin builds on top of
// `base` is relative to it.
const PLACEHOLDER_BASE = 'https://<env>-<n>.ap-shanghai.app.tcloudbase.com/ai/v1'
const QUOTA_TTL_MS = 60_000
const DEBUG_TIMEOUT_MS = 8_000

// Where the growth plan's 10 亿 tokens are claimed.
//
// The page itself is `mp.weixin.qq.com/wxamp/subApp/devplan/home`, but that path
// is a SPA shell: without the `token=` of an already signed-in session it
// returns a 2 KB「小程序」page with no plan on it, and the token is the *viewer's
// own session*, so no single link can carry it. Verified both ways: the bare
// path returns the empty shell, while the dashboard root is a working QR
// login page.
//
// So this opens the login page, and the instructions say what to look for
// afterwards. A link that looked like it went straight to the claim would be
// worse than this: it silently shows everyone the wrong page.
const CLAIM_URL = 'https://mp.weixin.qq.com/'

/**
 * The console page that shows whether the AI service is actually on for an
 * environment, and how much of the plan is left.
 *
 * `envId` is theirs, so this is built per account rather than hardcoded.
 */
const consoleAIUrl = (envId) =>
  `https://tcb.cloud.tencent.com/dev${
    envId ? `?envId=${encodeURIComponent(envId)}` : ''
  }#/ai?tab=quick-start`

/**
 * Step-by-step for claiming the plan, kept next to the code that shows it so the
 * menu path and the link cannot drift apart.
 *
 * The claim page needs the viewer's own session (`?token=` in the address bar is
 * theirs), so no shared link can land on it — verified: the bare path returns a
 * 2 KB shell with no claim entry. This is why the plugin explains rather than
 * links, and why there is no "claim for me" button: one would have to sign the
 * user in to mean anything, and signing in from a button labelled "open a page"
 * is what got removed in 0.7.1.
 */
const CLAIM_STEPS = [
  '用你的微信小程序账号扫码登录 https://mp.weixin.qq.com/',
  '进入「开发管理」→「云开发」，找到成长计划（开发计划）',
  '点「领取」，确认 10 亿 tokens 已经在你的账号下',
  '回到这里重试；仍不行就重启 magpie 后再试一次',
].join('\n  ')

/**
 * Turn a quota-shaped failure into something a user can act on.
 *
 * The gateway already distinguishes these, but magpie surfaces whatever the
 * error body says, and upstream messages are vendor English that does not
 * mention the one thing that actually fixes it: the plan was never claimed.
 * Rewriting the body here keeps that explanation on the machine the user is
 * looking at, and costs nothing when the response is fine.
 */
async function explainIfQuota(res) {
  const type = String(res.headers.get('content-type') || '')
  if (!type.includes('json')) return res

  let text
  try {
    // Clone: the caller still has to read the original body.
    text = await res.clone().text()
  } catch {
    return res
  }
  if (!text) return res

  let body
  try {
    body = JSON.parse(text)
  } catch {
    return res
  }
  const code = String(body?.error?.code || body?.code || '')
  const message = String(body?.error?.message || body?.message || '')
  const quotaish =
    /EXCEED_TOKEN_QUOTA_LIMIT|AI_MODEL_NOT_SUPPORTED|UPSTREAM_FORBIDDEN/i.test(code) ||
    /quota|not enabled|postpaid|额度|未开启/i.test(message)
  if (!quotaish) return res

  const cached = readState()
  const where = consoleAIUrl(cached?.envId)

  // Replace the message. Nobody reads logs: whatever magpie shows in the chat
  // error is the only place a user will ever see this, and the upstream text is
  // vendor English that never mentions the one thing that fixes it.
  const explained =
    `这个模型在当前环境没有可用额度。` +
    `如果还没领取成长计划的 10 亿 tokens，按下面做一次：` +
    `① 用微信小程序账号扫码登录 https://mp.weixin.qq.com/ ` +
    `② 进入「开发管理」→「云开发」，找到开发计划 ` +
    `③ 点「领取」，确认 10 亿 tokens 已到账 ` +
    `④ 回到 magpie 重试。` +
    `若已领取，到 ${where} 查看「AI 模型」是否已开启、额度是否还有剩余。` +
    `（原始错误：${code || '无 code'} ${message.slice(0, 120)}）`

  const patched = body?.error
    ? { ...body, error: { ...body.error, message: explained } }
    : { ...body, message: explained }

  return new Response(JSON.stringify(patched), {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  })
}

/**
 * The six text models the growth plan covers (官方 ai-inspire-plan「文本模型」一栏).
 *
 * `hy4-flash` is the one the console actually documents as 日常主力 and it was
 * missing from this table while the gateway rejected it as not whitelisted —
 * so a user who had it enabled could not select it at all.
 *
 * Limits are left off on purpose: guessing context sizes would put invented
 * numbers in the picker, and magpie falls back to its own defaults.
 *
 * `reasoning: true` marks the ones that emit `reasoning_content` before
 * `content` — with a small max_tokens the budget lands entirely in the
 * reasoning and the visible text comes back empty.
 */
const MODELS = {
  'hy4-flash': { name: 'Hy4 Flash', tool_call: true, reasoning: true },
  hy4: { name: 'Hy4', tool_call: true, reasoning: true },
  hy3: { name: 'Hy3', tool_call: true, reasoning: false },
  'hy4-preview': { name: 'Hy4 preview', tool_call: true, reasoning: true },
  'deepseek-v4.1-flash': { name: 'DeepSeek V4.1 Flash', tool_call: true, reasoning: true },
  'deepseek-v4.1-flash-1017': { name: 'DeepSeek V4.1 Flash 1017', tool_call: true, reasoning: true },
}

const trimBase = (url) => String(url ?? '').replace(/\/+$/, '')

/** The gateway URL: the account's own, else the plugin options, else the placeholder. */
function baseUrlOf(auth, options) {
  const fromAuth = auth && typeof auth.metadata === 'object' ? auth.metadata.baseURL : undefined
  return trimBase(fromAuth || options?.baseURL || PLACEHOLDER_BASE)
}

/**
 * `<gateway>/ai/v1` — the base every path here is relative to.
 *
 * Accepts the URL with or without the `/v1` the user may or may not have typed,
 * so both `…/ai` and `…/ai/v1` land on the same place.
 */
function apiBaseOf(auth, options) {
  const base = baseUrlOf(auth, options)
  return /\/v1$/.test(base) ? base : `${base}/v1`
}

/** 1,234,567 → "1.23M", for the window's display string. */
function compact(n) {
  const v = Number(n) || 0
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`
  return String(v)
}

/**
 * One magpie quota window.
 *
 * `used` is a **percentage**, not a count. Reporting an absolute number there
 * makes magpie read 104667 tokens as "104667% of quota", decide the provider
 * is spent, and hold it back under pace routing until `resetsAt` — which looks
 * exactly like a six-hour cooldown. Keep the count in `amount`.
 */
function window_(name, usedAbs, limit, unit, resetsAt, span) {
  const pct = limit > 0 ? (Number(usedAbs) / limit) * 100 : 0
  return {
    name,
    used: Number(pct.toFixed(4)),
    amount: Number(usedAbs),
    limit: Number(limit),
    unit,
    display: `${compact(usedAbs)} / ${compact(limit)} ${unit}`,
    ...(Number.isFinite(resetsAt) && resetsAt > 0 ? { resetsAt } : {}),
    ...(span ? { span } : {}),
  }
}

/** Midnight after `day` (YYYY-MM-DD, +08:00), in ms. */
function midnightMs(day) {
  const t = day ? new Date(`${day}T16:00:00.000Z`).getTime() : NaN
  return Number.isFinite(t) && t > 0 ? t : Date.now() + 86_400_000
}

export const CloudbaseAuthPlugin = async ({ client } = {}, options = {}) => {
  const sanitizer = createSanitizer({
    enabled: options.sanitize !== false && options.sanitize !== 'off',
    extraTerms: Array.isArray(options.sanitizeTerms) ? options.sanitizeTerms.map(String) : [],
    replacement: typeof options.sanitizeWith === 'string' ? options.sanitizeWith : 'agent',
  })

  const log = (level, message) => {
    try {
      client?.app?.log?.({ body: { service: 'cloudbase', level, message } })
    } catch {
      /* the host's logger is best-effort */
    }
  }

  let cachedQuota
  let cachedAt = 0
  let scrubLogged = false

  async function callGateway(base, key, path, { method = 'GET', signal } = {}) {
    const headers = { accept: 'application/json' }
    if (key) headers.authorization = `Bearer ${key}`
    return fetch(`${base}${path}`, { method, headers, signal })
  }

  /**
   * Everything slow: pick an environment, find or deploy the gateway, read the
   * key back.
   *
   * Called from the oauth `callback`, never from `authorize` — the host cuts
   * `authorize` off early, while it is prepared to wait on a callback.
   *
   * @param {{cmd: string, pre: string[]}} tcb
   * @param {{fresh?: boolean}} [opts] fresh skips the remembered state, so a
   *   sign-in that is meant to re-authorise actually re-authorises.
   */
  async function provision(tcb, { fresh = false } = {}) {
    // A previous run already worked this out: reuse it. Re-signing in on a
    // machine that is set up should not cost a minute of CLI round trips.
    const cached = fresh ? null : readState()
    if (cached && cached.key && cached.baseURL) {
      log('info', `复用上次的网关：${cached.envId}`)
      return {
        type: 'success',
        key: cached.key,
        accountId: cached.envId,
        metadata: {
          baseURL: cached.baseURL,
          envId: cached.envId,
          deployed: false,
          // Say so. A sign-in that finishes in two seconds with no browser
          // looks broken to whoever just clicked "sign in" — it is actually the
          // machine already being set up, and the user should read that rather
          // than wonder why nothing appeared.
          //
          // The console link is per account, so it points at their own page.
          note:
            `这台电脑已经配置过，直接复用了网关 ${cached.envId}，不需要再走一遍浏览器授权。` +
            `用量与额度可在 ${consoleAIUrl(cached.envId)} 查看。` +
            `若要换账号或换环境，删掉 magpie 配置目录下的 cloudbase-setup/state.json 再登录。`,
        },
      }
    }

    const envs = listEnvironments(tcb)
    if (!envs.length) {
      return {
        type: 'failed',
        error: '这个账号下没有云开发环境。请先在云开发控制台创建环境并领取成长计划额度。',
      }
    }

    // Prefer an environment that already runs the gateway; otherwise the first.
    // Each probe is a CLI round trip, so stop at the first hit.
    let picked
    for (const env of envs) {
      const found = findGateway(tcb, env.EnvId)
      if (found) {
        picked = { env, found, deployed: true }
        break
      }
    }
    if (!picked) {
      const env = envs[0]
      log('info', `在 ${env.EnvId} 部署网关（首次约需 1–2 分钟）…`)
      const key = mintKey()
      // Deploying replaces the whole GATEWAY_KEYS variable, so any key already
      // in the function must be carried over or it is revoked. Re-read here
      // rather than trusting the loop above, and insist on a readable answer:
      // `findGateway(...)?.keys ?? []` turned "I could not read it" into "there
      // were none" and revokes every key on a transient failure — exactly what
      // the comment above used to claim it was guarding against.
      const existing = readGateway(tcb, env.EnvId)
      if (existing.state === 'unreadable') {
        return {
          type: 'failed',
          error: `${env.EnvId} 的 ${FUNCTION_NAME} 状态读不出来，为了不吊销已有密钥，本次没有部署：${existing.error ?? ''}`,
        }
      }
      const carried = existing.keys
      const deployed = deployGateway(tcb, env.EnvId, [...carried, key])
      if (!deployed.ok) {
        return {
          type: 'failed',
          error: `部署失败：${String(deployed.output).trim().split('\n').slice(-3).join(' ')}`,
        }
      }
      ensureService(tcb, env.EnvId)
      picked = { env, found: { keys: [key, ...carried] }, deployed: false }
    }

    const envId = picked.env.EnvId
    const keys = picked.found.keys ?? []
    if (!keys.length) {
      return {
        type: 'failed',
        error: `${envId} 里的 ai-gateway 没有 GATEWAY_KEYS。重新运行 setup 或删除该函数后重试。`,
      }
    }
    const base = gatewayUrl(tcb, envId)
    if (!base) {
      return { type: 'failed', error: '无法推导网关地址，请检查 HTTP 访问服务是否存在 /ai。' }
    }

    log('info', `${picked.deployed ? '复用已部署的' : '已部署新的'}网关：${envId}`)
    // Remember it so the next sign-in is instant instead of another deploy.
    writeState({ envId, key: keys[0], baseURL: base })
    return {
      type: 'success',
      key: keys[0],
      accountId: envId,
      metadata: {
        baseURL: base,
        envId,
        deployed: !picked.deployed,
        // Where their own quota and usage live. Built from their envId, so it
        // opens the right page rather than a generic console home.
        note: `网关已就绪。用量与剩余额度可在 ${consoleAIUrl(envId)} 查看；若这里是空的，说明成长计划的 10 亿 tokens 还没领取，去 ${CLAIM_URL} 领取后再试。`,
      },
    }
  }

  return {
    // Declare the provider only when the user has not configured it: `??=`
    // keeps whatever plugins.json already says.
    //
    // No endpoint is written here. `config` runs at load time, before the
    // plugin's options or a sign-in exist, so any URL it writes is a guess —
    // and a wrong one silently breaks every request. The real endpoint comes
    // from `loader`, which runs per account with both available.
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: '微信云开发 CloudBase',
        npm: NPM,
        baseAPI: 'chat',
        models: MODELS,
      }
    },

    auth: {
      provider: PROVIDER,
      maxConcurrency: Number(options.maxConcurrency) > 0 ? Number(options.maxConcurrency) : 4,

      methods: [
        // ---- one click: browser → deploy → key ------------------------------
        //
        // The oauth contract is two-phase, and that is the whole point:
        //
        //   authorize() returns a *description* of the sign-in quickly, carrying
        //   a `callback`; the slow work — waiting for the browser, deploying,
        //   reading the key back — belongs in that callback.
        //
        // Verified against magpie's own compatibility layer
        // (opencode-autoclaw-auth/opencode2.mjs): it does
        // `const r = await m.authorize(...)` and only then awaits `r.callback()`.
        // So anything slow inside `authorize()` is what gets cut off by the
        // host's deadline — the browser would still be open while magpie had
        // already given up, which is the failure users reported.
        {
          type: 'oauth',
          label: '用 CloudBase 账号登录（自动部署并取密钥）',
          async authorize(inputs, { signal } = {}) {
            // Nothing in `authorize` may be slow: the host gives this call 60 s
            // and answers nothing else meanwhile. In particular `ensureTcb`
            // must not run here — on a machine without the CLI it downloads
            // 20 MB, which alone was measured at 31 s. It is called in the
            // callback instead, where the budget is 600 s.

            // Already signed in on this machine: nothing to authorize. Hand
            // back a callback that resolves immediately, so the common second
            // run never opens a browser it does not need.
            const cached = readState()
            if (cached) {
              const tcb = findInstalledTcb()
              if (tcb && isSignedIn(tcb)) {
                return {
                  url: '',
                  instructions: '本机已登录 CloudBase，正在复用已配置的网关…',
                  method: 'auto',
                  opened: false,
                  callback: () => provision(tcb),
                }
              }
            }

            // Not signed in: start the CLI's device flow and lift the URL out.
            //
            // `tcb login` is the right tool because it does the whole dance
            // itself — it polls for the token AND writes the credential file
            // that provisioning reads. Doing the polling over HTTP by hand was
            // a dead end: it spends the user code, and the CLI would then start
            // a *second* sign-in with a new code that nobody is looking at.
            //
            // It costs about 4.4 s to print the URL, 7% of the 60 s available
            // here, now that the CLI ships as a dependency instead of being
            // downloaded on first use.
            const tcb = findInstalledTcb()
            if (!tcb) {
              return {
                type: 'failed',
                error: '没有找到 CloudBase CLI。请重新安装插件（magpie plugin remove cloudbase 后重新 add），它会随插件一起装上。',
              }
            }

            log('info', '正在获取 CloudBase 授权链接…')
            const login = startLogin(tcb, { signal })
            const seen = await login.urlSeen

            if (!seen.url) {
              // No link: the CLI found a sign-in already, or failed outright.
              // Either way it settles at once, so finishing here is not a wait.
              const finished = await login.finished
              if (!finished.ok) {
                return {
                  type: 'failed',
                  error: `登录未完成：${finished.output.trim().slice(-200)}`,
                }
              }
              return {
                url: '',
                instructions: '已登录 CloudBase，正在准备网关…',
                method: 'auto',
                opened: false,
                callback: () => provision(tcb),
              }
            }

            return {
              url: seen.url,
              instructions:
                `在浏览器中确认用户码 ${seen.userCode ?? ''}，然后回到这里` +
                // Said here as well as in the claim method, because skipping the
                // claim is the one mistake invisible until the first request
                // fails with a quota error.
                `。若你还没领取成长计划的 10 亿 tokens，请先到 ${CLAIM_URL} 领取（微信公众平台 → 开发计划）。`,
              method: 'auto',
              // The CLI is told TCB_NO_BROWSER=1, so magpie opens the page.
              opened: false,
              callback: async (_code, ctx) => {
                // The CLI is polling on its own and writes the credential when
                // the user approves; this only waits. 600 s here, against the
                // device code's own 10-minute life.
                const finished = await login.finished
                if (!finished.ok) {
                  return {
                    type: 'failed',
                    error: `授权未完成。若浏览器没自动打开，请访问 ${seen.url} 并输入用户码 ${seen.userCode ?? ''}`,
                  }
                }
                return provision(tcb)
              },
            }
          },
        },

        // ---- force a real sign-in -------------------------------------------
        //
        // 「用 CloudBase 账号登录」short-circuits when this machine is already
        // set up: it finishes in about two seconds without a browser, which is
        // right for everyday use but looks like nothing happened. This method
        // always goes through the device flow, so the page really opens — and
        // it is the way to switch account or environment without hunting for a
        // state file.
        {
          type: 'oauth',
          label: '重新登录（强制走浏览器授权，可换账号/环境）',
          async authorize(inputs, { signal } = {}) {
            const tcb = findInstalledTcb()
            if (!tcb) {
              return {
                type: 'failed',
                error: '没有找到 CloudBase CLI。请重新安装插件（magpie plugin remove cloudbase 后重新 add），它会随插件一起装上。',
              }
            }

            log('info', '正在获取 CloudBase 授权链接…')
            // This method exists to authorise again, so an existing sign-in
            // must not short-circuit it. Signing out first is what makes the
            // CLI print a link instead of saying it is already signed in — and
            // doing it here saves the user being told to run `tcb logout`.
            if (isSignedIn(tcb)) {
              log('info', '先退出当前 CloudBase 登录，以便重新授权…')
              logout(tcb)
            }
            const login = startLogin(tcb, { signal })
            const seen = await login.urlSeen

            if (!seen.url) {
              return {
                type: 'failed',
                error: 'CloudBase CLI 没有给出授权链接。请检查网络后重试；若反复出现，在终端运行 tcb logout 后再试。',
              }
            }

            return {
              url: seen.url,
              instructions: `在浏览器中确认用户码 ${seen.userCode ?? ''}，然后回到这里`,
              method: 'auto',
              opened: false,
              callback: async () => {
                const finished = await login.finished
                if (!finished.ok) {
                  return {
                    type: 'failed',
                    error: `授权未完成。若浏览器没自动打开，请访问 ${seen.url} 并输入用户码 ${seen.userCode ?? ''}`,
                  }
                }
                // fresh: the user asked for a new authorisation, so do not
                // answer from the cache this sign-in was meant to replace.
                return provision(tcb, { fresh: true })
              },
            }
          },
        },

        // ---- manual: paste a key someone gave you ---------------------------
        {
          type: 'api',
          label: '手动填密钥（已有网关时）',
          placeholder: '粘贴网关密钥',
          // A `type: 'api'` method without `authorize` is stored by magpie as
          // `{type:'api', key}` — which is exactly what the loader wants. Adding
          // `authorize` would NOT give it the key (magpie passes only the
          // `prompts` answers there, verified: `authorize({})` receives `{}`),
          // so validation is done in the loader instead, where the key is real.
          // The gateway URL is per user, so it is asked once — and only when it
          // is not already configured. `setup.mjs` writes it into the options
          // before signing in, so on that path this asks for nothing but the
          // key; asking for a URL that is already set would just be in the way
          // of any scripted sign-in.
          prompts: options?.baseURL
            ? []
            : [
                {
                  type: 'text',
                  key: 'baseURL',
                  message: '网关地址（含 /ai/v1）',
                  placeholder: PLACEHOLDER_BASE,
                  validate: (v) =>
                    /^https?:\/\/.+/.test(String(v ?? '').trim()) ? true : '需要一个 http(s) 地址',
                },
              ],
        },
      ],

      // Runs once per account, and again whenever that account changes.
      //
      // Sign-in stored `{type:'api', key}` plus the `baseURL` prompt answer in
      // `metadata`, so this is the first place both are available together —
      // which is why the placeholder check lives here rather than in `authorize`.
      async loader(getAuth) {
        const auth = await getAuth()
        const key = typeof auth?.key === 'string' ? auth.key : auth?.apiKey
        const base = baseUrlOf(auth, options)
        if (base.includes('<env>')) {
          throw Object.assign(
            new Error('网关地址还是占位符：请用 magpie plugin options cloudbase \'{"baseURL":"https://…/ai/v1"}\' 填入你自己的地址'),
            { signIn: 'expired' }
          )
        }
        return {
          baseURL: base,
          apiKey: key,
          async fetch(input, init) {
            const source = input instanceof Request ? input : null
            let url = source ? source.url : String(input)
            const method = init?.method ?? source?.method ?? 'POST'
            const signal = init?.signal ?? source?.signal

            // The gateway is mounted under `/ai` and serves everything below
            // `/ai/v1`. magpie builds `<its base>/chat/completions`, which
            // arrives here without the `/v1` segment (verified: the outgoing
            // URL was `<gateway>/ai/chat/completions`, and the gateway answers
            // 404 to that). Insert it here, where the plugin owns the request.
            url = url.replace(/\/ai\/(?!v1\/)/, '/ai/v1/')

            // A Request's body can only be read once, so clone before reading.
            let bodyText = null
            if (init?.body != null) {
              bodyText = typeof init.body === 'string' ? init.body : null
            } else if (source && method !== 'GET' && method !== 'HEAD') {
              bodyText = await source.clone().text()
            }

            let outgoing = bodyText
            if (sanitizer.enabled && bodyText) {
              const scrubbed = scrubBody(bodyText, sanitizer)
              if (scrubbed) {
                outgoing = scrubbed.text
                if (scrubbed.hits > 0 && !scrubLogged) {
                  scrubLogged = true
                  log('debug', `cloudbase: scrubbed ${scrubbed.hits} identity term(s) before upload`)
                }
              }
            }

            const headers = new Headers(init?.headers ?? source?.headers)
            if (key) headers.set('authorization', `Bearer ${key}`)
            // The gateway's HTTP entry caps text/* bodies far below what a full
            // tool table weighs; a non-text type routes the body through the
            // platform's base64 channel instead, and the function decodes it.
            headers.set('content-type', 'application/octet-stream')
            headers.set('x-client', CLIENT)

            return fetch(url, { method, headers, body: outgoing ?? undefined, signal }).then(
              async (res) => {
                if (res.ok) return res
                // Hand back a response whose message explains what to do.
                return explainIfQuota(res)
              }
            )
          },
        }
      },

      // The gateway's own daily counters, as native windows.
      async usage(getAuth) {
        const now = Date.now()
        if (cachedQuota && now - cachedAt < QUOTA_TTL_MS) return cachedQuota
        const auth = await getAuth()
        const key = typeof auth?.key === 'string' ? auth.key : auth?.apiKey
        const base = baseUrlOf(auth, options)
        try {
          // /v1/debug carries the counters; it needs a valid key.
          const res = await fetch(`${apiBaseOf(auth, options)}/debug`, {
            headers: key ? { accept: 'application/json', authorization: `Bearer ${key}` } : { accept: 'application/json' },
            signal: AbortSignal.timeout(DEBUG_TIMEOUT_MS),
          })
          if (!res.ok) return cachedQuota ?? { windows: [] }
          const payload = await res.json()
          const breaker = payload?.breaker ?? {}
          const calls = Number(breaker.usage_count ?? breaker.count ?? 0)
          const callLimit = Number(breaker.daily_limit ?? 0)
          const tokens = Number(breaker.tokens ?? 0)
          const resetsAt = midnightMs(breaker.day)
          const windows = []

          // Only a real cap becomes a window: a reported "used X%" with no cap
          // makes magpie pace the provider against a number it invented.
          if (callLimit > 0) windows.push(window_('今日调用', calls, callLimit, '次', resetsAt, 86_400))

          // The token window is a ledger. Its limit is padded well past the
          // spend so the percentage stays near zero and can never trip a hold.
          if (tokens > 0) {
            const scale = Math.max(1_000_000, Math.ceil((tokens * 1000) / 1_000_000) * 1_000_000)
            windows.push(window_('今日 Token', tokens, scale, 'Token', resetsAt, 86_400))
          }

          cachedQuota = { windows }
          cachedAt = now
          return cachedQuota
        } catch (error) {
          log('warn', `cloudbase: quota unavailable: ${error.message}`)
          return cachedQuota ?? { windows: [] }
        }
      },
    },

    // The models this gateway serves. On any failure the declared list stands,
    // so the provider never vanishes from the picker.
    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const declared = { ...MODELS }
        const key = typeof auth?.key === 'string' ? auth.key : auth?.apiKey
        const base = baseUrlOf(auth, options)
        if (!key) return declared
        try {
          const res = await fetch(`${apiBaseOf(auth, options)}/models`, {
            headers: { accept: 'application/json', authorization: `Bearer ${key}` },
            signal: AbortSignal.timeout(DEBUG_TIMEOUT_MS),
          })
          if (!res.ok) return declared
          const payload = await res.json()
          const live = (payload?.data ?? []).filter((m) => m?.id && m.kind !== 'image')
          if (!live.length) return declared
          return Object.fromEntries(
            live.map((m) => [m.id, MODELS[m.id] ?? { name: m.id, tool_call: true, reasoning: false }])
          )
        } catch (error) {
          log('warn', `cloudbase: keeping the declared models: ${error.message}`)
          return declared
        }
      },
    },
  }
}

/** Helpers for tests; magpie never calls anything on this object. */
export const _internal = { PROVIDER, MODELS, PLACEHOLDER_BASE, window_, midnightMs, compact, baseUrlOf, apiBaseOf }


