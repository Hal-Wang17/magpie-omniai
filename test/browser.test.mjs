import { expect, test } from "bun:test"
import { createServer } from "node:http"
import {
  browserArgs,
  browserProfileDir,
  cdpTarget,
  resolveBrowserProxy,
  waitForBrowserSession,
} from "../browser.mjs"

test("浏览器会话只接受配置 origin，不接受相似域名和跳转站点", async () => {
  const server = createServer((_request, response) => {
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify([
      { type: "page", url: "https://sub.omniai.cc.evil.example/login", webSocketDebuggerUrl: "ws://bad" },
      { type: "page", url: "https://sub.omniai.cc@evil.example/login", webSocketDebuggerUrl: "ws://bad" },
      { type: "page", url: "https://sub.omniai.cc/dashboard", webSocketDebuggerUrl: "ws://expected" },
    ]))
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  try {
    expect((await cdpTarget(server.address().port, "https://sub.omniai.cc/")).webSocketDebuggerUrl).toBe("ws://expected")
  } finally {
    server.closeAllConnections()
    await new Promise(done => server.close(done))
  }
})

test("读取网页会话保留令牌和过期时间，取消及时退出", async () => {
  const found = await waitForBrowserSession(async () => ({ access: "web", refresh: "refresh", user: '{"email":"test@example.com"}', expiresAt: "2000000000000" }), 100)
  expect(found).toEqual({ accessToken: "web", refreshToken: "refresh", email: "test@example.com", expiresAt: 2000000000000 })
  const controller = new AbortController()
  controller.abort()
  await expect(waitForBrowserSession(async () => null, 1000, { signal: controller.signal })).rejects.toThrow()
})

test("浏览器参数固定独立 profile 与回环调试端口，支持 Omni 环境变量", () => {
  const args = browserArgs("C:\\temporary\\profile", 9333, "https://sub.omniai.cc/login")
  expect(args).toContain("--remote-debugging-address=127.0.0.1")
  expect(args).toContain("--remote-debugging-port=9333")
  expect(args).toContain("--user-data-dir=C:\\temporary\\profile")
  expect(browserProfileDir({ OMNIAI_PROFILE: "C:\\omni-profiles" }, "win32")).toBe("C:\\omni-profiles")
})

test("Magpie 宿主下直连使用 --no-proxy-server，全局或自定义代理透传给 Chromium", async () => {
  const magpieGlobals = { [Symbol.for("magpie.spawnedBy")]: () => "omniai" }

  const direct = await resolveBrowserProxy("https://sub.omniai.cc/login", {
    env: { MAGPIE_HTTPS_PROXY: "http://127.0.0.1:7897" },
    globals: magpieGlobals,
    probe: async () => ({ https: "", http: "", all: "", no: "" }),
  })
  expect(direct).toEqual({ mode: "direct", args: ["--no-proxy-server"] })
  expect(browserArgs("C:\\temporary\\profile", 9333, "https://sub.omniai.cc/login", direct.args)).toContain("--no-proxy-server")

  const proxied = await resolveBrowserProxy("https://sub.omniai.cc/login", {
    env: { MAGPIE_HTTPS_PROXY: "http://127.0.0.1:7897" },
    globals: magpieGlobals,
    probe: async () => ({
      https: "http://127.0.0.1:17896",
      http: "http://127.0.0.1:17896",
      all: "",
      no: "localhost,127.0.0.1,::1,.local",
    }),
  })
  expect(proxied).toEqual({
    mode: "proxy",
    server: "http://127.0.0.1:17896",
    username: "",
    password: "",
    bypass: "localhost;127.0.0.1;[::1];.local",
    args: [
      "--proxy-server=http://127.0.0.1:17896",
      "--proxy-bypass-list=localhost;127.0.0.1;[::1];.local",
    ],
  })

  const standalone = await resolveBrowserProxy("https://sub.omniai.cc/login", {
    env: {},
    globals: {},
    probe: async () => {
      throw new Error("should not probe outside Magpie")
    },
  })
  expect(standalone).toEqual({ mode: "system", args: [] })
})
