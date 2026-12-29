import type { ZodTypeAny } from 'zod'
import type { IWeiboConfig } from '../../types/config'
import type { AuthContext, AuthFailureReason, Credential, EffectiveAuthMode } from './CredentialResolver'
import type { EndpointArgsFromSchema, EndpointAuth, EndpointSpec } from './EndpointSpec'
import type { PluginPipeline, PluginRequestInfo } from './plugins'
import type { IRateLimitClock } from './RateLimitService'
import type { TransportRequest, TransportResponse, WeiboTransport } from './transport'
import type { WeiboSDKErrorMeta, WeiboSDKHooks, WeiboSDKRawMeta } from '~/types/hooks'
import type { IResource, IResourceType } from '~/types/resources'
import type { TelemetryEvent, WeiboSDKTelemetry } from '~/types/telemetry'
import { WeiboAPINotOkError, WeiboSessionExpiredError } from '~/models/errors/BusinessError'
import { InvalidConfigError } from '~/models/errors/ConfigError'
import { UnexpectedAPIResponseError } from '~/models/errors/ProtocolError'
import { WeiboSDKError } from '~/models/errors/WeiboSDKError'
import { getMessage, getOk, isRecord } from '~/utils/response'
import { ConnectionTimeoutError, NetworkRequestError, RateLimitError, UpstreamRejectedError } from '../../models/errors/TransportError'
import { authTelemetryFields, createAuthContext, isAuthFailureReason } from './CredentialResolver'
import { createPluginPipeline } from './plugins'
import { defaultClock, RateLimitService } from './RateLimitService'
import {
  classifyRetryableError,
  computeBackoffDelay,
  parseRetryAfter,
  readRetryAfterMs,
  resolveRetryPolicy,
} from './RetryPolicy'
import { axiosTransport, TransportFailure } from './transport'

export interface IRequestResource {
  method: 'GET' | 'POST'
  url: string
  headers?: Record<string, string>
}

let traceSeq = 0
function createTraceId(): string {
  traceSeq += 1
  return `${Date.now()}-${traceSeq}`
}

function getArgsKeys(args?: Record<string, unknown>): string | undefined {
  if (!args)
    return undefined
  const keys = Object.keys(args)
  if (keys.length === 0)
    return undefined
  keys.sort()
  return keys.join(',')
}

/** 微博风控状态码（HTTP 432）。 */
const RATE_LIMIT_STATUS = 432

/**
 * 从响应头里取一个头值（大小写不敏感）。
 */
function getHeaderValue(headers: Record<string, unknown> | undefined, name: string): unknown {
  if (!headers)
    return undefined
  const lower = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower)
      return headers[key]
  }
  return undefined
}

/** 取结构化错误 context 中的 HTTP 状态码（进 telemetry）。 */
function getErrorStatus(error: unknown): number | undefined {
  if (!(error instanceof WeiboSDKError))
    return undefined
  const status = error.context?.status
  return typeof status === 'number'
    ? status
    : undefined
}

/** 从结构化错误里读取鉴权失败原因（用于 guest token 刷新决策）。 */
function getAuthFailureReason(error: unknown): AuthFailureReason | undefined {
  if (!(error instanceof WeiboSDKError))
    return undefined
  const reason = error.context?.authFailureReason
  if (isAuthFailureReason(reason))
    return reason
  if (error instanceof UnexpectedAPIResponseError) {
    const hint = error.context?.hint
    if (typeof hint === 'string' && /HTML/i.test(hint))
      return 'html'
  }
  return undefined
}

/** 空 JSON 对象（`{}`）常被上游用作静默登录门控。 */
function isEmptyRecord(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length === 0
}

/** 登录门控文案判定（okPolicy message / 重定向 URL）。 */
function looksLikeLoginMessage(message: string | undefined): boolean {
  return /未登录|请登录|登录已过期|登录失效|login|passport|signin/i.test(message ?? '')
}

/** HTML 登录页 / 登录跳转的宽松文案标记。 */
function hasLoginMarker(text: string): boolean {
  return /登录|login|passport|signin/i.test(text)
}

