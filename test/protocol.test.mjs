import { afterEach, expect, test } from "bun:test"
import { createServer } from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import * as entryModule from "../index.mjs"
import { OmniAiPlugin, _internal } from "../index.mjs"

const fixtures = []
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(async fixture => {
    fixture.server?.closeAllConnections()
    if (fixture.server) await new Promise(done => fixture.server.close(done))
    expect(resolve(fixture.directory).startsWith(resolve(tmpdir()))).toBe(true)
    await rm(fixture.directory, { recursive: true, force: true })
  }))
})

// 模拟 Magpie 宿主在 loader 不返回 baseURL 时的 URL 拼接：
// Anthropic = base + "/messages"，Responses = base + "/responses"，Gemini = base + "/models/" + apiId + ":streamGenerateContent?alt=sse"。
function magpieFinalUrl(loaderBase, modelApi, kind) {
  const base = String(loaderBase || modelApi.url).replace(/\/+$/, "")
  if (kind === "anthropic") return `${base}/messages`
  if (kind === "gemini") return `${base}/models/${modelApi.id}:streamGenerateContent?alt=sse`
  if (kind === "chat") return `${base}/chat/completions`
  return `${base}/responses`
}

async function harness() {
  const directory = await mkdtemp(join(tmpdir(), "omniai-protocol-test-"))
  const received = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString("utf8")
    const url = new URL(request.url, "http://127.0.0.1")
    const headers = {}
    for (const [key, value] of Object.entries(request.headers)) headers[key] = String(value)
    received.push({ method: request.method, path: url.pathname + url.search, pathname: url.pathname, headers, raw, body: raw ? JSON.parse(raw) : undefined })
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ status: "completed", output: [] }))
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  const origin = `http://127.0.0.1:${server.address().port}`
  const plugin = await OmniAiPlugin({
    directory,
    client: { auth: { async set({ body }) { Object.assign(auth, body) } } },
  }, { baseUrl: origin + "/v1", panelBaseUrl: origin })
  const auth = {
    type: "oauth",
    access: "{{API_KEY_b6n5fxt3}}",
    metadata: {
      primaryGroup: 1,
      groups: [
        { id: 1, name: "gpt", platform: "openai" },
        { id: 2, name: "claude", platform: "anthropic" },
        { id: 3, name: "gemini", platform: "gemini" },
      ],
      groupKeys: { 1: "sk-group-gpt", 2: "sk-group-claude", 3: "sk-group-gemini" },
      modelGroups: {
        "gpt-6.1-sol": 1,
        "claude-sonnet-4-6": 2,
        "gemini-3.1-pro": 3,
      },
    },
  }
  const fixture = { directory, server, origin, received, plugin, auth }
  fixtures.push(fixture)
  return fixture
}

test("入口未新增函数导出，辅助函数挂在 _internal 上", () => {
  const fns = Object.entries(entryModule).filter(([, value]) => typeof value === "function").map(([key]) => key)
  expect(fns).toEqual(["OmniAiPlugin"])
  expect(typeof _internal.inferModelProtocol).toBe("function")
  expect(typeof _internal.protocolForModel).toBe("function")
  expect(typeof _internal.protocolBaseUrl).toBe("function")
  expect(typeof _internal.modelEntry).toBe("function")
})

test("protocolBaseUrl 归一 /v1、/v1beta、尾斜杠并支持指定版本", () => {
  const { protocolBaseUrl } = _internal
  expect(protocolBaseUrl("https://sub.omniai.cc/v1")).toBe("https://sub.omniai.cc/v1")
  expect(protocolBaseUrl("https://sub.omniai.cc/v1beta/", "v1beta")).toBe("https://sub.omniai.cc/v1beta")
  expect(protocolBaseUrl("https://sub.omniai.cc/v1beta", "v1")).toBe("https://sub.omniai.cc/v1")
  expect(protocolBaseUrl("https://sub.omniai.cc")).toBe("https://sub.omniai.cc/v1")
  expect(protocolBaseUrl("https://sub.omniai.cc/v1/")).toBe("https://sub.omniai.cc/v1")
})

