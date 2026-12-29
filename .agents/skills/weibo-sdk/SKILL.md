---
name: weibo-sdk
description: 读取、归档微博公开数据（用户资料、时间线、单条微博上下文、评论、转发、点赞者、收藏、媒体下载、热搜超话），或给 weibo-sdk 新增逆向端点。读数据默认用已安装的 weibo-cli；改源码或加端点时用仓库自带启动器直跑本地源码。当任务提到微博数据、weibo-cli、weibo-sdk、拉微博、微博归档、首页最新微博、这条微博在说什么、tweet context 时使用。
license: MIT
compatibility: 读数据需要一个可用的 weibo-cli 入口（全局安装或仓库自带启动器）。源码模式需要 bun 1.1+ 与 pnpm 装好的 node_modules，并需要网络。
metadata:
  author: Chilfish
  version: "3.0"
---

# weibo-sdk：读取与归档微博数据

这个技能做两件事：用 `weibo-cli` 读微博数据，以及在本仓库里改代码、加逆向端点。CLI 与 SDK 共用同一套 Service，命令输出默认 JSON。

## 先分清任务

- **读数据**（查微博、拉时间线、下载图片、归档账号）：用 `weibo-cli`，不需要仓库和依赖。
- **改 SDK、修端点、跑测试、写脚本**：用仓库启动器 `scripts/weibo.ts`，它以 bun 直跑 `src/cli-bin.ts`。

只做只读。不新增发帖、点赞、转发、评论、关注等写接口。私信、仅粉丝可见、付费内容不在范围内。媒体 URL 是短期签名地址，归档时要及时下载。

## 入口

按顺序找，命中即用：

```bash
weibo-cli --version                                       # 全局 bin（npm / pnpm / bun）
node .agents/skills/weibo-sdk/scripts/weibo.ts --where     # 仓库启动器实际用的入口
npx -p @chilfish/weibo-sdk weibo-cli --version             # 临时调用
bunx -p @chilfish/weibo-sdk weibo-cli --version
```

包名是 `@chilfish/weibo-sdk`，可执行名是 `weibo-cli`。npm 上的 `weibo-cli` 是另一个包，跨包调用必须用 `-p` 指定本包。`bunx weibo-cli` 走当前项目的 `node_modules/.bin`，要求项目已装本包。

安装全局 bin：

```bash
npm i -g @chilfish/weibo-sdk
bun add -g --backend=copyfile @chilfish/weibo-sdk
```

### 仓库启动器

`.agents/skills/weibo-sdk/scripts/weibo.ts` 在任何目录都能调用，自己推断仓库位置：

```bash
node .agents/skills/weibo-sdk/scripts/weibo.ts whoami --guest
node .agents/skills/weibo-sdk/scripts/weibo.ts tweet context <mblogId> --comments 5
node .agents/skills/weibo-sdk/scripts/weibo.ts --doctor        # 入口 / 依赖 / bun 缓存 / 登录态
node .agents/skills/weibo-sdk/scripts/weibo.ts --doctor --net  # 额外联网探测访客身份
node .agents/skills/weibo-sdk/scripts/weibo.ts --where         # 打印实际入口
```

它用 TypeScript 写成，`node`（23.6+ 原生剥离类型）与 `bun` 都能直接执行。行为：

- 入口顺序：仓库源码 + `node_modules` → bun 全局 `dist/cli-bin.mjs` → 全局 `weibo-cli` → `bun x -p @chilfish/weibo-sdk weibo-cli`。
- 仓库位置：`WEIBO_SDK_HOME` → 脚本祖先目录 → 当前目录 → `~/projects/weibo-sdk`。
- bun 位置：`WEIBO_BUN` → `PATH` → `~/.bun/bin` → WinGet Links / `/usr/local/bin` / Homebrew。
- 不切换 cwd。CLI 的 `.env` 默认是 `<pwd>/.env`，与启动器位置无关。
- `WEIBO_ENV_FILE` 在没显式传 `--env-file` 时补上。
- Windows 下按 `.exe` 找 bun，并在真终端里把代码页切到 UTF-8，避免中文乱码。
- 退出码透传 CLI；找不到任何入口时 64，并打印三条安装路径。
- `--help` 是启动器自己的帮助；透传 CLI 帮助用 `weibo -- --help`。
- 模块划分：`scripts/weibo.ts` + `scripts/lib/{entry,exec,doctor}.ts`。

