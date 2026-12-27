# OpenCLI Browser Bridge — 复用已登录 Chrome 的抓包与浏览器操作手册

> **状态**：2026-12-27 复测通过（OpenCLI 2.2.0 / Chrome 扩展 1.0.29 / Chrome 159，账号 `Chilfish_` uid `7679065628`）；2026-10-20 首次实测（OpenCLI 2.0.0 / 扩展 1.0.25 / Chrome 153）。
> **用途**：数据驱动开发时**最快的一条**真实响应获取路径——不导出 Cookie、不重启 Chrome，直接复用当前已登录标签页。
> **本机其他浏览器调试选项**：OpenCLI、`agent-browser`、原生 CDP 的现状与选型见本文 §10；日常逆向仍优先 OpenCLI 路径。
> **相关**：[endpoint-authoring.md](./endpoint-authoring.md)（抓包 → fixture 标准流程） · [`capture/README.md`](../../capture/README.md)（CDP 通道的 API / CLI 契约） · [browser-capture.md](./browser-capture.md)（CDP 通道的方案选型记录）

---

## 1. 浏览器调试 / 抓包路径怎么选

本节是浏览器通道**唯一的选型入口**；其他文档只做引用，不重复对比。本机实测环境见 §10。

| 路径 | 登录态来源 | 能做 | 不能做 |
|---|---|---|---|
| **OpenCLI browser bridge**（本文） | 用户正在用的 Chrome（扩展桥接，零配置） | 端点复放、**发现未知端点**（`network` shape 预览）、点击 / 滚动触发的 XHR、快速取真实响应、页面操控（`run-code`） | CI / 无人值守 / 批量回归；`network` 只捕获，**不能改写 / 阻断请求** |
| **`agent-browser`**（CDP 客户端） | 需先有 CDP 端口；`--profile <name>` 可复用 Chrome profile（本机当前未开端口） | `network route` 拦截 / 改写 / 阻断请求、HAR、请求记录、完整操控与快照 | 依赖 CDP：日常 Chrome 未开调试端口时 `--auto-connect` 连不上 |
| `capture/` + `pnpm capture`（CDP） | `.env` 的 `WEIBO_COOKIE` + 独立 profile | 可复现批量抓取、脚本化、headless、离线测试 | 主动点击；登录态过期后需重新导出 Cookie；未内置请求改写 |
| 手工 DevTools | 用户浏览器 | 一次性深挖 | 不可复现 |

> 原生 CDP（`Network.*` / `Fetch.enable`）是 `agent-browser`、`capture/` 的底层，能力同上，只是要自己写脚本。

判断口诀：**要「点出请求」或「看请求长什么样」→ OpenCLI；要「改写 / 阻断 / mock 请求」→ `agent-browser` / CDP；要「跑批 / 固化 / 进流水线」→ `capture/`。**
`capture/` 只能导航后被动收集响应，因此未知端点发现这一步绕不开 OpenCLI；OpenCLI 的 `network` 也不能改响应，需要拦截时同样要 CDP（见 §10.4）。

---

## 2. 前置检查

```bash
opencli doctor                        # 期望 daemonRunning=true、extensionConnected=true、connectivity.ok=true
opencli weibo whoami --window background   # 期望 logged_in=true、user_id=<uid>
# 2026-12-27 本机输出：logged_in=true, user_id=7679065628,
#   screen_name=Chilfish_, profile_url=/u/7679065628
```

若扩展未连接：`opencli daemon restart`，或在 Chrome 里确认 OpenCLI 扩展已启用。
`doctor` 的 `issues` 里可能只有无关项（扩展版本更新提示、`~/.opencli/clis/` 的本地 adapter 覆盖），不影响微博使用。

---

## 3. 会话模型（必须先理解）

- 所有页面命令都要求 `--session <name>`；一个 session 对应一个标签页租约。
- `open`：在该 session 打开/复用标签页；`bind`：直接接管**当前** Chrome 标签页；`close`：释放租约；`unbind`：只解绑、不关用户标签页。
- `--window background` 避免抢焦点（默认可能是前台）。
- **一个 host 一个 session**：跨域 `fetch` 会被 CORS 拦（实测从 `weibo.com` 调 `m.weibo.cn` 直接 `TypeError: Failed to fetch`）。