test("按模型家族推断协议与 model entry 的 api/provider 字段", () => {
  const { inferModelProtocol, protocolForModel, modelEntry } = _internal
  expect(inferModelProtocol("claude-sonnet-4-6")).toBe("@ai-sdk/anthropic")
  expect(inferModelProtocol("anthropic/claude-opus-4-6")).toBe("@ai-sdk/anthropic")
  expect(inferModelProtocol("models/claude-sonnet-4-6")).toBe("@ai-sdk/anthropic")
  expect(inferModelProtocol("gemini-3.1-pro")).toBe("@ai-sdk/google")
  expect(inferModelProtocol("models/gemini-3.1-pro")).toBe("@ai-sdk/google")
  expect(inferModelProtocol("google/gemini-3-flash")).toBe("@ai-sdk/google")
  expect(inferModelProtocol("gpt-6.1-sol")).toBe("@ai-sdk/openai")
  expect(inferModelProtocol("chatgpt-4o-latest")).toBe("@ai-sdk/openai")
  expect(inferModelProtocol("codex-mini-latest")).toBe("@ai-sdk/openai")
  expect(inferModelProtocol("o3-mini")).toBe("@ai-sdk/openai")
  expect(inferModelProtocol("o4-mini")).toBe("@ai-sdk/openai")
  expect(inferModelProtocol("deepseek-v4-flash")).toBe("@ai-sdk/openai")
  expect(inferModelProtocol("glm-5.3-flash")).toBe("@ai-sdk/openai")
  expect(inferModelProtocol("kimi-k3")).toBe("@ai-sdk/openai")
  expect(inferModelProtocol("minimax-m4")).toBe("@ai-sdk/openai")
  expect(inferModelProtocol("qwen-max")).toBe("@ai-sdk/openai")
  expect(inferModelProtocol("grok-4.6")).toBe("@ai-sdk/openai")

  // supported_endpoint_types 明确不含 openai 时尊重 anthropic / gemini 原生协议
  expect(inferModelProtocol("some-future-model", ["anthropic"])).toBe("@ai-sdk/anthropic")
  expect(inferModelProtocol("some-future-model", ["gemini"])).toBe("@ai-sdk/google")
  expect(inferModelProtocol("some-future-model", ["openai", "anthropic"])).toBe("@ai-sdk/openai")
  expect(inferModelProtocol("deepseek-v4-flash", ["openai"])).toBe("@ai-sdk/openai")

  const base = "https://sub.omniai.cc/v1"
  const claude = modelEntry("claude-sonnet-4-6", undefined, base)
  expect(claude.api).toEqual({ id: "claude-sonnet-4-6", url: "https://sub.omniai.cc/v1", npm: "@ai-sdk/anthropic" })
  expect(claude.provider).toEqual({ npm: "@ai-sdk/anthropic", api: "https://sub.omniai.cc/v1" })
  expect(Object.keys(claude.variants)).toEqual(["low", "medium", "high", "xhigh", "max"])
  expect(claude.variants.high).toEqual({ reasoningEffort: "high" })

  const gemini = modelEntry("models/gemini-3.1-pro", undefined, "https://sub.omniai.cc/v1beta")
  expect(gemini.api).toEqual({ id: "gemini-3.1-pro", url: "https://sub.omniai.cc/v1beta", npm: "@ai-sdk/google" })
  expect(gemini.provider).toEqual({ npm: "@ai-sdk/google", api: "https://sub.omniai.cc/v1beta" })
  expect(Object.keys(gemini.variants)).toEqual(["low", "medium", "high", "xhigh", "max"])

  const gpt = modelEntry("gpt-6.1-sol", undefined, base)
  expect(gpt.api).toEqual({ id: "gpt-6.1-sol", url: "https://sub.omniai.cc/v1", npm: "@ai-sdk/openai" })
  expect(gpt.provider).toEqual({ npm: "@ai-sdk/openai", api: "https://sub.omniai.cc/v1" })

  const deepseek = modelEntry("deepseek-v4-flash", undefined, base)
  expect(deepseek.api).toEqual({ id: "deepseek-v4-flash", url: "https://sub.omniai.cc/v1", npm: "@ai-sdk/openai" })
  expect(deepseek.provider).toEqual({ npm: "@ai-sdk/openai", api: "https://sub.omniai.cc/v1" })

  expect(protocolForModel("models/gemini-x", "https://example.test/v1").url).toBe("https://example.test/v1beta")

  // config 钩子 models 同样复用 modelEntry，带 provider.npm/api
  return (async () => {
    const hooks = await OmniAiPlugin({}, { baseUrl: base })
    const cfg = {}
    await hooks.config(cfg)
    for (const entry of Object.values(cfg.provider.omniai.models)) {
      expect(entry.api.npm).toBe(entry.provider.npm)
      expect(entry.api.url).toBe(entry.provider.api)
      expect(entry.provider.npm).toBe("@ai-sdk/openai")
    }
  })()
})

