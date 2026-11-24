# weibo-cli 命令参考

`weibo` 是 `weibo-cli` 的简写。命令树与 `src/cli.ts` 一致，新增子命令时同步更新本文件。

## 通用约定

| 项 | 说明 |
|---|---|
| 身份参数 | `-c/--cookie <串或文件>`、`--env-file <path>`、`--guest`。`--guest` 忽略前两者 |
| 默认 Cookie | `<pwd>/.env` 的 `WEIBO_COOKIE`；不读 shell 环境变量 |
| `<ID>` 格式 | mblogId（`QqsYymYOS`）、数字 mid 或微博状态 URL；SDK 统一归一化，`tweet likers` 也会自动解析 |
| 普通命令输出 | 默认两空格缩进 JSON 到 stdout；带 `--format` 的可切 `markdown`（`md` 同义） |
| `-stream` 命令输出 | NDJSON，每行一个 `progress` / `item` / `done` 事件 |
| 错误输出 | 单行 JSON 到 stderr，字段 `event` / `code` / `level` / `retryable` / `message` / `endpoint` / `hint` / `next` / `context` |
| 未知 flag | 直接 `CONFIG_INVALID`，并给出最接近的候选（citty 默认会静默忽略，这在脚本里很难发现） |
| 退出码 | 0 成功；非 0 失败；启动器找不到入口是 64；媒体下载有失败项时 1；Ctrl+C 中断为 130 |
| 日期参数 | `--since` / `--until` / `--starttime` / `--endtime` 接受 `YYYY-MM-DD`、`YYYYMMDD` 或 unix 秒，含当天 |

## 命令树

| 命令 | 作用 | 访客 | 游标 | `--format` |
|---|---|---|---|---|
| `whoami` | 登录态 / 访客 token 元信息 | ✅ | – | ✅ |
| `capabilities` | 能力清单（`--service` / `--status` 过滤） | ✅ | – | – |
| `user info <uid>` | 用户资料（`IUser`） | ✅ | – | ✅ |
| `user timeline <uid>` | 用户微博 | 首屏 | page | ✅ |
| `user timeline-stream <uid>` | 同上，NDJSON | 首屏 | page | – |
| `user mentions` | @我的微博 | ❌ | max_id | ✅ |
| `user mentions-stream` | 同上，NDJSON | ❌ | max_id | – |
| `user groups` | 关注分组 | ✅ | – | ✅ |
| `user mblog-groups` | 微博分组 | ❌ | – | ✅ |
| `tweet detail <id>` | 单条微博；`--format markdown` 复用 `context` 投影，`--full` 追加 5 条评论抽样 | ✅ | – | ✅ |
| `tweet context <id>` | Agent 视角上下文（默认 Markdown） | ✅ | – | 自带 |
| `tweet enrich <id>` | 原始响应 + 归一化模型，可补长文 | ✅ | – | ✅ |
| `tweet longtext <id>` | 长微博全文 | ✅ | – | ✅ |
| `tweet comments <id>` | 评论（`--flow 0` 热度 / `1` 时间） | ✅ | max_id | ✅ |
| `tweet comments-stream <id>` | 评论流 | ✅ | max_id | – |
| `tweet replies <id> <rootCommentId>` | 楼中楼 | ✅ | max_id | ✅ |
| `tweet replies-stream <id> <rootCommentId>` | 楼中楼流 | ✅ | max_id | – |
| `tweet reposts <id>` | 转发列表 | ✅ | page | ✅ |
| `tweet reposts-stream <id>` | 转发流 | ✅ | page | – |
| `tweet likers <id>` | 点赞者（入参需数字 mid，字母 id 会自动解析一次） | ✅ | page | ✅ |
| `tweet likers-stream <id>` | 点赞者流 | ✅ | page | – |
| `tweet home` | 首页关注时间线 | ❌ | max_id | ✅ |
| `tweet home-stream` | 首页流 | ❌ | max_id | – |
| `tweet search-profile <uid>` | 个人主页日期搜索 | ❌ | page | ✅ |
| `follow list <uid>` / `fans <uid>` / `my` | 关注 / 粉丝 / 我的关注 | 首屏 | page | ✅ |
| `follow stream` / `fans-stream` / `my-stream` | 对应流 | 首屏 | page | – |
| `favorite list <uid>` / `stream <uid>` / `tags` | 收藏夹（`--tag` 过滤）、标签 | ❌ | page | list ✅ |
| `like list <uid>` / `stream <uid>` | 我赞过的 | 首屏 | page | list ✅ |
| `comment mine` / `stream` | 当前账号历史评论 | ❌ | max_id | mine ✅ |
| `media images <uid>` | 图片墙流 | ✅ | since_id | – |
| `media videos <uid>` | 视频瀑布流 | ✅ | cursor | – |
| `media albums <uid>` / `album <containerId>` | 相册列表 / 相册照片流 | ✅ | – / since_id | albums ✅ |
| `media download <id> -o <dir>` | 下载单条微博全部媒体 | ✅ | – | – |
| `topic cates` / `list` / `stream` | 超话分类 / 列表 / 关键词搜索 | ✅ | page | cates、list ✅ |
| `trends` | 热搜榜（`--type hot\|topic\|entertainment`） | ✅ | – | ✅ |
| `notification comments` / `likes`（+`-stream`） | 评论 / 点赞通知 | ❌ | max_id | 非 stream ✅ |
| `search users` / `tweets` | 公开搜索 | ❌（上游 unavailable） | page | – |
| `archive <uid>` / `--uid-file` | 归档镜像流（NDJSON） | ❌ | mixed | – |
| `archive user <uid>` | 范围归档，输出单个 `ArchiveFile` | ❌ | mixed | – |
| `archive merge <文件或目录...>` | 本地合并归档 | 本地 | – | – |
| `schema diff <before> <after>` | 对比两份 schemaDigest | 本地 | – | – |