```bash
# 开一个新标签
opencli browser open "https://weibo.com" --session wb --window background

# 或接管用户已经打开的标签
opencli browser bind --session wb2 --window background

# 用完释放（不会关用户的标签页）
opencli browser close --session wb
```

---

## 4. 路径 A：复放已知端点（最快）

在页面上下文里 `fetch`，自动带 Cookie：

```bash
opencli browser eval "fetch('/ajax/profile/info?uid=7679065628',{credentials:'include'}).then(r=>r.json())" --session wb
```

实测要点：

- `eval` 会 **await Promise**，直接返回 JSON 结果。
- 大响应可以完整带回：162KB 的 `friendstimeline` 经 CLI 输出约 184KB，无截断。
- **不要直接导航到 `/ajax/...`**：浏览器会带 `Sec-Fetch-Dest: document`，实测返回 `{"error":"Forbidden"}`。必须在页面内用 `fetch`。
- 跨 host 端点（`m.weibo.cn/api/...`）要切到对应 host 的 session：

```bash
opencli browser open "https://m.weibo.cn/status/<id>" --session wbm --window background
opencli browser eval "fetch('/api/attitudes/show?id=<mid>&page=1',{credentials:'include'}).then(r=>r.json())" --session wbm
```

**省 token 的写法**：只回传结论字段，不把整页数据打到终端。

```bash
opencli browser eval "fetch('/ajax/feed/friendstimeline?refresh=4&count=25',{credentials:'include'}).then(r=>r.json()).then(j=>({ok:j.ok,n:j.statuses.length,maxId:j.max_id,keys:Object.keys(j)}))" --session wb
```

需要落盘时直接重定向（Windows PowerShell 用 `$env:TEMP` 替代 `/tmp`）：

```bash
opencli browser eval "fetch('/ajax/profile/getImageWall?uid=<uid>&sinceid=0',{credentials:'include'}).then(r=>r.text())" --session wb > /tmp/raw.json
```

---

## 5. 路径 B：发现未知端点（让页面自己发请求）

这是比「猜 URL」高效得多的方式：打开对应页面/标签，读它自己发出的 XHR。

```bash
# 1) 打开目标页面（示例：相册 tab 会触发 getImageWall / getAlbumDetail）
opencli browser open "https://weibo.com/u/<uid>?tabtype=album" --session wb --window background

# 2) 看请求形状（不返回 body，只有 shape 预览）
opencli browser network --session wb
opencli browser network --since 30s --session wb

# 3) 按响应顶层字段过滤
opencli browser network --filter "data" --session wb

# 4) 取某个请求的完整 body
opencli browser network --detail "GET weibo.com/ajax/profile/getImageWall" --session wb
```

实测要点：

- `network` 的 `shape` 是「路径 → 类型/长度」的扁平预览，非常适合快速判断字段类型（例如 `$.data.list: array(24)`、`$.data.since_id: string`）。
- **`--filter` 只匹配顶层 key**：`data` / `ok` 能命中，`list`、`statuses`、`data.list` 都命中不了（实测 2026-10-20）。需要按嵌套字段找，先用 `shape` 人工扫。
- 多个 key 用逗号表示 AND：`--filter "data,ok"`。
- `--detail` 返回 `{ key, url, method, status, shape, request, body }`，其中 **`body` 已解析为对象**；`request` 只有 headers / body_kind / body_size，**不含 POST body 原文**。
- 同名请求会有 `#2` / `#3` 后缀（如 `GET weibo.com/ajax/log/read#2`）。
- 抓包缓冲是**短时间窗**：触发后尽快读；连续观察用 `--follow`（NDJSON 流）。
- `--all` 会带上静态资源；`--failed` 只看失败请求。
- **慎用 `--raw`**：会把每个响应完整输出，`/ajax/statuses/config` 单条就有 747KB。

2026-10-20 实测首页/个人页可捕获的代表性端点：

