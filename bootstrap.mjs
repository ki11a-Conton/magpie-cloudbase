/**
 * Everything the plugin needs to bootstrap a gateway, done from inside magpie.
 *
 * The plugin runs in Bun's host, which is a real Bun process: child processes,
 * the filesystem and cron are all available. That is what makes a one-click
 * setup possible — the provider can log the user in through the browser, deploy
 * the cloud function, and read back the key it just created.
 *
 * The load-bearing trick is *streaming* the login: `tcb login` blocks until the
 * user approves in the browser, so it can never be run to completion
 * synchronously. We read its output as it arrives, lift the authorization link
 * out of it, and hand that to the user (and try to open it).
 *
 * Verified against the real CLI:
 *   - already signed in  → prints 「您已登录」 and exits, no link; we just move on
 *   - not signed in      → prints the cli-auth URL and a 用户码; we capture both
 */
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const FUNCTION_NAME = 'ai-gateway'
const AUTH_FILE = path.join(os.homedir(), '.config', '.cloudbase', 'auth.json')

/** Quote one token for a shell; a path with spaces would otherwise split. */
const quote = (value) => {
  const s = String(value)
  if (/^[A-Za-z0-9_@%+=:,./\\<>-]+$/.test(s)) return s
  return `"${s.replace(/"/g, '\\"')}"`
}

/**
 * Where the CloudBase CLI is.
 *
 * The plugin is installed under magpie's plugin folder, so it has no
 * `node_modules` of its own to walk up from. tcb lives either on PATH or, when
 * the user ran the setup script, in the checkout they cloned — where a local
 * `~/.magpie-cloudbase` cache is the reliable guess. npx is the last resort.
 */
export function resolveTcb() {
  const bin = process.platform === 'win32' ? 'tcb.cmd' : 'tcb'

  const onPath = String(process.env.PATH ?? '')
    .split(path.delimiter)
    .filter(Boolean)
    .map((dir) => path.join(dir, bin))
    .find((candidate) => fs.existsSync(candidate))
  if (onPath) return { cmd: onPath, pre: [], how: 'PATH' }

  // The setup script installs the CLI into this plugin's own cache.
  const cached = path.join(pluginCacheDir(), 'node_modules', '.bin', bin)
  if (fs.existsSync(cached)) return { cmd: cached, pre: [], how: 'cache' }

  return {
    cmd: process.platform === 'win32' ? 'npx.cmd' : 'npx',
    pre: ['--yes', '--package', '@cloudbase/cli', 'tcb'],
    how: 'npx',
  }
}

/** A writable directory for the CLI and its scratch files. */
export function pluginCacheDir() {
  const base = process.env.MAGPIE_CONFIG_DIR || path.join(os.homedir(), '.config', 'magpie')
  return path.join(base, 'cloudbase-setup')
}

/**
 * The CLI, installing it into this plugin's own cache when it is nowhere else.
 *
 * A plugin cannot assume the user has `tcb` on PATH or a checkout with
 * `node_modules` in it — the plugin folder magpie loads has neither. Installing
 * a private copy under magpie's config dir is the only path that works for
 * everyone, and it happens once (about 20 MB).
 *
 * @param {(line: string) => void} [onProgress]
 */
export function ensureTcb(onProgress = () => {}) {
  const found = resolveTcb()
  if (found.how !== 'npx') return found

  const dir = pluginCacheDir()
  const bin = process.platform === 'win32' ? 'tcb.cmd' : 'tcb'
  const target = path.join(dir, 'node_modules', '.bin', bin)
  if (fs.existsSync(target)) return { cmd: target, pre: [], how: 'cache' }

  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    `${JSON.stringify({ name: 'cloudbase-setup', private: true, version: '0.0.0' }, null, 2)}\n`,
    'utf8'
  )
  onProgress('正在下载 CloudBase CLI（约 20MB，只需一次）…')
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const res = spawnSync(
    [npm, 'install', '--no-audit', '--no-fund', '@cloudbase/cli@3'].map(quote).join(' '),
    { cwd: dir, encoding: 'utf8', timeout: 900_000, shell: true, windowsHide: true }
  )
  if (!fs.existsSync(target)) {
    return {
      ok: false,
      error: `CloudBase CLI 安装失败：${(res.stderr || res.stdout || '').trim().split('\n').slice(-3).join(' ')}`,
    }
  }
  return { cmd: target, pre: [], how: 'cache' }
}

