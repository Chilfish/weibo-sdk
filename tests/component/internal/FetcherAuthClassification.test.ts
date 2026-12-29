import type { FetchLike } from '~/services/internal/transport'
import { createFakeFetch, fakeFetchResponse } from 'tests/testkit'
import { describe, expect, it } from 'vitest'
import { WeiboSessionExpiredError } from '~/models/errors/BusinessError'
import { UnexpectedAPIResponseError } from '~/models/errors/ProtocolError'
import { fetchTransport } from '~/services/internal/transport'
import { WeiboSDK } from '~/WeiboSDK'

function createSdk(fetchImpl: FetchLike): WeiboSDK {
  return new WeiboSDK({
    cookie: 'test',
    selfCheck: { mode: 'none' },
    delay: 0,
    retry: { retries: 0 },
    transport: fetchTransport({ fetch: fetchImpl }),
  })
}

describe('fetcherService login failure classification (issue #25)', () => {
  it('maps a 302 to the login domain to AUTH_SESSION_EXPIRED in cookie mode', async () => {
    const fake = createFakeFetch(() => fakeFetchResponse({
      status: 302,
      headers: { location: 'https://login.sina.com.cn/sso/login.php?retcode=6102' },
    }))

    const error = await createSdk(fake.fetch).users.myDetails().catch((err: unknown) => err)

    expect(error).toBeInstanceOf(WeiboSessionExpiredError)
    expect(error).toMatchObject({
      code: 'AUTH_SESSION_EXPIRED',
      level: 'business',
      retryable: false,
      context: {
        auth_mode: 'cookie',
        authFailureReason: 'redirect_to_login',
        detectedBy: 'redirect_location',
        status: 302,
        location: 'https://login.sina.com.cn/sso/login.php?retcode=6102',
        endpoint: 'ajax/profile/detail',
        hint: expect.stringContaining('重定向'),
        next: expect.stringContaining('weibo.com'),
      },
    })
    expect(fake.getLastInit()?.redirect).toBe('manual')
    expect(fake.getCalls()).toHaveLength(1)
  })

  it('maps a 200 HTML login page to AUTH_SESSION_EXPIRED', async () => {
    const fake = createFakeFetch(() => fakeFetchResponse({
      status: 200,
      body: '<!doctype html><title>登录</title><form id="loginform"></form>',
      headers: { 'content-type': 'text/html; charset=utf-8' },
    }))

    const error = await createSdk(fake.fetch).users.myDetails().catch((err: unknown) => err)

    expect(error).toBeInstanceOf(WeiboSessionExpiredError)
    expect(error).toMatchObject({
      code: 'AUTH_SESSION_EXPIRED',
      context: {
        auth_mode: 'cookie',
        authFailureReason: 'html',
        detectedBy: 'login_html',
        status: 200,
        raw: expect.stringContaining('<!doctype html>'),
        zodIssues: [],
        endpoint: 'ajax/profile/detail',
        hint: expect.stringContaining('HTML'),
        next: expect.stringContaining('weibo.com'),
      },
    })
  })

  it.each([
    [
      'object',
      { retcode: 6102, message: 'login expired' },
    ],
    ['string', 'redirect=https://login.sina.com.cn/sso/login.php?retcode=6102'],
  ])('maps retcode=6102 in a %s body to AUTH_SESSION_EXPIRED', async (_label, body) => {
    const fake = createFakeFetch(() => fakeFetchResponse({ status: 200, body }))

    const error = await createSdk(fake.fetch).users.myDetails().catch((err: unknown) => err)

    expect(error).toBeInstanceOf(WeiboSessionExpiredError)
    expect(error).toMatchObject({
      code: 'AUTH_SESSION_EXPIRED',
      context: {
        auth_mode: 'cookie',
        authFailureReason: 'login_retcode',
        detectedBy: 'login_retcode',
        status: 200,
        endpoint: 'ajax/profile/detail',
        hint: expect.stringContaining('6102'),
        next: expect.stringContaining('weibo.com'),
      },
    })
  })

  it('maps a followed redirect whose final URL is a login domain to AUTH_SESSION_EXPIRED', async () => {
    const fake = createFakeFetch(() => fakeFetchResponse({
      status: 200,
      body: { ok: 1 },
      url: 'https://passport.weibo.com/sso/signin?url=x',
    }))

    const error = await createSdk(fake.fetch).users.myDetails().catch((err: unknown) => err)

    expect(error).toBeInstanceOf(WeiboSessionExpiredError)
    expect(error).toMatchObject({
      code: 'AUTH_SESSION_EXPIRED',
      context: {
        auth_mode: 'cookie',
        authFailureReason: 'redirect_to_login',
        detectedBy: 'response_url',
        status: 200,
        url: 'https://passport.weibo.com/sso/signin?url=x',
        endpoint: 'ajax/profile/detail',
      },
    })
  })

  it('keeps a non-login 3xx as API_BAD_RESPONSE', async () => {
    const fake = createFakeFetch(() => fakeFetchResponse({
      status: 302,
      headers: { location: 'https://weibo.com/other/page' },
    }))

    const error = await createSdk(fake.fetch).users.myDetails().catch((err: unknown) => err)

    expect(error).toBeInstanceOf(UnexpectedAPIResponseError)
    expect(error).toMatchObject({
      code: 'API_BAD_RESPONSE',
      context: {
        status: 302,
        location: 'https://weibo.com/other/page',
        auth_mode: 'cookie',
        endpoint: 'ajax/profile/detail',
      },
    })
  })

  it.each([
    ['404 page', '<!doctype html><title>404 Not Found</title>'],
    ['challenge page', '<html><head><title>安全验证</title></head><body>请稍后再试</body></html>'],
  ])('keeps a non-login HTML page (%s) as API_BAD_RESPONSE', async (_label, body) => {
    const fake = createFakeFetch(() => fakeFetchResponse({ status: 200, body }))

    const error = await createSdk(fake.fetch).users.myDetails().catch((err: unknown) => err)

    expect(error).toBeInstanceOf(UnexpectedAPIResponseError)
    expect(error).toMatchObject({
      code: 'API_BAD_RESPONSE',
      context: {
        status: 200,
        raw: expect.any(String),
        zodIssues: [],
        endpoint: 'ajax/profile/detail',
      },
    })
    expect((error as UnexpectedAPIResponseError).context?.authFailureReason).toBeUndefined()
  })

  it('keeps a schema validation failure as API_BAD_RESPONSE', async () => {
    const fake = createFakeFetch(() => fakeFetchResponse({
      status: 200,
      body: { ok: 1 },
    }))

    const error = await createSdk(fake.fetch).users.myDetails().catch((err: unknown) => err)

    expect(error).toBeInstanceOf(UnexpectedAPIResponseError)
    expect(error).toMatchObject({
      code: 'API_BAD_RESPONSE',
      context: {
        status: 200,
        endpoint: 'ajax/profile/detail',
        zodIssues: expect.any(Array),
      },
    })
    expect((error as UnexpectedAPIResponseError).context?.zodIssues).not.toHaveLength(0)
    expect((error as UnexpectedAPIResponseError).context?.authFailureReason).toBeUndefined()
    expect((error as UnexpectedAPIResponseError).context?.detectedBy).toBeUndefined()
  })
})
