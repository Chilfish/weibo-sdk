# weibo-sdk SDK 参考

消费安装包：`import { WeiboSDK } from '@chilfish/weibo-sdk'`（ESM-only，Node 20.16+）。
源码直跑：`import { WeiboSDK } from '<repo>/src/index.ts'`，用 `bun script.ts` 执行；仓库内脚本直接用包名（tsconfig paths → `src/index.ts`）。

## 构造

```ts
new WeiboSDK({})                                // auth: 'auto' → 没 Cookie 就是访客
new WeiboSDK({ cookie })                        // header 串 / Netscape cookies.txt / header 文本文件
new WeiboSDK({ auth: 'guest' })                 // 强制访客，忽略传入的 Cookie
new WeiboSDK({ auth: 'cookie', cookie })        // 没有 Cookie 时构造抛 CONFIG_INVALID
new WeiboSDK({ guest: { token: 'SUB=...', issuer: 'mobile', autoRefresh: true } })
new WeiboSDK({ delay: 1000, burst: 3 })         // 令牌桶：平均每 delay ms 一个请求，突发上限 burst
new WeiboSDK({ retry: { retries: 3, baseDelayMs: 500, retryOn: ['rate_limit'] } })
new WeiboSDK({ proxy: 'http://127.0.0.1:7890' })   // 或 { getProxy }, 或 false 强制直连
new WeiboSDK({ transport: fetchTransport({ fetch }), plugins: [...] })
new WeiboSDK({ logger: createJsonlLogger({ path }) })  // 默认关闭，库入口不产生 IO
```

`auth: 'auto'` **不会**在 Cookie 过期后静默降级到访客：能读到的范围不同，静默降级等于交给调用方不完整的数据。

令牌桶由所有 Service 共享：432 后的暂停与平均速率对整实例生效。`burst` 是突发容量，不是并发闸门；持续吞吐由 `delay` 决定。

## 门面

| 成员 | 说明 |
|---|---|
| `sdk.users` / `tweets` / `followings` / `favorites` / `likes` / `commentHistory` / `media` / `notifications` / `topics` / `trends` / `search` / `archive` / `userArchive` | 各领域 Service |
| `sdk.authMode` | `'cookie' \| 'guest'`，构造时确定 |
| `sdk.getSession({ refresh? })` | 会话上下文：`{ authMode, uid?, profile?, checkedAt, guestTokenIssuedAt? }`；按实例缓存，`refresh: true` 重新探测 |
| `sdk.checkSession({ refresh? })` | 只返回布尔；与 `getSession()` 共享缓存 |
| `sdk.getGuestTokenStatus()` | `{ issuedAt, scope, source } \| undefined`，不含 token 明文 |
| `sdk.capabilities(filter?)` | 静态能力清单（`service` / `status` 过滤），不发请求 |
| `sdk.selfCheck()` | 主动触发一次自检，失败即抛 |

## 服务与方法

| 服务 | 方法 | 鉴权 | 游标 |
|---|---|---|---|
| `sdk.users` | `myDetails()` / `getById(uid)` / `listMentions()` / `streamMentions()` / `groups()` / `mblogGroups()`，以及 `fetchRaw*` 低层访问 | `getById` 访客可读；`myDetails` / `mentions` / `mblogGroups` 需 cookie | max_id |
| `sdk.tweets` | `getByMblogId(id, isGetLongText?)` / `context(id, opts)` / `enrich(id, opts)` / `longText(id)` / `listByUserId(uid, opts)` / `streamByUserId(uid, opts)` / `comments(id)` / `streamComments(id)` / `replies(id, rootId)` / `streamReplies(id, rootId)` / `getReposts(id)` / `streamReposts(id)` / `likers(id)` / `streamLikers(id)` / `listFriendTimeline(opts)` / `streamFriendTimeline(opts)` / `searchByDate(uid, opts)` | 多数访客可读；`listFriendTimeline` / `searchByDate` 需 cookie | max_id / page |
| `sdk.followings` | `getFollowings(uid)` / `streamFollowings(uid)` / `getFans(uid)` / `streamFans(uid)` / `getMyFollowings()` / `streamMyFollowings()` | `getFollowings` / `getFans` 访客首屏；`my` 需 cookie | page |
| `sdk.favorites` | `listFavorites(uid)` / `streamFavorites(uid)` / `getTags()` | cookie | page |
| `sdk.likes` | `listByUserId(uid)` / `streamByUserId(uid)` | 访客首屏 | page |
| `sdk.commentHistory` | `listMine()` / `streamMine()` | cookie | max_id |
| `sdk.media` | `listImages(uid)` / `streamImages(uid)` / `listVideos(uid)` / `streamVideos(uid)` / `listAlbums(uid)` / `listAlbumPhotos(containerId)` / `streamAlbumPhotos(containerId)` / `downloadTweetMedia(tweet, opts)` / `downloadByMblogId(id, opts)` | 访客可读；下载不需要 Cookie | since_id / cursor |
| `sdk.topics` | `cates()` / `list(opts)` / `stream(opts)` | 访客可读 | page |
| `sdk.trends` | `hotBand(type?)` | 访客可读 | – |
| `sdk.notifications` | `listComments()` / `streamComments()` / `listLikes()` / `streamLikes()` | cookie | max_id |
| `sdk.search` | `searchUsers(q)` / `searchTweets(q)` | cookie（上游目前 unavailable） | page |
| `sdk.archive` | `streamArchive(uid, opts)` / `streamUsersArchive(uids, opts)` | cookie | mixed |
| `sdk.userArchive` | `run(uid, opts)` / `stream(uid, opts)` | cookie | mixed |