## 确认身份

```bash
weibo whoami            # Cookie 有效时输出当前账号
weibo whoami --guest    # 只给访客 token 元信息，退出码 0
weibo capabilities      # 每个能力的 auth / 分页 / 是否账号级
```

没有 Cookie 也能读公开数据：`auth: 'auto'` 在缺少 Cookie 时自动走访客。显式指定用 `--guest`。

`auto` 不会在 Cookie 过期后静默降级——两者能读到的范围不同，静默降级等于给调用方不完整的数据。

Cookie 只从 `.env` 读（默认 `<pwd>/.env`，或 `--env-file`，或 `-c/--cookie` 临时覆盖），**不读 shell 环境变量**，避免旧值遮蔽新值。`WEIBO_COOKIE` 可以是 header 串、Netscape `cookies.txt` 路径，或内容为 header 串的文本文件路径。

## 取数

```bash
weibo user info <uid> --guest
weibo user timeline <uid> --guest                        # 访客只有首屏，带 partial: true
weibo user timeline-stream <uid> --guest --max-items 10  # NDJSON，可截断
weibo tweet detail <mblogId> --guest
weibo tweet comments <mblogId> --guest --flow 1          # 0=热度 1=时间
weibo tweet comments-stream <mblogId> --max-pages 3
weibo tweet reposts <mblogId> --guest
weibo tweet likers <mblogId> --guest                     # 字母 id 会自动解析成数字 mid
weibo media images <uid> --guest --max-items 5           # NDJSON asset 流
weibo media download <mblogId> -o <dir>                  # 真下载，带重试 / 原子落盘 / 失败清单
weibo topic stream --keyword 游戏 --guest
weibo tweet home --since-id <数字id>                      # 首页增量，需要 Cookie
```

`<mblogId>` 接受 mblogId、数字 mid 或微博状态 URL（`https://weibo.com/<uid>/<mblogid>`、`https://m.weibo.cn/status/<mid>`），SDK 统一归一化。

普通查询命令默认输出两空格缩进的 JSON，`-stream` 命令输出 NDJSON（每行一个 `progress` / `item` / `done` 事件），都能直接接 `jq`。需要给人读时加 `--format markdown`（或 `-f md`），默认仍是 JSON，管道行为不变。支持该 flag 的命令：`whoami`、`user info|timeline|mentions|groups|mblog-groups`、`tweet detail|comments|replies|reposts|likers|home|longtext|enrich|search-profile`、`follow list|fans|my`、`like list`、`favorite list`、`notification comments|likes`、`topic cates|list`、`trends`、`media albums`；`tweet context` 默认 Markdown。

完整命令树与 flag 见 [references/cli.md](references/cli.md)。

## 理解一条微博

```bash
weibo tweet context <mblogId> --guest
weibo tweet context <mblogId> -f json --comments 5
weibo tweet context <mblogId> --download-media ./weibo-media   # 回填本地路径
```

这是本仓库最有价值的投影，优先用它，不要自己拼 `detail`：

- 明确区分「当前作者的正文」和「转发的原微博」。转发的 `text` 常常只是「转发微博」，信息全在原微博里。
- 每个媒体带归属（`owner.relation` 为 `self` / `quoted`）、临时签名 URL、封面、时长、尺寸、比例，并给出该用哪条命令下载。原微博的媒体要用原微博的 mblogId 下，`--download-media` 会自动这么做。
- `unknowns` 列出缺口（图片没有画面描述、视频没有字幕、评论只是抽样）；`hints` 给出 `quoted_post:author_is_not_the_poster`、`no_text:content_is_in_media_only` 这类确定性提醒。
- 不调用任何 LLM。OCR、视觉描述、视频转写由调用方自己补。

