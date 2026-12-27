---
name: weibo-browser-debug
description: >-
  在已登录微博的 Chrome 里调试 weibo.com / m.weibo.cn：抓取真实 API 请求与响应、发现未知端点、复放接口、
  模拟点击触发 XHR、操控页面，并说明何时改用 agent-browser / CDP 拦截或改写请求。
  当用户说「调一下 weibo.com」「抓包看接口」「看看这个请求返回什么」「发现未知端点」「拦截 / mock 请求」
  「用已登录 Chrome 调试网页」，或提到 opencli browser、agent-browser、CDP 时使用。
license: MIT
compatibility: 默认路径需要本机 opencli 2.x + Chrome 扩展已连接 + Chrome 已登录微博；拦截/改写需要启用 CDP 的 agent-browser 0.37+ 或原生 CDP。
metadata:
  author: Chilfish
  version: "1.0"
  updated: "2026-12-27"
---

# weibo-browser-debug：在已登录 Chrome 里调 weibo.com

把「复放已知端点 → 发现未知端点 → 点击触发 XHR → 拦截 / 改写请求」固化下来。默认走 OpenCLI Browser Bridge（零配置，复用已登录 Chrome），只在需要**改写 / 阻断 / mock 请求**时切 CDP。

完整手册与实测坑位见仓库文档 `docs/engineering/opencli-browser-bridge.md`：§10 是本机环境与 `agent-browser` / CDP 选型，§3–§7 是操作流程，§9 是排障。本文只留决策与最常用命令。

## 何时使用

- 要读 weibo.com / m.weibo.cn 的真实 XHR 响应，确认字段类型或分页语义
- 要发现未知端点：打开页面或点控件，看页面自己发了什么请求
- 要在登录态下复放接口、执行只读 JS、点击 / 填表等操控
- 要拦截 / 改写 / 阻断请求（需要 CDP）

不走本技能：

- 批量、可复现、进 CI 的真实 fixture → `capture/` + `pnpm capture`（见 `docs/engineering/browser-capture.md`）
- 只要现成数据（时间线 / 热搜 / 评论等）→ `weibo-sdk` 技能的 `weibo-cli`
- 写码 / 加端点 → `weibo-sdk` 技能 + `docs/engineering/endpoint-authoring.md`

## 每一步先自检

```bash
bun .agents/skills/weibo-browser-debug/scripts/check.ts
bun .agents/skills/weibo-browser-debug/scripts/check.ts --json   # 机器可读
```

`check.ts` 是**运行**，不是阅读：它跑 `opencli doctor`、`opencli weibo whoami`，再探测 agent-browser 与本地 CDP 端口，报告 OpenCLI / 微博登录态 / CDP 是否就绪，未就绪退出码非 0。需要单独看原始输出时：

```bash
opencli doctor
opencli weibo whoami --window background
```

- `extensionConnected: false` → `opencli daemon restart`，并确认 Chrome 里 OpenCLI 扩展已启用。
- `logged_in: false` / `AUTH_SESSION_EXPIRED` → 在 Chrome 打开 weibo.com 登录，或 `opencli weibo login`。
- `issues` 里的扩展更新提示、`~/.opencli/clis/` 本地覆盖通常与微博无关；扩展兼容范围 `>=1.7.0` 可继续用。
- 选 `agent-browser` / CDP 前先看 `check.ts` 的 CDP 状态；日常 Chrome 默认没开 `--remote-debugging-port`。

## 路径选择

| 目标 | 用什么 | 关键命令 |
|---|---|---|
| 复放已知接口 / 看响应 | OpenCLI + 页面内 fetch | `opencli browser eval "fetch('/ajax/...', { credentials: 'include' }).then(r => r.json())" --session wb` |
| 发现未知端点 / 看请求形状 | OpenCLI `network` | `opencli browser network --since 30s --session wb` → `--detail` |
| 点击 / 滚动触发 XHR | OpenCLI state + click | `state` 拿 `[N]` 引用 → `click <N>` → `network --since` |
| 多步操作 | OpenCLI `run-code` | Playwright 片段 |
| 改写 / 阻断 / mock 请求 | `agent-browser network route` | 需 CDP，见下 |
| 批量 / 固化 / 进 CI | `capture/` + `pnpm capture` | 见 `docs/engineering/browser-capture.md` |