`list*` 返回一页，`stream*` 返回 async iterator。所有 `stream*` 接受 `maxPages` / `maxItems`；时间倒序的流还接受 `since` / `until`。按 `code` 判断 `auth` 与分页能力，别凭记忆——`sdk.capabilities()` / `weibo capabilities` 是同一份静态注册表。

## 单条微博上下文

`sdk.tweets.context(id, options)` 返回确定性投影 `ITweetContext`（`schema: 'weibo.tweet-context/v1'`），不调用任何 LLM。

选项：`author`（补作者资料，默认 true）、`comments`（抽样条数，默认 0）、`commentFlow: 'hot' | 'time'`、`longText`、`maxChars`（缺省不限；CLI 默认 4000）、`maxMedia`、`includeQuoted`、`includeRepostChain`、`authMode`（只影响 provenance）。

结构：

- `post`：`kind: 'original' | 'repost'`、作者、正文、`flags`（`isAd` / `isPaid` / `textTruncated` / `edited` / `pinned` / `contentAuth`）、`stats`、`topics`、`mentions`、`links`、`attachments`
- `quoted`：转发的原微博，结构与 `post` 同构，自带 `media[]`
- `media[]`：`index`（1-based）/ `mediaId` / `owner { mblogId, relation: 'self' | 'quoted' }` / `type` / `url` / `coverUrl?` / `width` / `height` / `aspectRatio` / `duration?` / `temporary: true` / `hints`，以及可选的 `download` / `description` / `ocrText` / `transcript`（后三者由调用方注入）
- `repostChain[]`：每层转发者的话，`role: 'commentary'`
- `discussion[]`：抽样评论
- `provenance`：`fetchedAt`、`via`（含 `authMode`）、`commentsSampled`、`longTextFetched`
- `unknowns[]` / `hints[]`：缺口与确定性提示

`post.text` 只含当前作者本人的发言；转发时取 `repostChain[0]`，不会把 `//@` 链拍平。

## 领域模型

### `ITweet`（存档契约 v3，当前版本内只增不改）

必填：`id`（数字串）、`mblogId`、`createdAt`（上游原样字符串，含时区）、`text`（默认已是长文全文）、`source`、`user`（`TweetUser` 简版）、`stats { likes, comments, reposts }`、`visible`、`media[]`。

可选：`regionName`、`flags { original, pinned, ad, paid, edited, editable }`、`retweetedStatus`（同构递归）、`repostChain[]`、`pageInfo`、`attachments[]`、`geo`、`topics[]`、`linkCards[]`、`title`、`permanentVideoUrl`、`sourceUrl`、`atUsers[]`、`audio[]`、`editedAt`、`tags[]`、`superTopic`、`contentNotices[]`、`comments[]`（仅归档 `includeComments` 时填充）。

`stats` 是抓取时快照：`likes` / `comments` / `reposts` 恒有，`favorites?` / `reads?` / `plays?` / `edits?` 由上游决定。标记位统一在 `flags`，未下发即缺省，不伪造 `false`。

`media[]` 元素：`{ id, type: 'pic'|'video'|'gif'|'livephoto'|'unknown', imageUrl, videoUrl?, duration?, width, height, focusPoint? }`。`focusPoint` 是上游裁剪焦点，归一化到 0..1。

`attachments[]` 覆盖四种特殊格式：`article`（文章，正文默认不抓）、`vote`（投票，票数是快照）、`live`（直播 / 回放）、`lottery`（抽奖，只有链接）。

**媒体 URL 是短期签名地址**，带 `Expires` / `ssig`，归档要立即下载。

### `ITweetComment`

`id`、`createdAt`、`text`、`source`、`likes`、`user`，以及楼中楼 `replies[]`、图片评论 `pics[]`、`rootId`、`replyTo`、`floorNumber`、`totalReplies`、`liked`、`parentMblogId`。

`replies` 是「谁回复了这条」，`replyTo` 是「我回复了谁」，两者独立。

### `IUser` / `UserBrief` / `ISelfProfile`