先读 Markdown 里的「谁发的 / 说了什么 / 转发的原微博 / 配了什么」，再看 `unknowns` 判断是否真的要打开图片；需要时用回填的本地路径直接读。

## 归档

两条路径，按目标选：

```bash
# 镜像流：时间线 + 日期切片 + 转发 + 收藏 + 媒体，NDJSON + checkpoint
weibo archive <uid> --images --state .weibo-archive-state.json
weibo archive --uid-file uids.txt --state .weibo-archive-state.json
weibo archive <uid> --incremental-since 2026-01-01 --stop-at <mblogId> --skip-pinned

# 范围归档：输出单个 ArchiveFile，逐条补详情 / 长文 / 评论 / 楼中楼
weibo archive user <uid> --since 2026-01-01 --until 2026-03-31 -o ./weibo-archive.json
weibo archive merge a.json b.json -o ./merged.json      # 纯本地合并
weibo archive merge ./archives -o ./merged.json         # 合并目录下顶层合法 *.json
```

- `item.source` ∈ `timeline` / `repost` / `favorite` / `like` / `comment` / `image` / `video`；媒体在 `item.asset`，图片项可能没有 `item.tweet`。
- 续跑是 **at-least-once**：checkpoint 记录最后一条完整处理的项，中断重跑可能重复边界 1 条；图片墙与视频瀑布按整页回写游标，会重放整页。按 `mblogId`（媒体按 `asset.id`）幂等去重。
- `includeFavorites` / `includeCommentHistory` 是**账号级**数据，只能读 Cookie 对应的登录账号；归档别人时传这些会 `CONFIG_INVALID`。
- 访客模式直接 `CONFIG_INVALID`：匿名只有首屏，无法保证完整。
- `archive user` 默认补一级评论和楼中楼，各翻 2 页；`--all-comments` / `--all-replies`（或 `--max-*-pages 0`）才拉完。`--no-comments` / `--no-replies` 关闭，`--reposts` 额外拉转发。
- 进度在 `<out>.slices/`，重跑同一命令续跑；范围或选项变了加 `--resume merge`（保留已有记录、按新范围重新枚举），`--fresh` 重来。大账号用 `--fast` 提速，或按日期分段跑最后 `archive merge`。
- `archive merge` 只吃本地文件或目录，不跑抓取、不读 Cookie。

SDK 侧对应 `sdk.archive.streamArchive()` / `streamUsersArchive()` 与 `sdk.userArchive.run()` / `.stream()`。产物结构见 [references/sdk.md](references/sdk.md)。

## 写 SDK 脚本（源码模式）

仓库内脚本直接用包名（`tsconfig.json` 的 paths 指向 `src/index.ts`）：

```ts
import { WeiboSDK } from '@chilfish/weibo-sdk'
```

仓库外用绝对路径 import `src/index.ts`，用 `bun script.ts` 执行：

```ts
import { WeiboSDK } from '/path/to/weibo-sdk/src/index.ts'

const sdk = new WeiboSDK({ auth: 'guest' })      // 或 { cookie }

for await (const t of sdk.tweets.streamByUserId('1111681197', { maxPages: 1 }))
  console.log(t.mblogId, t.text)

const ctx = await sdk.tweets.context('Rnzctqb28', { comments: 5 })
ctx.post.text      // 只含当前作者本人发言
ctx.quoted?.media  // 原微博的媒体
ctx.unknowns
```

### 自定义 transport 与插件

需要换 HTTP 实现（Worker / Edge / 测试替身）或加缓存、日志、指标时，用构造配置，不要改核心：

```ts
import { fetchTransport, WeiboSDK } from '@chilfish/weibo-sdk'

const sdk = new WeiboSDK({
  cookie,
  transport: fetchTransport({ fetch: myFetch }),
  plugins: [
    { name: 'metrics', apiVersion: 1, enforce: 'post', observe: event => metrics.push(event) },
    { name: 'headers', apiVersion: 1, hooks: { beforeRequest: ctx => { ctx.headers['x-client'] = 'app' } } },
  ],
})
```

