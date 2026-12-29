# AGENTS.md (Repo-wide)

本文件的约束适用于整个仓库下所有目录与文件，除非子目录存在更具体的 `AGENTS.md` / `CLAUDE.md` 覆盖。

## 项目目的 (Mission)

实现一个**可维护、易于理解、开发者体验优秀**的微博 API 逆向开源项目（SDK 形态），支持在不稳定的上游字段/API 变更下，依然能以**契约稳定**的方式向下游提供能力。

目标优先级：

1. **可维护性/可读性**：模块边界清晰、职责单一、命名一致、文档即事实。
2. **可测试性**：默认测试必须**离线可跑**（不依赖真实微博网络 IO），每个功能必须有对应测试用例。
3. **开发者体验**：类型完整、导出稳定、错误可诊断、用法清晰。
4. **可观测性**：遵循 Wide Events 思想，关键路径必须可追踪、可定位问题。

## 开发纪律（强制）

1. **文档先行（只限三类）**：只有「公开契约变化 / 新增或修改 endpoint / 事故与可靠性修复」必须先写文档（契约与端点说明、postmortem、方案），再写代码。其余改动（内部重构、测试、常规 bugfix）不要求先写文档，当天在 `docs/development-log/` 补一条即可。完成阶段的规划文档移入 `docs/archive/`（历史记录，不主动读取）。
2. **先写 commit message 再写代码**：动工前用 Conventional Commit 格式确定提交信息，围绕该 message 的范围编码；diff >10 文件或 >200 行时必须拆分。模块创建、功能实现、配置修改、文档更新分开 commit。
3. **开写前先读 postmortem 高频雷区**（`docs/postmortem/README.md`）：对照「高频雷区」自查，避免重复踩坑。写码期间同步跑本地质量门禁（typecheck/lint），不要等 CI 才发现。

## 文档索引

文档中央索引见 `docs/README.md`。核心文档（本文件仅收录全局硬约束，详细说明见对应文档）：

| 文档 | 内容 |
|------|------|
| `docs/README.md` | 文档中央索引（按分类导航 + 约定） |
| `docs/requirements/requirements-spec.md` | 需求规格（产品愿景 = 个人数据归档） |
| `docs/engineering/technical-spec.md` | 分层架构与契约定义（与实现对齐） |
| `docs/engineering/api-stability.md` | 公开 API 稳定性政策（Stable / Evolving / Experimental / Internal） |
| `docs/requirements/glossary.md` | 意见性术语表（领域/协议/架构/可观测性） |
| `docs/planning/architecture.md` | 架构决策记录（ADR） |
| `docs/planning/roadmap.md` | 开发路线图、测试策略、fixture 清单、真实数据获取操作手册 |
| `docs/archive/todo-contract-freeze.md` | 上一阶段行动计划（契约冻结 + 归档硬化，已完成并归档；历史记录） |
| `docs/archive/todo-post-0.1.0.md` | 上一阶段行动计划（0.1.0 发布收口 + 0.2.0 数据丰富度 / 可靠性 / DX）——已完成并归档，历史记录 |
| `docs/planning/backlog.md` | 跨阶段候选任务清单 |
| `docs/reviews/review-apple-design-2026-08-09.md` | Apple 视角设计审查（问题清单 + 行动依据） |
| `docs/reviews/review-apple-design-2026-08-10.md` | 第二轮 Apple 视角审查（下游契约 K / 归档硬化 R，npm 发布背景） |
| `docs/reviews/review-2026-10-23-maintainability.md` | 可维护性审查（归档上帝对象 / Stable 承诺 / 门禁盲区，含处理结论） |
| `docs/engineering/git-workflow.md` | Git 流程（分支/commit/门禁/发布） |
| `docs/engineering/code-style.md` | 代码规范（命名/分层/测试） |
| `docs/engineering/cli-architecture.md` | CLI 内部架构（命令树 / bin 入口 / 新增子命令） |
| `website/` | **公开文档站**（VitePress）：指南 / API 参考 / CLI / 契约与格式；`pnpm docs:build` 同时产出 `/llms.txt`、`/llms-full.txt` 与每页 `.md`；`docs/` 只留内部文档 |
| `playground/README.md` | 场景化可运行示例（SDK / CLI，`pnpm play`） |
| `docs/engineering/endpoint-authoring.md` | 端点开发指南（新增/修改 endpoint 的标准流程、分页约定、高频雷区） |
| [website/reference/troubleshooting.md](website/reference/troubleshooting.md) | 错误排障手册（结构化错误码表、排查流程；公开站点） |
| `docs/engineering/skill.md` | SDD（规格驱动开发）、Wide Events、Structured Error 等工程规范 |
| `docs/postmortem/README.md` | 尸检报告索引 + 高频雷区自查清单（写码前必读） |
| `docs/development-log/` | 按天开发日志 |
| `docs/archive/` | 已完成阶段归档（历史记录，不主动读取） |