test("listGroups 接受 openai/anthropic/gemini、无 platform，拒绝未知 platform 与非 active", async () => {
  const fixture = await harness()
  fixture.server.removeAllListeners("request")
  fixture.server.on("request", (req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    if (req.url.startsWith("/api/v1/groups/available")) {
      res.end(JSON.stringify({ code: 0, data: [
        { id: 1, name: "gpt", status: "active", platform: "openai", rate_multiplier: 1 },
        { id: 2, name: "claude", status: "active", platform: "anthropic", rate_multiplier: 1.5 },
        { id: 3, name: "gemini", status: "active", platform: "GEMINI", rate_multiplier: 0.8 },
        { id: 4, name: "legacy", status: "active", rate_multiplier: 1.2 },
        { id: 5, name: "video", status: "active", platform: "video", rate_multiplier: 1 },
        { id: 6, name: "off", status: "inactive", platform: "anthropic", rate_multiplier: 1 },
      ] }))
      return
    }
    if (req.url.startsWith("/api/v1/keys")) {
      res.end(JSON.stringify({ code: 0, data: {
        page: 1, page_size: 100, pages: 1, total: 3,
        items: [
          { id: 11, key: "sk-g1", group_id: 1, status: "active" },
          { id: 12, key: "sk-g2", group_id: 2, status: "active" },
          { id: 13, key: "sk-g3", group_id: 3, status: "active" },
        ],
      } }))
      return
    }
    const authHeader = req.headers.authorization
    const byGroup = {
      "Bearer sk-g1": [{ id: "gpt-6.1-sol" }, { id: "deepseek-v4-flash" }],
      "Bearer sk-g2": [{ id: "claude-sonnet-4-6" }],
      "Bearer sk-g3": [{ id: "models/gemini-3.1-pro" }],
    }
    res.end(JSON.stringify({ code: 0, data: { data: byGroup[authHeader] ?? [] } }))
  })

  const auth = { ...fixture.auth, panelToken: "web-valid" }
  const models = await fixture.plugin.provider.models({ models: {} }, { auth })
  expect(Object.keys(models).sort()).toEqual(["claude-sonnet-4-6", "deepseek-v4-flash", "gpt-6.1-sol", "models/gemini-3.1-pro"].sort())
  expect(models["claude-sonnet-4-6"].provider.npm).toBe("@ai-sdk/anthropic")
  expect(models["claude-sonnet-4-6"].name).toContain("claude")
  expect(models["claude-sonnet-4-6"].api.url).toBe(fixture.origin + "/v1")
  expect(models["models/gemini-3.1-pro"].provider.npm).toBe("@ai-sdk/google")
  expect(models["deepseek-v4-flash"].provider.npm).toBe("@ai-sdk/openai")
  // modelGroups 键与 loader 查找一致（条目键名）
  const saved = fixture.auth.metadata
  expect(saved.modelGroups["claude-sonnet-4-6"]).toBe(2)
  expect(saved.modelGroups["models/gemini-3.1-pro"]).toBe(3)
  expect(saved.modelGroups["gpt-6.1-sol"]).toBe(1)
  expect(Object.keys(saved.groupKeys).map(Number).sort()).toEqual([1, 2, 3])
})