`opencli browser network` **只捕获**，不能改写 / 阻断；`agent-browser network route` 才能 `--abort` / `--body`。

## OpenCLI 工作流（默认）

### 会话模型

- 页面命令一律带 `--session <name>`；一个 session 对应一个标签页租约，可复用同一名字。
- **一个 host 一个 session**：跨 host `fetch` 会被 CORS 拦（`weibo.com` 调 `m.weibo.cn` 会 `Failed to fetch`），切到对应 host 重开 session。
- `--window background` 避免抢焦点；`--profile <name>` 可选 Chrome profile。

```bash
# 新开标签（可复用）
opencli browser open "https://weibo.com" --session wb --window background

# 接管用户已有标签（不抢焦点，不关闭用户标签）
opencli browser bind --session wb2 --window background

# 用完释放租约（不会关闭用户标签）
opencli browser close --session wb
```

### 路径 A：复放已知端点

```bash
opencli browser eval "fetch('/ajax/profile/info?uid=7679065628', { credentials: 'include' }).then(r => r.json())" --session wb
```

- `eval` 会 await Promise 并返回 JSON。
- 不要直接导航到 `/ajax/...`：浏览器会带 `Sec-Fetch-Dest: document`，返回 `{"error":"Forbidden"}`；必须在页面内 `fetch`。
- 只回传结论字段省 token：`.then(j => ({ ok: j.ok, keys: Object.keys(j) }))`。
- 百 KB 级响应也能完整带回。

### 路径 B：发现未知端点

```bash
# 1) 打开会触发目标 XHR 的页面
opencli browser open "https://weibo.com/u/<uid>?tabtype=album" --session wb --window background

# 2) 看 shape 预览（先看最近 30 秒）
opencli browser network --since 30s --session wb

# 3) 取完整响应体（body 已解析为对象）
opencli browser network --detail "GET weibo.com/ajax/profile/getImageWall" --session wb

# 4) 连续观察（NDJSON）
opencli browser network --follow --session wb
```

- `--filter` 只匹配**顶层 key**（如 `data` / `ok`），嵌套字段用 `shape` 人工找。
- 同名请求带 `#2` / `#3` 后缀；抓包缓冲时间窗较短，触发后尽快读。
- `--all` 加静态资源；`--failed` 只看失败；`--raw` 输出每个完整 body，很重慎用。
- `--detail` 里的 `request` 不含 POST body 原文。

### 路径 C：模拟点击 / 多步操控

```bash
opencli browser state --session wb        # 拿 [N] 引用
opencli browser click 68 --session wb     # 数字引用最稳
opencli browser run-code 'async (page) => {
  await page.getByRole("button", { name: "相册" }).click()
  await page.waitForSelector("[class*=Photo]")
  return await page.locator("img").evaluateAll(els => els.map(e => e.src))
}' --session wb
```

- `wait xhr "/buildComments" --timeout 8000` 只等**未来**匹配：先点击再 wait 会 `xhr_not_seen`；要么先起 wait，要么直接看 `network --since`。
- 选项顺序：`wait --timeout 8000 xhr "..."`；`--timeout` 放 `xhr` 后面会报 `unknown option`。
- 语义定位对非交互元素可能 `semantic_not_found`：改用 `state` 数字引用，或在 `eval` 里调 `.click()`（守只读边界）。
- `find` / `click` 不能同时给 `--css` 和语义参数。
- 多步优先 `run-code`（可信输入、自动等待）；`eval` 只做只读 JS 检查。

## 拦截 / 改写请求（agent-browser / CDP）

OpenCLI 只捕获。需要 mock / 阻断 / 改响应体时：

```bash
# 本机日常 Chrome 没开调试端口，三选一启用 CDP：
# 1) agent-browser 复用 Chrome profile（weibo cookie 在 Profile 1；未实测，profile 占用可能冲突）
agent-browser --profile "Profile 1" open https://weibo.com
# 2) 重启 Chrome 带调试端口（打断日常会话，慎用）
chrome --remote-debugging-port=9222
# 3) 把 Profile 1 复制到独立 --user-data-dir 再带参数启动；批处理走 capture/
```

