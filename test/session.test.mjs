import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import * as exports from "../index.mjs"

const provider = JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).magpie.name
const origin = provider === "omniai" ? "https://sub.omniai.cc" : "https://ai.chatflowsai.com"
const factory = exports.OmniAiPlugin ?? exports.ChatflowsAiPlugin
const example = { id: 12345, email: "account@example.test", balance: 10 }
const password = "fictional test password "
const flags = { turnstile_enabled: false, tencent_captcha_enabled: false, aliyun_captcha_enabled: false, login_agreement_enabled: false }

async function fixture(run) {
  const fetch = globalThis.fetch
  let current, calls = [], loginCount = 0
  const state = { profile: example, flags, refreshStatus: 401, refreshReason: "REFRESH_TOKEN_EXPIRED" }
  globalThis.fetch = async (input, init) => {
    const { pathname, origin: host } = new URL(input)
    assert.equal(init.redirect, "error")
    assert.equal(host, origin)
    const data = init.body === undefined ? undefined : JSON.parse(init.body)
    calls.push({ pathname, method: init.method, body: data, token: init.headers.authorization })
    const json = (data, status = 200) => Response.json(data, { status })
    const panel = data => json({ code: 0, data })
    switch (pathname) {
      case "/api/v1/settings/public": return panel(state.flags)
      case "/api/v1/auth/login": {
        assert.deepEqual(data, { email: example.email, password })
        assert.equal(init.headers.authorization, undefined)
        ++loginCount
        return panel(state.loginChallenge ? { requires_2fa: true } : {
          access_token: `web-fixture-${loginCount}`, refresh_token: `refresh-fixture-${loginCount}`,
          expires_in: 86400, user: example,
        })
      }
      case "/api/v1/auth/me": return panel(state.profile)
      case "/api/v1/auth/refresh":
        if (!state.refreshStatus) return panel({ access_token: "fresh-web", refresh_token: "fresh-refresh", expires_in: 86400 })
        if (state.refreshStatus === "timeout") throw new Error("timeout")
        if (state.refreshStatus === "malformed") return panel({ access_token: "incomplete" })
        return json({ code: state.refreshStatus, reason: state.refreshReason, message: "request rejected" }, state.refreshStatus)
      case "/api/v1/groups/available": return panel([{ id: 3, platform: "openai", status: "active", name: "fixture", rate_multiplier: 1 }])
      case "/api/v1/keys": return panel({ items: [{ id: 7, group_id: 3, key: "fixture-model-key", status: "active" }], page: 1, page_size: 100, pages: 1, total: 1 })
      case "/v1/models": return json({ data: [{ id: "fixture-model" }] })
      case "/v1/usage": return json({ balance: 10 })
      case "/api/checkin/status": {
        if (state.status401 && init.headers.authorization !== `Bearer web-fixture-${loginCount}`) return json({ code: 401 }, 401)
        return panel({ enabled: true, checked_in: true, can_checkin: false, streak: 1, month_count: 1, amount: 3,
          balance: 10, base_amount: 3, month_total: 3, period_key: "2000-01-01", next_reset_at: new Date(Date.now() + 3600000).toISOString() })
      }
      default: throw new Error(`Unexpected fixture path: ${pathname}`)
    }
  }
  try {
    const plugin = await factory({ client: { auth: {
      async get() { return { data: current } }, async set({ body }) { current = body },
    } } })
    const method = plugin.auth.methods.find(method => method.prompts?.some(prompt => prompt.key === "password"))
    const authorize = () => method.authorize({ email: example.email.toUpperCase(), password })
    const add = async () => {
      const result = await authorize()
      assert.equal(result.type, "success", result.error)
      assert.equal(result.password, password)
      assert.deepEqual(result.webLogin, { email: example.email, id: example.id, origin })
      current = { ...result, type: "oauth" }
      return current
    }
    await run({ plugin, state, add, authorize, seen: path => calls.filter(({ pathname }) => pathname === path),
      current: () => current, set: auth => { current = auth } })
  } finally { globalThis.fetch = fetch }
}