`IUser`（`users.getById()`）：身份与主页、`verification { isVerified, type, reason? }`、`stats { followers, friends, statuses }`，以及 `company` / `school` / `hometown` / `creditLevel` / `svip` / `mbrank` / `labelDesc` / `externalLinks` 等详情扩展。

`UserBrief`（关注 / 粉丝列表、搜索结果）：`id`、`name`、`avatar`、`url`、`gender`、`stats`、`verified`、`verifiedType`、`following?`、`followedBy?`。

`ISelfProfile`（`users.myDetails()`）：`ajax/profile/detail` 的详情侧字段——`uid`、`description`、`ipLocation`、`gender`、`birthday`、`school`、`company`、`hometown`、`creditLevel`、`followers`、`labelDesc`、`links` 等。它不包含昵称与头像，需要时用 `users.getById(uid)`。

### `IUserMediaAsset`

图片墙 / 相册 / 视频瀑布的统一资产模型：`id`、`type`、`url`、`coverUrl?`、`videoUrl?`、`duration?`、`width?`、`height?`、`createdAt?`、`sourceTweetId?`、`sourceMblogId?`、`permanentPageUrl?`、`objectId?`。图片墙条目通常没有完整微博。

## 归档产物

### `ArchiveItem`（`sdk.archive.streamArchive`）

`{ schemaVersion, source, mblogId?, tweet?, asset?, comment?, schemaDigest, checkpoint }`。

- `source` ∈ `timeline` / `repost` / `favorite` / `like` / `comment` / `image` / `video`
- `source: 'image'` 时 `tweet` 缺省，用 `asset`；`source: 'comment'` 时额外带 `comment`
- `schemaDigest` 是 raw 的结构快照，用于检测上游字段漂移；与契约版本用途不同
- `checkpoint` 记录最后一条完整处理的项；续跑 at-least-once，按 `mblogId`（媒体按 `asset.id`）幂等去重

### `ArchiveFile`（`sdk.userArchive.run` / `weibo archive user`）

`weibo-user-archive/v3` 信封：`$schema`、`schema`、`generatedAt`、`complete`、`query { uid, range, includeComments, includeReplies, includeReposts, commentOrder }`、`user`、`stats { tweets, comments, replies, errors }`、`tweets[]`、`errors[]`。

`tweets[]` 元素是 `ArchivedTweet { mblogId, source: 'timeline', tweet, comments[], reposts? }`。JSON Schema 在仓库 `schemas/weibo-user-archive/v3.json`，由 `pnpm schema:archive` 生成，`pnpm schema:check` 检查漂移。

### `UserArchiveStore`（续跑端口）

SDK 核心不碰文件系统，CLI 提供基于 per-slice JSONL 的文件实现。接口：`loadMeta` / `saveMeta` / `loadSlices` / `loadRecords` / `loadRecordsPage?` / `appendRecord` / `saveCheckpoint` / `markSliceDone` / `appendIssue` / `loadIssues` / `clear`。

不实现 `loadRecordsPage()` 时 SDK 回退到整表读取再按页切分（行为不变，只是仍占内存）。

## 错误

所有错误继承 `WeiboSDKError`，带 `code`、`level`（`business` / `config` / `protocol` / `transport` / `media`）、`retryable`、`endpoint`、`context`、`traceId`。

| 类 | `code` |
|---|---|
| `WeiboAPINotOkError` | `API_NOT_OK` |
| `WeiboSessionExpiredError` | `AUTH_SESSION_EXPIRED`（`context.requiredAuth` / `context.detectedBy`） |
| `InvalidConfigError` | `CONFIG_INVALID` |
| `ResumeMismatchError` | `RESUME_MISMATCH`（继承 `InvalidConfigError`） |
| `UnexpectedAPIResponseError` | `API_BAD_RESPONSE` |
| `ConnectionTimeoutError` | `NET_TIMEOUT` |
| `NetworkRequestError` | `NET_REQUEST_FAILED` |
| `UpstreamRejectedError` | `UPSTREAM_REJECTED` |
| `RateLimitError` | `RATE_LIMITED` |
| `MediaDownloadError` | `MEDIA_DOWNLOAD_FAILED` |
| `MediaInvalidResponseError` | `MEDIA_BAD_RESPONSE` |
| `MediaStorageError` | `MEDIA_STORAGE_FAILED` |

重试只对 `retryable` 生效：4xx（除 429 / 432）、`ok != 1`、schema 校验失败一律不重试。

## 遥测

`telemetry` 接收 Wide Events 风格事件：`request`（带 `auth_mode`、`guest_refresh_count`）、`guest_token_issue`、`guest_token_error`、`auth_failure`（带 `auth_failure_reason`）、`rate_limit_wait`、`normalize_done`。用于定位「是 Cookie 过期、风控，还是上游改字段」。

`observe` / `telemetry` 的 emit 失败绝不影响 SDK 正常流程。