## 架构约定

### 分层

```
WeiboSDK（门面）
  └─ UserService / TweetService / SearchService（领域服务）
       └─ FetcherService（HTTP 核心，所有 Service 继承它）
            ├─ AuthService（Cookie / XSRF）
            ├─ RateLimitService（令牌桶）
            └─ EndpointSpec + Zod（协议校验）
```

### Endpoint 定义规范（defineEndpoint）

新增微博 API endpoint 必须遵循以下步骤：

1. 在 `src/services/endpoints/<domain>.ts` 中定义 `argsSchema`、`responseSchema`、`buildResource`、`okPolicy`。
2. 使用 `defineEndpoint(spec)` 包装以获取完整类型推导。
3. 在 Service 中通过 `this.request(spec, args)` 调用。

**反模式**：禁止在 Service 文件中内联 Zod schema 和 EndpointSpec 定义。

### 领域模型归一化

- Raw 响应 → Domain Model 的转换逻辑放在 `src/models/data/<Model>.ts` 中，必须是纯函数。
- 提供默认值、fallback 链、开放端点保留未知字段处理。

## 代码风格

- TypeScript `strict` 模式；尽量避免 `any`（无法避免时在边界层集中，并加测试保护）。
- 公共 API：先写类型/接口契约（Contract First），再实现。
- 核心逻辑尽量纯函数；IO 通过依赖注入或可替换适配器隔离。
- 禁止在库入口产生副作用（例如 `console.log`）；日志/调试必须走 Wide Events 通道。需要分级 / 格式化 / 落盘时，通过显式的 `config.logger`（默认关闭）消费同一批事件，不在核心新增文本日志。

## 测试策略

- **每个功能都必须有对应测试用例**。
- 默认 `pnpm test` 必须离线稳定：unit（纯函数/0 IO）、component（mock HTTP/clock/sleep）、E2E（`WEIBO_E2E=1` 显式开启）。
- **E2E 门控**：`tests/e2e/**` 用例仅在 `WEIBO_E2E === '1'` **且** `.env` 中存在 `WEIBO_COOKIE` 时运行（`describe.skip` 默认跳过）；`WEIBO_E2E` 由 `vitest.e2e.config.ts` 显式设置，**不放入 `.env`**（避免默认 `pnpm test` 误跑）。真实 Cookie 仅存于 `.env`（`tests/e2e/setup-env.ts` 只读取该文件，不继承环境变量）。
- **访客 E2E**：`tests/e2e/guest.e2e.test.ts` 不需要 Cookie，由 `WEIBO_GUEST_E2E=1` 单独开启（从 shell 读取，不写入 `.env`）；命中 432 / 429 时记 skip，不当作失败。
- 新增测试前先写失败用例（Red → Green → Refactor）。
- 详见 `docs/渐进式开发计划.md` 测试策略章节。

## 错误与诊断

- 禁止直接 `throw new Error('...')`；必须使用结构化错误（继承 `WeiboSDKError`），携带 `code/level/retryable/context`。
- 所有错误路径必须有测试覆盖。
- 错误映射链：axios error → TransportError；ok !== 1 → BusinessError；Zod fail → ProtocolError。
- 详见 [故障排查](website/reference/troubleshooting.md)（公开站点）。

## 可观测性 (Wide Events)

- 关键路径必须发出"宽事件"（扁平键值对，包含 `event_name/timestamp/trace_id`）。
- Happy Path 与 Error Path 都需要事件覆盖，测试中可断言事件序列与字段完整性。
- 使用 `TelemetryCollector` 模式（测试中 `events: TelemetryEvent[]` 收集并断言）。
- Telemetry 的 emit 失败绝不能影响 SDK 正常功能（`telemetry?.emit()` 调用外包裹 try/catch）。
- 详见 `docs/engineering/skill.md`。

