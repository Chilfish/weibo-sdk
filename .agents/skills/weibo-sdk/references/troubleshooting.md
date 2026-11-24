# 运行环境与故障排除

## 环境要求

| 项 | 要求 |
|---|---|
| Node.js | `weibo-cli` 要求 >= 20.16；低于此版本启动时直接提示升级 |
| bun | 源码模式与 `bunx` 调用需要 1.1+；`--backend=copyfile` 安装需要较新的 bun |
| 网络 | 读数据必须能访问 `weibo.com` / `m.weibo.cn` / `weibo.cn` 与媒体 CDN |
| 平台 | Linux / macOS / Windows（pwsh、Git Bash、MSYS2 均可）；Termux / proot 有额外注意事项 |

## 启动器自检

```bash
node .agents/skills/weibo-sdk/scripts/weibo.ts --doctor
node .agents/skills/weibo-sdk/scripts/weibo.ts --doctor --net
node .agents/skills/weibo-sdk/scripts/weibo.ts --where
```

`--doctor` 每行的含义：

| 行 | 含义 |
|---|---|
| `mode` | 当前选中的入口：`source`（仓库源码）/ `dist`（bun 全局构建产物）/ `bin`（已安装的 weibo-cli）/ `bunx`（临时下载） |
| `repo` | 探测到的仓库根；`未找到` 表示只会用已安装的入口 |
| `bun` / `node` / `platform` | 工具链版本与平台 |
| `deps` | 源码模式是否已装好 `node_modules`；`MISSING` 时已自动回退到已安装入口 |
| `cli` | 当前入口的 `--version` 输出 |
| `bun cache` | 是否发现 `.l2s.*` 残留（proot 下的已知缓存损坏） |
| `cookie` | `.env` 是否存在、是否含 `WEIBO_COOKIE`（只判断有没有，不打印值） |
| `guest` | 仅在 `--net` 时出现：联网跑一次 `whoami --guest` 确认链路 |

退出码：全部检查通过为 0；发现 bun 缓存残留、或 `--net` 探测失败时为 1。

## 常见故障

### 安装后 import 报 `ERR_UNKNOWN_FILE_EXTENSION`，或文件名带 `.0002`

Termux / proot 使用 `link2symlink`。bun 在该环境把安装缓存写成 `.l2s.<name>NNNN` 备份文件，安装退出码是 0，加载包时才报错。

```bash
rm -rf ~/.bun/install/cache
bun add -g --backend=copyfile @chilfish/weibo-sdk
```

顺序很重要：缓存已污染时 `--backend=copyfile` 会把坏软链原样复制过去，必须先清缓存再装。

### `weibo-cli` 不在 `PATH`

依次尝试：`npx -p @chilfish/weibo-sdk weibo-cli ...`（走 node）、`bunx -p @chilfish/weibo-sdk weibo-cli ...`（走 bun）、或直接用仓库启动器——它会自己找到入口。

### 系统 Node 版本过低

`weibo-cli` 启动时会检查 `engines.node` 并提示升级地址。如果 bun 可用，启动器会优先用 bun 跑 bun 全局安装的 `dist/cli-bin.mjs`，绕开系统 node。

### Git Bash / MSYS2 下中文乱码

启动器在真终端里会执行 `chcp.com 65001`。若仍有乱码，确认不是在管道里（管道不切代码页，输出应按 UTF-8 处理）。

### `WeiboSDK` 分支里的脚本报 CRLF 错误

TS 启动器不再受此影响。若你自己写了 `.sh` 包装，仓库已有 `.gitattributes`：`*.sh text eol=lf`；也可以用 `git config core.autocrlf input` 或 `dos2unix` 修单个文件。

### 一切命令都报 `AUTH_SESSION_EXPIRED`，但明明有 `.env`

先在**有 `.env` 的目录**里执行（默认 `<pwd>/.env`），或显式 `--env-file` / `WEIBO_ENV_FILE` / `-c`。`--guest` 会完全忽略 Cookie，别与登录态混用。

### `weibo --help` 只看到启动器帮助

启动器自己占用 `--help` / `-h` / `--where` / `--doctor`。透传 CLI 帮助用 `weibo -- --help`。

### 首页 Feed 翻页重复，或只给一页

`since_id` 不是翻页游标。翻旧页用响应里的 `maxId`，增量才用 `sinceId`；跨页按 `mblogId` 去重。

### `pnpm test` 打了真实网络

`.env` 里混进了 `WEIBO_E2E`。它只该由 `vitest.e2e.config.ts` 设置，真实 E2E 还要 `WEIBO_COOKIE`；访客 E2E 用 `WEIBO_GUEST_E2E=1` 从 shell 开。

### 媒体下载全部失败

媒体走独立 CDN 客户端，只带 Referer、不带 Cookie。若返回 403 / 404 / 410，SDK 默认会重新拉一次微博换新 URL（`refreshExpired: true`，每条微博最多一次）。签名 URL 有效期很短，归档要及时下载。
