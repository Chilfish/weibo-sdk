/**
 * weibo — 技能自带的 CLI 启动器（TypeScript 版，替代原 `weibo.sh`）。
 *
 *   node .agents/skills/weibo-sdk/scripts/weibo.ts whoami --guest
 *   node .agents/skills/weibo-sdk/scripts/weibo.ts --where
 *   node .agents/skills/weibo-sdk/scripts/weibo.ts --doctor [--net]
 *
 * 入口顺序：仓库源码（`bun src/cli.ts`）→ bun 全局 `dist/cli-bin.mjs` →
 * 已安装的 `weibo-cli` → `bun x -p @chilfish/weibo-sdk weibo-cli`。
 *
 * 之所以用 TS 而不是 bash：入口探测、Windows 后缀、`.cmd` 转发、doctor
 * 这些逻辑在 shell 里既难读也难改，Node 22+ 可直接执行本文件，无需构建。
 */
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { doctor } from './lib/doctor.ts'
import { installHint, NoEntryError, resolveEntry } from './lib/entry.ts'
import { ensureUtf8Console, execInherit } from './lib/exec.ts'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))

const USAGE = `weibo — 读取微博数据的便携入口（源码与已安装 CLI 自动切换）

  weibo <命令> [参数...]   透传给 weibo-cli，例如 weibo tweet context <mblogId> --guest
  weibo --where            打印实际使用的入口
  weibo --doctor           环境自检（入口 / 依赖 / bun 缓存 / 登录态）
  weibo --doctor --net     自检并联网探测访客身份
  weibo --help             本帮助；透传 CLI 帮助用 weibo -- --help`

function main(argv: string[]): never {
  ensureUtf8Console()

  let entry: ReturnType<typeof resolveEntry>
  try {
    entry = resolveEntry(SCRIPT_DIR)
  }
  catch (error) {
    if (error instanceof NoEntryError) {
      console.error(`weibo: 没有可用的 weibo-cli 入口。\n${installHint()}`)
      process.exit(64)
    }
    console.error(`weibo: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(64)
  }

  const [first, ...rest] = argv

  if (first === undefined || first === '--help' || first === '-h') {
    console.error(USAGE)
    process.exit(0)
  }

  if (first === '--where') {
    console.error(`mode=${entry.mode}\nrepo=${entry.repo ?? ''}\nbun=${entry.bun ?? ''}\ncli=${[entry.command, ...entry.prefix].join(' ')}`)
    process.exit(0)
  }

  if (first === '--doctor' || first === 'doctor') {
    const report = doctor(entry, { network: rest.includes('--net') })
    console.error(report.lines.join('\n'))
    process.exit(report.problems === 0 ? 0 : 1)
  }

  // WEIBO_ENV_FILE 只在用户没显式传 --env-file 时补上，保留 CLI 自己的 <pwd>/.env 默认值。
  const args = [...rest]
  const envFile = process.env.WEIBO_ENV_FILE
  if (envFile !== undefined && envFile !== '' && !args.some(arg => arg === '--env-file' || arg.startsWith('--env-file=')))
    args.push('--env-file', envFile)

  // 关键：不切换 cwd。CLI 的默认 .env 是 <pwd>/.env，
  // bun 从 src/cli.ts 向上找 node_modules，两件事互不影响。
  execInherit(entry.command, [...entry.prefix, first, ...args])
}

main(process.argv.slice(2))