/** 微博登录失效码（如 302 到 login.php?retcode=6102）。 */
const LOGIN_RETCODE_PATTERN = /retcode["']?\s*(?:=|%3d|:)\s*["']?6102\b/i

/** 明确的登录域（用于判断最终 URL 是否落在登录页，避免误伤查询参数里的文案）。 */
const LOGIN_HOSTS = new Set([
  'login.sina.com.cn',
  'passport.weibo.com',
  'passport.weibo.cn',
  'login.weibo.com',
  'login.weibo.cn',
])

/** URL 本身是否指向登录页（登录域 / 登录路径 / retcode=6102）。 */
function isLoginUrl(value: string): boolean {
  if (value === '')
    return false
  if (LOGIN_RETCODE_PATTERN.test(value))
    return true
  let url: URL
  try {
    url = new URL(value, 'https://weibo.com')
  }
  catch {
    return false
  }
  if (LOGIN_HOSTS.has(url.hostname.toLowerCase()))
    return true
  return /\/(?:sso\/(?:login|signin)|login(?:\.php)?)$/i.test(url.pathname)
}

/** 3xx Location 是否指向登录页（保留既有 guest 的文案判定）。 */
function isLoginRedirectLocation(value: string): boolean {
  return isLoginUrl(value) || looksLikeLoginMessage(value)
}

/** 非 JSON 字符串是否是 HTML 文档。 */
function looksLikeHtmlDocument(text: string): boolean {
  return /<!doctype\s+html|<html[\s>]/i.test(text)
}

/** 非 JSON 响应是否是 HTML 登录页（普通 404 / 风控页不算）。 */
function looksLikeLoginPage(raw: unknown): boolean {
  return typeof raw === 'string'
    && looksLikeHtmlDocument(raw)
    && hasLoginMarker(raw)
}

/** 响应体字符串含 retcode=6102，或对象字段（可嵌套）的 retcode 为 6102。 */
function containsLoginRetcode(raw: unknown, depth = 0): boolean {
  if (depth > 4)
    return false
  if (typeof raw === 'string')
    return LOGIN_RETCODE_PATTERN.test(raw)
  if (Array.isArray(raw))
    return raw.some(item => containsLoginRetcode(item, depth + 1))
  if (isRecord(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (/^retcode$/i.test(key) && (value === 6102 || value === '6102'))
        return true
      if ((isRecord(value) || Array.isArray(value)) && containsLoginRetcode(value, depth + 1))
        return true
    }
  }
  return false
}

/** AUTH_SESSION_EXPIRED 的 hint / next（cookie 需要重新登录，guest 会自动刷新一次）。 */
function authFailureGuidance(
  mode: EffectiveAuthMode,
  cause: 'redirect' | 'html' | 'retcode',
): { hint: string, next: string } {
  if (mode === 'guest') {
    return {
      hint: cause === 'html'
        ? '响应是 HTML 登录页，而不是 JSON；访客 token 可能已失效或该端点要求登录'
        : '访客身份被判定为登录失效；SDK 会自动刷新一次访客 token',
      next: 'SDK 会自动刷新一次访客 token；持续失败时稍后重试或改用登录 Cookie',
    }
  }
  const hint = cause === 'html'
    ? '响应是 HTML 登录页，而不是 JSON；Cookie 可能已过期或未登录'
    : cause === 'retcode'
      ? '响应包含微博登录失效特征（retcode=6102）；Cookie 可能已过期或未登录'
      : '请求被重定向到登录页，Cookie 可能已过期或未登录'
  return {
    hint,
    next: '在浏览器打开 weibo.com 确认已登录，重新导出 Cookie 后更新 .env 的 WEIBO_COOKIE（或传 --cookie）',
  }
}

/**
 * 判断当前是否运行在浏览器/浏览器类环境（SPA、userscript、Electron renderer）。
 *
 * 不直接写 `typeof window` 是因为本仓库 tsconfig 的 `lib` 不含 DOM，
 * 这里通过 `globalThis` 做结构化判断，既能通过类型检查，也能覆盖 worker 场景。
 */
function isBrowserRuntime(): boolean {
  const scope = globalThis as typeof globalThis & { window?: { document?: unknown } }
  return typeof scope.window !== 'undefined' && typeof scope.window?.document !== 'undefined'
}

function toTelemetryErrorFields(error: unknown): Pick<
  Extract<TelemetryEvent, { event_name: 'request_error' }>,
  'error_name' | 'error_message' | 'error_code' | 'error_level' | 'error_retryable'
> {
  if (error instanceof WeiboSDKError) {
    return {
      error_name: error.name,
      error_message: error.message,
      error_code: error.code,
      error_level: error.level,
      error_retryable: error.retryable,
    }
  }

  if (error instanceof Error) {
    return {
      error_name: error.name,
      error_message: error.message,
    }
  }

  return {
    error_name: typeof error,
  }
}

export class FetcherService {
  private transport: WeiboTransport
  private auth: AuthContext
  private pipeline: PluginPipeline
  private rateLimitService: RateLimitService
  private hooks?: WeiboSDKHooks
  private telemetry?: WeiboSDKTelemetry
  private preflight?: () => Promise<void>
  /** 重试退避 / `Retry-After` HTTP date 解析用的时钟（可注入 FakeClock，保证离线测试确定性） */
  private clock: IRateLimitClock

  constructor(
    private config: IWeiboConfig,
    deps?: {
      /** 自定义传输；缺省 `config.transport`，再缺省 axios。 */
      transport?: WeiboTransport
      /** 鉴权运行时（由门面共享；缺省时按 config 创建） */
      auth?: AuthContext
      /** 已编译的插件管线（由门面共享；缺省时按 config.plugins 创建）。 */
      pipeline?: PluginPipeline
      rateLimitService?: RateLimitService
      hooks?: WeiboSDKHooks
      telemetry?: WeiboSDKTelemetry
      preflight?: () => Promise<void>
      /** 重试退避时钟（默认 `Date.now` / `setTimeout`）；测试注入 FakeClock */
      clock?: IRateLimitClock
    },
  ) {
    this.telemetry = deps?.telemetry ?? config.telemetry
    this.pipeline = deps?.pipeline ?? createPluginPipeline(config.plugins)
    const baseTransport = deps?.transport
      ?? config.transport
      ?? axiosTransport({
        timeoutMs: config.timeout,
      })
    this.transport = this.pipeline.wrapTransport(baseTransport)
    this.auth = deps?.auth ?? createAuthContext(config, {
      telemetry: this.telemetry,
    })
    const burst = config.burst ?? 3
    const delay = config.delay ?? 1000
    // 这里校验后仍交给 RateLimitService（它自己也守同一组不变量），
    // 保证注入替身之外的路径都拿不到非法桶。
    if (!Number.isInteger(burst) || burst < 1) {
      throw new InvalidConfigError('config.burst must be an integer >= 1.', {
        field: 'burst',
        value: config.burst,
      })
    }
    if (typeof delay !== 'number' || !Number.isFinite(delay) || delay < 0) {
      throw new InvalidConfigError('config.delay must be a finite number of milliseconds >= 0 (0 = unlimited).', {
        field: 'delay',
        value: config.delay,
      })
    }
    this.rateLimitService = deps?.rateLimitService ?? new RateLimitService(
      burst,
      delay,
      undefined,
      this.telemetry,
    )
    this.hooks = deps?.hooks ?? config.hooks
    this.preflight = deps?.preflight
    this.clock = deps?.clock ?? defaultClock
  }

  protected newTraceId(): string {
    return createTraceId()
  }

  /** 当前实例的有效鉴权模式。 */
  protected get authMode(): EffectiveAuthMode {
    return this.auth.mode
  }

  /** guest 模式下的 token 状态（供门面 / CLI 诊断）。 */
  protected getGuestTokenStatus(): ReturnType<NonNullable<AuthContext['guestTokens']>['getStatus']> {
    return this.auth.guestTokens?.getStatus()
  }

  /** 按端点声明的鉴权要求选择凭证；guest 模式下拒绝 cookie-only 端点。 */
  private resolveCredential(
    endpointAuth: EndpointAuth,
    attempt: number,
    traceId: string,
    endpoint?: string,
  ): Credential | Promise<Credential> {
    if (this.auth.mode === 'guest' && endpointAuth === 'cookie') {
      throw new WeiboSessionExpiredError(
        'This endpoint requires a signed-in Cookie and is unavailable in guest mode.',
        {
          auth_mode: 'guest',
          requiredAuth: 'cookie',
          hint: '该能力只能读取登录账号自身的数据，访客模式不可用',
          next: '配置登录 Cookie（config.cookie 或 .env 的 WEIBO_COOKIE）后重试；guest 模式不会静默降级',
        },
      )
    }

    return this.auth.getCredential(endpointAuth, {
      endpoint: endpoint ?? '',
      attempt,
      traceId,
    })
  }

  protected async fetch<T>(
    resource: IRequestResource,
    args?: Record<string, unknown>,
    options?: {
      skipPreflight?: boolean
      traceId?: string
      endpoint?: string
      resourceType?: IResourceType
      /** 端点鉴权要求；缺省按 `cookie`（保持旧行为）。 */
      auth?: EndpointAuth
      /** 已解析的凭证（`request()` 传入，避免重复解析）。 */
      credential?: Credential
      /** guest token 已刷新次数（进 telemetry）。 */
      guestRefreshCount?: number
      /** 捕获最终一次尝试的原始响应元信息（status / url / location），供错误 context 使用。 */
      responseCapture?: { response?: TransportResponse }
    },
  ): Promise<T> {
    const traceId = options?.traceId ?? createTraceId()
    const startAt = Date.now()
    const credential = options?.credential
      ?? await this.resolveCredential(options?.auth ?? 'cookie', 1, traceId, options?.endpoint)
    const authFields = authTelemetryFields(this.auth.mode, options?.guestRefreshCount, credential.id)

    if (!options?.skipPreflight) {
      try {
        await this.preflight?.()
      }
      catch (rawError) {
        const error = await this.emitError(rawError, {
          phase: 'preflight',
          attempt: 1,
          request: resource,
          args,
          trace_id: traceId,
          timestamp: Date.now(),
        })

        await this.emitRequestError({
          traceId,
          phase: 'preflight',
          method: resource.method,
          url: resource.url,
          endpoint: options?.endpoint,
          resourceType: options?.resourceType,
          durationMs: Date.now() - startAt,
          authFields,
          error,
        })

        throw error
      }
    }

    await this.emitTelemetry({
      event_name: 'request_start',
      timestamp: Date.now(),
      trace_id: traceId,
      method: resource.method,
      url: resource.url,
      endpoint: options?.endpoint,
      resource_type: options?.resourceType,
      args_keys: getArgsKeys(args),
      ...authFields,
    })

    const policy = resolveRetryPolicy(this.config.retry)
    const maxAttempts = policy.retries + 1
    // 最近一次尝试的实际请求上下文（含鉴权头 / 插件修改），供 beforeRetry 使用
    const lastContext: { current?: PluginRequestInfo } = {}

    // 重试循环：用 for 而不是递归（见 postmortem「递归等待 = 深层 Promise 链」）
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.sendAttempt<T>(
          resource,
          args,
          traceId,
          attempt,
          options?.endpoint,
          options?.resourceType,
          credential,
          lastContext,
          options?.responseCapture,
        )
      }
      catch (rawError) {
        const error = this.mapError(rawError, attempt)
        const kind = classifyRetryableError(error)
        const delayMs = computeBackoffDelay({
          attempt,
          policy,
          retryAfterMs: readRetryAfterMs(error),
        })

        // 432 / 429：即使本次已不重试，也要暂停全局令牌桶，避免其他请求继续撞墙
        if (kind === 'rate_limit')
          this.pauseRateLimit(delayMs, traceId)

        const canRetry = kind !== undefined
          && policy.retryOn.includes(kind)
          && attempt < maxAttempts

        if (canRetry) {
          const decision = await this.pipeline.beforeRetry({
            ...(lastContext.current
              ?? this.createPluginRequestInfo(resource, args, traceId, attempt, options?.endpoint, options?.resourceType, credential)),
            maxAttempts,
            reason: kind,
            delayMs,
            retry: true,
            error,
          })

          if (decision.retry) {
            await this.emitTelemetry({
              event_name: 'request_retry',
              timestamp: Date.now(),
              trace_id: traceId,
              method: resource.method,
              url: resource.url,
              endpoint: options?.endpoint,
              resource_type: options?.resourceType,
              attempt,
              max_attempts: maxAttempts,
              delay_ms: decision.delayMs,
              reason: kind,
              status: getErrorStatus(error),
              ...authFields,
              ...toTelemetryErrorFields(error),
            })

            await this.clock.sleep(decision.delayMs)
            continue
          }
        }

        const finalError = await this.emitError(error, {
          phase: 'request',
          attempt,
          request: resource,
          args,
          trace_id: traceId,
          timestamp: Date.now(),
        })

        await this.emitRequestError({
          traceId,
          phase: 'request',
          method: resource.method,
          url: resource.url,
          endpoint: options?.endpoint,
          resourceType: options?.resourceType,
          durationMs: Date.now() - startAt,
          attempt,
          authFields,
          error: finalError,
        })

        throw finalError
      }
    }
  }

  /**
   * 单次尝试：取令牌 → 注入请求头 → 插件 `beforeRequest` → transport → HTTP 状态分类。
   *
   * 每次重试都会重新 `acquire()`，因此 432 后的全局暂停对重试同样生效。
   */
  private async sendAttempt<T>(
    resource: IRequestResource,
    args: Record<string, unknown> | undefined,
    traceId: string,
    attempt: number,
    endpoint: string | undefined,
    resourceType: IResourceType | undefined,
    credential: Credential,
    lastContext: { current?: PluginRequestInfo },
    responseCapture?: { response?: TransportResponse },
  ): Promise<T> {
    const startAt = Date.now()
    await this.rateLimitService.acquire({ trace_id: traceId })
    const authHeaders = await credential.getHeaders()

    const headers: Record<string, string> = {}
    const merged = {
      'referer': 'https://weibo.com/',
      // host 头从请求 URL 推导，避免跨 host 端点（如 m.weibo.cn）被强加 weibo.com 而 404
      'host': new URL(resource.url).host,
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36',
      ...resource.headers,
      // 鉴权头最后覆盖，避免端点自定义 header 意外带出旧 Cookie
      ...authHeaders,
    }
    for (const [key, value] of Object.entries(merged))
      headers[key.toLowerCase()] = value

    const requestContext: PluginRequestInfo = {
      method: resource.method,
      url: resource.url,
      headers,
      query: resource.method === 'GET'
        ? args
        : undefined,
      body: resource.method === 'POST'
        ? args
        : undefined,
      endpoint,
      resourceType,
      attempt,
      traceId,
      authMode: this.auth.mode,
      credentialId: credential.id,
    }
    lastContext.current = requestContext
    await this.pipeline.beforeRequest(requestContext)

    const proxy = await this.resolveProxy(resource, traceId, attempt, endpoint)
    const transportRequest: TransportRequest = {
      method: requestContext.method,
      url: requestContext.url,
      headers: requestContext.headers,
      query: requestContext.query,
      body: requestContext.body,
      timeoutMs: this.config.timeout || 30000,
      // 所有鉴权模式都关闭自动重定向：由 SDK 统一检查 3xx Location 与最终 URL，
      // 不依赖调用方 fetch 是否跟随跨域重定向，也能区分登录重定向与普通跳转
      redirect: 'manual',
      ...(proxy === undefined
        ? {}
        : { proxy }),
      meta: {
        endpoint,
        resourceType,
        attempt,
        traceId,
        authMode: this.auth.mode,
        credentialId: credential.id,
      },
    }

    if (responseCapture)
      responseCapture.response = undefined
    const response = await this.transport.send(transportRequest)
    if (responseCapture)
      responseCapture.response = response

    await this.pipeline.afterResponse({
      ...requestContext,
      status: response.status,
      responseHeaders: response.headers,
      data: response.data,
      durationMs: Date.now() - startAt,
    })

    if (this.auth.mode === 'guest' && response.status >= 300 && response.status < 400) {
      const location = String(getHeaderValue(response.headers, 'location') ?? '')
      if (location.includes('visitor.passport.weibo.cn')) {
        throw new WeiboSessionExpiredError('Guest token is missing or invalid (visitor entry redirect).', {
          auth_mode: 'guest',
          authFailureReason: 'visitor_entry' satisfies AuthFailureReason,
          detectedBy: 'redirect_location',
          status: response.status,
          location,
          endpoint,
          credential_id: credential.id,
        })
      }
    }

    const responseUrl = typeof response.url === 'string' && response.url !== ''
      ? response.url
      : undefined
    const headerLocation = String(getHeaderValue(response.headers, 'location') ?? '')

    if (response.status >= 300 && response.status < 400) {
      const location = headerLocation
      if (isLoginRedirectLocation(location) || (responseUrl !== undefined && isLoginUrl(responseUrl))) {
        const detectedBy = isLoginRedirectLocation(location)
          ? 'redirect_location'
          : 'response_url'
        throw new WeiboSessionExpiredError(
          this.auth.mode === 'guest'
            ? 'Guest identity was rejected (redirected to login).'
            : 'Weibo session is missing or expired (redirected to login).',
          {
            auth_mode: this.auth.mode,
            authFailureReason: 'redirect_to_login' satisfies AuthFailureReason,
            detectedBy,
            status: response.status,
            location: location !== ''
              ? location
              : responseUrl!,
            ...(responseUrl === undefined
              ? {}
              : { url: responseUrl }),
            endpoint,
            credential_id: credential.id,
            ...authFailureGuidance(this.auth.mode, 'redirect'),
          },
        )
      }
      throw new UnexpectedAPIResponseError(`Unexpected redirect (HTTP ${response.status}) from ${endpoint ?? resource.url}.`, {
        auth_mode: this.auth.mode,
        status: response.status,
        location,
        ...(responseUrl === undefined
          ? {}
          : { url: responseUrl }),
        endpoint,
        credential_id: credential.id,
        hint: '上游返回了未预期的重定向（非登录页）',
        next: '检查 endpoint 是否正确，或确认微博是否调整了接口地址',
      })
    }

    // 某些自定义 transport 会跟随重定向：最终 URL 落在登录域也说明登录态失效
    if (responseUrl !== undefined && isLoginUrl(responseUrl)) {
      throw new WeiboSessionExpiredError(
        this.auth.mode === 'guest'
          ? 'Guest identity was rejected (final response URL is a login page).'
          : 'Weibo session is missing or expired (final response URL is a login page).',
        {
          auth_mode: this.auth.mode,
          authFailureReason: 'redirect_to_login' satisfies AuthFailureReason,
          detectedBy: 'response_url',
          status: response.status,
          url: responseUrl,
          ...(headerLocation === ''
            ? {}
            : { location: headerLocation }),
          endpoint,
          credential_id: credential.id,
          ...authFailureGuidance(this.auth.mode, 'redirect'),
        },
      )
    }

    if (response.status >= 400)
      throw this.mapHttpFailure(response, attempt, endpoint, credential)

    return response.data as T
  }

  /** 把 HTTP 状态码映射为结构化错误（432 / 429 / guest 403 / 其它 4xx-5xx）。 */
  private mapHttpFailure(
    response: TransportResponse,
    attempt: number,
    endpoint: string | undefined,
    credential: Credential,
  ): unknown {
    const status = response.status
    const retryAfterMs = parseRetryAfter(
      getHeaderValue(response.headers, 'retry-after'),
      this.clock.now(),
    )
    const message = getMessage(response.data)
      ?? (typeof response.data === 'string'
        ? response.data
        : undefined)

    if (status === RATE_LIMIT_STATUS || status === 429) {
      return new RateLimitError(
        `Weibo API rate limited the request (HTTP ${status}).`,
        {
          status,
          attempt,
          ...(retryAfterMs === undefined
            ? {}
            : { retryAfterMs }),
          ...(message === undefined
            ? {}
            : { message }),
          ...(credential.id === ''
            ? {}
            : { credential_id: credential.id }),
        },
      )
    }

    // guest 下的 403 往往是登录门控，而不是普通网络失败
    if (status === 403 && this.auth.mode === 'guest') {
      return new WeiboSessionExpiredError('Guest identity was rejected by the endpoint (HTTP 403).', {
        status,
        auth_mode: 'guest',
        authFailureReason: 'forbidden' satisfies AuthFailureReason,
        message,
        attempt,
        credential_id: credential.id,
        hint: '该端点可能已要求登录',
        next: 'SDK 会自动刷新一次访客 token；持续失败时改用登录 Cookie',
      })
    }

    // 4xx 是上游对这次请求的明确拒绝（参数 / 权限 / 登录态）：重发不会变好，标成不可重试。
    if (status >= 400 && status < 500) {
      return new UpstreamRejectedError(`Weibo API rejected the request (HTTP ${status}).`, {
        status,
        ...(message === undefined
          ? {}
          : { message }),
        data: response.data,
        endpoint,
        ...(retryAfterMs === undefined
          ? {}
          : { retryAfterMs }),
        credential_id: credential.id,
        hint: '上游拒绝了这次请求，重试同一个请求不会变好',
        next: '按 context.status 排查：400 / 422 检查参数，401 / 403 检查登录态与权限，404 检查 id',
      })
    }

    return new NetworkRequestError(`Request failed with status code ${status}.`, {
      status,
      data: response.data,
      endpoint,
      ...(retryAfterMs === undefined
        ? {}
        : { retryAfterMs }),
      ...(attempt > 1
        ? { attempt }
        : {}),
      credential_id: credential.id,
    })
  }

  /**
   * 解析本次请求的代理配置。
   *
   * - 浏览器运行时忽略代理（由宿主决定）；
   * - `config.proxy` 支持静态 URL / 动态 Provider / `false`；
   * - 未配置时返回 `false`（显式直连，避免 Node 环境变量代理造成意外行为）。
   */
  private async resolveProxy(
    resource: IRequestResource,
    traceId: string,
    attempt: number,
    endpoint?: string,
  ): Promise<string | false | undefined> {
    if (isBrowserRuntime())
      return undefined

    const input = this.config.proxy
    if (input === undefined || input === false)
      return false

    let value: string | null | undefined | false
    if (typeof input === 'string') {
      value = input
    }
    else {
      value = await input.getProxy({
        url: resource.url,
        method: resource.method,
        endpoint,
        attempt,
        traceId,
      })
    }

    if (value === undefined || value === null || value === '')
      return false

    if (typeof value === 'string')
      return value

    throw new InvalidConfigError('Proxy provider must return a URL string or false.', {
      field: 'proxy',
      value,
    })
  }

  /**
   * 暂停全局令牌桶（432 / 429 风控协作）。
   *
   * 注入的 `RateLimitService` 可能不支持暂停（如测试替身），异常不得影响业务。
   */
  private pauseRateLimit(ms: number, traceId: string): void {
    try {
      this.rateLimitService.pause(ms, { trace_id: traceId, reason: 'rate_limit' })
    }
    catch {
      // ignore：限流实现可选支持暂停
    }
  }

  protected async request<
    TResource extends IResourceType,
    TArgsSchema extends ZodTypeAny | undefined,
  >(
    spec: EndpointSpec<TResource, TArgsSchema>,
    args: EndpointArgsFromSchema<TArgsSchema>,
    options?: {
      skipPreflight?: boolean
    },
  ): Promise<IResource[TResource]> {
    const endpointAuth = spec.auth ?? 'cookie'
    const credential = await this.resolveCredential(endpointAuth, 1, this.newTraceId(), spec.endpoint)
    const refresh = credential.refresh?.bind(credential)
    let guestRefreshCount = 0
    let refreshed = false

    while (true) {
      try {
        return await this.requestOnce(spec, args, options, credential, endpointAuth, guestRefreshCount)
      }
      catch (error) {
        const reason = getAuthFailureReason(error)
        const canRefresh = !refreshed
          && reason !== undefined
          && this.auth.mode === 'guest'
          && endpointAuth !== 'none'
          && refresh !== undefined
          && (this.config.guest?.autoRefresh ?? true)

        if (!canRefresh)
          throw error

        refreshed = true
        guestRefreshCount += 1
        let refreshedOk = false
        try {
          refreshedOk = await refresh(reason)
        }
        catch {
          refreshedOk = false
        }
        // 刷新失败保留旧 token，并抛出原始鉴权错误（每请求最多刷新一次）。
        if (!refreshedOk)
          throw error
      }
    }
  }

  private async requestOnce<
    TResource extends IResourceType,
    TArgsSchema extends ZodTypeAny | undefined,
  >(
    spec: EndpointSpec<TResource, TArgsSchema>,
    args: EndpointArgsFromSchema<TArgsSchema>,
    options: { skipPreflight?: boolean } | undefined,
    credential: Credential,
    endpointAuth: EndpointAuth,
    guestRefreshCount: number,
  ): Promise<IResource[TResource]> {
    const traceId = this.newTraceId()
    const startAt = Date.now()
    const request = spec.buildResource(args)
    const argsRecord = (args ?? undefined) as unknown as Record<string, unknown> | undefined
    const authFields = authTelemetryFields(this.auth.mode, guestRefreshCount, credential.id)

    const responseCapture: { response?: TransportResponse } = {}
    const raw = await this.fetch<unknown>(request, argsRecord, {
      ...options,
      traceId,
      endpoint: spec.endpoint,
      resourceType: spec.resourceType,
      auth: endpointAuth,
      credential,
      guestRefreshCount,
      responseCapture,
    })
    const response = responseCapture.response
    const responseMeta = {
      ...(response?.status === undefined
        ? {}
        : { status: response.status }),
      ...(typeof response?.url === 'string' && response.url !== ''
        ? { url: response.url }
        : {}),
    }

    // P1-9：raw 必须在 okPolicy / Zod 校验前交付，保证失败响应也能被下游保存。
    await this.emitRaw(raw, {
      endpoint: spec.endpoint,
      resourceType: spec.resourceType,
      request,
      args: argsRecord,
      trace_id: traceId,
      timestamp: Date.now(),
    })

    // guest 下的 `{}` 是静默登录门控（不是合法的空结果）；刷新 token 后重试一次。
    if (this.auth.mode === 'guest' && endpointAuth === 'guest' && isEmptyRecord(raw)) {
      let error: unknown = new WeiboSessionExpiredError('Guest request returned an empty JSON object (silent login gate).', {
        endpoint: spec.endpoint,
        args: argsRecord,
        auth_mode: 'guest',
        authFailureReason: 'empty_object' satisfies AuthFailureReason,
        credential_id: credential.id,
        hint: '访客身份被上游静默拒绝',
        next: '稍后重试；若持续失败，检查该端点是否已要求登录',
      })
      error = await this.emitError(error, {
        phase: 'response',
        endpoint: spec.endpoint,
        request,
        args: argsRecord,
        trace_id: traceId,
        timestamp: Date.now(),
      })
      await this.emitRequestError({
        traceId,
        phase: 'response',
        method: request.method,
        url: request.url,
        endpoint: spec.endpoint,
        resourceType: spec.resourceType,
        durationMs: Date.now() - startAt,
        authFields,
        error,
      })
      throw error
    }

    // 响应体含 retcode=6102 等登录失效特征（字符串或对象字段）同样归为会话过期
    if (containsLoginRetcode(raw)) {
      let error: unknown = new WeiboSessionExpiredError('Weibo session is missing or expired (login retcode 6102).', {
        endpoint: spec.endpoint,
        args: argsRecord,
        raw: typeof raw === 'string'
          ? raw.slice(0, 200)
          : raw,
        auth_mode: this.auth.mode,
        authFailureReason: 'login_retcode' satisfies AuthFailureReason,
        detectedBy: 'login_retcode',
        ...responseMeta,
        credential_id: credential.id,
        ...authFailureGuidance(this.auth.mode, 'retcode'),
      })
      error = await this.emitError(error, {
        phase: 'response',
        endpoint: spec.endpoint,
        request,
        args: argsRecord,
        trace_id: traceId,
        timestamp: Date.now(),
      })
      await this.emitRequestError({
        traceId,
        phase: 'response',
        method: request.method,
        url: request.url,
        endpoint: spec.endpoint,
        resourceType: spec.resourceType,
        durationMs: Date.now() - startAt,
        authFields,
        error,
      })
      throw error
    }

    const ok = getOk(raw)
    // 非 JSON 对象响应（HTML 登录页/风控页）不适用「ok !== 1」业务语义：跳过业务检查，
    // 让 schema 校验失败路径抛 ProtocolError（分类更准确，避免误报 API_NOT_OK）。
    if (spec.okPolicy?.mode === 'require_ok_1' && isRecord(raw)) {
      const okNumber = ok ?? 0
      const message = getMessage(raw)
      const isEmptyResult = okNumber !== 1 && (spec.okPolicy.isEmptyResult?.({
        endpoint: spec.endpoint,
        args: argsRecord,
        ok: okNumber,
        message,
        raw,
      }) ?? false)
      if (okNumber !== 1 && !isEmptyResult) {
        const looksLikeAuthFailure = okNumber === -100 || looksLikeLoginMessage(message)
        const notOkContext = {
          endpoint: spec.endpoint,
          ok: okNumber,
          message,
          args: argsRecord,
          auth_mode: this.auth.mode,
          credential_id: credential.id,
          ...(okNumber === -100
            ? { authFailureReason: 'ok_minus_100' satisfies AuthFailureReason }
            : {}),
        }

        let error: unknown = spec.okPolicy.notOkError?.({
          endpoint: spec.endpoint,
          args: argsRecord,
          ok: okNumber,
          message,
          raw,
        })
        if (!error) {
          error = looksLikeAuthFailure
            ? new WeiboSessionExpiredError('Weibo session is missing or expired (ok != 1).', {
                ...notOkContext,
                hint: this.auth.mode === 'guest'
                  ? '访客 token 可能已失效'
                  : 'Cookie 可能已过期或未登录',
                next: this.auth.mode === 'guest'
                  ? 'SDK 会自动刷新一次访客 token；持续失败时稍后重试或显式提供 config.guest.token'
                  : '在浏览器打开 weibo.com 确认已登录，重新导出 Cookie 后更新 .env 的 WEIBO_COOKIE（或传 --cookie）',
              })
            : new WeiboAPINotOkError(`Weibo API returned ok != 1 (${spec.endpoint}).`, {
                ...notOkContext,
                raw,
              })
        }

        error = await this.emitError(error, {
          phase: 'response',
          endpoint: spec.endpoint,
          request,
          args: argsRecord,
          ok: okNumber,
          message,
          trace_id: traceId,
          timestamp: Date.now(),
        })

        await this.emitRequestError({
          traceId,
          phase: 'response',
          method: request.method,
          url: request.url,
          endpoint: spec.endpoint,
          resourceType: spec.resourceType,
          durationMs: Date.now() - startAt,
          ok: okNumber,
          message,
          authFields,
          error,
        })

        throw error
      }
    }

    const parsed = spec.schema.safeParse(raw)
    if (!parsed.success) {
      const isNonJson = !isRecord(raw)
      const rawText = typeof raw === 'string'
        ? raw
        : ''
      const isLoginHtml = looksLikeLoginPage(raw)
      let error: unknown
      if (isLoginHtml) {
        error = new WeiboSessionExpiredError(
          `Weibo API returned an HTML login page instead of JSON (${spec.endpoint}).`,
          {
            endpoint: spec.endpoint,
            args: argsRecord,
            raw: rawText.slice(0, 200),
            zodIssues: [],
            auth_mode: this.auth.mode,
            credential_id: credential.id,
            authFailureReason: 'html' satisfies AuthFailureReason,
            detectedBy: 'login_html',
            ...responseMeta,
            ...authFailureGuidance(this.auth.mode, 'html'),
          },
        )
      }
      else {
        error = new UnexpectedAPIResponseError(
          isNonJson
            ? `Weibo API response is not a JSON object (${spec.endpoint}). Likely challenge page or endpoint removed; raw was ${typeof raw}.`
            : `Weibo API response failed schema validation (${spec.endpoint}).`,
          {
            endpoint: spec.endpoint,
            args: argsRecord,
            raw: isNonJson && typeof raw === 'string'
              ? raw.slice(0, 200)
              : raw,
            zodIssues: isNonJson
              ? []
              : parsed.error.issues,
            auth_mode: this.auth.mode,
            credential_id: credential.id,
            ...responseMeta,
            ...(isNonJson
              ? {
                  hint: '响应不是 JSON，端点可能已下线或返回风控页',
                  next: '检查该端点是否仍存在；如为登录态问题，请更新 Cookie',
                }
              : {}),
          },
        )
      }

      error = await this.emitError(error, {
        phase: 'parse',
        endpoint: spec.endpoint,
        request,
        args: argsRecord,
        trace_id: traceId,
        timestamp: Date.now(),
      })

      await this.emitRequestError({
        traceId,
        phase: 'parse',
        method: request.method,
        url: request.url,
        endpoint: spec.endpoint,
        resourceType: spec.resourceType,
        durationMs: Date.now() - startAt,
        authFields,
        error,
      })

      throw error
    }

    const data = parsed.data

    await this.emitTelemetry({
      event_name: 'request_success',
      timestamp: Date.now(),
      trace_id: traceId,
      method: request.method,
      url: request.url,
      endpoint: spec.endpoint,
      resource_type: spec.resourceType,
      duration_ms: Date.now() - startAt,
      ok: ok ?? undefined,
      ...authFields,
    })
    return data
  }

  protected async emitRaw(raw: unknown, meta: WeiboSDKRawMeta): Promise<void> {
    await this.hooks?.onRaw?.(raw, meta)
  }

  /**
   * 终态错误：先交给插件 `onError`（可替换），再触发 legacy `hooks.onError`。
   *
   * @returns 最终错误（插件可能替换）
   */
  protected async emitError(
    error: unknown,
    meta: WeiboSDKErrorMeta,
  ): Promise<unknown> {
    const replaced = await this.pipeline.onError({
      method: meta.request?.method ?? 'GET',
      url: meta.request?.url ?? '',
      headers: meta.request?.headers ?? {},
      endpoint: meta.endpoint,
      attempt: meta.attempt ?? 1,
      traceId: meta.trace_id,
      authMode: this.auth.mode,
      phase: meta.phase,
      error,
      authFailureReason: getAuthFailureReason(error),
    })
    await this.hooks?.onError?.(replaced, meta)
    return replaced
  }

  /**
   * 统一发出 `request_error`。
   *
   * 所有失败分支共享同一组字段（trace / method / url / endpoint / auth / error），
   * 避免逐处手写导致字段漂移；分支差异只通过参数表达。
   */
  private async emitRequestError(params: {
    traceId: string
    phase: 'preflight' | 'request' | 'response' | 'parse'
    method: 'GET' | 'POST'
    url: string
    endpoint?: string
    resourceType?: IResourceType
    durationMs?: number
    attempt?: number
    ok?: number
    message?: string
    authFields: ReturnType<typeof authTelemetryFields>
    error: unknown
  }): Promise<void> {
    await this.emitTelemetry({
      event_name: 'request_error',
      timestamp: Date.now(),
      trace_id: params.traceId,
      phase: params.phase,
      method: params.method,
      url: params.url,
      endpoint: params.endpoint,
      resource_type: params.resourceType,
      duration_ms: params.durationMs,
      attempt: params.attempt,
      ok: params.ok,
      message: params.message,
      ...params.authFields,
      ...toTelemetryErrorFields(params.error),
    })
  }

  protected async emitTelemetry(event: TelemetryEvent & Record<string, string | number | boolean | null | undefined>): Promise<void> {
    this.pipeline.observe(event)
    try {
      await this.telemetry?.emit(event)
    }
    catch {
      // telemetry must not break SDK behavior
    }
  }

  private createPluginRequestInfo(
    resource: IRequestResource,
    args: Record<string, unknown> | undefined,
    traceId: string,
    attempt: number,
    endpoint: string | undefined,
    resourceType: IResourceType | undefined,
    credential: Credential,
  ): PluginRequestInfo {
    return {
      method: resource.method,
      url: resource.url,
      headers: {
        ...(resource.headers ?? {}),
      },
      query: resource.method === 'GET'
        ? args
        : undefined,
      body: resource.method === 'POST'
        ? args
        : undefined,
      endpoint,
      resourceType,
      attempt,
      traceId,
      authMode: this.auth.mode,
      credentialId: credential.id,
    }
  }

  private mapError(error: unknown | Error, attempt = 1): unknown {
    if (error instanceof TransportFailure) {
      const cause = error.cause as { code?: unknown } | undefined
      const code = typeof cause?.code === 'string'
        ? { code: cause.code }
        : {}
      if (error.kind === 'timeout') {
        return new ConnectionTimeoutError(error.message, {
          ...code,
          ...(attempt > 1
            ? { attempt }
            : {}),
        })
      }
      return new NetworkRequestError(error.message, {
        ...code,
        ...(attempt > 1
          ? { attempt }
          : {}),
      })
    }
    return error
  }
}