插件在构造期组装，按 `pre → normal → post` 排序；同名或 `apiVersion !== 1` 直接 `CONFIG_INVALID`。`transport` 中间件可缓存 / mock / 熔断 / 签名；`beforeRequest` / `afterResponse` / `beforeRetry` / `onError` 可改请求、重试延迟或终态错误；`observe` 只读且吞异常。默认仍是 axios，`new WeiboSDK({})` 零配置行为不变。完整契约见 `website/reference/plugins.md`，离线示例见 `pnpm play plugins`。

### 新增或修正端点

1. 先验证真实行为。用 `weibo-browser-debug` 技能（`.agents/skills/weibo-browser-debug/SKILL.md`）：优先复用已登录的 Chrome（OpenCLI browser bridge，手册见 `docs/engineering/opencli-browser-bridge.md`）或 `capture/`，在页面内用 `fetch(..., { credentials: 'include' })` 复放接口。
2. 至少抓两种变体（正常页、空页、边界值或不同账号）。脱敏后放进 `tests/fixtures/raw/`。
3. 在 `scripts/validate-fixtures.ts` 的 `FIXTURE_RULES` 和 `tests/fixtures/raw/INDEX.md` 登记。
4. 在 `src/services/endpoints/<domain>.ts` 定义 `argsSchema`、`schema`、`buildResource`、`okPolicy` 和 `auth`，用 `defineEndpoint()` 包装。`auth` 默认 `cookie`；只有亲自用访客 token 验证过可读的端点才标 `guest`。
5. 在 Service 中调用 `this.request(spec, args)`；归一化逻辑放 `src/models/data/`。
6. 同步添加 CLI 子命令与 unit / component 测试，并在 `src/capabilities.ts` 登记能力。
7. 跑 `pnpm run typecheck && pnpm run lint && pnpm test && pnpm run validate:fixtures`。

## 分页

| 游标 | 端点 |
|---|---|
| `page` | mymblog、likes、favorites、followings/fans、reposts、likers、topics |
| `max_id` | comments、comment history、mentions、notifications、首页 Feed（`maxId`） |
| `since_id` | 图片墙 / 相册；首页 Feed 仅做增量过滤 |
| `cursor` | 视频瀑布 |

所有 `stream*` 支持 `maxPages` / `maxItems`（CLI `--max-pages` / `--max-items`，按跨页去重后的产出计数）。时间倒序的流额外支持 `since` / `until`（`--since` / `--until`，接受 `YYYY-MM-DD`、`YYYYMMDD` 或 unix 秒）：用户时间线、首页 Feed、转发、@我、历史评论、评论通知、点赞通知。评论、点赞、收藏不提供日期边界——条目顺序和操作时间不一致。

首页 Feed 的 `total_number` 是约 2000 的上限值，不代表剩余条数；`since_id` 不是翻页游标。

## 错误

按 `code` 判断，不要匹配文案。错误以单行 JSON 写到 stderr，退出码非 0。

| `code` | 含义 | 处理 |
|---|---|---|
| `AUTH_SESSION_EXPIRED` | Cookie 缺失或过期（含登录重定向、HTML 登录页、`retcode=6102`），或该能力要求 Cookie | 看 `context.requiredAuth` / `context.detectedBy`；为 `cookie` 就换 Cookie 或改用访客可读的能力，重试无意义 |
| `CONFIG_INVALID` | 参数或配置非法（Cookie 路径不存在、访客访问不可用能力、访客请求第 2 页、未知 flag） | 修参数，不要重试 |
| `RESUME_MISMATCH` | 续跑配置与 journal 不一致 | 用原参数，或 `--resume merge`，或 `--fresh` |
| `RATE_LIMITED` | HTTP 432 / 429 风控 | 停并发、退避；SDK 已自动重试，不要绕过 |
| `UPSTREAM_REJECTED` | 上游 4xx 拒绝 | 不可重试，看 `context` 里的状态码与端点 |
| `API_NOT_OK` | 上游 `ok != 1`（微博不存在、权限不足等） | 看 `context.message` / `error_code` |
| `API_BAD_RESPONSE` | schema 校验失败，或非登录的 HTML / 风控页、非登录重定向 | 抓新响应放宽 schema，别用 `.strict()` 锁死；登录页应归为 `AUTH_SESSION_EXPIRED` |
| `NET_TIMEOUT` / `NET_REQUEST_FAILED` | 网络层 | 可重试；沙箱里注意 DNS |

