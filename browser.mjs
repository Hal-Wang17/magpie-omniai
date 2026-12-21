// Adapted from magpie-plugin-xingchi (MIT, Copyright 2026 postdare).
// 每次登录使用新的浏览器 profile，只接收 OmniAi 当前域名的会话。

import { execFile, spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync } from "node:fs"
import { rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)
const CHILD_PROXY_PROBE =
  "process.stdout.write(JSON.stringify({https:process.env.HTTPS_PROXY||process.env.https_proxy||'',http:process.env.HTTP_PROXY||process.env.http_proxy||'',all:process.env.ALL_PROXY||process.env.all_proxy||'',no:process.env.NO_PROXY||process.env.no_proxy||''}))"

const activeBrowsers = new Set()
process.once("exit", () => {
  for (const child of activeBrowsers) {
    try {
      child.kill("SIGKILL")
    } catch {}
  }
})

function readEnvVar(env, name) {
  if (!env) return ""
  const direct = env[name] ?? env[name.toLowerCase()]
  if (typeof direct === "string" && direct.trim()) return direct.trim()
  const matched = Object.keys(env).find((key) => key.toUpperCase() === name)
  const value = matched ? env[matched] : ""
  return typeof value === "string" ? value.trim() : ""
}

function isLoopbackHost(hostname) {
  const host = String(hostname ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "")
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host)
}

export function isMagpieHost(env = process.env, globals = globalThis) {
  return Boolean(
    globals?.[Symbol.for("magpie.spawnedBy")] ||
      globals?.[Symbol.for("magpie.opens")] ||
      Object.keys(env ?? {}).some((key) => key.toUpperCase().startsWith("MAGPIE_")),
  )
}

export async function probeChildProxyEnv(signal) {
  const { stdout } = await execFileAsync(process.execPath, ["-e", CHILD_PROXY_PROBE], {
    windowsHide: true,
    timeout: 3000,
    maxBuffer: 16384,
    signal,
  })
  const parsed = JSON.parse(String(stdout ?? "{}").trim() || "{}")
  return {
    https: typeof parsed.https === "string" ? parsed.https.trim() : "",
    http: typeof parsed.http === "string" ? parsed.http.trim() : "",
    all: typeof parsed.all === "string" ? parsed.all.trim() : "",
    no: typeof parsed.no === "string" ? parsed.no.trim() : "",
  }
}

export function parseChromiumProxy(rawProxy) {
  const text = String(rawProxy ?? "").trim()
  if (!text) return null
  let parsed
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`)
  } catch {
    return null
  }
  const rawProtocol = parsed.protocol.toLowerCase()
  const protocol =
    rawProtocol === "socks5h:" ? "socks5:" : rawProtocol === "socks4a:" ? "socks4:" : rawProtocol
  if (!["http:", "https:", "socks5:", "socks4:"].includes(protocol) || !parsed.host) {
    return null
  }
  return {
    server: `${protocol}//${parsed.host}`,
    username: parsed.username ? decodeURIComponent(parsed.username) : "",
    password: parsed.password ? decodeURIComponent(parsed.password) : "",
  }
}

export async function resolveBrowserProxy(
  url,
  { env = process.env, globals = globalThis, probe = probeChildProxyEnv, signal } = {},
) {
  let target
  try {
    target = new URL(url)
  } catch {
    target = null
  }
  const magpieHost = isMagpieHost(env, globals)
  if (target && isLoopbackHost(target.hostname)) {
    return magpieHost ? { mode: "direct", args: ["--no-proxy-server"] } : { mode: "system", args: [] }
  }

  let values = {
    https: readEnvVar(env, "HTTPS_PROXY"),
    http: readEnvVar(env, "HTTP_PROXY"),
    all: readEnvVar(env, "ALL_PROXY"),
    no: readEnvVar(env, "NO_PROXY"),
  }
  if (magpieHost && !values.https && !values.http && !values.all) {
    try {
      values = await probe(signal)
    } catch (error) {
      if (error?.name === "AbortError" || signal?.aborted) throw error
    }
  }

  const bypassRules = String(values.no ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => (item === "::1" ? "[::1]" : item))
  if (bypassRules.includes("*")) {
    return { mode: "direct", args: ["--no-proxy-server"] }
  }

  const rawProxy =
    target?.protocol === "http:"
      ? values.http || values.all || values.https
      : values.https || values.all || values.http
  if (!rawProxy) {
    return magpieHost ? { mode: "direct", args: ["--no-proxy-server"] } : { mode: "system", args: [] }
  }

  const parsed = parseChromiumProxy(rawProxy)
  if (!parsed) {
    return magpieHost ? { mode: "direct", args: ["--no-proxy-server"] } : { mode: "system", args: [] }
  }
  const bypass = bypassRules.join(";")
  return {
    mode: "proxy",
    server: parsed.server,
    username: parsed.username,
    password: parsed.password,
    bypass,
    args: [`--proxy-server=${parsed.server}`, ...(bypass ? [`--proxy-bypass-list=${bypass}`] : [])],
  }
}