test("loader.baseURL 为 undefined 时三种模型最终 URL 按各自协议拼接", async () => {
  const fixture = await harness()
  const loader = await fixture.plugin.auth.loader(async () => fixture.auth)
  expect(loader.baseURL).toBeUndefined()
  expect(loader.apiKey).toBe("{{API_KEY_b6n5fxt3}}")

  const { modelEntry } = _internal
  const claude = modelEntry("claude-sonnet-4-6", undefined, fixture.origin + "/v1").api
  const gemini = modelEntry("models/gemini-3.1-pro", undefined, fixture.origin + "/v1").api
  const gpt = modelEntry("gpt-6.1-sol", undefined, fixture.origin + "/v1").api

  expect(magpieFinalUrl(loader.baseURL, claude, "anthropic")).toBe(`${fixture.origin}/v1/messages`)
  expect(magpieFinalUrl(loader.baseURL, gemini, "gemini")).toBe(`${fixture.origin}/v1beta/models/gemini-3.1-pro:streamGenerateContent?alt=sse`)
  expect(magpieFinalUrl(loader.baseURL, gpt, "responses")).toBe(`${fixture.origin}/v1/responses`)

  await loader.fetch(magpieFinalUrl(loader.baseURL, claude, "anthropic"), {
    method: "POST",
    body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] }),
  })
  expect(fixture.received.at(-1).pathname).toBe("/v1/messages")

  await loader.fetch(magpieFinalUrl(loader.baseURL, gemini, "gemini"), {
    method: "POST",
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
  })
  expect(fixture.received.at(-1).path).toBe("/v1beta/models/gemini-3.1-pro:streamGenerateContent?alt=sse")

  await loader.fetch(magpieFinalUrl(loader.baseURL, gpt, "responses"), {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6.1-sol", input: [{ role: "user", content: "hi" }] }),
  })
  expect(fixture.received.at(-1).pathname).toBe("/v1/responses")
})