## 常用 flag

### `tweet context`

| flag | 说明 |
|---|---|
| `-f, --format markdown\|json` | 默认 `markdown` |
| `--comments <n>` | 抽样评论条数，默认 0（不拉） |
| `--comment-flow hot\|time` | 评论排序，默认 `hot`；`time` 需要数字 mid，SDK 自动解析 |
| `--author` / `--no-author` | 补拉作者简介、粉丝数、认证、关注关系（默认开） |
| `--longtext` / `--no-longtext` | 上游标记长文时补全文（默认开） |
| `--quoted` / `--no-quoted` | 展开转发的原微博（默认开） |
| `--chain` / `--no-chain` | 展开转发链（默认开） |
| `--max-media <n>` | 最多列几个媒体，超出写进 `unknowns` |
| `--max-chars <n>` | 单字段字符上限，默认 4000，`0` 不限 |
| `--download-media <dir>` | 下载媒体并回填本地路径（按媒体归属微博逐个刷新临时 URL） |
| `--overwrite` | 下载时覆盖同名文件 |

### `tweet home`

`--max-id <上一页 maxId>` 翻旧页；`--since-id <数字 id>` 只取更新的（单页增量）；`--list-id`、`--fid`、`--refresh`、`--count`（上游固定 25，实测忽略）。

### `tweet search-profile <uid>`

`--q <关键词>`、`--page`、`--starttime`、`--endtime`，以及取值为 `0` / `1` 的开关 `--hasori` / `--hasret` / `--hastext` / `--haspic` / `--hasvideo` / `--hasmusic`。

### `media download <id>`

`-o/--out <dir>`（默认 `<pwd>/weibo-media`）、`--include pic,video,livephoto,gif,unknown`、`--concurrency`（默认 3，上限 8）、`--retries`（默认 2，`0` 允许）、`--timeout`、`--idle-timeout`、`--max-bytes`（默认 512MiB）、`--overwrite`、`--fail-fast`、`--dry-run`、`--referer`、`--refresh/--no-refresh`。