export function browserArgs(profile, port, url, proxyArgs = []) {
  return [
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-background-mode",
    ...proxyArgs,
    "--new-window",
    url,
  ]
}

export function browserProfileDir(env = process.env, platform = process.platform) {
  if (env.OMNIAI_PROFILE) return env.OMNIAI_PROFILE
  if (platform === "win32") {
    return join(env.LOCALAPPDATA || env.APPDATA || tmpdir(), "magpie", "omniai-browser")
  }
  return join(
    env.XDG_CONFIG_HOME || join(env.HOME || tmpdir(), ".config"),
    "magpie",
    "omniai-browser",
  )
}

export function findBrowser(platform = process.platform, env = process.env) {
  if (env.OMNIAI_BROWSER && existsSync(env.OMNIAI_BROWSER)) return env.OMNIAI_BROWSER
  const home = env.HOME || ""
  const candidates =
    platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
          join(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        ]
      : platform === "win32"
        ? [
            join(env.PROGRAMFILES || "", "Google/Chrome/Application/chrome.exe"),
            join(env["PROGRAMFILES(X86)"] || "", "Google/Chrome/Application/chrome.exe"),
            join(env.LOCALAPPDATA || "", "Google/Chrome/Application/chrome.exe"),
            join(env.PROGRAMFILES || "", "Microsoft/Edge/Application/msedge.exe"),
            join(env["PROGRAMFILES(X86)"] || "", "Microsoft/Edge/Application/msedge.exe"),
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/snap/bin/chromium",
            "/usr/bin/microsoft-edge",
          ]
  return candidates.find((path) => path && existsSync(path)) ?? ""
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

export async function cdpTarget(port, targetPrefix) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(1200),
    })
    if (!res.ok) return null
    const list = await res.json()
    return (
      list.find(
        (target) =>
          target?.type === "page" &&
          typeof target.url === "string" &&
          new URL(target.url).origin === new URL(targetPrefix).origin &&
          target.webSocketDebuggerUrl,
      ) ?? null
    )
  } catch {
    return null
  }
}

export function cdpEvaluate(
  webSocketUrl,
  expression,
  timeout = 3000,
  WebSocketImpl = globalThis.WebSocket,
) {
  return new Promise((resolve, reject) => {
    let ws
    try {
      ws = new WebSocketImpl(webSocketUrl)
    } catch (error) {
      reject(error)
      return
    }
    const timer = setTimeout(() => {
      try {
        ws.close()
      } catch {}
      reject(new Error("CDP timed out"))
    }, timeout)
    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          id: 1,
          method: "Runtime.evaluate",
          params: { expression, returnByValue: true },
        }),
      )
    }
    ws.onerror = () => {
      clearTimeout(timer)
      reject(new Error("CDP connection failed"))
    }
    ws.onmessage = (event) => {
      let message
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (message.id !== 1) return
      clearTimeout(timer)
      try {
        ws.close()
      } catch {}
      if (message.error) {
        reject(new Error(message.error.message || "CDP evaluation failed"))
        return
      }
      if (message.result?.exceptionDetails) {
        const details = message.result.exceptionDetails
        const text =
          details.exception?.description ||
          details.exception?.value ||
          details.text ||
          "CDP evaluation failed"
        reject(Object.assign(new Error(String(text)), { fatal: true }))
        return
      }
      resolve(message.result?.result?.value)
    }
  })
}

