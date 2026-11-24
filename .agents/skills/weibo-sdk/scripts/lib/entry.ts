import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { firstExecutable, isExecutable, which } from './exec.ts'

/** CLI 入口的四种形态，按能力与依赖从强到弱排列。 */
export type EntryMode = 'source' | 'dist' | 'bin' | 'bunx'

/** 一次解析的结果：用哪个入口、以什么方式启动。 */
export interface ResolvedEntry {
  mode: EntryMode
  /** 实际命令（bun / node / weibo-cli 可执行文件路径，或 `bun x` 时的 bun）。 */
  command: string
  /** 命令前的固定参数（`bun x -p <pkg> <bin>` 需要）。 */
  prefix: string[]
  /** 供 `--where` / `--doctor` 展示的入口描述。 */
  label: string
  /** 探测到的仓库根目录（未找到时 `undefined`）。 */
  repo?: string
  bun?: string
}

const PKG = '@chilfish/weibo-sdk'
const BIN = 'weibo-cli'

/** 判断目录是否为本仓库：`src/cli-bin.ts` 与 `package.json` 同时存在。 */
export function isRepo(dir: string): boolean {
  try {
    return statSync(join(dir, 'src', 'cli-bin.ts')).isFile() && statSync(join(dir, 'package.json')).isFile()
  }
  catch {
    return false
  }
}

/** 脚本自身所在目录向上 N 层（从 `scripts/` 到仓库根是 3 层）。 */
function ancestors(dir: string, depth = 3): string[] {
  const out: string[] = []
  let current = dir
  for (let index = 0; index < depth; index += 1) {
    current = dirname(current)
    if (current === dir || current === '')
      break
    out.push(current)
  }
  return out
}

/** 仓库候选顺序：显式环境变量 → 脚本祖先目录 → 当前目录 → 常见 clone 位置。 */
export function findRepo(scriptDir: string, cwd = process.cwd()): string | undefined {
  const home = homedir()
  const candidates = [
    process.env.WEIBO_SDK_HOME,
    ...ancestors(scriptDir),
    cwd,
    join(home, 'projects', 'weibo-sdk'),
    join(home, 'weibo-sdk'),
    '/workspace/projects/weibo-sdk',
  ]
  for (const candidate of candidates) {
    if (candidate !== undefined && isRepo(candidate))
      return resolve(candidate)
  }
  return undefined
}

/** bun 查找顺序：`WEIBO_BUN` → `PATH` → 常见安装位置。 */
export function findBun(): string | undefined {
  if (process.env.WEIBO_BUN !== undefined) {
    if (!isExecutable(process.env.WEIBO_BUN))
      throw new Error(`WEIBO_BUN 不可执行：${process.env.WEIBO_BUN}`)
    return process.env.WEIBO_BUN
  }

  const home = homedir()
  const fromPath = which('bun')
  if (fromPath !== undefined)
    return fromPath

  return firstExecutable([
    join(process.env.BUN_INSTALL ?? join(home, '.bun'), 'bin', 'bun'),
    join(home, '.bun', 'bin', 'bun'),
    join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WinGet', 'Links', 'bun'),
    '/usr/local/bin/bun',
    '/usr/bin/bun',
    '/opt/homebrew/bin/bun',
    join(home, '.local', 'bin', 'bun'),
  ])
}

/** bun 全局安装目录；`BUN_INSTALL` 优先。 */
function bunGlobalRoot(): string {
  const home = homedir()
  const install = process.env.BUN_INSTALL ?? join(home, '.bun')
  return join(install, 'install', 'global', 'node_modules', PKG)
}

/** bun 全局安装的构建产物：用 bun 直跑可绕开系统 node 版本过低的问题。 */
export function findInstalledDist(): string | undefined {
  const candidates = [
    join(bunGlobalRoot(), 'dist', 'cli-bin.mjs'),
    join(homedir(), '.bun', 'install', 'global', 'node_modules', PKG, 'dist', 'cli-bin.mjs'),
  ]
  return candidates.find(path => existsSync(path))
}