test("loader fetch：Anthropic /v1/messages 头与原生 body 透传、URL 纠正与分组 Key", async () => {
  const fixture = await harness()
  const loader = await fixture.plugin.auth.loader(async () => fixture.auth)
  const nativeBody = { model: "claude-sonnet-4-6", max_tokens: 64, messages: [{ role: "user", content: "hello" }] }

  // 走 /messages（无 /v1）也应兜底补成 /v1/messages，并命中 anthropic 分组 Key
  const response = await loader.fetch(fixture.origin + "/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": String(JSON.stringify(nativeBody).length),
      authorization: "Bearer stale-token",
      "x-api-key": "stale-key",
      cookie: "session=leak",
      "new-api-user": "999",
    },
    body: JSON.stringify(nativeBody),
  })
  expect(response.status).toBe(200)
  const call = fixture.received.at(-1)
  expect(call.pathname).toBe("/v1/messages")
  expect(call.headers["x-api-key"]).toBe("sk-group-claude")
  expect(call.headers.authorization).toBe("Bearer sk-group-claude")
  expect(call.headers["anthropic-version"]).toBe("2023-06-01")
  expect(call.headers["user-agent"]).toBe("claude-cli/2.1.357 (external, cli)")
  expect(call.headers.cookie).toBeUndefined()
  expect(call.headers["new-api-user"]).toBeUndefined()
  expect(call.body).toEqual(nativeBody)
  expect(call.body.input).toBeUndefined()

  // 已是 claude-cli UA 与自定义 anthropic-version 时保留
  await loader.fetch(new Request(`${fixture.origin}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "claude-cli/9.9.9 (external, cli)", "anthropic-version": "2023-06-01" },
    body: JSON.stringify(nativeBody),
  }), {})
  const kept = fixture.received.at(-1)
  expect(kept.headers["user-agent"]).toBe("claude-cli/9.9.9 (external, cli)")
})

test("loader fetch：Gemini /v1beta/models/... 纠正路径并从 URL 解析 model 命中分组 Key", async () => {
  const fixture = await harness()
  const loader = await fixture.plugin.auth.loader(async () => fixture.auth)
  const nativeBody = { contents: [{ role: "user", parts: [{ text: "hello gemini" }] }] }

  // body 无 model，路径写 /v1/models/gemini-3.1-pro（裸名在 modelGroups 中也需命中）
  const response = await loader.fetch(`${fixture.origin}/v1/models/gemini-3.1-pro:streamGenerateContent?alt=sse`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": "stale" },
    body: JSON.stringify(nativeBody),
  })
  expect(response.status).toBe(200)
  const call = fixture.received.at(-1)
  expect(call.path).toBe("/v1beta/models/gemini-3.1-pro:streamGenerateContent?alt=sse")
  expect(call.headers["x-goog-api-key"]).toBe("sk-group-gemini")
  expect(call.headers.authorization).toBe("Bearer sk-group-gemini")
  expect(call.headers.accept).toBe("text/event-stream")
  expect(call.body).toEqual(nativeBody)
  expect(call.body.input).toBeUndefined()

  // URL 编码的 publisher/model 路径也能解码解析 model
  await loader.fetch(`${fixture.origin}/v1beta/models/google%2Fgemini-3.1-pro:streamGenerateContent?alt=sse`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(nativeBody),
  })
  expect(fixture.received.at(-1).path).toBe("/v1beta/models/google%2Fgemini-3.1-pro:streamGenerateContent?alt=sse")
  // 未在 modelGroups 中登记时回退主 API Key
  expect(fixture.received.at(-1).headers["x-goog-api-key"]).toBe("{{API_KEY_b6n5fxt3}}")
})

test("loader fetch：Chat 与 Responses 分支行为、跨 origin 凭据剥离", async () => {
  const fixture = await harness()
  const plugin = await OmniAiPlugin({ directory: fixture.directory }, {
    baseUrl: fixture.origin + "/v1", userAgent: "custom-ua/1.0", historyPacking: false,
  })
  const loader = await plugin.auth.loader(async () => fixture.auth)

  // Chat /chat/completions 原生透传
  const chatBody = { model: "gpt-6.1-sol", messages: [{ role: "user", content: "chat" }] }
  await loader.fetch(fixture.origin + "/v1/chat/completions", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(chatBody),
  })
  const chatCall = fixture.received.at(-1)
  expect(chatCall.pathname).toBe("/v1/chat/completions")
  expect(chatCall.headers.authorization).toBe("Bearer sk-group-gpt")
  expect(chatCall.headers["user-agent"]).toBe("custom-ua/1.0")
  expect(chatCall.body).toEqual(chatBody)

  // Responses /responses 含 input 走 Responses 路径，鉴权使用分组 Key
  const respBody = { model: "gpt-6.1-sol", input: [{ role: "user", content: "responses" }], stream: true }
  await loader.fetch(fixture.origin + "/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(respBody),
  })
  const respCall = fixture.received.at(-1)
  expect(respCall.pathname).toBe("/v1/responses")
  expect(respCall.headers.authorization).toBe("Bearer sk-group-gpt")
  expect(respCall.body.input).toEqual(respBody.input)

  // 跨 origin 请求透传且不携带凭据
  const external = await harness()
  await loader.fetch(external.origin + "/v1/messages", {
    method: "POST",
    headers: { authorization: "Bearer leak", "x-api-key": "leak", "x-goog-api-key": "leak", cookie: "leak" },
    body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [] }),
  })
  const extCall = external.received.at(-1)
  expect(extCall.headers.authorization).toBeUndefined()
  expect(extCall.headers["x-api-key"]).toBeUndefined()
  expect(extCall.headers["x-goog-api-key"]).toBeUndefined()
  expect(extCall.headers.cookie).toBeUndefined()
})