```bash
agent-browser connect 9222
agent-browser network requests
agent-browser network route "**/ajax/feed/friendstimeline*" --body '{"ok":0,"statuses":[]}'  # mock
agent-browser network route "**/ajax/log/*" --abort                                         # 阻断
agent-browser network har start
agent-browser network har stop ./weibo.har
agent-browser unroute <url>
```

本机实测环境（Chrome profiles、扩展版本、CDP 端口）见 `docs/engineering/opencli-browser-bridge.md` §10。

## 抓包 → fixture

```bash
opencli browser network --detail "GET weibo.com/ajax/profile/getImageWall" --session wb \
 | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(JSON.stringify(JSON.parse(s).data.body)))" \
 > "$TEMP/raw.json"

node scripts/sanitize-raw.mjs "$TEMP/raw.json" tests/fixtures/raw/<name>.json
# 然后登记 tests/fixtures/raw/INDEX.md 与 scripts/validate-fixtures.ts，跑 pnpm run validate:fixtures
```

- 至少抓两种变体：正常页 + 空页 / 越界页。
- 原始响应含真实 uid / 昵称 / 正文，入库前必须脱敏。
- 标准闭环见 `docs/engineering/opencli-browser-bridge.md` §7。

## 安全与边界

- **只读**：不触发发微博、转发、评论、点赞、关注、删除等写操作。
- **不导出 Cookie**：全程复用浏览器登录态，不把 Cookie 写进命令或文件。
- **不入库原始数据**：先脱敏再进 fixture。
- **尊重限流**：不要循环轰炸同一端点；403 / 432 时停手；`/ajax/log/*` 等噪音 403 忽略。

## 排错

| 症状 | 处理 |
|---|---|
| `Page commands require --session <name>` | 页面命令都加 `--session` |
| `extensionConnected: false` | `opencli daemon restart`，确认 OpenCLI 扩展启用 |
| `semantic_not_found` | 用 `state` 的 `[N]` 引用，或 `eval` 点击 |
| `xhr_not_seen` | wait 只等未来 XHR；改用 `network --since` |
| `network` 为空 | 页面没发请求 / session 绑错 host / 缓冲过期 |
| 直接打开 `/ajax/...` 返回 Forbidden | 必须在页面内 `fetch` |
| 跨 host `Failed to fetch` | 在目标 host 的 session 执行 |
| `--filter` 命中 0 | 只匹配顶层 key；先看 `shape` |
| 输出过长 | 不用 `--raw`；用 `--detail` + 字段投影 |
| `agent-browser --auto-connect` 超时 | Chrome 没开 CDP；见上面「拦截 / 改写」 |
| `agent-browser --profile` 启动冲突 | profile 被日常 Chrome 占用；换独立 profile 或关掉对应窗口 |

更多排障见 `docs/engineering/opencli-browser-bridge.md` §9–§10。

## 示例

**「看看相册接口返回什么字段」**

```bash
opencli browser open "https://weibo.com/u/7679065628?tabtype=album" --session wb --window background
opencli browser network --since 30s --session wb
# 命中 GET weibo.com/ajax/profile/getImageWall 后：
opencli browser network --detail "GET weibo.com/ajax/profile/getImageWall" --session wb
```

预期：`network` 给「路径 → 类型/长度」shape 预览，`--detail` 给 `{ key, url, method, status, shape, request, body }`（`body` 已解析为对象）。

## 参考

- 完整手册：`docs/engineering/opencli-browser-bridge.md`（§1 选型、§3–§6 操作、§7 fixture 闭环、§9 排障、§10 本机实测与 agent-browser / CDP）
- 选型背景：`docs/engineering/browser-capture.md`、`capture/README.md`
- 新增端点流程：`docs/engineering/endpoint-authoring.md`
- 上游技能：`https://github.com/jackwener/OpenCLI/blob/main/skills/opencli-browser/SKILL.md`
