# magpie-omniai

[OmniAI](https://sub.omniai.cc) 的 Magpie 供应商插件（兼容 OpenCode 插件接口）。供应商 ID 为 `omniai`，模型以 `omniai/gpt-6.1-sol`、`omniai/claude-…`、`omniai/gemini-…` 这样的名称出现。

支持邮箱密码、浏览器、API Key 和网页令牌登录，多账号、每日签到、余额和今日用量、分组倍率与实时模型、按模型家族使用原生协议，以及 Responses 长会话的动态历史封装。

## 安装

从 GitHub 安装：

```sh
magpie plugin add github:Hal-Wang17/magpie-omniai
magpie plugin login omniai
magpie provider test omniai
magpie quota omniai
```

也可以在 Magpie 界面的「插件」中添加 `github:Hal-Wang17/magpie-omniai`。从源码本地安装时，在本项目目录执行 `magpie plugin add .`。

自动签到入口为「供应商 → OmniAI → 编辑 → 高级 → 签到」，开启「OmniAI · 每日签到」后可设置签到时间及各账号的开关，用量卡片也会显示签到状态。新安装的插件默认关闭自动签到；Magpie 按签到时间和站点返回的下次重置时间调度签到，插件本身不运行定时任务。

OpenCode 可以在 `opencode.json` 中加载本地入口，再执行 `opencode auth login`：

```json
{
  "plugin": ["./index.mjs"]
}
```

Magpie 的每日签到、额度卡片、后台续期属于宿主扩展，独立 OpenCode 不会自动执行这些功能。

## Magpie 图标

`icon.png` 来自 OmniAI 网页实际显示的 Logo，随插件打包，由 `auth.icon` 以 `data:image/png;base64,...` 提供给 Magpie。`package.json` 的 `magpie.icon` 内嵌同一张图片，用于安装前的发现卡片。

## 登录方式

| 入口 | 使用方式 | 模型 | 每日签到 |
| --- | --- | --- | --- |
| OmniAI 浏览器登录 | 插件打开独立 Chrome / Edge，用户正常登录后自动接收会话 | 支持 | 支持 |
| OmniAI API Key | 填入现有 Key，登录时请求实时模型列表验证 | 支持 | 需要网页会话 |
| OmniAI 网页令牌 | 填入网页登录令牌或 JSON，可选刷新令牌 | 支持 | 支持 |
| OmniAI 邮箱密码登录 | 填写网站邮箱和密码；API Key 可选 | 支持 | 支持 |

网站账号按邮箱与用户 ID 识别，同一账号重复登录会原地更新，不同账号分别保存。网页会话保存为 OAuth 型凭据：`access` 是模型 API Key，`panelToken` 是网页令牌，`refresh` 是刷新令牌。

选择 **OmniAI 邮箱密码登录（可自动重登）** 时，密码保存在 Magpie 的账号凭据存储中。宿主会在网页会话临近过期时续期，网页请求返回 401 时也会在宿主锁保护下触发一次续期；只有刷新接口明确拒绝刷新令牌时，使用邮箱密码添加的账号才会在后台重新登录官方网站，并通过原邮箱和用户 ID 核验后保存。

网页令牌方式可以在已经登录 OmniAI 的浏览器控制台复制：

```js
copy(JSON.stringify({
  access_token: localStorage.getItem("auth_token"),
  refresh_token: localStorage.getItem("refresh_token"),
  expires_at: Number(localStorage.getItem("token_expires_at")),
}))
```

留空 API Key 时，插件优先复用账号已有的有效分组 Key；缺少 Key 的可用分组（`openai`、`anthropic`、`gemini` 平台）会在登录时创建一把 `magpie-omniai-g<分组ID>`。刷新模型只读取现有 Key，不创建或改绑。

## 浏览器窗口

每次登录使用全新的临时 profile，不读取已有浏览器 profile。登录结束或取消后关闭本次窗口并清理临时目录。

| 平台 | 默认临时目录的父目录 |
| --- | --- |
| Windows | `%LOCALAPPDATA%\magpie\omniai-browser` |
| macOS / Linux | `~/.config/magpie/omniai-browser`，遵循 `XDG_CONFIG_HOME` |

- `OMNIAI_BROWSER`：指定 Chrome / Edge 可执行文件。
- `OMNIAI_PROFILE`：指定临时 profile 的父目录，登录时仍创建独立的 `login-*` 子目录。

## 签到与额度

| 用途 | 接口 | 凭据 |
| --- | --- | --- |
| 账号识别 | `GET /api/v1/auth/me` | 网页令牌 |
| 续期 | `POST /api/v1/auth/refresh` | 刷新令牌 |
| 查询签到 | `GET /api/checkin/status` | 网页令牌 |
| 领取奖励 | `POST /api/checkin` | 网页令牌 |
| 分组与 Key | `GET /api/v1/groups/available`、`GET /api/v1/keys` | 网页令牌 |
| 实时模型 | `GET /v1/models` | API Key |
| 余额和用量 | `GET /v1/usage` | API Key |

签到先查询状态，再决定是否领取。站点关闭、今日已签、账号不可领取都不会提交领取。HTTP 409 映射为今日已签；其他失败保留原因，不自动重发领取请求。奖励金额与连续天数使用站点真实返回，下次重置使用 `next_reset_at`。

## 模型与分组

### 按模型家族使用原生协议

`sub.omniai.cc` 已关闭 OpenAI Chat Completions（`/v1/chat/completions` 返回 `400 chat_completions_disabled`），因此插件按模型 ID 家族选择上游原生协议，不再把所有模型都包装成 Responses：

| 模型家族 | AI SDK 包 | 模型 base（`api.url` / `provider.api`） | 实际请求路径 |
| --- | --- | --- | --- |
| `claude*`（含 `anthropic/claude*`） | `@ai-sdk/anthropic` | `<origin>/v1` | `<origin>/v1/messages` |
| `gemini*`（含 `google/gemini*`、`models/gemini*`） | `@ai-sdk/google` | `<origin>/v1beta` | `<origin>/v1beta/models/<apiId>:streamGenerateContent?alt=sse` |
| `gpt*` / `chatgpt*` / `codex*` / `o1*` / `o3*` / `o4*` | `@ai-sdk/openai` | `<origin>/v1` | `<origin>/v1/responses` |
| 其他（`deepseek` / `glm` / `kimi` / `minimax` / `qwen` / `grok` 等） | `@ai-sdk/openai`（回退 Responses） | `<origin>/v1` | `<origin>/v1/responses` |

其他家族统一回退 Responses 是因为上游 `/v1/chat/completions` 已关闭。若模型列表在 `supported_endpoint_types` 中明确只声明 `anthropic` 或 `gemini`（不含 `openai`），也尊重对应的原生协议。

模型条目同时写入 `api: { id, url, npm }` 与 `provider: { npm, api: url }`，`api.id` 在 Anthropic / Gemini 下去掉开头的 `models/` 前缀，其余家族保持原模型 ID。loader 只返回 `apiKey` 和自定义 `fetch`，不返回 `baseURL`，让每个模型的 `api.url` 生效；插件不会探测非 OpenAI Responses 模型的工具支持（当前模型列表也不触发额外探测请求）。

### 分组与请求路由

- 可用分组包括 `openai`、`anthropic`、`gemini`（以及未标 `platform`）且 `status === "active"` 的分组，其他平台或停用分组不纳入。
- 实时模型以当前账号各可用分组 Key 的 `/v1/models` 为准；同名模型保留一条，优先倍率更低的分组（`listGroups` 按倍率升序排列）。模型条目 `id` 保持上游原名，分组路由保存为 `modelGroups`（模型 ID → 分组 ID）和 `groupKeys`（分组 ID → API Key）。
- 请求时先从 body 的 `model` 字段、或 Gemini URL `/models/<id>:...` 路径提取模型 ID，再按 `modelGroups` 选择对应分组 Key；找不到分组映射时回退账号主 API Key。
- Anthropic `/v1/messages` 请求发送 `x-api-key` 与 `authorization: Bearer <分组Key>`，默认 `anthropic-version: 2023-06-01`，非 `claude-cli/` 的 User-Agent 会设为 `claude-cli/2.1.357 (external, cli)`；Gemini 请求发送 `x-goog-api-key` 与 `authorization`，并在 `alt=sse` 时带 `accept: text/event-stream`。
- 非 Responses 请求（Anthropic Messages、Gemini generateContent/streamGenerateContent、Chat Completions）保持原生 body 原样透传，不做 Responses 历史封装；若 Gemini 请求落到 `/v1/models/...`，loader 会兜底改为 `/v1beta/models/...`，Anthropic `/messages` 会补成 `/v1/messages`。
- 只有 `/v1/responses` 且 body 含 `input` 的请求会进入 Responses 历史封装和轮次上限学习/重试逻辑（见下节）。跨 origin 的请求不会携带插件凭据（`authorization`、`x-api-key`、`x-goog-api-key`、`cookie`、`new-api-user` 均先移除）。

## 轮次限制处理与插件选项

插件只识别明确的 `session_turn_limit_exceeded`，分别处理用户轮数与模型回复条目预算；明确失败且尚未输出时从原始历史封装较早已完成记录并重试一次。预算按网关、Key、模型和限制类型隔离，哈希保存在 Magpie 配置目录的 `omni-turn-limits.json`，有效期 1 小时。

可在 Magpie 的 OmniAI 供应商编辑页直接切换「长会话历史封装」，或在终端执行：

```sh
magpie plugin options magpie-omniai '{"historyPacking":false}'
```

## 验证

离线回归测试：

```sh
bun test
npm pack --dry-run
```

真实接口检查：

```sh
node scripts/smoke.mjs --browser
```

## 参考与许可

浏览器登录、历史封装、轮次缓存及流式错误处理参考并改编自 [2228293026/magpie-plugin-xingchi](https://github.com/2228293026/magpie-plugin-xingchi)（v0.4.1）。保留原作者 postdare 的 MIT 版权声明，详见 [LICENSE](LICENSE)。

## 上游来源

本项目基于 [SorenBoot/magpie-plugin-omniai](https://github.com/SorenBoot/magpie-plugin-omniai/tree/7bf155b350d52dd476f150ceea80c52424bf76b2) 的代码独立维护。源码沿用 [MIT 许可证](LICENSE)。