## Git / 变更管理

- 每次变更需能通过 `git diff` 清晰审阅；不做无关重构；优先小步快跑。
- **先写 commit message 再写代码**，diff >10 文件或 >200 行时主动拆分（见「开发纪律」）。

## 分支 / PR / 合并

- **分支生命周期**：单个功能分支只承载一个清晰主题，尽快合并回 `main`。
- **PR 粒度**：优先拆成多个 PR，每个 PR 可独立 review / 可独立回滚 / 不依赖未合并分支。
- **PR 正文格式**：禁止在命令行里用字面量 `\n` 拼 body。优先使用 `gh pr create/edit --body-file <file>`。
- **提交规范**：建议 Conventional Commits（`feat:`, `fix:`, `docs:`, `test:`, `refactor:`）。
- **关联 issue**：修复类 commit 在 footer 写 `Closes #<n>`，仅引用时写 `Refs #<n>`；PR 正文用 `Closes #<n>`；GitHub Release 正文首段引用对应 issue。issue / commit / PR / release 要能双向追溯。
- **先定提交意图**：开始编码前先写清楚 PR 主题与提交信息。范围变化时先更新提交计划再继续。
- **合并门禁**（必须全部满足）：
  - [ ] `pnpm test` 通过（默认离线）
  - [ ] `pnpm run typecheck` 通过
  - [ ] 文档与代码一致
  - [ ] 新增功能有对应测试
- **E2E 策略**：需要真实 Cookie/外网的用例必须默认跳过，仅在 PR/发布前由维护者显式开启。
- **合并策略**：优先 Squash merge；合并后及时删除分支。

## 数据驱动开发

**核心原则：所有代码的正确性必须以真实微博 API 返回数据为准。**

这是逆向工程 SDK，微博上游 API 没有文档、没有版本承诺。手写的 TypeScript 接口和 Zod schema 只是"猜"，只有真实 API 响应能证明正确性。

### 约束

1. **新增/修改任何 Zod schema 前**，必须先获取对应的真实 API 响应并存为 fixture（`tests/fixtures/raw/`）。
2. **新增/修改任何 Model 归一化逻辑前**，必须用至少 2 种不同变种的真实 fixture 验证。
3. **字段类型声明**必须以真实 API 返回的实际类型为准，而非直觉（例如 `since_id` 可能是 `number`，也可能是带后缀的 `string`；`total` 可能是 `-1`，也可能是真实总数）。
4. **不得仅凭手写的 Raw 接口来推导 Schema**——应先看真实数据再写 Schema。

获取真实数据的操作手册见 `docs/渐进式开发计划.md`。

## CLI Interface Mandate

每个 SDK 功能必须通过 CLI 暴露，确保可观测性和可测试性。

### 约束

1. 新增公开 Service 方法时，必须在 CLI 中添加对应子命令。
2. Cookie 只从 `.env` 文件读取（默认 `<pwd>/.env`，可用 `--env-file` 指定）；**不读取环境变量**（可能早已过期）；`--cookie`/`-c` 为显式覆盖。取值可以是 Cookie header 串，也可以是 Cookie 文件路径（Netscape / header 串内容），统一由 `src/utils/cookieInput.ts` 解析。没有 Cookie 时默认使用访客身份；`--guest` 显式指定访客且不读 `.env`。
3. 查询命令默认输出 JSON 格式（`JSON.stringify(data, null, 2)`），确保下游可管道处理；`--format markdown` 是可选的阅读视图，机器可读的默认值不能变。流式命令仍是 NDJSON。
4. 错误必须输出到 stderr 并以非零退出码退出。

