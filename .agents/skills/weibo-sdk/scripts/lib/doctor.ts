import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { capture } from './exec.ts'
import type { ResolvedEntry } from './entry.ts'

/** `--doctor` 的检查结果：每行一段说明，`problems` 决定退出码。 */
export interface DoctorReport {
  lines: string[]
  problems: number
}

/** `.env` 里的 Cookie 状态（只看有没有，不读值）。 */
export function inspectEnvFile(path: string): { exists: boolean, hasCookie: boolean } {
  if (!existsSync(path))
    return { exists: false, hasCookie: false }
  return {
    exists: true,
    hasCookie: /^[ \t]*WEIBO_COOKIE[ \t]*=/m.test(readFileSync(path, 'utf8')),
  }
}

/** bun 安装缓存里的 `.l2s.*` 残留（proot / link2symlink 下会写坏）。 */
function findCacheResidue(dir: string): string | undefined {
  if (!existsSync(dir))
    return undefined
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()!
    let names: string[]
    try {
      names = readdirSync(current)
    }
    catch {
      continue
    }
    for (const name of names) {
      if (name.includes('.l2s'))
        return join(current, name)
      const child = join(current, name)
      try {
        if (statSync(child).isDirectory())
          stack.push(child)
      }
      catch {
        // 权限不足或符号链接失效：跳过。
      }
    }
  }
  return undefined
}

/** 造一次探测命令：入口命令 + 前缀 + CLI 参数。 */
function probe(entry: ResolvedEntry, args: string[]) {
  return capture(entry.command, [...entry.prefix, ...args])
}

/** 生成自检报告（不联网时只做本地检查）。 */
export function doctor(entry: ResolvedEntry, options: { cwd?: string, network?: boolean } = {}): DoctorReport {
  const cwd = options.cwd ?? process.cwd()
  const lines: string[] = []
  let problems = 0

  lines.push(`mode      : ${entry.label}`)
  lines.push(`repo      : ${entry.repo ?? '未找到'}`)
  lines.push(`bun       : ${entry.bun === undefined ? '未找到' : `${entry.bun}（${capture(entry.bun, ['--version']).stdout.trim() || '?'}）`}`)
  lines.push(`node      : ${process.version}`)
  lines.push(`platform  : ${process.platform} / ${process.arch}`)

  if (entry.repo === undefined) {
    lines.push('deps      : 跳过（没有本地仓库）')
  }
  else if (existsSync(join(entry.repo, 'node_modules'))) {
    lines.push('deps      : ok（node_modules 存在）')
  }
  else {
    lines.push('deps      : MISSING，源码模式需要 pnpm install --frozen-lockfile')
    lines.push('            当前已回退到已安装的入口，读数据不受影响')
  }

  const version = probe(entry, ['--version'])
  lines.push(`cli       : ${version.stdout.trim() || version.stderr.trim() || '?'}`)

  const cacheDir = join(process.env.BUN_INSTALL ?? join(homedir(), '.bun'), 'install', 'cache')
  const residue = findCacheResidue(cacheDir)
  if (residue !== undefined) {
    lines.push(`bun cache : 发现 .l2s.* 残留（${residue}）`)
    lines.push(`            修复：rm -rf "${cacheDir}" && bun install --global --backend=copyfile @chilfish/weibo-sdk`)
    problems += 1
  }
  else {
    lines.push(`bun cache : ok（${cacheDir}）`)
  }

  const envFile = process.env.WEIBO_ENV_FILE ?? join(cwd, '.env')
  const env = inspectEnvFile(resolve(cwd, envFile))
  if (!env.exists)
    lines.push(`cookie    : 没有 .env（${envFile}），默认走访客；要登录态就建 .env 或传 --cookie`)
  else if (env.hasCookie)
    lines.push(`cookie    : .env 里有 WEIBO_COOKIE（${envFile}）`)
  else
    lines.push(`cookie    : .env 存在但没有 WEIBO_COOKIE，会走访客（${envFile}）`)

  if (options.network !== true) {
    lines.push('guest     : 未探测（--doctor --net 可联网自检）')
    return { lines, problems }
  }

  const guest = probe(entry, ['whoami', '--guest'])
  if (guest.status === 0 && guest.stdout.includes('"auth": "guest"')) {
    lines.push(`guest     : ok ${guest.stdout.replace(/\s+/g, ' ').slice(0, 160)}`)
  }
  else {
    lines.push(`guest     : FAIL ${`${guest.stdout}${guest.stderr}`.replace(/\s+/g, ' ').slice(0, 400)}`)
    problems += 1
  }
  return { lines, problems }
}