/** 已安装的全局 bin（npm / pnpm / bun 都可能把它链到不同位置）。 */
export function findInstalledBin(): string | undefined {
  const home = homedir()
  const fromPath = which(BIN)
  if (fromPath !== undefined)
    return fromPath

  return firstExecutable([
    join(process.env.BUN_INSTALL ?? join(home, '.bun'), 'bin', BIN),
    join(home, '.bun', 'bin', BIN),
    join(process.env.PNPM_HOME ?? '', BIN),
    join(process.env.APPDATA ?? '', 'npm', BIN),
    join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WinGet', 'Links', BIN),
    join(home, '.local', 'bin', BIN),
    '/usr/local/bin/weibo-cli',
    '/usr/bin/weibo-cli',
  ])
}

/**
 * 选择入口。
 *
 * 仓库 + `node_modules` 齐全时直跑源码（改代码时的主路径）；否则依次退回
 * bun 全局 dist → 全局 bin → `bun x`。装不了依赖也不影响读数据。
 */
export function resolveEntry(scriptDir: string, cwd = process.cwd()): ResolvedEntry {
  const repo = findRepo(scriptDir, cwd)
  const bun = findBun()

  if (repo !== undefined && existsSync(join(repo, 'node_modules'))) {
    if (bun === undefined) {
      throw new Error(
        '找不到 bun，无法直跑仓库源码。安装：curl -fsSL https://bun.sh/install | bash'
        + '（Windows: irm bun.sh/install.ps1 | iex），或用 WEIBO_BUN 指定路径。',
      )
    }
    return {
      mode: 'source',
      command: bun,
      prefix: [join(repo, 'src', 'cli-bin.ts')],
      label: `source（bun 直跑 ${join(repo, 'src', 'cli-bin.ts')}）`,
      repo,
      bun,
    }
  }

  const dist = bun === undefined ? undefined : findInstalledDist()
  if (bun !== undefined && dist !== undefined) {
    return {
      mode: 'dist',
      command: bun,
      prefix: [dist],
      label: `dist（bun 跑全局安装的 ${dist}）`,
      ...(repo === undefined ? {} : { repo }),
      bun,
    }
  }

  const bin = findInstalledBin()
  if (bin !== undefined) {
    return {
      mode: 'bin',
      command: bin,
      prefix: [],
      label: `bin（已安装的 ${bin}）`,
      ...(repo === undefined ? {} : { repo }),
      ...(bun === undefined ? {} : { bun }),
    }
  }

  if (bun !== undefined) {
    return {
      mode: 'bunx',
      command: bun,
      prefix: ['x', '-p', PKG, BIN],
      label: `bunx（bun x -p ${PKG} ${BIN}）`,
      ...(repo === undefined ? {} : { repo }),
      bun,
    }
  }

  throw new NoEntryError(repo)
}

/** 完全没有可用入口；附上三条自装路径。 */
export class NoEntryError extends Error {
  public readonly repo?: string

  public constructor(repo?: string) {
    super('没有可用的 weibo-cli 入口')
    this.name = 'NoEntryError'
    this.repo = repo
  }
}

/** 给用户的安装建议（与 `NoEntryError` 一起输出）。 */
export function installHint(): string {
  return [
    '任选一种：',
    '  1) 全局安装（推荐）',
    '       npm i -g @chilfish/weibo-sdk',
    '       bun add -g --backend=copyfile @chilfish/weibo-sdk',
    '  2) 临时运行',
    `       npx -p ${PKG} ${BIN} whoami --guest`,
    `       bunx -p ${PKG} ${BIN} whoami --guest`,
    '  3) 源码直跑',
    '       gh repo clone Chilfish/weibo-sdk "$HOME/projects/weibo-sdk"',
    '       cd "$HOME/projects/weibo-sdk" && pnpm install --frozen-lockfile',
  ].join('\n')
}

export { PKG, BIN }