基于 [citty](https://github.com/unjs/citty)。命令参考见 [公开 CLI 文档](website/cli/index.md)，内部架构见 `docs/engineering/cli-architecture.md`。

## Agent 使用速查（SDK / CLI）

这一节面向调用方和 Agent，只说明怎么用。仓库级开发约束仍以本文件其他章节为准，完整的技能说明见 [`.agents/skills/weibo-sdk/SKILL.md`](.agents/skills/weibo-sdk/SKILL.md)；浏览器里调 weibo.com（已登录 Chrome 抓包 / 操控 / 拦截改写）见 [`.agents/skills/weibo-browser-debug/SKILL.md`](.agents/skills/weibo-browser-debug/SKILL.md)。

### 安装

```bash
pnpm add @chilfish/weibo-sdk      # 或 npm install / bun add
```

Node 20.16+ 环境使用 `import { WeiboSDK } from '@chilfish/weibo-sdk'`（ESM-only；CJS 用动态 `import()`）。浏览器或用户脚本使用 `@chilfish/weibo-sdk/browser`。

CLI 的包名与 bin 名不同。跨包调用写 `npx -p @chilfish/weibo-sdk weibo-cli` 或 `bunx -p @chilfish/weibo-sdk weibo-cli`。Termux / proot 下 bun 会写出 `.l2s.*` 坏缓存。先运行 `rm -rf ~/.bun/install/cache`，再执行 `bun add -g --backend=copyfile`。安装步骤见 [安装与环境](website/guide/installation.md)。

### 登录

```bash
weibo-cli whoami          # 校验 Cookie
weibo-cli whoami --guest  # 访客身份：只看 token 元信息，无需 Cookie
weibo-cli capabilities    # 查看能力、登录要求（auth）、分页类型和状态
```

Cookie 只从 `.env` 读取，不读 shell 环境变量。Node 侧也接受 Netscape `cookies.txt` 路径或包含 header 的文本文件。失效时重新从已登录的浏览器导出。

没有 Cookie 时 SDK 会自动使用访客身份（`auth: 'auto'`），`--guest` 可以显式指定且完全不读 `.env`。访客 token 由 SDK 自动发放和缓存，不用手工处理。

### 鉴权模式（`IWeiboConfig.auth`）

| 配置 | 结果 |
|---|---|
| `cookie` + `auth` 缺省或 `auto` | Cookie |
| 无 `cookie` + `auth` 缺省或 `auto` | 访客 |
| 无 `cookie` + `auth: 'guest'` | 访客 |
| 有 `cookie` + `auth: 'guest'` | 访客（Cookie 被忽略） |
| 无 `cookie` + `auth: 'cookie'` | 构造时抛 `CONFIG_INVALID` |

`auto` 不会在 Cookie 过期后降级成访客：数据范围不同，静默降级会让调用方拿到不完整的结果。需要访客就显式传 `auth: 'guest'` 或 `--guest`。

### SDK

```ts
const sdk = new WeiboSDK({ cookie })
const guest = new WeiboSDK({ auth: 'guest' })   // 或直接 new WeiboSDK({})：没有 Cookie 就是访客

const page = await sdk.tweets.listByUserId(uid)
const home = await sdk.tweets.listFriendTimeline() // 翻旧页用 home.maxId
for await (const tweet of sdk.tweets.streamFriendTimeline({ maxPages: 3 })) { /* ... */ }
for await (const comment of sdk.tweets.streamComments(mblogId, { maxPages: 3 })) { /* ... */ }

// Agent 视角：谁说的 / 时间 / 正文 / 媒体归属 / 转发关系 / 未知项
const context = await sdk.tweets.context(mblogId, { comments: 5 })
context.post.text            // 只含当前作者本人发言，转发不会拍平 //@ 链
context.media                // 有序媒体 + owner / 临时 URL / hints
context.quoted?.media        // 转发的原微博媒体（归属为 quoted）
context.unknowns             // 图片未描述、视频未转写、评论为抽样等

const session = await sdk.getSession()
session.authMode                                 // 'cookie' | 'guest'
await sdk.getGuestTokenStatus()                  // { issuedAt, scope, source }，不含 token 明文

// 范围归档：指定时间段 + 详情/评论/楼中楼/转发补全，输出单个 ArchiveFile
const archived = await sdk.userArchive.run(uid, {
  since: '2026-01-01',
  until: '2026-03-31',
  includeComments: true,
  includeReplies: true,
})
archived.file.complete
// 或流式消费：meta / slice-start / record / issue / slice-done / done
for await (const event of sdk.userArchive.stream(uid, { store })) { /* ... */ }

// 合并同一账号的多份归档：mblogId 去重，评论 / 楼中楼 / 转发取并集
const merged = mergeArchiveFiles([olderArchive, nextArchive]).file

for await (const item of sdk.archive.streamArchive(uid, {
  includeLikes: true,
  includeCommentHistory: true,
  includeImages: true,
  includeVideos: true,
  incremental: { since: '2026-01-01', stopAtMblogId: lastSeenId },
})) {
  await persist(item)
  await saveCheckpoint(item.checkpoint)
}
```

`ArchiveItem.source` 可能是 `timeline`、`repost`、`favorite`、`like`、`comment`、`image` 或 `video`。媒体资产在 `item.asset`，图片项可能没有 `item.tweet` 或 `item.mblogId`。

### 扩展（transport / plugins）

```ts
import { WeiboSDK, fetchTransport } from '@chilfish/weibo-sdk'

// 换传输：Worker / Edge / 测试替身
const sdk = new WeiboSDK({ transport: fetchTransport({ fetch: myFetch }) })

// 插件：构造期组装，pre → normal → post；同名 / apiVersion 不兼容直接 CONFIG_INVALID
const sdk2 = new WeiboSDK({
  plugins: [
    { name: 'metrics', apiVersion: 1, enforce: 'post', observe: event => metrics.push(event) },
    { name: 'headers', apiVersion: 1, hooks: { beforeRequest: ctx => { ctx.headers['x-client'] = 'app' } } },
  ],
})
```

`observe` 是只读观察者（不 await、吞异常）；transport 中间件可短路 / 缓存。默认仍是 `axiosTransport`，零配置行为不变。完整契约见 [公开插件文档](website/reference/plugins.md)。

### CLI

```bash
weibo-cli user timeline <uid>
weibo-cli tweet detail <mblogId>
weibo-cli tweet context <mblogId>                 # Markdown 上下文卡片（Agent 理解用）
weibo-cli tweet context <mblogId> -f json --comments 5
weibo-cli tweet context <mblogId> --download-media ./weibo-media  # 回填本地图片路径
weibo-cli tweet comments-stream <mblogId> --max-pages 3
weibo-cli tweet home                          # 首页第一页
weibo-cli tweet home --max-id <上一页 maxId>   # 往旧翻
weibo-cli tweet home --since-id <微博数字 id>  # 只看更新，单页
weibo-cli tweet home-stream --max-pages 3     # NDJSON
weibo-cli follow stream <uid> --max-pages 2
weibo-cli media images|videos|albums <uid>
weibo-cli topic cates|stream
weibo-cli notification comments-stream|likes-stream
weibo-cli archive <uid> --likes --comment-history --images --videos
weibo-cli archive --uid-file uids.txt --state .weibo-archive-state.json
weibo-cli archive user <uid> --since 2026-01-01 --until 2026-03-31 -o ./weibo-archive.json
weibo-cli archive user <uid> --since 2026-04-01 --until 2026-06-30 -o ./weibo-archive.json --merge
weibo-cli archive merge a.json b.json -o ./merged.json
weibo-cli schema diff before.json after.json

# 访客身份：任何命令都可以加 --guest，不读 .env
weibo-cli whoami --guest
weibo-cli tweet detail <mblogId> --guest
weibo-cli tweet comments <mblogId> --guest
weibo-cli trends --guest
weibo-cli user timeline <uid> --guest          # 只有第一页
```

流式命令输出 NDJSON，每行是一个 `progress`、`item` 或 `done` 事件，可以直接接 `jq`。

访客范围：用户资料、单条微博、长文、评论、转发、点赞者、图片墙 / 视频 / 相册、超话、热搜可用；用户时间线、点赞、关注、粉丝只有第一页（`partial: true`，关注 / 粉丝 `next_cursor: 0`，`--page 2` 报 `CONFIG_INVALID`）；首页关注时间线、日期搜索、收藏、通知、@ 我、历史评论、微博分组、归档只接受 Cookie，guest 下报 `AUTH_SESSION_EXPIRED`（`context.requiredAuth = 'cookie'`）——归档则是 `CONFIG_INVALID`。

`archive` 续跑是 at-least-once：重复边界 1 条，图片墙 / 视频瀑布会重放整页，消费端按 `mblogId` / `asset.id` 去重。`--favorites` / `--comment-history` 只对登录账号有效，归档他人会报 `CONFIG_INVALID`；批量模式默认不含收藏。

`tweet` 和 `media download` 的 id 参数接受 mblogId、数字 mid 或微博状态 URL，例如 `https://m.weibo.cn/status/5356120103455672`。SDK 和 CLI 会自动归一化。

### 分页

| 游标 | 端点 |
|---|---|
| `page` | mymblog、likes、favorites、followings/fans、reposts、likers |
| `max_id` | comments、comment history、mentions、notifications、首页 Feed（`maxId`） |
| `since_id` | 图片墙 / 相册；首页 Feed 仅做增量过滤，不是翻页游标 |
| `cursor` | 视频瀑布 |

流式方法在空页、整页重复、游标不前进、达到 `total` 或 `maxPages` 时停止。首页 Feed 的 `total_number` 固定为 2000 左右的上限值，不代表剩余条数。

所有 `stream*` 都支持 `maxItems`，按跨页去重后的产出计数，达到上限后不再请求下一页。时间倒序的流（用户时间线、首页 Feed、转发、@ 我、历史评论、评论和点赞通知）还支持 `since` / `until` 日期边界，可以传 `YYYY-MM-DD` 或 unix 秒。CLI 对应 `--max-items` / `--since` / `--until`；`--since-id` 仍然是 id 或媒体游标，不是日期。

### 错误码

优先判断 `code`，不要匹配错误文案。

- `AUTH_SESSION_EXPIRED`：Cookie 缺失或过期（含重定向到登录域、HTML 登录页、`retcode=6102`），重新登录并导出。访客模式下如果 `context.requiredAuth === 'cookie'`，说明这个能力只能读登录账号，换 Cookie 而不是重试。
- `RATE_LIMITED`：HTTP 432 / 429，让 SDK 退避，不要绕过。
- `NET_TIMEOUT` / `NET_REQUEST_FAILED`：传输失败，可以重试。
- `API_NOT_OK`：微博接口返回业务失败。
- `API_BAD_RESPONSE`：返回非登录的 HTML / 风控页、非登录重定向，或 schema 不匹配。
- `CONFIG_INVALID`：Cookie、代理或参数不合法。
- `MEDIA_DOWNLOAD_FAILED` / `MEDIA_BAD_RESPONSE` / `MEDIA_STORAGE_FAILED`：媒体下载失败。

### 能力状态

- Stable：users、timeline、首页 Feed、tweet detail、comments、reposts、followings、fans、favorites、likes、comment history、images、videos、notifications、trends、archive。
- Degraded：tweet likers。网页端的 `likeShow` 返回空数组，SDK 改用 `m.weibo.cn/api/attitudes/show`，入参必须是数字 mid。
- Unavailable：公开关键词搜索（`searchUsers` / `searchTweets`），访客搜索同样暂缓。
- 每条能力带 `auth`（`cookie` / `guest` / `none`）、`guestPagination`（`none` / `first_page` / `full`）与 `guestNote`，是判断访客可用性的第一手依据。

### 范围与安全

- 只读，不提供发帖、点赞、转发、评论、关注等写操作。
- 私信、仅粉丝可见和付费内容不在范围内。
- 尊重微博条款、限流和隐私，只使用自己的账号 Cookie。
- 媒体 URL 是短期签名地址，归档时需要及时下载。
- 禁止提交真实 Cookie 或未脱敏的个人数据。

## 自动化执行边界

- 满足合并门禁的前提下，可自行创建 PR、更新 PR 文案、rebase、squash merge、删除分支。
- 若 PR 涉及较大重构、可能引入 breaking change、或需要真实外网验证（E2E），必须先在 PR 中明确风险点并等待确认后再合并。

## Postmortem 约定

- Postmortem 放在 `docs/postmortem/` 目录下，命名格式 `NNN-short-slug.md`，按 `docs/postmortem/TEMPLATE.md` 模板撰写。
- 每次重要迭代/事故修复/关键特性发布后新增一条（不要覆盖旧记录），并在 `docs/postmortem/README.md` 索引表登记。
- 目标：根因分析（blameless）、知识固化、防止同类问题复发；**写码前先读「高频雷区」自查**。
- 流程级根因同步更新本文件强制规范或相关工程文档。
