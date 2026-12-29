# 微博 SDK 技术规格书

**版本**: 2.3.0
**状态**: 与实现对齐（docs-as-truth）
**最后更新**: 2026-12-30
**规范级别**: 类 RFC 2119

> 本文档描述 **当前实现** 的架构与契约（以代码为准）。标注「目标 / 未实现」的条目为演进方向，不代表现状。
> 若发现本文与代码不一致，以代码为准，并请同步修正本文（见 `AGENTS.md`「文档即事实」）。

---

## 文档约定

关键词 "MUST"（必须）、"MUST NOT"（禁止）、"REQUIRED"（要求）、"SHOULD"（建议）、"OPTIONAL"（可选）按照 [RFC 2119](https://tools.ietf.org/html/rfc2119) 解释。

---

## 1. 架构概述

### 1.1 设计目标

`weibo-sdk` 是一个微博 API 逆向 TypeScript SDK，把微博页面/接口返回的"易变 raw JSON"稳定转换为"契约明确的领域模型"。

- **API 演化适应性**：上游字段频繁变动，SDK 通过 `EndpointSpec + Zod` 集中校验、`normalize` 纯函数兜底，最小化对下游消费者的影响。
- **可测试性**：默认 `pnpm test` 离线可跑（unit / component / fixture），E2E 用 `WEIBO_E2E=1` 显式开启。
- **开发者体验**：完整类型推导、结构化错误（`code/level/retryable/context`）、Wide Events 可观测性。
- **数据驱动**：所有 Schema / 归一化逻辑必须以真实微博 API 返回为准（`tests/fixtures/raw/`）。

### 1.2 分层架构

```
客户端层   WeiboSDK（门面） + CLI（citty）
服务层     UserService / TweetService / FollowingsService / FavoriteService / LikeService / CommentHistoryService / MediaService / NotificationService / TopicService / TrendsService / SearchService
基础设施层  FetcherService（HTTP + 错误映射 + 校验） / AuthService / RateLimitService / EndpointSpec + Zod
数据层     services/endpoints/**（Zod schema，z.infer 推导响应类型） + types/domain/**（领域契约）+ models/data/**（归一化）
错误层     models/errors/**（结构化错误）
```

所有 Service 继承 `FetcherService`；`WeiboSDK` 聚合 11 个领域服务 + `ArchiveService`，以
`sdk.users` / `sdk.tweets` / `sdk.followings` / `sdk.favorites` / `sdk.likes` / `sdk.commentHistory` /
`sdk.media` / `sdk.notifications` / `sdk.topics` / `sdk.trends` / `sdk.search` / `sdk.archive` 暴露。

### 1.3 请求生命周期

`Service` 调用统一走 `FetcherService.request(spec, args)`：

```
request(spec, args)
 ├─ resolveProvider(spec.auth ?? 'cookie')  ← guest 模式 + cookie-only 端点=直接 AUTH_SESSION_EXPIRED（不发请求）
 ├─ preflight（除非 skipPreflight）——selfCheck（lazy/eager），同时填充 session 上下文（uid / 详情）
 ├─ emit request_start（telemetry + hooks，带 auth_mode / guest_refresh_count）
 ├─ rateLimitService.acquire()  ← 令牌桶，等待时 emit rate_limit_wait（含 432 后的全局暂停）
 ├─ 注入请求头：referer / host / user-agent / Auth（cookie+xsrf 或 guest token）
 ├─ transport 请求：所有鉴权模式都传 `redirect: 'manual'`，由 SDK 自行检查 3xx Location 与 response.url
 │   ├─ 3xx → 登录域 / 登录路径 / retcode=6102 → AUTH_SESSION_EXPIRED（detectedBy = 'redirect_location'）
 │   ├─ 3xx → 非登录重定向 → API_BAD_RESPONSE（保留 status / location）
 │   ├─ 最终 response.url 落在登录域 → AUTH_SESSION_EXPIRED（detectedBy = 'response_url'）
 │   └─ 失败 → mapError：429/432 → RATE_LIMITED；ECONNABORTED/ETIMEDOUT → NET_TIMEOUT；其余 → NET_REQUEST_FAILED
 ├─ 重试循环（config.retry，默认 2 次）：可重试错误 → 指数退避 + jitter（Retry-After 优先）→ emit request_retry → 重新 acquire
 │   └─ 432/429 命中即 `rateLimitService.pause(delay)`，暂停全局令牌桶
 ├─ guest 静默门控：guest 端点返回 `{}` → AUTH_SESSION_EXPIRED（context.authFailureReason = 'empty_object'）
 ├─ 响应体含 retcode=6102（字符串或对象）→ AUTH_SESSION_EXPIRED（authFailureReason = 'login_retcode'，detectedBy = 'login_retcode'）
 ├─ okPolicy 校验（require_ok_1）（不重试）
 │   └─ ok !== 1 → API_NOT_OK（或 myDetails 的 AUTH_SESSION_EXPIRED）
 ├─ Zod safeParse（不重试）
 │   ├─ HTML 登录页 → AUTH_SESSION_EXPIRED（authFailureReason = 'html'，detectedBy = 'login_html'）
 │   └─ 其他非 JSON / schema 失败 → API_BAD_RESPONSE（context.zodIssues）
 └─ emit request_success（raw 已在 okPolicy / Zod 前通过 hooks.onRaw 交付）
```

`request()` 外面还包了一层 guest 刷新循环：本次逻辑请求已捕获可归因于鉴权的失败（`redirect_to_login` / `visitor_entry` / `ok_minus_100` / `forbidden` / `empty_object` / `html` / `login_retcode`），且 `auth: 'guest'`、端点不是 `auth: 'none'`、`config.guest.autoRefresh !== false` 时，刷新一次访客 token 后重跑整个请求。**每个逻辑请求最多刷新一次**（`guest_refresh_count` 取 0/1），刷新失败保留旧 token 并抛出原始错误；432/429 不参与刷新判定。

> **实施中（2026-10-21）**：图中的 `axios 请求` 改为 `WeiboTransport.send()` 端口（AxiosTransport / FetchTransport / 自定义）；HTTP 状态语义（432 / 429 / 403 / 3xx / 登录页）仍留在 `FetcherService`，transport 只抛网络 / 超时错误。`AuthProvider` 提升为 `CredentialResolver`，默认单凭证，不做 token 池。插件管线只在构造期组装，retry / rate-limit / auth-refresh 顺序不插件化。详见 [todo-plugin-architecture.md](../planning/todo-plugin-architecture.md)。

### 1.1 扩展端口（2026-10-21）

| 端口 | 默认实现 | 契约 |
|---|---|---|
| `WeiboTransport` | `axiosTransport()` | 所有 HTTP 状态码正常返回；仅网络 / 超时抛 `TransportFailure`；`redirect: 'manual'` 原样返回 3xx |
| `FetchTransport` | `fetchTransport({ fetch? })` | 与 axios 语义一致；`config.fetch` 同时供 `GuestTokenService` 使用 |
| `CredentialResolver` | `SingleCredentialResolver` | `Credential.id` 为 Cookie 指纹 / `guest-primary` / `none`，不含明文；不做池化 |
| `PluginPipeline` | identity（无插件） | 构造期按 `pre → normal → post` 编译；生命周期钩子串行、抛错 fatal；`observe` 只读、吞异常 |

请求链路新增两步：`beforeRequest`（鉴权头注入后）与 `afterResponse`（收到响应、okPolicy 前）。`beforeRetry` 可改延迟 / 阻止重试；`onError` 可替换终态错误。无插件时走共享 identity 管线，不构造插件上下文。

---

## 2. Entity Contracts

### 2.1 领域实体: IUser

`IUser` 是 SDK 向消费者暴露的用户领域实体（`models/data/User.ts` 归一化，`types/domain/IUser.ts` 契约）。

| 字段 | 类型 | 必需 | 说明 |
|------|------|------|------|
| `id` | `string` | REQUIRED | 用户唯一标识（数字字符串） |
| `name` | `string` | REQUIRED | 昵称 |
| `avatar` | `string` | REQUIRED | 头像 URL（`avatar_hd`/`avatar_large`） |
| `cover` | `string` | OPTIONAL | 封面 URL |
| `url` | `string` | REQUIRED | 个人主页 URL |
| `description` | `string` | OPTIONAL | 个人简介 |
| `birthday` / `realName` | `string` | OPTIONAL | 生日 / 真实姓名（归一化时去除「生日：」「姓名：」前缀） |
| `location` | `string` | OPTIONAL | 所在地（归一化时去除「IP属地：」前缀） |
| `gender` | `Gender` | REQUIRED | `'m' \| 'f' \| 'n'` |
| `createdAt` | `string` | OPTIONAL | 注册时间 |
| `verification` | `IUserVerification` | REQUIRED | `{ isVerified, type, reason? }` |
| `stats` | `{ followers, friends, statuses }` | REQUIRED | 粉丝/关注/微博数 |
| `company` / `school` / `creditLevel` / `externalLinks` | 各类型 | OPTIONAL | 详情扩展字段 |
| `svip` / `mbrank` | `number` | OPTIONAL | 微博会员等级（`svip` / `mbrank`） |
| `hometown` | `string` | OPTIONAL | 家乡（详情页 `hometown`） |
| `labelDesc` | `IUserLabel[]` | OPTIONAL | 用户标签（详情页 `label_desc[]`，含深浅色配色） |

**不变性**：
- `id` 非空；`stats.*` ≥ 0；`name` 非空。

### 2.2 领域实体: ITweet

`ITweet`（`models/data/Tweet.ts` 归一化，`types/domain/ITweet.ts` 契约）。`Tweet` 类是 `normalizeTweet(raw)` 的薄包装。

| 字段 | 类型 | 必需 | 说明 |
|------|------|------|------|
| `id` | `string` | REQUIRED | 微博 ID |
| `mblogId` | `string` | REQUIRED | 字母形式 ID（如 `QqsYymYOS`） |
| `createdAt` | `string` | REQUIRED | 发布时间 |
| `text` | `string` | REQUIRED | 纯文本正文；`statuses/show` 默认已含长微博全文 |
| `regionName` | `string` | OPTIONAL | 属地 |
| `source` | `string` | REQUIRED | 发布来源 |
| `user` | `TweetUser` | REQUIRED | 发布者简版信息 |
| `stats` | `{ likes, comments, reposts, favorites?, reads?, plays?, edits? }` | REQUIRED | 互动计数快照；`reads` / `plays` / `edits` / `favorites` 由上游决定是否下发 |
| `visible` | `TweetVisible` | REQUIRED | 可见性（0-4） |
| `flags` | `TweetFlags` | OPTIONAL | 布尔标记位（`original` / `pinned` / `ad` / `paid` / `edited` / `editable`）；未下发即缺省，不伪造 `false` |
| `retweetedStatus` | `ITweet` | OPTIONAL | 被转发原微博（递归） |
| `repostChain` | `TweetRepostEntry[]` | OPTIONAL | 转发链分层（`text` 的 `//@` 由近到远；`index` 0 = 当前微博），每层聚合该层 reppic 配图 |
| `pageInfo` | `TweetPageCard` | OPTIONAL | 链接/视频卡片（含封面、副标题、对象 id） |
| `media` | `TweetMedia[]` | REQUIRED | 媒体列表（图片/视频/LivePhoto/GIF） |
| `geo` | `TweetGeo` | OPTIONAL | 发博定位 |
| `topics` | `string[]` | OPTIONAL | 话题（`topic_struct[].topic_title`，去重保序） |
| `linkCards` | `TweetLinkCard[]` | OPTIONAL | 链接 / 超话卡片（`url_struct[]`） |
| `title` | `string` | OPTIONAL | 顶栏标题（`title.text`，如「公开」「仅自己可见」） |
| `permanentVideoUrl` | `string` | OPTIONAL | 视频永久播放页（`media_info.h5_url`） |
| `sourceUrl` | `string` | OPTIONAL | 网页永久链接（`https://weibo.com/<uid>/<mblogid>`） |
| `atUsers` | `TweetAtUser[]` | OPTIONAL | @ 用户（从 `text` HTML 锚点解析，`/n/` 或 `/u/`） |
| `audio` | `TweetAudio[]` | OPTIONAL | 音频 / 播客（`page_info` / `mix_media_info`） |
| `editedAt` | `string` | OPTIONAL | 最后编辑时间（`edit_at` 原样字符串） |
| `tags` | `TweetTag[]` | OPTIONAL | 标签（`tag_struct[]`：`name` / `type?` / `oid?` / `url?` / `iconUrl?` / `hidden`） |
| `superTopic` | `TweetSuperTopic` | OPTIONAL | 来源超话（`title_source`：`name` / `url?` / `imageUrl?`） |
| `contentNotices` | `string[]` | OPTIONAL | 内容声明（`ai_tag_info[].text`，如「该内容使用AI技术辅助创作」） |
| `comments` | `ITweetComment[]` | OPTIONAL | 评论（P1-6）；普通 `normalizeTweet` 不填充，仅 `streamArchive({ includeComments: true })` / `userArchive` 挂载 |
| `attachments` | `TweetAttachment[]` | OPTIONAL | 头条文章 / 投票 / 直播回放 / 抽奖链接；判别字段 `kind`，投影到 `ITweetContext.post.attachments` |

**不变性**：`id`/`mblogId` 非空；`media` 为数组（可为空）；`stats.*` ≥ 0。

> 当前契约版本为 v3（`TWEET_CONTRACT_VERSION = 3`）。v3 把计数收敛进 `stats`（`reads` / `plays` / `edits`）、标记位收敛进 `flags`（`pinned` / `original`），并新增 `flags` / `editedAt` / `tags` / `superTopic` / `contentNotices` / `stats.favorites`、媒体 `focusPoint`、页面卡片 `summary`；v1 落盘记录用 `migrateTweetV1toV2` 迁移，v2 落盘记录用 `migrateTweetV2toV3` 迁移。完整规则见 [ITweet 契约 v3](../../website/reference/tweet-contract.md)。

**媒体**（`TweetMedia`）：`id` / `type`（`pic|video|livephoto|gif|unknown`）/ `imageUrl` / `videoUrl?` / `duration?` / `width` / `height` / `focusPoint?`（`{ left, top, width, height }`，上游裁剪焦点归一化到 0..1）。视频 URL 带签名与过期时间，一次性有效。`page_info.media_info` 形态的视频（视频瀑布 / 部分详情页）也会归一化进 `media`。

**链接卡片**（`TweetLinkCard`）：`title` / `url` / `shortUrl?` / `pageId?` / `objectType?` / `typePic?` / `longUrl?` / `oriUrl?` / `urlType?`。`url` 是点击目标（`h5_target_url → long_url → ori_url`），`longUrl` 是规范网页地址，`oriUrl` 可能是 `sinaweibo://` scheme。

**页面卡片**（`TweetPageCard`）：`pageId` / `pageTitle` / `pageUrl` / `pagePic` / `type` / `objectType` / `objectId?` / `subtitle?` / `summary?`。`pagePic` 的 `http://` 会统一升级为 `https://`；`subtitle` 对应上游 `content2`（如播放/点赞/弹幕统计），`summary` 对应上游 `content1 → page_desc`（与标题重复或为空时缺省）。

**@ 用户**（`TweetAtUser`）：`name` / `username?` / `url?`。

**音频**（`TweetAudio`）：`id` / `title` / `url` / `duration?` / `pageUrl?` / `authorName?` / `authorId?`。

### 2.3 领域实体: IUserMediaAsset（D4 / D5）

图片墙与视频瀑布共用的媒体资产模型（`models/data/Media.ts` 归一化，`types/domain/IUserMediaAsset.ts` 契约）。这是独立于 `ITweet` 的新模型。

| 字段 | 类型 | 必需 | 说明 |
|------|------|------|------|
| `id` | `string` | REQUIRED | 图片为 `pid`；视频优先 `mblogid`（脱敏后 `media_id`/`page_id` 会退化为占位符） |
| `type` | `MediaType` | REQUIRED | `pic` / `video` / `livephoto` / `gif` / `unknown` |
| `url` | `string` | REQUIRED | 主资源地址：图片由 `pid` 构造 CDN URL；视频为最优直链 |
| `coverUrl` | `string` | OPTIONAL | 视频封面 / 图片静态图 |
| `videoUrl` | `string` | OPTIONAL | LivePhoto 的 `.mov` / 视频直链 |
| `duration` / `width` / `height` | `number` | OPTIONAL | 视频时长与封面尺寸（上游未下发时缺省） |
| `createdAt` | `string` | OPTIONAL | 图片墙为 `YYYY-MM`（`timeline_year/month`）；视频为微博 `created_at` |
| `sourceTweetId` | `string` | OPTIONAL | 图片墙 `mid` / 视频微博 `idstr` |
| `sourceMblogId` | `string` | OPTIONAL | 视频微博的 `mblogid` |
| `permanentPageUrl` | `string` | OPTIONAL | 视频永久播放页（`media_info.h5_url`） |
| `objectId` | `string` | OPTIONAL | 图片墙 `object_id` |

**不变性**：`id` 非空（图片墙缺 `pid` 的破损条目会被服务层过滤）；`url` 可能为空串（上游未下发可用地址时）。媒体 URL 与 `TweetMedia` 一样是临时签名 URL。

---

## 3. Interface Definitions

### 3.1 主入口: WeiboSDK

```typescript
class WeiboSDK {
  public readonly users: UserService
  public readonly tweets: TweetService
  public readonly followings: FollowingsService
  public readonly favorites: FavoriteService
  public readonly likes: LikeService
  public readonly commentHistory: CommentHistoryService
  public readonly media: MediaService
  public readonly notifications: NotificationService
  public readonly topics: TopicService
  public readonly trends: TrendsService
  public readonly search: SearchService
  public readonly archive: ArchiveService

  constructor(config: IWeiboConfig)          // auth: 'cookie' 且无 Cookie 时抛 InvalidConfigError
  get authMode(): 'cookie' | 'guest'         // 构造时确定，不随 Cookie 失效改变
  async selfCheck(): Promise<void>           // 配置 + 会话自检
  async getSession(options?: { refresh?: boolean }): Promise<WeiboSessionContext>
  async getGuestTokenStatus(): Promise<GuestTokenStatus | undefined>
  async checkSession(options?: { refresh?: boolean }): Promise<boolean>
}
```

`getGuestTokenStatus()` 返回 `{ issuedAt, scope, source }`，**不含 token 明文**；guest 模式下若尚未发放会触发一次发放（single-flight）。

会话上下文（`getSession`）：

- `authMode` 为 `'cookie'` / `'guest'`，由构造时的模式决定；
- Cookie 模式：与 lazy / eager 自检**共享同一次** `ajax/profile/detail`，不会为取 uid 额外请求；`details` 为该响应；
- Guest 模式：不请求 `profile/detail`，只确保访客 token 可用，`uid` / `details` 缺省，`guestTokenIssuedAt` 为 token 发放时间（unix 毫秒）；
- 实例级 single-flight 缓存，并发调用共享 Promise；失败不缓存；
- `uid` 从 `data.verified_url` 的 `uid=` 解析（仅 Cookie 模式），缺失时为 `undefined`；
- `selfCheck: { mode: 'none' }` 时仍可用（首次调用主动探测一次）；
- `refresh: true` 才会重新探测。CLI 每个进程只会产生至多一次自检；长时间运行的消费方复用一个 SDK 实例即可，不要在高频循环里刷新。
- **自检失败缓存有边界**：只有确定性失败（`retryable: false`，如 `AUTH_SESSION_EXPIRED` / `CONFIG_INVALID` / `API_BAD_RESPONSE`）会被缓存并重抛；`NET_TIMEOUT` / `NET_REQUEST_FAILED` / `RATE_LIMITED` 等可重试失败会清空自检缓存，下次请求重新探测，避免一次网络抖动永久毒化长驻实例。

`capabilities()` 的条目带 `accountScoped` 标记：收藏、历史评论、通知、@我、我的关注等只能读取登录账号自身；归档的 `includeFavorites` / `includeCommentHistory` 也按此规则守卫。每条还带 `auth`（`cookie` / `guest` / `none`）、`guestPagination`（`none` / `first_page` / `full`）与 `guestNote`，是判断访客身份可用范围的第一手依据。

### 3.2 配置: IWeiboConfig

```typescript
interface IWeiboConfig {
  cookie?: string                             // 可选：header 串或 Cookie 文件路径（仅 Node）；auth: 'cookie' 时必填
  auth?: 'auto' | 'cookie' | 'guest'          // 默认 'auto'
  guest?: {                                   // 访客身份配置，guest 模式 / 无 Cookie 时生效
    token?: string                            // 预置访客 Cookie（需含 SUB=）；提供后不触发放接口
    issuer?: 'mobile' | 'desktop' | 'auto'    // 默认 'mobile'
    autoRefresh?: boolean                     // 默认 true；每个请求最多刷新一次
  }
  xsrfToken?: string                          // 可选，X-XSRF-TOKEN
  proxy?: string | false | { getProxy: (ctx) => string | null | undefined | false | Promise<string | null | undefined | false> }  // 静态 URL / 动态 Provider / false 直连；媒体下载同样生效
  timeout?: number                            // 默认 30000ms
  burst?: number                              // 默认 3（令牌桶容量）
  delay?: number                              // 默认 1000ms
  retry?: {                                   // 请求级重试（P1 可靠性），全部可选
    retries?: number                          // 默认 2（不含首次请求；0 = 不重试；硬上限 10）
    baseDelayMs?: number                      // 默认 500（指数退避起点）
    maxDelayMs?: number                       // 默认 8000（单次延迟上限，也截断 Retry-After）
    retryOn?: ('rate_limit' | 'server_error' | 'timeout' | 'network_error')[]  // 默认全部
  }
  hooks?: WeiboSDKHooks                       // onLifecycle / onRaw / onError
  telemetry?: WeiboSDKTelemetry               // Wide Events（扁平 KV）
  logger?: WeiboLogger                        // 结构化日志出口；默认关闭
  transport?: WeiboTransport                  // 默认 axiosTransport()
  fetch?: FetchLike                           // 访客 token 发放使用的 fetch
  plugins?: WeiboPlugin[]                     // 构造期组装；apiVersion: 1
  selfCheck?: { mode?: 'none' | 'lazy' | 'eager' }    // 默认 lazy
}
```

> **重试语义**（`src/services/internal/RetryPolicy.ts`）：只对可重试的结构化错误生效——`RATE_LIMITED`（432/429）、`NET_REQUEST_FAILED`（仅 5xx 或无 `status` 的连接类失败）、`NET_TIMEOUT`。其余 4xx、`API_NOT_OK`、`API_BAD_RESPONSE`、`CONFIG_INVALID`、`AUTH_SESSION_EXPIRED` 一律不重试。延迟 = `min(maxDelayMs, baseDelayMs * 2^(n-1))` × jitter(0.5~1.0)；上游 `Retry-After`（秒或 HTTP date）优先，且同样受 `maxDelayMs` 截断。每次退避发 `request_retry` 事件，终态失败才发 `request_error` 与 hooks `onError`。

> **Cookie 输入解析**（`src/utils/cookieInput.ts`）：`cookie` 支持 Cookie header 串、Netscape Cookie 文件路径（7 列 TSV，支持 `#HttpOnly_`，仅保留 `weibo.com` / `weibo.cn` / `sina.com.cn` 域名并跳过过期条目）、内容为 header 串的文本文件路径（可带 `Cookie:` 前缀、可多行）。`WeiboSDK` 构造时解析一次，`AuthService` 兜底；浏览器环境无 `node:fs`，路径退化为普通字符串。路径不存在 / 读取失败 / 文件内无可用 Cookie 时抛 `InvalidConfigError`（`CONFIG_INVALID`）。

#### 3.2.1 鉴权模式（`auth`）

鉴权模式在构造时解析一次（`src/services/internal/CredentialResolver.ts` 的 `resolveAuthMode`），之后不再变化：

| 配置 | 有效模式 | 说明 |
|---|---|---|
| `cookie` + `auth` 缺省 / `'auto'` | `cookie` | 有 Cookie 就用 Cookie |
| 无 `cookie` + `auth` 缺省 / `'auto'` | `guest` | 自动使用访客身份 |
| 无 `cookie` + `auth: 'guest'` | `guest` | 同上 |
| `cookie` + `auth: 'guest'` | `guest` | 显式访客身份，Cookie 被忽略 |
| 无 `cookie` + `auth: 'cookie'` | — | 构造时抛 `CONFIG_INVALID`（`context.field = 'cookie'`） |

- `auth: 'auto'` **不会在 Cookie 失效后降级到 guest**。访客能读到的数据范围比登录态小，静默降级会让调用方在不知情的情况下拿到不完整的数据；Cookie 失效照常抛 `AUTH_SESSION_EXPIRED`，由调用方决定是否改用 guest。
- guest 模式要求运行环境有全局 `fetch`（Node 20.16+ 自带；更旧环境或非 Node 运行时通过 `config.fetch` 注入），没有时抛 `AUTH_SESSION_EXPIRED`（`context.reason = 'fetch_unavailable'`）。

#### 3.2.2 访客 token 生命周期（`GuestTokenService`）

- 来源：移动端 `visitor.passport.weibo.cn` 的 `genvisitor` → `visitor?a=incarnate` 拿到 `SUB` / `SUBP`，再拼成 `Cookie` 头（附 `WEIBOCN_FROM=1110003030`）。`issuer: 'desktop'` 改走 `passport.weibo.com/visitor/genvisitor2`（scope 仅 `pc`），`issuer: 'auto'` 先移动端后桌面端。
- 解析：响应体是 JSONP（`window.cb && cb({...})`），优先从 `Set-Cookie` 读 `SUB` / `SUBP`，缺失时退回 JSONP 的 `data.sub` / `data.subp`；两者都没有则抛 `AUTH_SESSION_EXPIRED`（`context.reason = 'guest_token_issue'`，带 `step`）。
- 缓存：token 按 SDK 实例缓存，并发请求共享同一次发放（single-flight）；刷新同样共享同一个 Promise。
- 刷新：**每个逻辑请求最多刷新一次**。可归因于鉴权的失败（302 到登录页 / visitor 入口、`ok: -100`、403 登录文案、guest 端点的静默 `{}`、HTML 登录页、响应体 `retcode=6102`）触发刷新后重试一次；432/429 属于限流，直接抛 `RATE_LIMITED`，不刷新。刷新失败保留旧 token 并抛出原始错误。
- 配置：`guest.token` 预置时完全不触发放接口（但必须含 `SUB=`，否则 `CONFIG_INVALID`）；`guest.autoRefresh: false` 关闭自动刷新。
- 不写磁盘，也不进日志：telemetry 只记录 `source` / `scope` / `issuedAt` / `duration_ms` 等元信息，**永远不记录 token 明文**。

### 3.3 服务接口

> **公开方法签名、参数、返回与错误以文档站为单一事实源**：<https://weibo-sdk.chilfish.top/api/>。本节只保留内部实现要点与跨服务约束；新增/修改方法时先改 `website/api/**`，再改代码。

> **raw 数据源（2026-10-23）**：公开读取方法统一返回归一化 camelCase 模型。需要原始响应时用 `tweets.enrich`、`hooks.onRaw` 或显式的 `fetchRaw*` 方法；上游响应类型不从包根导出。`fetchRaw*` 的方法层级为 Evolving。

**UserService**（`sdk.users`）

| 方法 | 签名 | 说明 |
|---|---|---|
| `fetchRawInfo` | `(id: string) => Promise<UserInfoResponse>` | 用户信息（低层 raw 数据源；公开使用请走 `getById`） |
| `fetchRawDetails` | `(id: string) => Promise<UserDetailsResponse>` | 用户详情（低层 raw 数据源；公开使用请走 `getById`） |
| `fetchRawMyDetails` | `() => Promise<UserDetailsResponse>` | 当前登录用户详情 raw（无 uid，`skipPreflight`） |
| `myDetails` | `() => Promise<ISelfProfile>` | 当前登录用户归一化资料（会话自检原语；uid 从 `verified_url` 解析） |
| `getById` | `(id: string) => Promise<User>` | info + details 归一化为 `User` |
| `listMentions` | `({ maxId?, page? }?) => Promise<UserMentionsPageResult>` | `@我的微博` 单页（`max_id` / `page` 等价；`since_id` 被忽略） |
| `streamMentions` | `({ maxId?, page?, maxPages?, maxItems?, since?, until?, onProgress? }?) => AsyncIterableIterator<Tweet>` | 游标翻页 + 跨页 `mblogid` 去重；`next_cursor === 0` / 空页 / 游标不前进 / 范围边界停止；时间倒序，支持日期早停 |
| `groups` | `() => Promise<UserGroup[]>` | `/ajax/feed/allGroups` 拍平（`groups[].group[]`），按 `gid` 去重 |
| `mblogGroups` | `() => Promise<MblogGroup[]>` | `/ajax/mblog/querygroup` 的 `data.join_groups` |

**TweetService**（`sdk.tweets`）

> 所有 `mblogId` 参数都接受 mblogId / 数字 mid / 微博状态 URL，入口统一经 `normalizeTweetIdInput`
> 归一化；`likers` / `streamLikers` 只收数字 mid，非数字输入会先用 `statuses/show` 解析一次。

| 方法 | 签名 | 说明 |
|---|---|---|
| `fetchRawUserTimelinePage` | `(uid, page?, count?) => Promise<MyMblogResponse>` | 用户微博原始页（归档层数据源；公开使用请走 `listByUserId` / `streamByUserId`） |
| `listByUserId` | `(uid, { page?, count? }?) => Promise<TweetPageResult>` | 归一化列表 + 广告过滤 + `hasMore` |
| `streamByUserId` | `(uid, { page?, count?, maxPages?, maxItems?, since?, until? }?) => AsyncIterableIterator<Tweet>` | 自动翻页流式；时间倒序，支持条数 / 日期边界 |
| `getByMblogId` | `(mblogId, isGetLongText?) => Promise<Tweet>` | 归一化详情 |
| `enrich` | `(mblogId, { isGetLongText?, includeLongText? }?) => Promise<TweetEnrichResult>` | raw 响应 + 归一化模型（+ 可选长微博全文），不改变 `ITweet` v3 |
| `comments` | `(mblogId, options?) => Promise<TweetCommentsPageResult>` | 归一化评论页（`comments` / `cursor` / `hasMore` / `total?` / `notice?`） |
| `replies` | `(mblogId, rootCommentId, options?) => Promise<TweetCommentsPageResult>` | 一级评论下的二级评论 |
| `fetchRawComments` / `fetchRawReplies` | `(...) => Promise<BuildCommentsResponse>` | 评论原始页 |
| `longText` | `(mblogId) => Promise<TweetLongText>` | 长微博全文（`text` 优先 `longTextContent_raw`） |
| `fetchRawLongText` | `(mblogId) => Promise<LongtextResponse>` | 长文原始响应 |
| `getReposts` | `(mblogId, { page?, count? }?) => Promise<TweetRepostsPageResult>` | 归一化转发页 |
| `fetchRawReposts` | `(mblogId, { page?, count? }?) => Promise<RepostTimelineResponse>` | 转发原始页 |
| `searchByDate` | `(uid, options?) => Promise<TweetSearchByDatePageResult>` | 日期范围搜索（`starttime` / `endtime` 接受 **unix 秒**或 `YYYY-MM-DD` / `YYYYMMDD`） |
| `fetchRawSearchByDate` | `(uid, options?) => Promise<SearchProfileResponse>` | 日期搜索原始响应 |
| `listFriendTimeline` | `({ max_id?, since_id?, list_id?, fid?, count?, refresh? }?) => Promise<TweetPageResult>` | 首页「最新微博」（归一化）；`max_id` 翻旧页，`since_id` 只做增量过滤 |
| `streamFriendTimeline` | `({ maxId?, sinceId?, listId?, fid?, refresh?, count?, maxPages?, maxItems?, since?, until?, onProgress? }?) => AsyncIterableIterator<Tweet>` | `max_id` 自动翻页 + 跨页 `mblogId` 去重；`sinceId` 只请求一页增量；支持条数 / 日期边界 |
| `likers` | `(mid, { page? }?) => Promise<TweetLikersPageResult>` | 微博点赞者单页（m 站 `api/attitudes/show`；数字 mid / mblogId / URL 均可，非数字会自动解析） |
| `streamLikers` | `(mid, { page?, maxPages?, maxItems?, onProgress? }?) => AsyncIterableIterator<TweetLiker>` | page 翻页 + 跨页用户 id 去重；空页 / 整页重复 / 达到 total 停止 |

> `TweetEnrichResult = { tweet: Tweet, raw: StatusShowResponse, longText?: string }`：`raw` 为 passthrough 的 `statuses/show` 原始响应，调用方自行落盘；`longText` 仅在 `includeLongText: true` 时请求。
> `TweetPageResult = { page?: number, maxId?: string, hasMore: boolean, total?: number, partial?: boolean, tweets: Tweet[] }`（`partial: true` 表示 guest 模式下的 m 站第一页，见 §3.3.2）。
> 分页游标按端点分：`mymblog`（`listByUserId`/`streamByUserId`）用 `page`（下一页页码；2026-08 曾弃用 `since_id`，2026-10-20 复测 `since_id` 与 `page` 均可用且等价，归一化仍以 `page` 为主）；
> `friendstimeline`（`listFriendTimeline`/`streamFriendTimeline`）用 `maxId` 翻旧页（响应 `max_id`；`0` = 到底），`since_id` 只做增量过滤；`total_number` 实测恒为 2000 上限值，不能当作剩余条数。`mymblog.data.since_id` 的 raw 类型为 `string | number`。

**FollowingsService**（`sdk.followings`）：`getFollowings(uid, page?)`（关注）/ `getFans(uid, page?)`（粉丝，`relate=fans`）/ `getMyFollowings(page?)`——均返回 `FollowingPageResult`（`users: UserBrief[]`、`specialAttention?`、`cursor?`、`hasMore`、`total?`）；流产出 `UserBrief`。raw 入口：`fetchRawFollowings` / `fetchRawFans` / `fetchRawMyFollowings`。
**FavoriteService**（`sdk.favorites`）：

| 方法 | 签名 | 说明 |
|---|---|---|
| `fetchRawFavorites` | `(uid, page?) => Promise<FavoritesResponse>` | raw 收藏响应（`page < 1` 按未指定处理） |
| `listFavorites` | `(uid, { page?, tag? }?) => Promise<FavoritePageResult>` | 单页归一化 + 页内去重 + 客户端标签过滤 |
| `streamFavorites` | `(uid, { page?, tag?, maxPages?, maxItems?, onProgress? }?) => AsyncIterableIterator<Tweet>` | 自动翻页 + 跨页去重 + 标签过滤 |
| `getTags` | `() => Promise<FavoriteTagList>` | 归一化标签清单（`tags: FavoriteTag[]`、`total?`） |
| `fetchRawTags` | `() => Promise<FavoritesTagsResponse>` | 标签原始响应 |

> `FavoritePageResult = { page: number, hasMore: boolean, total?: number, totalPages?: number, tweets: Tweet[] }`。
> `hasMore` 优先用顶层 `total_page`，缺失时退回 `total_number` 估算；流式路径另有「整页重复即停止」保护。
> `tag` 为**客户端过滤**：上游 `all_fav` 忽略 `tag_id` / `tag` 参数；匹配收藏项自带 `tags` 的 id / 名称。
> `page=0` 实测上游 HTTP 400，SDK 统一按第一页处理。

**LikeService**（`sdk.likes`）：

| 方法 | 签名 | 说明 |
|---|---|---|
| `listByUserId` | `(uid, { page? }?) => Promise<LikePageResult>` | 单页归一化 + 页内 `mblogid` 去重；`hasMore` = 本页去重后非空；guest 模式返回 m 站第一页（`partial: true`、`hasMore: false`、`page: 1`） |
| `streamByUserId` | `(uid, { page?, maxPages?, maxItems?, onProgress? }?) => AsyncIterableIterator<Tweet>` | 自动翻页 + 跨页去重；空页 / 整页重复 / `maxPages` 停止 |

> 端点 `GET /ajax/statuses/likelist?uid=&page=`：真实响应只有 `data.list`，**无 total / cursor / hasMore**；`page=0` 与 `page=1` 等价，越界页返回 200 + 空数组。旧的 `/ajax/statuses/likes` 已下线（200 + HTML 404 页）。

**CommentHistoryService**（`sdk.commentHistory`）：

| 方法 | 签名 | 说明 |
|---|---|---|
| `listMine` | `({ maxId?, page? }?) => Promise<CommentHistoryPageResult>` | 单页归一化 + 去重；`cursor = data.next_cursor`，`hasMore = cursor !== 0 && comments.length > 0` |
| `streamMine` | `({ maxId?, page?, maxPages?, maxItems?, since?, until?, onProgress? }?) => AsyncIterableIterator<ITweetComment>` | 游标翻页 + 跨页去重；`next_cursor === 0` / 空页 / 游标不前进 / 整页重复 / `maxPages` 停止；时间倒序，支持日期早停 |

> 端点 `GET /ajax/message/myCmt`：翻页用 `max_id=<上一页 data.next_cursor>`（`page` 等价，`cursor` 被忽略）；`next_cursor === 0` 表示到底。只读当前登录用户自己的历史评论，端点不接受 uid。
> `ITweetComment` 在 v1 内新增 optional `rootId` / `replyTo` / `floorNumber` / `totalReplies` / `liked` / `parentMblogId` / `pics`；不挂完整 `parentTweet`。
> `pics`（`TweetCommentPic[]`）来自上游 `url_struct[].pic_infos`（图片评论），按 `pic_id` 去重；URL 同为临时签名 URL。

**MediaService**（`sdk.media`）：
| 方法 | 签名 | 说明 |
|---|---|---|
| `listImages` | `(uid, { sinceId? }?) => Promise<ImageWallPageResult>` | 图片墙单页；`sinceId` 为上一页 `data.since_id`；过滤缺 `pid` 的破损条目 |
| `streamImages` | `(uid, { sinceId?, maxPages?, maxItems?, onProgress? }?) => AsyncIterableIterator<IUserMediaAsset>` | 图片墙自动翻页 + 跨页按 `pid` 去重 |
| `listVideos` | `(uid, { cursor? }?) => Promise<VideoWaterfallPageResult>` | 视频瀑布单页；`cursor` 为上一页 `data.next_cursor`；从 `page_info.media_info` 提取视频 |
| `streamVideos` | `(uid, { cursor?, maxPages?, maxItems?, onProgress? }?) => AsyncIterableIterator<IUserMediaAsset>` | 视频瀑布自动翻页 + 跨页按资产 id 去重 |
| `fetchRawImagePage` | `(uid, { sinceId? }?) => Promise<ImageWallResponse>` | 图片墙原始页（归档 `schemaDigest`） |
| `fetchRawVideoPage` | `(uid, { cursor? }?) => Promise<WaterfallResponse>` | 视频瀑布原始页（归档 `schemaDigest`） |
| `listAlbums` | `(uid) => Promise<AlbumListResult>` | 相册列表（`getImageWall?has_album=true` 的 `album_list`） |
| `listAlbumPhotos` / `streamAlbumPhotos` | `(containerId, { sinceId?, maxPages?, maxItems? }?)` | 相册照片（`getAlbumDetail`，`since_id` 游标） |
| `downloadTweetMedia` | `(tweet, options) => Promise<TweetMediaDownloadResult>` | 单条微博媒体下载（Node-only；失败聚合） |
| `downloadByMblogId` | `(mblogId, options) => Promise<TweetMediaDownloadResult>` | 先拉详情（不补长文）再下载 |

> 端点：`GET /ajax/profile/getImageWall?uid=&sinceid=`（首屏 `sinceid=0`，`sinceid=-1` 等同第一页）；`GET /ajax/profile/getWaterFallContent?uid=&cursor=`（首屏 `cursor=0`，**`cursor=-1` 会 HTTP 400**）。两者停止条件均为「空页 / 游标缺失 / 游标不前进 / `maxPages`」。
> 下载使用独立 CDN 客户端（不携带 Cookie，仅 Referer + host 白名单），与 API 令牌桶隔离；临时文件 + 原子 rename；403/404/410 单飞刷新一次。详见 [媒体下载](../../website/reference/media-download.md)。

**NotificationService**（`sdk.notifications`）：
| 方法 | 签名 | 说明 |
|---|---|---|
| `listComments` | `({ maxId?, page? }?) => Promise<CommentNotificationPageResult>` | 评论通知单页；每项 `{ comment, tweet }` |
| `streamComments` | `({ maxId?, page?, maxPages?, maxItems?, since?, until?, onProgress? }?) => AsyncIterableIterator<CommentNotification>` | 游标翻页 + 跨页评论 id 去重；按评论时间早停 |
| `listLikes` | `({ maxId?, page? }?) => Promise<LikeNotificationPageResult>` | 点赞通知单页；每项 `{ id, createdAt, attitude, source, user, tweet }` |
| `streamLikes` | `({ maxId?, page?, maxPages?, maxItems?, since?, until?, onProgress? }?) => AsyncIterableIterator<LikeNotification>` | 游标翻页 + 跨页通知 id 去重；按点赞时间早停 |

> 端点：`GET /ajax/message/cmt`（评论通知）与 `GET /ajax/message/attitudes`（点赞通知）。两者都用 `max_id=<上一页 data.next_cursor>` 翻页（`page` 等价，`cursor` 被忽略），`next_cursor === 0` 到底。被赞/被评论微博已删除时上游不返回 `status`，条目会被跳过。`/ajax/message/count` 与 `/ajax/message/likeNotice` 已失效（200 + HTML 404 页），因此不提供「未读数」。


**TopicService**（`sdk.topics`）：`cates()`（超话分类）/ `list({ sortId?, keyword?, page? })`（`count` 为总页数）/ `stream({ sortId?, keyword?, page?, maxPages?, onProgress? })`。

**TrendsService**（`sdk.trends`）：`hotBand(type?='hot')`（`'hot' | 'topic' | 'entertainment'`）→ `TrendItem[]`；raw 入口 `fetchRawBand`。
**SearchService**（`sdk.search`）：`searchUsers(query, page?)` / `searchTweets(query, page?)` → `SearchUserPageResult` / `SearchTweetPageResult`；raw 入口 `fetchRawSearchUsers` / `fetchRawSearchTweets`。⚠️ **known-issue + 产品暂缓（2026-08 / 2026-10-19）**：m.weibo.cn 公开关键词搜索接口已失效（返回登录页 HTML，weibo.com cookie 不适用），且官方搜索体验差、逆向收益低；调用会抛 `WeiboSessionExpiredError`（`AUTH_SESSION_EXPIRED`，`detectedBy: 'login_html'`）。**不要与个人主页内按日期搜索混淆**：`searchProfile`（`searchByDate`）仍可用，属于归档能力。

**ArchiveService**（`sdk.archive`）：单账号归档编排层（不直接发请求，注入子 Service）

| 方法 | 签名 | 说明 |
|---|---|---|
| `streamArchive` | `(uid, options?) => AsyncIterableIterator<ArchiveItem>` | timeline（mymblog + 可选 searchProfile 日期切片，内联 reposts）→ likes → comments → favorites → images → videos 一条可恢复流 |
| `streamUsersArchive` | `(uids, options?) => AsyncIterableIterator<{ uid, item }>` | 多账号串行归档；按 uid 读取 checkpoint / incremental，单用户失败可 `skip` |

- `ArchiveItem = { schemaVersion, source, mblogId?, tweet?, asset?, schemaDigest, checkpoint, comment? }`：`source` 为 `'timeline' | 'repost' | 'favorite' | 'like' | 'comment' | 'image' | 'video'`；`source: 'comment'` 时评论本体在 `comment`，`tweet` 为被评论微博；`source: 'image'` 时 `tweet` 缺省、资产在 `asset`；`source: 'video'` 同时有 `tweet` 与 `asset`。`schemaVersion` 为 `ITweet` 存档契约版本（当前 `3`，规则见 [ITweet 契约 v3](../../website/reference/tweet-contract.md)）；`schemaDigest` 为 raw 结构快照（A7，`stripVolatileKeys`）；`checkpoint` 为进度快照（A6）。
- `ArchiveStreamOptions`（0.2）：`includeImages` / `includeVideos`（默认 `false`，需注入媒体原始页依赖）；`incremental: { since?, stopAtMblogId?, skipPinned? }`（仅 timeline）；`originalOnly`（跳过转发并关闭内联转发）；`searchQuery`（日期切片 `q`）。
- `ArchiveStreamOptions.onRaw(raw, meta)`（P1-9）：每个原始项在归一化前触发，`meta = { uid, source, mblogId, page?, parentMblogId? }`；下游自行落盘 raw，`ArchiveItem` 不携带 raw（见 [ITweet 契约 §5](../../website/reference/tweet-contract.md)）。
- `ArchiveStreamOptions`（P1-5）：`timelineSource?: 'mymblog' | 'search'`（默认 `mymblog`）；`includeDateSlices?: boolean`（默认 `true`）；`since?: number`（unix 秒，默认 2009-08-14）；`until?: number`（unix 秒，默认当前时间）；`sliceWindow?: number`（初始自适应窗口秒数，默认 30 天）；`maxSliceItems?: number`（单片超过该条数就对半缩小窗口，默认 800）。
- `ArchiveStreamOptions`（P1-3/P1-4/P1-6）：`onProgress(progress)`（每页/每阶段一次，`ArchiveProgress = { uid, phase, processed, total?, remaining?, source?, page? }`）；`onItemError(error, context)` 返回 `'abort' | 'skip' | 'retry'`；`repostErrorPolicy` / `commentsErrorPolicy` / `likesErrorPolicy` / `commentHistoryErrorPolicy`（转发/评论默认 `skip`，点赞/历史评论默认 `abort`）；`maxRetries`（默认 1，仅 `retryable` 错误）/ `retryDelayMs`；`includeComments`（默认 `false`）、`commentCount`（默认 20）、`maxCommentPagesPerTweet`（默认不限）；`includeLikes` / `includeCommentHistory`（默认 `false`）。`onProgress` 与 telemetry 异常不影响归档。
- `ArchiveCheckpoint = { uid, phase, page?, lastTimelineMblogId?, favoritesPage?, likesPage?, imagesCursor?, videosCursor?, commentHistoryCursor?, sliceEnd?, slicePage?, sliceWindow? }`（0.2）：**不再携带 `visitedMblogIds` / `lastMblogId`**。`page` 语义 = mymblog 阶段**当前页**；`lastTimelineMblogId` = 已完整处理的最后一条微博；`likesPage` / `imagesCursor` / `videosCursor` 为对应阶段游标；`commentHistoryCursor` = comments 阶段当前页使用的 `max_id`；`sliceEnd` / `slicePage` / `sliceWindow` 为日期切片游标。
- 反向兼容：`timelineSource='mymblog'` 时若 `data.total` 证明已完整则不切片；否则从最旧一条微博之前继续日期切片。单片 `total` 超过 `maxSliceItems` 时对半缩小窗口，避免 `searchProfile` 大范围下 `total` 失真与分页窗口重置；空切片会自动放大窗口跨过长期空档。
- **searchProfile 分页是会话态（2026-10-21）**：`page > 1` 依赖同一会话里最近一次 `page=1` 的窗口，`starttime` / `endtime` 会被忽略。因此多个日期切片的翻页序列必须串行、不能交错；`page > 1` 返回的条目若落在当前切片窗口之外，`ArchiveService` 会重新请求该窗口 `page=1` 重建状态后重试（最多 2 次），仍异常则抛 `UnexpectedAPIResponseError`（`API_BAD_RESPONSE`），不再把错误窗口或空页静默当到底。
- 评论（P1-6）：`includeComments: true` 时对 timeline / repost 项调用 `tweets.comments` 分页拉取（`max_id`），归一化为 `ITweetComment[]` 挂到 `tweet.comments`；favorite 项不拉取。评论失败按 `commentsErrorPolicy` 默认 `skip`，微博本体仍产出。
- **页内并发（2026-10-21）**：`concurrency?: number`（默认 3，范围 1–8）控制同一页内条目的独立子请求预取窗口（评论链 + 转发首页）；分页、产出顺序、`onRaw` 顺序与 checkpoint 语义不变，`1` 为完全串行。实际 HTTP 并发仍受令牌桶 / 432 全局暂停约束。
- 与请求级重试的分工（P1 可靠性）：`config.retry` 在 `FetcherService` 内先执行（同一次 HTTP 调用的退避重试）；归档级 `maxRetries` / `retryDelayMs` 只处理**编排层**失败（分页/单条），因此两者不会叠加成双倍重试风暴——归档层看到的是已耗尽请求级重试后的终态错误。
- **续跑语义（at-least-once，重要）**：checkpoint 是「最后一条**已完整处理**的项」，不是输出游标。中断后续跑会重跑当前项 / 当前页：
  - `timeline` / `likes` / `favorites` / `comments`：通常只重复边界 1 条；
  - `images` / `videos`：游标在整页产出后才写回 checkpoint，续跑会**重放整页**。
  下游必须按 `mblogId`（媒体项按 `asset.id`）做幂等去重，不能假设 NDJSON 无重复。这是「不丢数据」优先于「不重复」的取舍。
- **账号级数据源（2026-10-20）**：`includeFavorites`（`all_fav` 忽略 uid）与 `includeCommentHistory`（`myCmt` 无 uid）只能读取**登录账号自身**的数据。`streamArchive` / `streamUsersArchive` 会在首次迭代前解析登录 uid（`myDetails().data.verified_url`），目标 uid 不匹配时抛 `InvalidConfigError`（`CONFIG_INVALID`，context 含 `uid` / `sessionUid`），不会把登录账号的收藏 / 评论静默写进他人归档。`includeLikes` 走 `likelist?uid=`，实测按 uid 作用域返回，不做该守卫。CLI 批量模式（`--uid-file`）因此默认关闭收藏，需要 `--favorites` 显式开启。
- 判别标准：≤20 行代码 + 一条 `weibo-cli archive <uid>` 命令镜像单账号。

#### 3.3.1 流式范围控制（`StreamLimitOptions` / `StreamRangeOptions`）

所有 `stream*` 方法共用 `src/utils/streamRange.ts` 的判定：

- `maxItems?: number`：跨页去重后的产出上限；达到后**不再请求下一页**（`paginate` 同步支持）。
- `since?: number | string` / `until?: number | string`：仅用于**时间倒序**的流。`since` 是下界（遇到更早条目即停止翻页），`until` 是上界（更晚条目跳过但仍继续）；接受 `YYYY-MM-DD` / `YYYYMMDD` / unix 秒，日期字符串按运行环境本地时区取当天起止。非法日期抛 `InvalidConfigError`（`CONFIG_INVALID`）。
- 起始游标 / 页码仍是断点续传与增量入口：`page`（page 型）、`maxId` / `sinceId`（max_id 型）、`sinceId` / `cursor`（媒体游标）。`since` 与 `sinceId` 不是一回事：前者是日期边界，后者是微博 id 或媒体游标。
- 日期边界只加在时间单调的流上：`streamByUserId` / `streamFriendTimeline` / `streamReposts` / `streamMentions` / `streamMine` / `streamComments`（通知）/ `streamLikes`（通知）。其余流（评论热度序、点赞/收藏的条目时间与被收藏时间不一致、图片墙月级 `createdAt`）只提供 `maxItems`，避免静默丢数据。

```ts
for await (const tweet of sdk.tweets.streamFriendTimeline({
  maxId: lastSeenId,          // 断点续传
  since: '2026-09-01',        // 增量下界
  until: '2026-10-01',        // 上界
  maxItems: 200,              // 最多 200 条
  maxPages: 20,               // 请求预算兜底
})) {}
```

#### 3.3.2 访客模式（guest）的读取范围

Guest 模式复用同一套服务方法，按端点声明的 `auth` 决定能不能发请求。范围分三类：

- **访客可读，能力完整**：用户资料、单条微博详情、长文、评论（`max_id` 分页可用完整翻页）、转发列表（`page`）、点赞者、图片墙 / 视频瀑布 / 相册、超话、热搜、Feed 分组（`feed/allGroups`，`auth: 'none'`）。媒体下载本身不带 Cookie。
- **访客只能读第一页**：用户时间线（m 站容器 `107603<uid>`）、点赞（`230869<uid>`）、关注（`231051_-_followers_-_<uid>`）、粉丝（`231051_-_follows_-_<uid>`）。注意上游容器命名与直觉相反：`followers` 容器返回「关注」，`follows` 容器返回「粉丝」。服务层在这一路径上：
  - `tweets.listByUserId` / `likes.listByUserId` 返回 m 站第一页，`partial: true`、`hasMore: false`，**不带 `page`**（`total` 取 `cardlistInfo.total`，有就带上）；
  - `followings.getFollowings` / `getFans` 返回首页用户，`next_cursor: 0`；用户对象按 Cookie 路径 `friendships.users[]` 的字段形状归一化（补齐 `id` / `idstr` / `name`，`followers_count` / `friends_count` / `statuses_count` 转数字，保留 `followers_count_str` 等缩写原文，不透出 `user_token`）；
  - 对应的 `stream*` 只产出这一页就结束；
  - `page > 1` 一律抛 `CONFIG_INVALID`（`context.field = 'page'`、`guestPagination: 'first_page'`），因为匿名第二页会被重定向到登录页。
- **只接受 Cookie**：`mymblog` 用户时间线原始端点、首页关注时间线、个人主页日期检索（`searchProfile`）、点赞与关注 / 粉丝的网页端点（`likelist` / `friendships`，guest 下改走 m 站第一页）、`followContent`、收藏与收藏标签、通知、@ 我、历史评论、微博分组（`mblog/querygroup`）、归档。guest 模式调用这些能力会在发出请求**之前**失败，返回 `AUTH_SESSION_EXPIRED` 且 `context.requiredAuth = 'cookie'`。

补充约定：

- m 站微博对象没有 `mblogid`，SDK 用数字 `mid` 换算（`midToMblogId`，例如 `5039815108333719 → OgHLUyXYP`）；换算不出合法 id 的条目（广告位、占位卡、id 漂移）直接跳过。
- m 站容器内容为空时返回 `{ ok: 0, msg: '这里还没有内容', data: { cards: [] } }`（同类文案还有 `暂无数据` / `还没有人赞过`）。这是真实空结果，`mobileContainerSpec.okPolicy.isEmptyResult` 会放行并返回空页，不报 `API_NOT_OK`；`ok: -100` 或登录文案不受影响，仍走鉴权失败。
- m 站微博没有 `text_raw`，只有 `raw_text`（纯文本）和 HTML `text`。`normalizeTweet` 的正文优先级为 `text_raw → raw_text → 解码后的 text`，否则访客时间线/点赞会出现 `text: ''`。
- 归档（`archive.streamArchive` / `streamUsersArchive`）在 guest 模式下直接抛 `CONFIG_INVALID`，理由是匿名列表只有第一页，无法保证归档完整；单点能力（详情、评论、媒体）仍可使用。
- 公开关键词搜索（`search.searchUsers` / `searchTweets`）保持 `unavailable`，访客搜索暂缓，等产品结论。

### 3.4 EndpointSpec

端点定义范式（`src/services/internal/EndpointSpec.ts` + `src/services/endpoints/**`）：

```typescript
interface EndpointSpec<TResource, TArgsSchema> {
  resourceType: TResource          // 资源类型（对应 IResource key）
  endpoint: string                 // 描述性端点名
  argsSchema?: TArgsSchema         // Zod args schema（args 类型自动推导）
  buildResource: (args) => IRequestResource   // 构建 URL + method
  okPolicy?: EndpointOkPolicy      // 'none' | 'require_ok_1'（可带 isEmptyResult / notOkError）
  auth?: EndpointAuth              // 'cookie'（默认）| 'guest' | 'none'
  schema: ZodType<IResource[TResource]>        // response schema
}
```

- `IRequestResource = { method: 'GET'|'POST', url, headers? }`（`FetcherService.ts`）
- 用 `defineEndpoint(spec)` 包装以获得完整类型推导
- 反模式：禁止在 Service 文件中内联 Zod schema / EndpointSpec

`auth` 的语义（`EndpointAuth`）：

| 取值 | 含义 | guest 模式下的行为 |
|---|---|---|
| `cookie` | 默认值，必须登录 Cookie | 请求发出前抛 `AUTH_SESSION_EXPIRED`，`context.requiredAuth = 'cookie'` |
| `guest` | 访客 token 可用；Cookie 模式下仍优先用 Cookie | 注入访客 Cookie，鉴权失败按 §3.2.2 刷新一次 |
| `none` | 不需要任何凭证 | 不注入 Cookie，也不会为它发放 token |

默认值是 `cookie`，这样新增端点不会被意外放到 guest 通道里。只有实际用访客 token 验证过可读的端点才标 `guest`；账号级数据（收藏、通知、@ 我、历史评论、我的关注）和「返回 `{}` / 空列表但看起来成功」的端点不要标 `guest`。

### 3.5 资源类型

`IResource` 映射 30 个资源类型：`USER_INFO` / `USER_DETAILS` / `TWEET_MYMBLOG` / `TWEET_SHOW` / `TWEET_LONGTEXT` / `TWEET_SEARCHPROFILE` / `TWEET_COMMENTS` / `TWEET_FRIENDTIMELINE` / `TWEET_REPOST_TIMELINE` / `SIDE_BANDUNIFIED` / `FAVORITES_ALLFAV` / `FAVORITES_TAGS` / `LIKES_LIST` / `COMMENTS_MINE` / `PROFILE_IMAGE_WALL` / `PROFILE_WATERFALL` / `PROFILE_ALBUM_DETAIL` / `TWEET_LIKERS` / `FEED_GROUPS` / `MBLOG_GROUPS` / `MENTIONS_STATUSES` / `MESSAGE_COMMENTS` / `MESSAGE_ATTITUDES` / `SEARCH_USERS` / `SEARCH_TWEETS` / `MOBILE_CONTAINER` / `FRIENDSHIPS_FRIENDS` / `PROFILE_FOLLOWCONTENT` / `STOPIC_CATES` / `STOPIC_LIST`。`MOBILE_CONTAINER` 是 guest 第一页读取（用户时间线 / 点赞 / 关注 / 粉丝）共用的 m 站容器响应。

端点实现清单见 `docs/planning/roadmap.md`。

### 3.6 Hooks 与 Telemetry

**Hooks**（`WeiboSDKHooks`）：`onLifecycle(event)` / `onRaw(raw, meta)` / `onError(error, meta)`。`onRaw` 在 okPolicy / Zod 校验前触发（raw 为端点原始响应，未校验），meta 含 `trace_id`、`timestamp`、`endpoint`、`resourceType`、`request`、`args`。`onError` meta 含 `phase`（`preflight|request|response|parse`）、`ok`、`message`。

**Telemetry**（`WeiboSDKTelemetry.emit(event)`）：Wide Events，扁平 KV，必含 `event_name/timestamp/trace_id`，其余字段 MUST 为 primitive。事件集：

- `sdk_init` / `self_check_start` / `self_check_ok` / `self_check_error`
- `request_start` / `request_success` / `request_error`（`attempt?` = 第几次尝试）/ `request_retry`（P1 可靠性：`attempt / max_attempts / delay_ms / reason / status? / error_*`）
- `rate_limit_wait`（`wait_ms / refill_rate_ms / max_tokens / tokens / reason?`，`reason` = `token_refill` 补充令牌 | `rate_limited` 432 后的全局暂停）
- `normalize_done`
- `archive_progress`（P1-3）：`uid / phase / processed / total? / remaining? / source? / page?`
- `archive_item_error`（P1-4）：`uid / phase / stage / source? / mblogId? / parentMblogId? / page? / action / error_*`
- `guest_token_issue` / `guest_token_error`（由 `GuestTokenService` 发出）：`source / scope / duration_ms / refreshed`，失败时带 `issuer / error_*`，**不含 token 明文**

所有请求级事件（`request_start` / `request_success` / `request_error` / `request_retry`）都带 `auth_mode`（`cookie` / `guest`）与 `guest_refresh_count`（0/1）；`request_error` 还带 `auth_failure_reason`，取值为 `redirect_to_login` / `visitor_entry` / `ok_minus_100` / `forbidden` / `empty_object` / `html` / `login_retcode` 之一，可直接用于判断「是鉴权问题还是接口问题」。

`telemetry.emit()` 的任何异常 MUST NOT 影响 SDK 正常功能（外层 try/catch）。

### 3.7 公共导出面（src/index.ts）

公开导出面**不再在本文件逐项维护**，单一事实源是：

- [`api-surface.json`](../../api-surface.json)：Stable / Evolving 分层与方法层级（人工评审入口）；
- [`api-surface.snapshot.json`](../../api-surface.snapshot.json)：实际导出面快照（名称 + kind）；
- [导出索引](https://weibo-sdk.chilfish.top/api/types/)：公开文档视图。

`pnpm check:api` 会校验「每个根导出都已分层」「Stable 导出有文档」「service 方法都有文档」「`fetchRaw*` 已登记为方法级 Evolving」。新增导出必须同时更新上述清单与文档，否则 CI 失败。

**构建产物**：Node 入口 `@chilfish/weibo-sdk` → `dist/index.mjs`；CLI 二进制 `weibo-cli` → `dist/cli-bin.mjs`；浏览器/userscript 入口 `@chilfish/weibo-sdk/browser` → `dist/browser.mjs`（platform browser，axios/zod 内联，类型复用 `dist/index.d.mts`）。浏览器运行时 `proxy` 不注入 axios `proxy`（由浏览器/宿主决定代理）。

**规则**：
- 所有响应类型由 endpoint 的 Zod schema 推导（`z.infer`）。公开读取方法返回 `types/domain/**` 的领域模型；raw 响应类型只用作 `fetchRaw*` 的返回值，不从包根导出。
- 手写 raw 响应接口（原 `types/raw/**`）已删除；端点类型以 `services/endpoints/*.ts` 的 `z.infer` 为唯一事实源。递归响应（转发 / 楼中楼）用「基础 schema + `z.lazy`」表达，见 [endpoint-authoring.md](./endpoint-authoring.md)。
- 禁止从包入口导出内部实现（`services/*`、`models/data` 内部 helper 等）。

---

## 4. 错误处理

### 4.1 错误层次

```
WeiboSDKError (abstract: code / level / retryable / context)
 ├─ TransportError   → NET_TIMEOUT / NET_REQUEST_FAILED / RATE_LIMITED  (transport, retryable)
 ├─ ProtocolError    → API_BAD_RESPONSE                                (protocol)
 └─ BusinessError    → API_NOT_OK / AUTH_SESSION_EXPIRED / CONFIG_INVALID  (business)
```

> 注：`level` 目前与类名解耦——`API_BAD_RESPONSE` 类继承 `ProtocolError`，`CONFIG_INVALID` 等继承 `BusinessError`，但 `level` 由各实例声明。禁止直接 `throw new Error('...')`，必须使用结构化错误。
> `RATE_LIMITED` 归类为 **transport**：由 HTTP 状态码直接判定，与其余传输层错误同处「可重试」组（`retryable: true`）；与业务语义失败（`ok !== 1`）区分开，便于下游按「退避重试」而非「改参数/换 Cookie」处置。

### 4.2 错误映射表（实际 10 类）

| code | 类 | level | 可重试 | 触发条件 |
|------|----|-------|--------|----------|
| `CONFIG_INVALID` | `InvalidConfigError` | business | ❌ | 构造时 Cookie 为空（显式 `auth: 'cookie'`）、Cookie 文件不可用、guest 预置 token 缺 `SUB=`、guest 下请求第 2 页、guest 下调用归档 |
| `AUTH_SESSION_EXPIRED` | `WeiboSessionExpiredError` | business | ❌ | `myDetails()`（自检）返回 ok≠1；重定向 / 最终 URL 到登录域、HTML 登录页、响应含 `retcode=6102`；guest 下 cookie-only 端点（`context.requiredAuth = 'cookie'`）、访客 token 发放失败、guest 端点返回静默 `{}` |
| `API_NOT_OK` | `WeiboAPINotOkError` | business | ❌ | 其他端点 ok≠1 |
| `API_BAD_RESPONSE` | `UnexpectedAPIResponseError` | protocol | ❌ | Zod 校验失败（`context.zodIssues`）、非登录的 HTML / 风控页、非登录 3xx 重定向 |
| `NET_TIMEOUT` | `ConnectionTimeoutError` | transport | ✅ | 超时（`ECONNABORTED`/`ETIMEDOUT`） |
| `NET_REQUEST_FAILED` | `NetworkRequestError` | transport | ✅ | 其他网络错误（含 4xx/5xx，`context.status`） |
| `RATE_LIMITED` | `RateLimitError` | transport | ✅ | HTTP 432（微博风控）/ 429；`context` = `status` / `retryAfterMs?` / `attempt` / `message?` |
| `MEDIA_DOWNLOAD_FAILED` | `MediaDownloadError` | transport | ✅ | 媒体 CDN 5xx/429/408/超时/连接/空闲超时/截断/0 字节 |
| `MEDIA_BAD_RESPONSE` | `MediaInvalidResponseError` | protocol | ❌ | HTML/JSON、类型族不符、超上限、非法重定向 |
| `MEDIA_STORAGE_FAILED` | `MediaStorageError` | storage | ❌ | mkdir/write/rename/unlink 失败 |

错误映射链：axios error → `mapError` → TransportError（429/432 优先映射为 `RATE_LIMITED`）；`ok≠1` → BusinessError；Zod fail → ProtocolError。可重试错误由 `FetcherService` 的重试循环消费（见 §5）。错误分类详情与诊断流程见 [故障排查](../../website/reference/troubleshooting.md)。

**重定向与登录失效判定（2026-12-30，issue #25）**：

- SDK 对所有鉴权模式都向 transport 传 `redirect: 'manual'`（`AxiosTransport` 映射为 `maxRedirects: 0`），3xx 原样返回后再由 `FetcherService` 检查 `Location`；不依赖调用方 fetch 是否跟随跨域重定向。
- 3xx 的 `Location` 命中登录域（`login.sina.com.cn` / `passport.weibo.com` / `passport.weibo.cn` / `login.weibo.*`）、登录路径（`/sso/login`、`/sso/signin`、`/login`、`/login.php`）、`retcode=6102`（含 URL 编码），或包含既有 guest 登录文案 → `AUTH_SESSION_EXPIRED`（`context.authFailureReason = 'redirect_to_login'`、`detectedBy = 'redirect_location'`、带 `status` / `location`）。
- transport 若已自行跟随重定向，最终 `TransportResponse.url` 命中登录域 / retcode → `AUTH_SESSION_EXPIRED`（`detectedBy = 'response_url'`、带 `status` / `url`）。
- 响应体为 HTML 登录页（`doctype html` / `<html>` 且含登录文案）→ `AUTH_SESSION_EXPIRED`（`authFailureReason = 'html'`、`detectedBy = 'login_html'`、带截断 `raw` 与 `zodIssues: []`）；响应体字符串或对象含 `retcode=6102` → `AUTH_SESSION_EXPIRED`（`authFailureReason = 'login_retcode'`、`detectedBy = 'login_retcode'`）。
- 非登录重定向 / 普通 HTML（404、挑战页）、接口 schema 校验失败仍为 `API_BAD_RESPONSE`。
- 判定顺序：3xx Location → 最终 response.url → guest `{}` → 响应体 `retcode=6102` → okPolicy → schema 校验（其中 HTML 登录页在 schema 失败分支判定）。

Guest 模式 / 鉴权错误额外写入的 `context` 字段（便于区分「该换 Cookie」还是「访客读不到」）：

- `auth_mode: 'guest'`：任一端点鉴权错误都会带（cookie 模式的登录失效也会带 `'cookie'`）；
- `requiredAuth: 'cookie'`：cookie-only 端点在 guest 模式下被拒（`field` 可能同时给出 `endpoint`）；
- `authFailureReason`：`redirect_to_login` / `visitor_entry` / `ok_minus_100` / `forbidden` / `empty_object` / `html` / `login_retcode`，决定是否触发刷新；
- `detectedBy`：登录失效的判定来源（`redirect_location` / `response_url` / `login_html` / `login_retcode`），登录类 `AUTH_SESSION_EXPIRED` 同时带 `hint` / `next`；
- `reason: 'guest_token_issue'`（带 `step` / `status`）或 `reason: 'fetch_unavailable'`：访客 token 发放失败；
- `guestPagination: 'first_page'`：guest 下请求了第 2 页（`field: 'page'`）；
- `field: 'archive'`：guest 下调用了归档。

---

## 5. 速率控制、重试与并发

`RateLimitService` 基于令牌桶：

- 容量：`config.burst`（默认 3）
- 补充速率：`config.delay`（默认 1000ms）
- 等待时发出 `rate_limit_wait` 事件（含 `wait_ms/refill_rate_ms/max_tokens/tokens/reason`）
- 支持注入 `now()` / `sleep()`（FakeClock）以便离线测试
- 请求前在 `FetcherService.request()` 中 `acquire({ trace_id })`
- **全局暂停**（P1 可靠性）：`pause(ms, { trace_id, reason })` 把令牌桶冻结到 `now + ms`（多次暂停取最晚截止时间）；`acquire()` 的 `while` 循环会先等待暂停结束再取令牌。432/429 命中后由 `FetcherService` 调用，避免并发请求同时撞墙；暂停期内的等待以 `rate_limit_wait.reason = 'rate_limited'` 记录。

**重试与限流的协作**（`RetryPolicy` + `FetcherService`）：

- 重试循环用 `for`（非递归），每次尝试都重新 `acquire()`，因此暂停对重试同样生效。
- 延迟算法：`min(maxDelayMs, baseDelayMs * 2^(attempt-1))` × jitter（0.5~1.0）；上游 `Retry-After`（秒 / HTTP date）优先且受 `maxDelayMs` 截断。
- 幂等性：当前所有端点均为 `GET` 只读请求，重试安全；若未来引入写端点，必须先在 `retryOn` 中显式排除或新增 method 白名单。
- `retries` 归一化到 `[0, 10]`，避免 `Infinity` 造成无限重试。

---

## 6. 字段演化治理

- 所有 response schema 采用 `.loose()` 开放端点模式（保留未知字段），代码访问字段一律 `.optional()`。
- `normalize`（`models/data/*.ts` 纯函数）提供默认值与 fallback 链：如 `avatar` fallback、`IP属地：`/`姓名：`前缀剥离、数字越界兜底。
- Schema 精确化原则：先声明 Model 构造器实际访问的字段，其余保持宽松（`docs/planning/roadmap.md` Phase 2）。
- 新增/修改 Schema 前 MUST 先获取真实 API 响应存为 fixture（数据驱动开发，见 `AGENTS.md`）。

---

## 7. 可测试性

| 类型 | 网络 | 数据 | 运行条件 |
|---|---|---|---|
| Unit | 无 | 硬编码 | `pnpm test` |
| Component | 无（fakeAxios） | mock | `pnpm test` |
| Fixture-based | 无 | 真实脱敏 fixture | `pnpm test` |
| E2E | 真实 | 真实 Cookie | `WEIBO_E2E=1` |

- 测试基座：`tests/testkit/fakeAxios.ts`（`createFakeAxios`）、`FakeClock`、`TelemetryCollector`。
- 每个功能 MUST 有对应测试；新增测试先写失败用例（Red → Green → Refactor）。
- 契约测试数据：`tests/fixtures/raw/`（脱敏规则见 `tests/fixtures/raw/INDEX.md`）。

---

## 8. 目录结构（现状）

```
src/
  index.ts                  # 公共导出（VERSION + types + WeiboSDK + telemetryJsonl）
  WeiboSDK.ts               # 门面，11 个 Service（含 ArchiveService）
  capabilities.ts           # 能力清单（auth / guestPagination / guestNote / accountScoped）
  utils/telemetryJsonl.ts   # P2-3 JSONL telemetry 消费端
  utils/cookieInput.ts      # Cookie header / Netscape / header 文件解析
  cli.ts                    # CLI 命令树导出（无顶层副作用）
  cli-bin.ts                # bin 入口（runMain，唯一允许顶层副作用）
  cli/commands/*.ts         # user / tweet / follow / favorite / like / comment / media / notification / search
  types/
    config.ts hooks.ts telemetry.ts resources.ts index.ts session.ts
    domain/{IUser,ITweet,IUserMediaAsset,IGroup,ILiker,INotification}.ts
  services/
    public/{User,Tweet,Followings,Favorite,Like,CommentHistory,Media,Notification,Topic,Trends,Search}Service.ts
    internal/{FetcherService,AuthService,CredentialResolver,GuestTokenService,RateLimitService,RetryPolicy,EndpointSpec}.ts
    internal/transport/{types,AxiosTransport,FetchTransport,index}.ts
    internal/plugins/{types,pipeline,index}.ts
    endpoints/{user,tweet,search,side,follow,favorite,like,commentHistory,media,likers,mentions,notifications,groups,topic,mobile}.ts
  models/
    data/{User,Tweet,Media,Group,Notification}.ts    # 领域模型归一化（纯函数）
    errors/*.ts             # 结构化错误
tests/
  unit/ component/ e2e/ fixtures/raw/ testkit/
```

---

## 9. 附录

### 9.1 术语表

完整意见性术语表见 `docs/requirements/glossary.md`。核心术语：

| 术语 | 定义 |
|------|------|
| **SDD** | Spec-Driven Development，规格驱动开发 |
| **Wide Events** | 宽事件，扁平 KV（`event_name/timestamp/trace_id`）的可观测性事件 |
| **EndpointSpec** | 端点定义（resourceType + endpoint + argsSchema + buildResource + okPolicy + schema） |
| **Resource Type** | 资源类型（`IResource` 的 key），一端点一资源 |
| **Open-ended Schema** | 开放端点模式（`.loose()`），保留未知字段 |
| **Normalize** | 将 raw JSON 转换为领域模型的纯函数过程 |
| **Trace ID** | 单次请求/归一化全链路的追踪标识 |

### 9.2 相关文档

- `docs/README.md` — 文档中央索引
- `docs/planning/roadmap.md` — 路线图、fixture 清单、真实数据获取手册
- [故障排查](../../website/reference/troubleshooting.md) — 错误排障手册
- [CLI 参考](../../website/cli/index.md) — CLI 命令参考（内部架构见 [cli-architecture.md](./cli-architecture.md)）
- `docs/planning/architecture.md` — 架构决策记录（ADR）
- `AGENTS.md` — 仓库级硬约束（文档即事实 / 数据驱动 / 测试策略）

**文档结束**