/** Run tcb to completion. Used for everything except the login itself. */
function tcbSync(tcb, args, { input, timeout = 300_000 } = {}) {
  const line = [tcb.cmd, ...tcb.pre, ...args].map(quote).join(' ')
  const res = spawnSync(line, { encoding: 'utf8', input, timeout, shell: true, windowsHide: true })
  return { out: `${res.stdout ?? ''}${res.stderr ?? ''}`, status: res.status }
}

/** tcb prints human lines before its JSON; keep the last balanced JSON value. */
export function parseJson(output) {
  const start = String(output).search(/[[{]/)
  if (start === -1) return null
  for (let end = String(output).length; end > start; end -= 1) {
    try {
      return JSON.parse(String(output).slice(start, end))
    } catch {
      /* keep shrinking */
    }
  }
  return null
}

/** Whether an account is already signed in on this machine. */
export function isSignedIn(tcb) {
  if (!fs.existsSync(AUTH_FILE)) return false
  try {
    const cred = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'))?.credential
    return Boolean(cred?.tmpSecretId && cred?.tmpSecretKey)
  } catch {
    return false
  }
}

/**
 * Sign in through the browser.
 *
 * Resolves with the authorization URL as soon as it is printed, so the caller
 * can show it, then with `{ ok }` when the CLI finishes. The child keeps
 * running in between — that is the whole point.
 *
 * `noBrowser` sets `TCB_NO_BROWSER=1`: the CLI otherwise opens the page itself,
 * and magpie opens it again from the returned `url`, so the user gets two tabs.
 * Let the host own the browser.
 *
 * `signal` aborts the child, so cancelling in magpie stops the CLI's polling
 * instead of leaving it running for ten minutes.
 *
 * The device flow prints `expires_in: 600` from the server, which is exactly
 * magpie's sign-in budget, so the CLI gives up when the host does.
 *
 * @returns {{ urlSeen: Promise<object>, finished: Promise<{ ok: boolean, output: string }> }}
 */
export function startLogin(tcb, { timeoutMs = 590_000, noBrowser = true, signal } = {}) {
  const line = [tcb.cmd, ...tcb.pre, 'login', '--flow', 'device'].map(quote).join(' ')
  const child = spawn(line, {
    shell: true,
    windowsHide: true,
    env: { ...process.env, ...(noBrowser ? { TCB_NO_BROWSER: '1' } : {}) },
  })

  let text = ''
  let url
  let userCode
  let onUrl
  const urlSeen = new Promise((resolve) => {
    onUrl = resolve
  })

  const scan = (buf) => {
    text += String(buf)
    if (url) return
    const match = text.match(/https:\/\/tcb\.cloud\.tencent\.com\/[^\s"'<>)]+/)
    if (!match) return
    url = match[0]
    userCode = text.match(/用户码[:：]\s*([A-Z0-9-]+)/)?.[1]
    onUrl({ url, userCode })
  }
  child.stdout?.on('data', scan)
  child.stderr?.on('data', scan)

  const stop = () => {
    try {
      child.kill()
    } catch {
      /* already gone */
    }
  }
  signal?.addEventListener('abort', stop, { once: true })

  const finished = new Promise((resolve) => {
    const timer = setTimeout(() => {
      stop()
      resolve({ ok: false, output: text })
    }, timeoutMs)
    child.on('exit', () => {
      clearTimeout(timer)
      // The CLI exits 0 on a completed sign-in and prints that it worked; a
      // timeout or a refusal shows up as a non-zero status or no credential.
      resolve({ ok: isSignedIn(tcb), output: text })
    })
  })

  // 「您已登录」 means there is no URL to wait for — resolve immediately so a
  // caller that only awaits the URL never hangs.
  finished.then((r) => {
    if (!url) onUrl({ url: undefined, userCode: undefined, alreadySignedIn: /已登录/.test(r.output) })
  })

  return { urlSeen, finished, get url() { return url }, get userCode() { return userCode } }
}

/** The environments this account can see. */
export function listEnvironments(tcb) {
  const { out } = tcbSync(tcb, ['env', 'list', '--json'], { timeout: 120_000 })
  const envs = parseJson(out)?.data
  return Array.isArray(envs) ? envs.filter((e) => e?.EnvId) : []
}

/** Whether the gateway function already exists in an environment. */
export function findGateway(tcb, envId) {
  const { out, status } = tcbSync(tcb, ['fn', 'detail', FUNCTION_NAME, '-e', envId, '--json'], {
    timeout: 180_000,
  })
  if (status !== 0) return null
  const data = parseJson(out)?.data
  if (!data) return null
  const vars = data.Environment?.Variables ?? []
  const keyEntry = vars.find((v) => v.Key === 'GATEWAY_KEYS' || v.Key === 'GATEWAY_KEY')
  const keys = keyEntry?.Value ? keyEntry.Value.split(',').map((s) => s.trim()).filter(Boolean) : []
  return { data, keys }
}

/** The gateway's public URL, derived from the environment's own domain. */
export function gatewayUrl(tcb, envId) {
  const { out } = tcbSync(tcb, ['env', 'detail', '-e', envId, '--yes', '--json'], { timeout: 180_000 })
  const info = parseJson(out)?.data ?? {}
  const staticDomain = (info.StaticStorages ?? [])[0]?.StaticDomain ?? ''
  const prefix = String(staticDomain).replace(/\.tcloudbaseapp\.com$/, '')
  const region = info.Region ?? 'ap-shanghai'
  if (prefix && prefix !== staticDomain) {
    return `https://${prefix}.${region}.app.tcloudbase.com/ai/v1`
  }
  return null
}

/** The gate the device-code request goes through; same one the CLI uses. */
const DEVICE_CODE_URL = 'https://tcb-api.cloud.tencent.com/qcloud-tcb/v1/oauth/device/code'
const DEVICE_POLL_URL = 'https://tcb-api.cloud.tencent.com/qcloud-tcb/v1/oauth/token'

/**
 * Start a device-code sign-in without the CLI.
 *
 * `tcb login` is the obvious way to do this, but it costs about 1 s of process
 * startup before it even reaches the network, and on a machine that has no CLI
 * yet it costs 20 MB of download — measured at 31 s, which is more than half of
 * the 60 s the host gives `authorize()` to answer. The device-code endpoint the
 * CLI itself calls answers in ~365 ms and hands back exactly what `authorize`
 * has to return: the URL and the user code.
 *
 * That makes the first sign-in fast enough to not race the deadline, and the
 * CLI (a 20 MB download) becomes something only the provisioning step needs.
 *
 * @returns {Promise<{ deviceCode, userCode, url, intervalMs, expiresAt }>}
 */
export async function beginDeviceLogin() {
  const res = await fetch(DEVICE_CODE_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ client_id: 'cloudbase-toolbox' }),
  })
  const body = await res.json().catch(() => null)
  const r = body?.result
  if (!res.ok || !r?.device_code || !r?.user_code) {
    throw new Error(`无法获取 CloudBase 授权码：HTTP ${res.status} ${JSON.stringify(body).slice(0, 200)}`)
  }
  // The service hands back the bare page; the CLI appends the query itself.
  const base = String(r.verification_uri || 'https://tcb.cloud.tencent.com/dev#/cli-auth')
  const url = base.includes('user_code=')
    ? base
    : `${base}${base.includes('?') ? '&' : '?'}user_code=${encodeURIComponent(r.user_code)}&from=cli&flow=device&allowNoEnv=true`
  return {
    deviceCode: r.device_code,
    userCode: r.user_code,
    url,
    intervalMs: Math.max(1, Number(r.interval) || 3) * 1000,
    expiresAt: Date.now() + (Number(r.expires_in) || 600) * 1000,
  }
}

/**
 * Wait for the browser approval, polling the way the CLI does.
 *
 * Resolves `{ ok: true }` once approved. The token itself is not needed here:
 * what makes the CLI usable is the credential file, so on success we run
 * `tcb login` once to write it — the user is already authorized by then, so it
 * returns without any further interaction.
 *
 * @param {{deviceCode: string, intervalMs: number, expiresAt: number}} session
 */
export function pollDeviceLogin(session, { signal } = {}) {
  return new Promise((resolve) => {
    let stopped = false
    const stop = () => {
      stopped = true
    }
    signal?.addEventListener('abort', stop, { once: true })

    const tick = async () => {
      if (stopped) return resolve({ ok: false, aborted: true })
      if (Date.now() > session.expiresAt) return resolve({ ok: false, expired: true })
      try {
        const res = await fetch(DEVICE_POLL_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            client_id: 'cloudbase-toolbox',
            device_code: session.deviceCode,
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          }),
        })
        const body = await res.json().catch(() => null)
        const state = body?.result?.error ?? body?.error
        if (!state || state === 'authorization_pending') {
          // keep going
        } else if (state === 'slow_down') {
          session.intervalMs += 2000
        } else if (state === 'access_denied' || state === 'expired_token') {
          return resolve({ ok: false, state })
        } else if (body?.result?.access_token || body?.result?.tmpSecretId) {
          return resolve({ ok: true, result: body.result })
        }
      } catch {
        /* a network blip: retry on the next tick */
      }
      if (!stopped) setTimeout(tick, session.intervalMs)
    }
    setTimeout(tick, session.intervalMs)
  })
}

