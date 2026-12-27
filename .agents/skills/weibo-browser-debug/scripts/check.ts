#!/usr/bin/env bun
/**
 * weibo-browser-debug 环境自检。
 *
 *   bun .agents/skills/weibo-browser-debug/scripts/check.ts
 *   bun .agents/skills/weibo-browser-debug/scripts/check.ts --json
 *
 * 检查 opencli daemon / 扩展 / 连通性、微博登录态、agent-browser 与本地 CDP 端口。
 * 退出码：0 就绪；1 未就绪；2 用法或运行错误。
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import process from 'node:process'

interface DoctorData {
  cliVersion?: string
  daemonRunning?: boolean
  daemonFlaky?: boolean
  extensionConnected?: boolean
  extensionVersion?: string
  extensionOutdated?: boolean
  latestExtensionVersion?: string
  connectivity?: { ok?: boolean, durationMs?: number }
  profiles?: { connected?: boolean }[]
}

interface WhoamiData {
  logged_in?: boolean
  user_id?: string
  screen_name?: string
  profile_url?: string
}

interface Envelope<T> {
  ok?: boolean
  data?: T
}

interface SpawnResult {
  status: number | null
  stdout: string
  stderr: string
  error?: string
}

const CDP_PORTS = [9222, 9223, 9229, 9333]

function findBin(name: string): string | undefined {
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const candidate = join(dir, name + suffix)
      if (existsSync(candidate))
        return candidate
    }
  }
  return undefined
}

function run(bin: string | undefined, args: string[]): SpawnResult {
  if (!bin)
    return { status: null, stdout: '', stderr: '', error: 'not found' }
  const shell = /\.(?:cmd|bat)$/i.test(bin)
  const result = spawnSync(bin, args, {
    encoding: 'utf8',
    shell,
    windowsHide: true,
    timeout: 30000,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error?.message,
  }
}

function parseJson<T>(text: string): T | undefined {
  const trimmed = text.trim()
  if (!trimmed)
    return undefined
  const candidates = [trimmed, ...trimmed.split('\n').filter(line => line.trim().startsWith('{'))]
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate) as T
    }
    catch {
      continue
    }
  }
  return undefined
}

async function probeCdp(): Promise<{ port: number, browser?: string } | undefined> {
  for (const port of CDP_PORTS) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(800),
      })
      if (!response.ok)
        continue
      const body = await response.json() as { Browser?: string }
      return { port, browser: body.Browser }
    }
    catch {
      continue
    }
  }
  return undefined
}

function printUsage(): void {
  console.log(`weibo-browser-debug check — 浏览器调试环境自检

用法：
  bun .agents/skills/weibo-browser-debug/scripts/check.ts [--json]
  bun .agents/skills/weibo-browser-debug/scripts/check.ts --help

检查项：
  opencli 版本 / daemon / Chrome 扩展 / connectivity
  当前微博登录态（opencli weibo whoami）
  agent-browser 版本与本地 CDP 端口（9222/9223/9229/9333）

退出码：0 就绪（OpenCLI 可用且已登录微博）；1 未就绪；2 用法或运行错误`)
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.includes('-h') || args.includes('--help')) {
    printUsage()
    process.exit(0)
  }
  const json = args.includes('--json')

  const opencliBin = findBin('opencli')
  const doctorRes = run(opencliBin, ['doctor'])
  const doctor = parseJson<Envelope<DoctorData>>(doctorRes.stdout)?.data

  const whoRes = run(opencliBin, ['weibo', 'whoami', '--window', 'background', '-f', 'json'])
  const who = parseJson<Envelope<WhoamiData>>(whoRes.stdout)?.data

  const agentBin = findBin('agent-browser')
  const agentRes = run(agentBin, ['--version'])
  const agentVersion = agentRes.stdout.trim().split('\n')[0] || undefined

  const cdp = await probeCdp()

  const opencliReady = Boolean(
    opencliBin && doctor?.daemonRunning && doctor?.extensionConnected && doctor?.connectivity?.ok,
  )
  const loggedIn = Boolean(who?.logged_in)
  const ready = opencliReady && loggedIn

  const report = {
    ready,
    opencli: {
      available: Boolean(opencliBin),
      version: doctor?.cliVersion,
      daemonRunning: doctor?.daemonRunning,
      extensionConnected: doctor?.extensionConnected,
      extensionVersion: doctor?.extensionVersion,
      extensionOutdated: doctor?.extensionOutdated,
      latestExtensionVersion: doctor?.latestExtensionVersion,
      connectivity: doctor?.connectivity,
    },
    weibo: {
      loggedIn,
      userId: who?.user_id,
      screenName: who?.screen_name,
    },
    agentBrowser: {
      available: Boolean(agentBin),
      version: agentVersion,
    },
    cdp: {
      detected: Boolean(cdp),
      port: cdp?.port,
      browser: cdp?.browser,
    },
  }

  if (json) {
    console.log(JSON.stringify(report, null, 2))
    process.exit(ready ? 0 : 1)
  }

  const extNote = doctor?.extensionOutdated ? `（可更新 ${doctor.latestExtensionVersion}）` : ''
  const extState = doctor?.extensionConnected
    ? `已连接 v${doctor?.extensionVersion ?? '?'}${extNote}`
    : '未连接'
  const connectivity = doctor?.connectivity?.ok
    ? `connectivity ok (${doctor.connectivity.durationMs ?? '?'}ms)`
    : 'connectivity 失败'
  const cdpState = cdp
    ? `端口 ${cdp.port}${cdp.browser ? ` (${cdp.browser})` : ''}`
    : `未检测到（${CDP_PORTS.join('/')} 均未监听）`

  console.log('weibo-browser-debug 环境自检')
  console.log(`  opencli:   ${doctor?.cliVersion ?? '?'} | daemon ${doctor?.daemonRunning ? '运行中' : '未运行'} | 扩展 ${extState} | ${connectivity}`)
  console.log(`  weibo:     ${loggedIn ? `已登录 · ${who?.screen_name ?? '?'} (${who?.user_id ?? '?'})` : '未登录或无法确认'}`)
  console.log(`  agent-browser: ${agentVersion ?? '未安装'} | CDP: ${cdpState}`)
  if (ready) {
    console.log('  verdict:  OpenCLI 就绪（可抓包 / 操控）；拦截改写需先启用 CDP')
  }
  else {
    console.log('  verdict:  未就绪')
    if (!opencliBin)
      console.log('  hint:     未找到 opencli；安装后重试（如 bun add -g @jackwener/opencli）')
    else {
      if (!doctor?.daemonRunning || !doctor?.extensionConnected)
        console.log('  hint:     opencli daemon restart，并在 Chrome 确认 OpenCLI 扩展已启用')
      if (!loggedIn)
        console.log('  hint:     在 Chrome 打开 https://weibo.com 登录，或运行 opencli weibo login')
    }
  }

  process.exit(ready ? 0 : 1)
}

main().catch((error) => {
  console.error(`check.ts 运行失败：${(error as Error).message}`)
  process.exit(2)
})
