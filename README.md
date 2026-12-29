# Weibo SDK

用 TypeScript 读取微博公开数据的 SDK，附带命令行工具 `weibo-cli`。它把微博接口返回的原始 JSON 转成稳定的数据模型，支持时间线、微博、评论、转发、点赞、收藏、媒体和通知，也能把一个账号归档到本地。

[![TypeScript](https://img.shields.io/badge/TypeScript-5.0+-blue.svg)](https://www.typescriptlang.org/)
[![pnpm](https://img.shields.io/badge/pnpm-10.0+-orange.svg)](https://pnpm.io/)
[![npm](https://img.shields.io/npm/v/@chilfish/weibo-sdk.svg)](https://www.npmjs.com/package/@chilfish/weibo-sdk)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

## 功能

- 读取用户资料、时间线、微博详情、评论（含楼中楼和图片评论）、转发、@ 提及和通知
- 读取关注与粉丝、收藏、点赞、历史评论、图片墙、相册、视频瀑布、超话和热搜
- 流式分页，支持 `maxPages`、`maxItems`；时间倒序的接口还支持 `since` / `until` 日期边界
- 归档流带 checkpoint，可以在中断后继续；支持增量、多账号、仅原创和媒体
- SDK 与 CLI 共用同一套能力；CLI 默认输出 JSON 或 NDJSON，方便 `jq` 和脚本消费，查询命令还可以用 `--format markdown` 换成可读视图
- 结构化错误、令牌桶限流和自动重试；默认测试全程离线

## 安装

```bash
pnpm add @chilfish/weibo-sdk
# 或
npm install @chilfish/weibo-sdk
# 或
bun add @chilfish/weibo-sdk
```

需要 Node.js 20.16+。包是 ESM-only；CommonJS 调用方请使用 `await import('@chilfish/weibo-sdk')`。

CLI 跟包一起安装。包名是 `@chilfish/weibo-sdk`，可执行文件名是 `weibo-cli`。

```bash
npx -p @chilfish/weibo-sdk weibo-cli --version
bunx -p @chilfish/weibo-sdk weibo-cli --version
npm i -g @chilfish/weibo-sdk && weibo-cli --version
bun add -g @chilfish/weibo-sdk && weibo-cli --version
```

`bunx weibo-cli` 从当前项目的 `node_modules/.bin` 查找可执行文件。该写法要求项目已安装本包。npm 上的 `weibo-cli` 是另一个第三方包。跨包调用时用 `-p` 指向本包。

Termux / proot 使用 `link2symlink`。bun 1.4 在该环境把安装缓存写成 `.l2s.*` 备份文件。安装退出码是 0。加载包时报 `ENOENT` 或 `ERR_UNKNOWN_FILE_EXTENSION`。修复步骤：

```bash
rm -rf ~/.bun/install/cache
bun add -g --backend=copyfile @chilfish/weibo-sdk
```

缓存已污染时，`--backend=copyfile` 会原样复制缓存里的软链。先清缓存，再安装。

浏览器和用户脚本可以使用 `@chilfish/weibo-sdk/browser`。这个入口自带 axios 与 zod，可以直接 import。

## 登录 Cookie（可选）

要读自己的关注时间线、收藏、通知，或者归档整个账号，需要一份已登录微博的 Cookie。可以直接传字符串，也可以传文件路径：

```ts
import { WeiboSDK } from '@chilfish/weibo-sdk'

const sdk = new WeiboSDK({
  cookie: 'SUB=...; SUBP=...; XSRF-TOKEN=...',
})

new WeiboSDK({ cookie: './cookies.txt' })        // Netscape cookies.txt
new WeiboSDK({ cookie: './cookies.header.txt' }) // 文件内容是 Cookie header
```

读取文件时保留 `weibo.com`、`weibo.cn`、`sina.com.cn` 的 Cookie，过期条目跳过。路径不存在或文件里没有可用 Cookie 时抛出 `InvalidConfigError`。

CLI 只从 `.env` 文件读取 Cookie。默认读取当前目录的 `.env`，也可以用 `--env-file` 指定：

```env
WEIBO_COOKIE="SUB=...; SUBP=...; XSRF-TOKEN=..."
```

`--cookie` / `-c` 可以临时覆盖。开始之前建议先运行 `weibo-cli whoami` 确认登录状态。

## 访客模式

不传 Cookie 时，SDK 自动使用访客身份读取公开数据：

```ts
import { WeiboSDK } from '@chilfish/weibo-sdk'

const sdk = new WeiboSDK({})                 // 等价于 auth: 'auto'，没有 Cookie 就走访客
const tweet = await sdk.tweets.getByMblogId('QqsYymYOS')
const comments = await sdk.tweets.comments('QqsYymYOS')

// 也可以显式指定
new WeiboSDK({ auth: 'guest' })
new WeiboSDK({ auth: 'guest', guest: { issuer: 'mobile', autoRefresh: true } })
```

CLI 的每个命令都支持 `--guest`，使用访客身份并忽略 `.env`：

```bash
weibo-cli whoami --guest
weibo-cli tweet detail QqsYymYOS --guest
weibo-cli tweet comments QqsYymYOS --guest
weibo-cli trends --guest
weibo-cli user timeline 1111681197 --guest   # 只有第一页，结果带 partial: true
```

访客能读用户资料、单条微博、长文、评论、转发、点赞者、图片墙、视频、相册、超话和热搜。用户时间线、点赞、关注和粉丝只能拿到第一页；收藏、通知、@ 我、历史评论、首页关注时间线、日期搜索和归档仍然需要 Cookie，访客模式调用它们会返回 `AUTH_SESSION_EXPIRED`（`context.requiredAuth = 'cookie'`）或 `CONFIG_INVALID`。

`auth: 'auto'` 在构造时确定身份：没有 Cookie 就用访客。Cookie 过期后请求返回 `AUTH_SESSION_EXPIRED`，需要访客身份时显式传 `auth: 'guest'`。访客 token 会自动刷新一次，遇到限流（432 / 429）按退避重试。

## 快速开始

### 用户和微博

```ts
import { WeiboSDK } from '@chilfish/weibo-sdk'

const sdk = new WeiboSDK({ cookie })

const user = await sdk.users.getById('1111681197')
console.log(user.name, user.stats.followers)

const page = await sdk.tweets.listByUserId('1111681197')
for (const tweet of page.tweets)
  console.log(tweet.mblogId, tweet.text)

const tweet = await sdk.tweets.getByMblogId('QqsYymYOS')
console.log(tweet.media)

// Agent 视角：谁说的 / 时间 / 正文 / 媒体归属 / 转发关系 / 未知项
const context = await sdk.tweets.context('QqsYymYOS', { comments: 5 })
console.log(context.post.text, context.unknowns)
```

### 流式读取

```ts
for await (const tweet of sdk.tweets.streamByUserId('1111681197', {
  maxItems: 100,
  maxPages: 5,
})) {
  console.log(tweet.mblogId)
}

for await (const comment of sdk.tweets.streamComments('QqsYymYOS', {
  maxPages: 3,
})) {
  console.log(comment.text)
}
```

所有 `stream*` 方法都支持 `maxItems` 和 `maxPages`。用户时间线、首页、转发、@ 我、历史评论和通知这些时间倒序的流还支持 `since` / `until`，可以传 `YYYY-MM-DD` 或 unix 秒。评论热度序、点赞和收藏的条目顺序与操作时间不一致，因此没有日期边界。

### 当前会话

```ts
const session = await sdk.getSession()
session.authMode   // 'cookie' 或 'guest'
session.uid        // 登录账号 uid（从 profile/detail 的 verified_url 解析；访客为 undefined）
session.profile    // ajax/profile/detail 归一化后的资料；访客为 undefined
session.checkedAt  // 本次解析时间（unix 毫秒）
```

`getSession()` 复用启动自检的请求，按实例缓存；需要重新确认登录态时传 `{ refresh: true }`。访客模式下它返回访客 token 的 `guestTokenIssuedAt`。

### 归档账号

先选管线，两条不能混用：

| 你的目标 | 用哪条 | 产物与续跑单位 |
|---|---|---|
| 把账号的全部内容（时间线 / 转发 / 点赞 / 收藏 / 评论 / 媒体）镜像到本地，可长期增量 | `sdk.archive.streamArchive` | `ArchiveItem` 流；checkpoint 是游标（at-least-once） |
| 只要某段时间的微博，并补全详情、长文、评论、楼中楼、转发 | `sdk.userArchive.run` | 单个 `ArchiveFile`（`weibo-user-archive/v3`）；journal 按日期切片续跑 |

两条管线的 checkpoint 语义、媒体处理与输出格式都不同：把 `archive` 的 checkpoint 传给 `userArchive`（或反过来）没有意义。下面的例子是第一条。

```ts
for await (const item of sdk.archive.streamArchive('1111681197', {
  includeReposts: true,
  includeFavorites: true,
  includeLikes: true,
  includeCommentHistory: true,
  includeImages: true,
  includeVideos: true,
})) {
  if (item.tweet)
    await saveTweet(item.tweet)
  if (item.asset)
    await saveMedia(item.asset)
  await saveCheckpoint(item.checkpoint)
}
```

`ArchiveItem.source` 可能是 `timeline`、`repost`、`favorite`、`like`、`comment`、`image` 或 `video`。图片项可能没有 `tweet`，只有 `asset`。

归档需要登录 Cookie。访客调用 `streamArchive` 会抛 `CONFIG_INVALID`：匿名列表只有第一页。

续跑是 **at-least-once**：`checkpoint` 记录最后一条已完整处理的项，中断后重跑可能重复边界 1 条；图片墙和视频瀑布的游标按整页写回，续跑会重放整页。请按 `mblogId`（媒体按 `asset.id`）幂等去重。

页内请求默认并发预取（评论链 / 转发首页，`concurrency: 3`，范围 1–8）；分页与产出顺序仍严格串行，`concurrency: 1` 回到完全串行。

`includeFavorites` 和 `includeCommentHistory` 是**账号级**数据，只能读取 Cookie 对应的登录账号；归档其他 uid 时会抛 `CONFIG_INVALID`。`includeLikes` 按目标 uid 读取。

归档也支持增量、多账号和状态文件：

```ts
for await (const { uid, item } of sdk.archive.streamUsersArchive(['111', '222'], {
  includeLikes: true,
  getIncremental: uid => ({
    stopAtMblogId: lastSeen[uid],
    skipPinned: true,
  }),
})) {
  await persist(uid, item)
}
```

CLI 会把 checkpoint 和增量状态写到本地：

```bash
weibo-cli archive <uid> --state .weibo-archive-state.json
weibo-cli archive --uid-file uids.txt --state .weibo-archive-state.json
```

需要「指定时间段 + 深度补全」时用 `sdk.userArchive`；它按日期切片枚举，逐条重新拉取详情和长文，默认补一级评论和楼中楼（各最多 2 页，`--all-comments` / `--all-replies` 可拉完）：

```ts
const result = await sdk.userArchive.run('1111681197', {
  since: '2025-01-01',
  until: '2025-12-31',
  includeComments: true,
  includeReplies: true,
})

await writeFile('weibo-archive.json', JSON.stringify(result.file, null, 2))
```

续跑状态通过 `UserArchiveStore` 传递；CLI 用文件实现，重跑同一命令即可接着跑：

```bash
weibo-cli archive user 1111681197 --since 2025-01-01 --until 2025-12-31 -o ./weibo-archive.json
```

后续只抓新增的时间段时，用 `--merge` 把结果合并进同一份文件；也可以单独合并已有的归档：

```ts
import { mergeArchiveFiles } from '@chilfish/weibo-sdk'

const { file } = mergeArchiveFiles([older, newer])
```

```bash
weibo-cli archive merge older.json newer.json -o ./weibo-archive.json
weibo-cli archive user 1111681197 --since 2026-01-01 --until 2026-03-31 -o ./weibo-archive.json --merge
```

`weibo-cli archive user` 产出 `weibo-user-archive/v3` 格式，`$schema` 指向 <https://weibo-sdk.chilfish.top/schemas/weibo-user-archive/v3.json>；JSON Schema 也随包发布，可离线校验：`@chilfish/weibo-sdk/schemas/weibo-user-archive/v3.json`。

### 下载媒体

```ts
const result = await sdk.media.downloadByMblogId('QqsYymYOS', {
  dir: './media',
})

console.log(result.totals)
```

```bash
weibo-cli media download QqsYymYOS --out ./media
weibo-cli media download QqsYymYOS --out ./media --dry-run
weibo-cli media download QqsYymYOS --out ./media --include pic,video
```

下载器使用独立的 CDN 客户端，请求只带微博 Referer。支持重试、URL 过期刷新、临时文件原子落盘和失败清单。

### 命令行

```bash
weibo-cli whoami
weibo-cli user info <uid> --format markdown     # 用户资料卡片（默认 JSON）
weibo-cli user timeline <uid> --format markdown # 时间线列表
weibo-cli tweet detail <mblogId> --format markdown
weibo-cli tweet comments <mblogId> --format markdown
weibo-cli follow fans <uid> --format markdown
weibo-cli tweet comments-stream <mblogId> --max-pages 3
weibo-cli tweet home --max-id <上一页 maxId>
weibo-cli tweet home --since-id <微博数字 id>
weibo-cli follow stream <uid> --max-pages 2
weibo-cli media images <uid> --max-pages 1
weibo-cli notification comments-stream --max-pages 1
```

查询命令默认输出 JSON，需要直接阅读时加 `--format markdown`（用户、微博、评论、关注、点赞、收藏、通知、超话、热搜等）；`*-stream`、`archive` 和 `media download` 输出 NDJSON，每行一个事件：

```json
{"event":"progress","page":1,"processed":25}
{"event":"item","count":1,"tweet":{...}}
{"event":"done","count":25}
```

可以直接接 `jq`：

```bash
weibo-cli tweet home-stream --max-pages 2 \
  | jq -c 'select(.event=="item") | .tweet.mblogId'
```

## 微博 id

接受 `mblogId` 的方法也接受数字 mid 和微博状态 URL：

```ts
await sdk.tweets.getByMblogId('QqsYymYOS')
await sdk.tweets.getByMblogId('5356120103455672')
await sdk.tweets.getByMblogId('https://m.weibo.cn/status/5356120103455672')
```

点赞者接口只接受数字 mid。传 mblogId 或 URL 时，SDK 会先用 `statuses/show` 解析。

## 能力概览

| 领域 | SDK | CLI |
|---|---|---|
| 用户与关系 | `sdk.users` | `weibo-cli user` |
| 微博、评论、转发 | `sdk.tweets` | `weibo-cli tweet` |
| Agent 视角上下文 | `sdk.tweets.context` | `weibo-cli tweet context` |
| 关注与粉丝 | `sdk.followings` | `weibo-cli follow` |
| 收藏与点赞 | `sdk.favorites` / `sdk.likes` | `weibo-cli favorite` / `like` |
| 历史评论 | `sdk.commentHistory` | `weibo-cli comment` |
| 媒体集合与下载 | `sdk.media` | `weibo-cli media` |
| 通知 | `sdk.notifications` | `weibo-cli notification` |
| 超话与热搜 | `sdk.topics` / `sdk.trends` | `weibo-cli topic` / `trends` |
| 账号归档 | `sdk.archive` | `weibo-cli archive` |
| 范围归档（指定时间段 + 深度补全） | `sdk.userArchive` | `weibo-cli archive user` |
| 公开关键词搜索（当前不可用） | `sdk.search` | `weibo-cli search` |

完整命令和参数见 [CLI 参考](https://weibo-sdk.chilfish.top/cli/)。SDK 的方法签名、参数、返回类型、错误与访客限制见 [API 参考](https://weibo-sdk.chilfish.top/api/)；全部根导出见 [导出索引](https://weibo-sdk.chilfish.top/api/types/)。

## 诊断

`capabilities()` 列出当前支持的能力、登录要求和分页方式。每条记录带 `auth`（`cookie` / `guest` / `none`）、`guestPagination` 和 `guestNote`，可以直接看出访客身份下的可用性与翻页范围：

```ts
const caps = sdk.capabilities({ service: 'tweets' })
```

```bash
weibo-cli capabilities --status degraded
weibo-cli schema diff before-digest.json after-digest.json
```

错误对象带有 `code`、`level`、`retryable`、`context`，部分错误还有 `hint` 和 `next`。先判断 `code`；`message` 会随上游文案变化：

- `AUTH_SESSION_EXPIRED`：Cookie 无效或过期（含重定向到登录域、HTML 登录页、`retcode=6102`）；访客模式下表示该能力需要登录（`context.requiredAuth === 'cookie'`）
- `RATE_LIMITED`：HTTP 432 / 429，SDK 会自动退避
- `UPSTREAM_REJECTED`：上游 4xx 拒绝，按 `context.status` 排查参数、登录态或 id
- `NET_TIMEOUT` / `NET_REQUEST_FAILED`：网络问题，可重试
- `API_NOT_OK`：微博接口返回 `ok !== 1`
- `API_BAD_RESPONSE`：返回非登录的 HTML / 风控页、非登录重定向，或字段结构与预期不符
- `CONFIG_INVALID`：Cookie、代理或参数配置有误（例如 `auth: 'cookie'` 却没有 Cookie、访客请求第 2 页、访客调用归档）

完整的错误码和处理方式见 [错误排障手册](https://weibo-sdk.chilfish.top/reference/troubleshooting)。

## 原始响应与遥测

`ArchiveItem` 只包含归一化后的数据。需要原始 JSON 时，可以通过 hook 或 `enrich` 单独获取：

```ts
const sdk = new WeiboSDK({
  cookie,
  hooks: {
    onRaw: async (raw, meta) => {
      await saveRaw(meta.endpoint, meta.args, raw)
    },
  },
})

const { tweet, raw, longText } = await sdk.tweets.enrich('QqsYymYOS', {
  includeLongText: true,
})
```

请求、限流、重试和归一化过程会产生结构化遥测事件。可以接入自己的 `telemetry.emit()`，也可以使用 `createJsonlTelemetry()` 直接写到 JSONL 文件。

需要分级、格式化或落盘时，显式接入 logger（默认关闭）：

```ts
import { appendFileSync } from 'node:fs'
import { createConsoleLogger, createJsonlLogger, createMultiLogger, WeiboSDK } from '@chilfish/weibo-sdk'

const sdk = new WeiboSDK({
  cookie,
  logger: createMultiLogger([
    createConsoleLogger({ level: 'warn' }), // 默认 stderr + 单行 JSON
    createJsonlLogger({ level: 'debug', write: line => appendFileSync('weibo.log', line) }),
  ]),
})
```

日志来自已有的 Wide Events 与 `sdk_init` / `self_check_*`，没有额外埋点；内置 sink 默认替换 Cookie / token 等敏感字段。详见 [日志](https://weibo-sdk.chilfish.top/reference/logging)。

## 扩展：自定义传输与插件

默认使用 axios。Worker / Edge / Deno / Bun / 测试替身可以换成原生 fetch，`config.fetch` 也会复用于访客 token 发放：

```ts
import { WeiboSDK, fetchTransport } from '@chilfish/weibo-sdk'

const sdk = new WeiboSDK({ transport: fetchTransport() })
const sdkWithCustomFetch = new WeiboSDK({
  fetch: myFetch,
  transport: fetchTransport({ fetch: myFetch }),
})
```

插件在 `new WeiboSDK()` 时组装，按 `pre → normal → post` 排序；`observe` 是只读观察者，抛错会被吞掉：

```ts
const sdk = new WeiboSDK({
  plugins: [
    { name: 'metrics', apiVersion: 1, enforce: 'post', observe: event => metrics.push(event) },
    {
      name: 'headers',
      apiVersion: 1,
      hooks: { beforeRequest: ctx => { ctx.headers['x-client'] = 'my-app' } },
    },
  ],
})
```

transport 中间件可以短路、缓存或 mock；生命周期钩子可改请求 / 重试延迟 / 终态错误。完整契约见 [插件与传输适配](https://weibo-sdk.chilfish.top/reference/plugins)。

## 开发

```bash
pnpm install
pnpm run build
pnpm run typecheck
pnpm run lint
pnpm test
```

真实网络测试在项目根目录 `.env` 里配置 `WEIBO_COOKIE` 后运行：

```bash
pnpm test:e2e
```

访客链路的冒烟用例用独立开关开启：

```bash
WEIBO_GUEST_E2E=1 pnpm test:e2e
```

`playground/` 里有可直接运行的 SDK 和 CLI 示例：

```bash
pnpm play
pnpm play whoami
pnpm play cli:home
```

更多开发约定见 [AGENTS.md](./AGENTS.md)，端点开发流程见 [endpoint-authoring.md](https://github.com/Chilfish/weibo-sdk/blob/main/docs/engineering/endpoint-authoring.md)。

## 文档

公开文档站：<https://weibo-sdk.chilfish.top>

- [快速开始](https://weibo-sdk.chilfish.top/guide/quick-start)
- [鉴权与访客模式](https://weibo-sdk.chilfish.top/guide/authentication)
- [API 参考](https://weibo-sdk.chilfish.top/api/)
- [CLI 参考](https://weibo-sdk.chilfish.top/cli/)
- [ITweet 契约](https://weibo-sdk.chilfish.top/reference/tweet-contract)
- [归档格式](https://weibo-sdk.chilfish.top/reference/archive-format)
- [故障排查](https://weibo-sdk.chilfish.top/reference/troubleshooting)

## 边界

项目只读取和归档数据。发帖、点赞、转发、评论、关注等写操作，以及私信、仅粉丝可见和付费内容，都在范围之外。

媒体 URL 是微博的短期签名地址，通常约一小时后失效。归档时需要及时下载，或者只保存 URL 和元数据。

请只使用自己的账号 Cookie（或访客身份读取公开数据），并遵守微博的服务条款、限流规则和隐私政策。

## 许可证

[MIT](./LICENSE.md)