/**
 * Whether a real CloudBase CLI is already installed here — without downloading
 * one.
 *
 * `resolveTcb` always answers something (falling back to npx, which would fetch
 * the package on use), but the fast path in `authorize` must not trigger that:
 * it has 60 s and a download eats most of it. Sign-in state is only meaningful
 * when there is an actual local binary, so this returns undefined otherwise.
 */
export function findInstalledTcb() {
  const bin = process.platform === 'win32' ? 'tcb.cmd' : 'tcb'
  for (const dir of String(process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, bin)
    if (fs.existsSync(candidate)) return { cmd: candidate, pre: [], how: 'PATH' }
  }
  const cached = path.join(pluginCacheDir(), 'node_modules', '.bin', bin)
  if (fs.existsSync(cached)) return { cmd: cached, pre: [], how: 'cache' }
  return undefined
}

/** A fresh key for this machine. Never shared, never committed. */
export function mintKey() {
  return crypto.randomBytes(24).toString('base64url')
}

/** Where the finished state is remembered between sign-ins. */
function statePath() {
  return path.join(pluginCacheDir(), 'state.json')
}

/**
 * What a previous sign-in already worked out.
 *
 * Every provisioning step costs a CLI round trip (about 1 s of process startup
 * each, plus 2–3 s of work), and a deploy costs 141 s. Remembering the result
 * turns the common case — signing in again on a machine that is already set up —
 * from a minute into a cache hit.
 */