| 端点 | 触发方式 | 用途 |
|---|---|---|
| `/ajax/feed/friendstimeline` | 打开首页 | 首页「最新微博」（`max_id` 分页） |
| `/ajax/feed/unreadfriendstimeline` | 打开首页 | 未读时间线（278KB） |
| `/ajax/profile/info` | 打开个人页 | 用户资料 |
| `/ajax/profile/detail` | 打开个人页 | 用户详情（`hometown` 等） |
| `/ajax/profile/getImageWall` | 打开相册 tab | 图片墙 / 相册列表 |
| `/ajax/feed/allGroups` | 打开首页 | 分组列表 |
| `/ajax/side/hotSearch` | 打开首页 | 热搜 |
| `m.weibo.cn/api/attitudes/show` | 在 m 站打开微博 | 点赞者（网页端 `likeShow` 为空） |

---

## 6. 路径 C：模拟操作触发（点击 / 滚动 / 弹窗）

```bash
# 1) 读页面快照，拿 [N] 数字引用
opencli browser state --session wb
# snapshot 很大（几十 KB），建议本地过滤：
opencli browser state --session wb | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).data.snapshot.split('\n').filter(l=>/评论|相册/.test(l)).join('\n')))"

# 2) 点击（数字引用最稳）
opencli browser click 68 --session wb

# 3) 等待由操作触发的 XHR（注意：选项要写在类型前面）
opencli browser wait --timeout 8000 xhr "/buildComments" --session wb

# 4) 回读抓到的请求
opencli browser network --since 30s --session wb
```

实测要点与坑：

- **数字引用最可靠**；`find --text "换一换"` 这类语义定位对「非交互 span」会返回 `semantic_not_found`（实测）。退路：用 `state` 找最近的 `[N]`，或 `eval` 直接调 `element.click()`。
- `find` / `click` 不能同时给 `--css` 和语义参数（会 `usage_error`）。
- `wait --timeout` 必须放在 `xhr` 之前；`wait xhr ... --timeout` 会报 `unknown option`。
- `wait xhr` **只等待未来发生的匹配**：先点击再 wait 会 `xhr_not_seen`。要么先起 wait（另开终端 / 后台），要么直接看 `network`。
- 其他可用操作：`fill` / `type` / `select` / `check` / `upload` / `scroll` / `keys` / `dialog` / `screenshot` / `extract`。
- **只读原则**：不要点「发微博 / 转发 / 评论 / 关注 / 删除」等写操作。

---

## 7. 从抓包到 fixture（标准闭环）

```bash
# 1) 取完整 body（envelope -> data.body）
opencli browser network --detail "GET weibo.com/ajax/profile/getImageWall" --session wb \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(JSON.stringify(JSON.parse(s).data.body)))" \
  > /tmp/raw.json

# 2) 脱敏
node scripts/sanitize-raw.mjs /tmp/raw.json tests/fixtures/raw/<name>.json

# 3) 在 tests/fixtures/raw/INDEX.md 登记端点与分页语义
# 4) 在 scripts/validate-fixtures.ts 的 FIXTURE_RULES 登记（mapped / unmodeled）
# 5) 校验
pnpm run validate:fixtures

# 6) 按 endpoint-authoring.md 写 schema / service / CLI / 测试
```

> 至少抓两种变体：正常页 + 空页/越界页。分页游标保留真实值，其余按 INDEX 规则脱敏。

---

## 8. 安全与边界

1. **只读**：只做导航、读取、点击只读控件；不触发发帖/点赞/转发/评论/关注。
2. **不导出 Cookie**：整个流程复用浏览器登录态，不需要也不应该把 Cookie 写进命令或文件。
3. **不入库原始数据**：抓到的响应含真实 uid / 昵称 / 正文，必须先跑 `sanitize-raw.mjs`。
4. **尊重限流**：不要循环轰炸同一端点；出现 403/432 时停手。
5. **避免噪音端点**：`/ajax/log/*`、`reportTipsAd`、`rm.api.weibo.com` 的 403 属正常，不要当业务失败。

---

## 9. 排障