下载器用独立 CDN 客户端：只带微博 Referer，**不带 Cookie**。文件名 `<mblogId>-<两位序号>-<mediaId>.<ext>`，LivePhoto 的动态帧加 `-motion`，全部落在同一层目录；有失败时 `done` 事件给出 `errorsFile`。

### 流式命令（`*-stream`）

| flag | 说明 |
|---|---|
| `--max-pages <n>` / `--max-items <n>` | 双保险截断，按跨页去重后的条目计数 |
| `--since <date>` / `--until <date>` | 仅时间倒序的流支持：时间线、首页、转发、@我、历史评论、评论 / 点赞通知 |
| `--page` / `--max-id` / `--since-id` / `--cursor` | 起始游标，取自上一页响应的同名字段 |

评论按热度序、点赞、收藏不提供日期边界——条目顺序和操作时间不一致。

### `archive <uid>`

| flag | 说明 |
|---|---|
| `--uid-file <path>` | 批量归档，每行一个 uid，`#` 开头为注释 |
| `--reposts` / `--no-reposts` | 归档转发，默认开 |
| `--favorites` | 归档收藏（仅登录账号自身；单账号默认开，批量需显式） |
| `--likes` | 归档我赞过的 |
| `--comment-history` | 归档当前账号历史评论（仅登录账号自身） |
| `--images` / `--videos` | 图片墙 / 视频瀑布 |
| `--original-only` | 只归档原创 |
| `--date-slices` / `--no-date-slices` | mymblog 翻到底后用日期切片补齐，默认开 |
| `--source mymblog\|search` | 时间线数据源 |
| `--since <unix>` / `--until <date>` | 日期切片下界 / 范围归档终点 |
| `--incremental-since <date>` | 增量下界 |
| `--stop-at <mblogId>` | 遇到即停（不产出该条） |
| `--skip-pinned` | 跳过置顶 |
| `--state <path>` | 增量 / 进度状态文件 |
| `--checkpoint <path>` | 单账号 checkpoint 路径（默认 `.weibo-sdk-archive-<uid>.json`） |
| `--comments` + `--comment-pages <n>` | 把评论挂到 `tweet.comments` |
| `--concurrency` / `--max-retries` | 并发窗口 / 可重试错误的重试次数 |
| `--repost-policy` / `--comments-policy` | 子阶段失败策略 `abort\|skip\|retry` |

### `archive user <uid>`

范围归档的常用项：`-o/--out`、`--since` / `--until`、`--slice-days`、`--resume strict\|merge`、`--fresh`、`--merge`、`--force`、`--raw` / `--raw-out`、`--no-comments` / `--no-replies`、`--comment-order time\|hot`、`--max-comments` / `--max-comment-pages` / `--all-comments`、`--max-replies` / `--max-reply-pages` / `--all-replies`、`--max-reposts` / `--max-repost-pages`、`--concurrency` / `--delay` / `--burst`、`--fast`、`--log-format pretty\|ndjson\|silent`、`--no-progress`、`--quiet`。

### `archive merge`

`archive merge <文件或目录...> -o <out> [--force]`。纯本地：只读归档文件、合并且按 `mblogId` 去重，不联网、不读 Cookie。传目录时只取顶层合法 `*.json`，跳过不合法项并在 stderr 列出原因；输出文件本身会被排除。

## 输出形态

```bash
# JSON，接 jq
weibo user info 1111681197 --guest | jq '.name, .stats'
weibo tweet detail Rnzctqb28 --guest

# Markdown，直接读
weibo user info 1111681197 --guest --format markdown
weibo tweet comments Rnzctqb28 --guest --format markdown
weibo follow fans 1111681197 --guest --format markdown

# NDJSON，逐条处理
weibo media images 1111681197 --guest --max-items 20 | jq -c 'select(.event=="item") | .asset.url'

# 错误按 code 分支
if ! out=$(weibo tweet detail "$id" --guest 2>err.json); then
  jq -r '.code' err.json     # AUTH_SESSION_EXPIRED / API_NOT_OK / ...
fi
```