## 访客能力边界

- 完整可用：用户资料、单条微博、长文、评论、楼中楼、转发、点赞者、图片墙、视频、相册、超话、热搜、媒体下载。
- 只有第一页：用户时间线、点赞、关注、粉丝（`partial: true`；请求第 2 页报 `CONFIG_INVALID`）。
- 不可用：首页关注时间线、日期搜索、收藏、通知、@我、历史评论、微博分组、公开搜索 → `AUTH_SESSION_EXPIRED`。
- 归档不可用 → `CONFIG_INVALID`。
- 判断依据是 `weibo capabilities` 的 `auth` / `guestPagination` / `guestNote`，不要凭印象。

## 示例

**「这条微博在说什么？图里是什么？」**

```bash
weibo tweet context Rnzctqb28 --comments 5 --download-media ./weibo-media
```

**「把这个账号的微博和图片存下来」**

```bash
weibo archive 1111681197 --images --state .weibo-state.json
```

把流里的 `item.checkpoint` 落盘，下次带同一个 `--state` 自动续传。

**「把这个账号某段时间的微博连评论一起存成一个文件」**

```bash
weibo archive user 1111681197 --since 2026-01-01 --until 2026-03-31 -o ./weibo-archive.json
```

**「拉首页最新微博并增量保存」**

```bash
weibo tweet home                              # 拿第一页和 maxId
weibo tweet home --since-id <最新的数字 id>    # 下次只取更新的
weibo tweet home --max-id <maxId>             # 往旧翻
```

增量只请求一页（首页固定 25 条），`since_id` 不是翻页游标。

## 故障排除

- 所有命令都报 `AUTH_SESSION_EXPIRED`，但明明有 `.env` → 确认在**有 `.env` 的目录**里执行，或显式 `--env-file` / `-c`。`--guest` 会完全忽略 Cookie，别混用。
- 安装后 import 报 `ERR_UNKNOWN_FILE_EXTENSION` 或文件名带 `.0002` → proot 下的 bun 缓存坏了，清缓存后用 `--backend=copyfile` 重装。
- `weibo --help` 输出的是启动器帮助 → 透传 CLI 帮助要用 `weibo -- --help`。
- 首页 Feed 翻页重复或只给一页 → `since_id` 不是翻页游标，旧页用 `maxId`，并按 `mblogId` 去重。
- `pnpm test` 打了真实网络 → `.env` 里混进了 `WEIBO_E2E`，它只该由 `vitest.e2e.config.ts` 设置。

更细的排查（proot、Git Bash、doctor 各字段含义）见 [references/troubleshooting.md](references/troubleshooting.md)。

## 参考

- [references/cli.md](references/cli.md) — 完整命令树、分组、常用 flag、输出形态。
- [references/sdk.md](references/sdk.md) — 构造选项、服务与方法、领域模型（`ITweet` / `IUser` / `ITweetContext`）、归档产物。
- [references/troubleshooting.md](references/troubleshooting.md) — 运行环境、入口自检、常见故障。
- 仓库文档：`website/cli/index.md`、`docs/engineering/cli-architecture.md`、`docs/engineering/technical-spec.md`、`website/reference/plugins.md`、`docs/engineering/endpoint-authoring.md`、`website/reference/troubleshooting.md`、`docs/postmortem/README.md`（写码前必读高频雷区）。