| 症状 | 处理 |
|---|---|
| `Page commands require --session <name>` | 所有页面命令都加 `--session` |
| `extensionConnected: false` | `opencli daemon restart`；确认扩展启用 |
| `semantic_not_found` | 改用 `state` 的数字引用或 `eval` 点击 |
| `xhr_not_seen` | wait 只能等未来的 XHR；改用 `network --since` |
| `network` 为空 | 页面没发请求 / session 绑错 host / 缓冲区已过期 |
| 直接打开 `/ajax/...` 返回 Forbidden | 必须页面内 `fetch` |
| 跨 host `Failed to fetch` | 在目标 host 的 session 里执行 |
| `--filter` 命中 0 | 只用顶层 key；嵌套字段先看 `shape` |
| 输出被截断 | 不要用 `--raw`；用 `--detail` + 字段投影 |
| `extensionOutdated: true` / issues 提示升级扩展 | 兼容范围 `>=1.7.0` 时可继续用；要消除提示按 GitHub releases 升级（本机 2026-12-27 已是 1.0.29） |
| `agent-browser --auto-connect` / `connect` 连不上 | 本机 Chrome 没开调试端口（见 §10.4）；改用 OpenCLI，或重启 Chrome 带 `--remote-debugging-port` |
| `agent-browser --profile` 启动冲突 | 该 profile 正被日常 Chrome 占用；换独立 profile 或先关闭对应窗口 |

---

## 10. 本机浏览器调试选型（2026-12-27 调研）

### 10.1 结论

| 需求 | 首选 | 备选 |
|---|---|---|
| 在已登录微博的 Chrome 里看页面、点控件、复放 / 发现接口 | **OpenCLI browser bridge**（零配置、当前已接入） | — |
| 读取某次页面请求的响应体 / shape | `opencli browser network` + `--detail` | `agent-browser network requests` / HAR |
| **改写 / 阻断 / mock 请求或响应** | `agent-browser network route`（需 CDP） | 原生 CDP `Fetch` 域脚本 |
| 无人值守 / 批处理 / 回归 | `capture/` + `pnpm capture` | 原生 CDP |
| 一条命令拿现成数据（热搜 / 时间线 / 搜索等） | `opencli weibo <cmd>`（内置 adapter） | SDK / CLI |

### 10.2 本机实测状态

| 项 | 实测（2026-12-27） |
|---|---|
| OpenCLI | 2.2.0（`~/.bun/bin/opencli`） |
| daemon / 扩展 | daemonRunning=true、daemonFlaky=false；extensionConnected=true（v1.0.29，兼容范围 `>=1.7.0`，`extensionOutdated=false`） |
| 连通性 / profile | `opencli doctor` connectivity.ok=true（约 50ms 级）；profile connected=true |
| 微博登录态 | `opencli weibo whoami --window background` → `logged_in: true`、`user_id: 7679065628`、`screen_name: Chilfish_`、`profile_url: /u/7679065628` |
| Chrome profiles | `Default`（Chilfish）/ `Profile 1`（Anon）/ `Profile 2`（test）；搜 `Network/Cookies` 的 host_key：`.weibo.com` / `.weibo.cn` 在 **Profile 1** |
| agent-browser | 0.37.1（`~/.bun/bin/agent-browser`）；session info active=true、browserLaunched=false、pageCount=0 |
| CDP 端口 | 当前无监听（127.0.0.1 9222/9223/9229/9333/9515/4444 均空），无 `DevToolsActivePort` 文件 |
| agent-browser 自动接入 | `agent-browser --auto-connect snapshot` 30s 超时失败 |

### 10.3 opencli browser 能力速查（2.2.0）