test("normal rotation does not send the password or touch the model key", async () => fixture(async f => {
  const auth = await f.add()
  f.state.refreshStatus = 0
  const patch = await f.plugin.auth.refresh(auth)
  assert.equal(patch.refresh, "fresh-refresh")
  assert.ok(patch.expires > Date.now())
  assert.equal(patch.access, undefined)
  assert.equal(patch.password, undefined)
  assert.equal(f.seen("/api/v1/auth/login").length, 1)
}))

test("expired refresh falls back once across concurrent maintenance and preserves an existing key", async () => fixture(async f => {
  const auth = await f.add()
  const patches = await Promise.all([f.plugin.auth.refresh(auth), f.plugin.auth.refresh(auth), f.plugin.auth.refresh(auth)])
  assert.deepEqual(patches.map(value => value.refresh), Array(3).fill("refresh-fixture-2"))
  assert.equal(f.seen("/api/v1/auth/refresh").length, 1)
  assert.deepEqual(f.seen("/api/v1/auth/refresh")[0].body, { refresh_token: auth.refresh })
  assert.equal(f.seen("/api/v1/auth/login").length, 2)
  assert.equal(f.seen("/api/v1/auth/me").length, 2)
  assert.deepEqual(f.seen("/api/v1/keys").map(call => call.method), ["GET"])
}))

test("a webpage 401 recovers and persists the new web session to the same account", async () => fixture(async f => {
  const auth = await f.add()
  f.set({ ...auth, panelToken: "old-web" })
  f.state.status401 = true
  await f.plugin.auth.usage(async () => f.current())
  assert.equal(f.current().panelToken, "web-fixture-2")
  assert.equal(f.current().refresh, "refresh-fixture-2")
  assert.equal(f.current().access, auth.access)
  assert.equal(f.current().password, password)
}))

test("ambiguous auth errors, rate limits, malformed responses and timeouts do not trigger password login", async () => fixture(async f => {
  const auth = await f.add()
  for (const [status, reason] of [[401, "UNAUTHORIZED"], [429, "REFRESH_TOKEN_EXPIRED"], [503, "REFRESH_TOKEN_EXPIRED"], ["timeout"], ["malformed"]]) {
    f.state.refreshStatus = status
    f.state.refreshReason = reason
    await assert.rejects(async () => await f.plugin.auth.refresh(auth), /续期暂时失败/)
  }
  assert.equal(f.seen("/api/v1/auth/login").length, 1)
  assert.equal(f.current().refresh, "refresh-fixture-1")
}))

test("an interactive verification gate stops re-login before credentials are sent", async () => fixture(async f => {
  const auth = await f.add()
  f.state.flags = { ...flags, turnstile_enabled: true }
  await assert.rejects(async () => await f.plugin.auth.refresh(auth), { signIn: "expired", message: /额外验证/ })
  assert.equal(f.seen("/api/v1/auth/login").length, 1)
}))

test("unexpected second-factor prompts and a different UID never overwrite saved credentials", async () => fixture(async f => {
  f.state.loginChallenge = true
  assert.equal((await f.authorize()).type, "failed")
  f.state.loginChallenge = false
  const auth = await f.add()
  f.state.profile = { ...example, id: 67890 }
  await assert.rejects(async () => await f.plugin.auth.refresh(auth), { signIn: "expired", message: /账号不一致/ })
  await assert.rejects(async () => await f.plugin.auth.refresh(auth), /账号不一致/)
  assert.equal(f.seen("/api/v1/auth/login").length, 3)
  assert.equal(f.current(), auth)
}))

test("a custom host cannot receive a saved website password", async () => fixture(async f => {
  const custom = await factory({}, { panelBaseUrl: "https://wrong.example.test" })
  const method = custom.auth.methods.find(method => method.prompts?.some(prompt => prompt.key === "password"))
  assert.deepEqual(await method.authorize({ email: example.email, password }), { type: "failed", error: "邮箱密码登录仅支持官方网站" })
  assert.equal(f.seen("/api/v1/settings/public").length, 0)
}))