export function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs)
    child.once("exit", () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

// 登录页正在加载时 Chrome 可能报临时 SecurityError，给它一段宽限时间。
export async function waitForBrowserSession(
  evaluate,
  timeoutMs,
  { isActive = () => true, pollMs = 750, fatalGraceMs = 4000, signal } = {},
) {
  const deadline = Date.now() + timeoutMs
  let lastFatalText = ""
  let fatalSince = 0
  while (Date.now() < deadline && isActive()) {
    signal?.throwIfAborted()
    try {
      const value = await evaluate(
        '({access: localStorage.getItem("auth_token"), refresh: localStorage.getItem("refresh_token"), user: localStorage.getItem("auth_user"), expiresAt: localStorage.getItem("token_expires_at")})',
      )
      const access = typeof value?.access === "string" ? value.access.trim() : ""
      if (access) {
        let email
        try {
          email = value?.user ? JSON.parse(String(value.user))?.email : undefined
        } catch {}
        const expiresAt = Number(value?.expiresAt)
        return {
          accessToken: access,
          refreshToken: typeof value?.refresh === "string" ? value.refresh.trim() : "",
          email: typeof email === "string" ? email : undefined,
          expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : 0,
        }
      }
      lastFatalText = ""
      fatalSince = 0
    } catch (error) {
      if (error?.fatal) {
        const text = String(error.message ?? error)
        const now = Date.now()
        if (text !== lastFatalText) {
          lastFatalText = text
          fatalSince = now
          continue
        }
        if (now - fatalSince >= fatalGraceMs) {
          throw error
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
  if (lastFatalText) throw new Error(lastFatalText)
  return null
}

export async function openBrowserSession(
  url,
  {
    targetPrefix = new URL(url).origin,
    profileDir: profileRoot = browserProfileDir(),
    signal,
    env = process.env,
    globals = globalThis,
    probe = probeChildProxyEnv,
  } = {},
) {
  signal?.throwIfAborted()
  const browser = findBrowser(process.platform, env)
  if (!browser) {
    throw new Error(
      "未找到 Chrome 或 Edge，请设置 OMNIAI_BROWSER，或使用网页令牌登录",
    )
  }
  const [port, resolvedProxy] = await Promise.all([
    freePort(),
    resolveBrowserProxy(url, { env, globals, probe, signal }),
  ])
  mkdirSync(profileRoot, { recursive: true, mode: 0o700 })
  const absoluteRoot = resolve(profileRoot)
  const profileDir = mkdtempSync(join(absoluteRoot, "login-"))
  if (dirname(profileDir) !== absoluteRoot || !profileDir.startsWith(absoluteRoot + sep)) {
    throw new Error("浏览器临时目录不在指定目录内")
  }
  try {
    chmodSync(profileDir, 0o700)
  } catch {}

  const child = spawn(browser, browserArgs(profileDir, port, url, resolvedProxy.args), {
    stdio: "ignore",
    detached: false,
  })
  activeBrowsers.add(child)

  let closed = false
  let exited = false
  let spawnError = ""
  child.once("error", (error) => {
    spawnError = String(error?.message ?? error)
    exited = true
  })
  child.once("exit", () => {
    exited = true
  })

  let closing = null
  const session = {
    profilePath: profileDir,
    close,
    async evaluate(expression) {
      const target = await cdpTarget(port, targetPrefix)
      if (!target?.webSocketDebuggerUrl) return null
      return await cdpEvaluate(target.webSocketDebuggerUrl, expression)
    },
    async session(timeoutMs, callbackSignal) {
      const found = await waitForBrowserSession(
        (expression) => session.evaluate(expression),
        timeoutMs,
        { isActive: () => !closed && !exited, signal: callbackSignal ?? signal },
      )
      if (spawnError) throw new Error(`Chrome failed to start: ${spawnError}`)
      return found
    },
  }

  function close() {
    if (closing) return closing
    closed = true
    signal?.removeEventListener("abort", abort)
    closing = (async () => {
      activeBrowsers.delete(child)
      if (child.exitCode === null && child.signalCode === null) {
        // Windows 上 chrome.exe 会带出一串子进程，用 taskkill /T 收干净。
        if (process.platform === "win32" && child.pid) {
          try {
            spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
              stdio: "ignore",
              detached: false,
            })
          } catch {}
        }
        try {
          child.kill("SIGTERM")
        } catch {}
        await waitForExit(child, 2000)
      }
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL")
        } catch {}
        await waitForExit(child, 1000)
      }
      try {
        // Windows 的浏览器子进程可能稍晚释放文件；只删除本次创建的目录。
        await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      } catch {
        // 清理失败不覆盖登录结果；后续登录仍会创建全新的目录。
      }
    })()
    return closing
  }

  function abort() {
    void close()
  }
  signal?.addEventListener("abort", abort, { once: true })
  return session
}