- **会话 / 标签**：`open <url> [--fresh]`、`bind [--page <targetId>|--tab-id <id>|--url <url>]`（接管现有 tab，不抢焦点）、`tab list|new|select|close`、`--tab <targetId>` 指定标签、`finish --handoff`（把准备好的页面交还用户）、`close` / `unbind`。
- **观测**：`snapshot` / `state`（DOM / AX 带 `eN` 引用，`-i` 只交互元素、`--max-chars` 限长）、`extract`（Markdown 分块）、`screenshot [--full-page|--annotate]`、`console [--level error --since 30s]`、`wait selector|text|url|xhr|download|time`。
- **操控**：`click/dblclick/hover/focus/fill/clear/type/press/select/check/uncheck/upload/paste/drag/scroll-to`（原子动作，返回 `changes`）；多步流程用 `run-code`（Playwright 片段，`page.getByRole(...)` 等自动等待、可信输入）；`eval` 只留作只读 JS 检查。
- **网络**：`network [--since 30s|2m] [--filter a,b] [--detail <key>] [--follow] [--failed] [--static] [--all] [--raw]`；`--detail` 返回解析后的 `body` 对象；`--raw` 会很长，慎用。**只捕获，不支持改写 / 阻断**。
- **原生 Chrome**：`browser chrome describe` / `browser chrome call tabs.query ...`（不挂 debugger 的 tabs / groups 管理）。
- 页面命令必带 `--session <name>`；`--window background|foreground` 控制是否抢焦点；`--profile <name>` 选择 Chrome profile。
- `opencli weibo` adapter 有 13 个命令：`whoami` / `me` / `feed` / `search` / `post` / `user` / `user-posts` / `comments` / `favorites` / `hot` / `login` / `publish` / `delete`；调试未知端点仍用 `opencli browser` 更灵活。

### 10.4 为什么 agent-browser / CDP 现在连不上，以及怎么启用

本机 Chrome 以日常方式运行，没有 `--remote-debugging-port`，也没有 `DevToolsActivePort`，所以 `agent-browser`（以及 Puppeteer / Playwright 直连）拿不到 CDP 端点，`--auto-connect` 会超时。

需要 CDP（拦截 / 改写请求）时，按推荐度：

1. **只要捕获 / 看响应 → 继续用 OpenCLI**，无需任何重开。
2. **`agent-browser --profile "Profile 1" open https://weibo.com`**：复用 Chrome profile（weibo cookie 在 Profile 1）。注意该 profile 若正被日常 Chrome 占用，可能启动冲突或被拒（`agent-browser profiles` 可列出）；本路径未实测。
3. **重启 Chrome 带调试端口**：`chrome --remote-debugging-port=9222`（或把 Profile 1 复制到独立 `--user-data-dir` 再带参数启动），然后 `agent-browser connect 9222` 或单条命令 `agent-browser --cdp 9222 ...`。重启日常 Chrome 会打断当前会话，慎用。
4. **独立 profile + `.env` cookie** 的通道是 `capture/`（见 [browser-capture.md](./browser-capture.md)），适合批处理而非交互式改写。

启用 CDP 后，`agent-browser` 的请求拦截 / 改写用法（来自 `agent-browser --help`）：

```bash
agent-browser connect 9222
agent-browser network requests                                          # 已记录请求
agent-browser network route "**/ajax/feed/friendstimeline*" --body '{"ok":0,"statuses":[]}'   # mock 响应
agent-browser network route "**/ajax/log/*" --abort                     # 阻断
agent-browser network har start && ... && agent-browser network har stop ./weibo.har
agent-browser unroute <url>
```

### 10.5 选型边界

- 登录态复用：OpenCLI（现成，扩展桥接）> `agent-browser --profile` > CDP 重启 Chrome > `capture/` `.env` cookie。
- 请求改写：只有 `agent-browser network route` / 原生 CDP 能做；OpenCLI 仅捕获。
- 工具再方便也守 §8 边界：只读，不对微博做发帖 / 转发 / 评论 / 点赞 / 关注 / 删除等写操作。

---

## 11. 参考

- OpenCLI Browser Bridge 文档：<https://opencli.info/docs/guide/browser-bridge.html>
- OpenCLI 仓库 agent skill：<https://github.com/jackwener/OpenCLI/blob/main/skills/opencli-browser/SKILL.md>
- 本仓库既有实践：[development-log/2026-10-20.md](../development-log/2026-10-20.md) · [development-log/2026-12-27.md](../development-log/2026-12-27.md)