export function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(statePath(), 'utf8'))
    return s && s.ready && s.key && s.baseURL ? s : null
  } catch {
    return null
  }
}

export function writeState(state) {
  try {
    const p = statePath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, `${JSON.stringify({ ...state, ready: true, at: Date.now() }, null, 2)}\n`, 'utf8')
    try {
      fs.chmodSync(p, 0o600)
    } catch {
      /* Windows */
    }
    return true
  } catch {
    return false
  }
}

export function clearState() {
  try {
    fs.rmSync(statePath(), { force: true })
    return true
  } catch {
    return false
  }
}

/** `1,234,567` → `1.23M`, for a window's display string. */
export function compact(n) {
  const v = Number(n) || 0
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`
  return String(v)
}

/**
 * Deploy the bundled gateway with a given set of keys.
 *
 * `GATEWAY_KEYS` is a comma-separated list, and deploying replaces the whole
 * environment-variable set — so passing one key silently revokes every other
 * key already in the function. That is a real outage (observed: a second key
 * stopped answering 401 the moment a single-key deploy landed), so this takes a
 * list and callers must union with what is already deployed.
 *
 * The function source ships inside this package, so there is nothing to clone:
 * `setup/cloudfunctions/ai-gateway` is copied to a scratch directory next to a
 * generated cloudbaserc.json, because the CLI reads its config from the working
 * directory and would otherwise need the checkout the user may not have.
 *
 * @param {{cmd: string, pre: string[]}} tcb
 * @param {string} envId
 * @param {string|string[]} keys - the complete key list to install, not one key.
 */
export function deployGateway(tcb, envId, keys, { sourceDir } = {}) {
  const list = (Array.isArray(keys) ? keys : [keys]).map((k) => String(k ?? '').trim()).filter(Boolean)
  if (!list.length) return { ok: false, error: 'deployGateway needs at least one key' }
  const src = sourceDir || path.join(packageRoot(), 'setup', 'cloudfunctions', FUNCTION_NAME)
  if (!fs.existsSync(path.join(src, 'index.js'))) {
    return { ok: false, error: `gateway source not found at ${src}` }
  }
  const work = pluginCacheDir()
  const fnDir = path.join(work, 'cloudfunctions', FUNCTION_NAME)
  fs.mkdirSync(fnDir, { recursive: true })
  for (const file of fs.readdirSync(src)) {
    fs.copyFileSync(path.join(src, file), path.join(fnDir, file))
  }

  const config = {
    version: '2.0',
    envId,
    functionRoot: './cloudfunctions',
    functions: [
      {
        name: FUNCTION_NAME,
        timeout: 120,
        runtime: 'Nodejs18.15',
        memorySize: 256,
        handler: 'index.main',
        installDependency: true,
        envVariables: { GATEWAY_KEYS: list.join(','), DAILY_LIMIT: '0' },
      },
    ],
  }
  const configPath = path.join(work, 'cloudbaserc.json')
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
  try {
    fs.chmodSync(configPath, 0o600)
  } catch {
    /* Windows */
  }

  // The CLI takes its working directory as the project root.
  const line = [
    tcb.cmd,
    ...tcb.pre,
    'fn',
    'deploy',
    FUNCTION_NAME,
    '-e',
    envId,
    '--force',
    '--deployMode',
    'zip',
  ]
    .map(quote)
    .join(' ')
  const res = spawnSync(line, {
    cwd: work,
    encoding: 'utf8',
    // A config the CLI declines to read makes it ask whether to continue with
    // defaults; without this the deploy would wait forever.
    input: 'y\n',
    timeout: 600_000,
    shell: true,
    windowsHide: true,
  })
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`
  return { ok: res.status === 0, output: out }
}

/** Create the /ai HTTP entry; a repeat run says it already exists, which is fine. */
export function ensureService(tcb, envId) {
  const { out } = tcbSync(tcb, ['service', 'create', '-p', 'ai', '-f', FUNCTION_NAME, '-e', envId], {
    timeout: 300_000,
  })
  return { ok: !/失败|error/i.test(out) || /已存在/.test(out), output: out }
}

/** The root of this package, so paths work from magpie's plugin folder too. */
export function packageRoot() {
  // `fileURLToPath` — not `URL.pathname`, which leaves spaces as %20 and makes
  // every path below it unusable on Windows.
  return path.dirname(fileURLToPath(import.meta.url))
}
