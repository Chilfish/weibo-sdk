import { spawnSync } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'

/** 当前平台是否为 Windows（决定可执行后缀与 `.cmd` 的调用方式）。 */
export const isWindows = process.platform === 'win32'

/** Windows 上按优先级尝试的后缀；空串兜底（shim 常常不带后缀）。 */
const WINDOWS_SUFFIXES = ['.exe', '.cmd', '.bat', '']

/** 文件存在且可执行；Windows 没有 X 位，只判断是普通文件。 */
export function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile())
      return false
    if (!isWindows)
      accessSync(path, constants.X_OK)
    return true
  }
  catch {
    return false
  }
}

/** 在 `PATH` 里查找可执行文件，命中即返回绝对路径。 */
export function which(name: string): string | undefined {
  const suffixes = isWindows && !name.includes('.') ? WINDOWS_SUFFIXES : ['']
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir === '')
      continue
    for (const suffix of suffixes) {
      const candidate = join(dir, name + suffix)
      if (isExecutable(candidate))
        return candidate
    }
  }
  return undefined
}

/** 返回第一个存在的可执行文件。 */
export function firstExecutable(candidates: ReadonlyArray<string | undefined>): string | undefined {
  for (const candidate of candidates) {
    if (candidate !== undefined && isExecutable(candidate))
      return candidate
  }
  return undefined
}

/** Windows 控制台默认 GBK 代码页会把 UTF-8 中文打成乱码；仅在真终端里切一次。 */
export function ensureUtf8Console(): void {
  if (!isWindows || !process.stdout.isTTY)
    return
  spawnSync('chcp.com', ['65001'], { stdio: 'ignore' })
}

/** 需要经过 `cmd.exe` 才能执行的脚本后缀（Node 不能直接 spawn）。 */
function needsShell(path: string): boolean {
  return isWindows && /\.(?:cmd|bat)$/i.test(path)
}

function quoteForCmd(value: string): string {
  return /[\s"&|<>^]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
}

/**
 * 用继承的 stdio 执行子进程，并把退出码透传给当前进程。
 *
 * 子进程收到 Ctrl+C 时直接结束父进程，避免脚本吞掉中断信号。
 */
export function execInherit(command: string, args: readonly string[]): never {
  const [file, argv] = needsShell(command)
    ? [process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', [command, ...args].map(quoteForCmd).join(' ')] as const]
    : [command, args]

  const result = spawnSync(file, [...argv], { stdio: 'inherit' })
  if (result.error)
    throw result.error
  process.exit(result.status ?? 1)
}

/** 捕获子进程输出（用于自检探测，不写终端）。 */
export function capture(command: string, args: readonly string[]): { status: number, stdout: string, stderr: string } {
  const [file, argv] = needsShell(command)
    ? [process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', [command, ...args].map(quoteForCmd).join(' ')] as const]
    : [command, args]

  const result = spawnSync(file, [...argv], { encoding: 'utf8' })
  return {
    status: result.status ?? 1,
    stdout: (result.stdout ?? '').replace(/\r/g, ''),
    stderr: (result.stderr ?? '').replace(/\r/g, ''),
  }
}
