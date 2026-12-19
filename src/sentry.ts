import * as Sentry from '@sentry/node'
import { XRPCError } from '@atproto/xrpc-server'

/**
 * Sentry 初始化：只做异常采集与错误上报。
 *
 * - 未配置 SENTRY_DSN 时完全不启用（零开销）
 * - 关闭性能追踪（tracesSampleRate: 0）与会话跟踪，只保留错误上报
 * - 默认自动捕获 uncaughtException / unhandledRejection
 * - 4xx（客户端参数错误）不上报，仅上报服务端错误
 */
export function initSentry() {
  const dsn = process.env.SENTRY_DSN
  if (!dsn) {
    console.log('SENTRY_DSN not set, sentry disabled')
    return
  }
  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT ?? 'production',
    release: process.env.SENTRY_RELEASE,
    // 只做错误上报，禁用性能追踪
    tracesSampleRate: 0,
    beforeSend(event, hint) {
      const err = hint?.originalException
      // 4xx 视为客户端参数错误（如 queryLabels 传入通配 uriPattern），不上报
      // XRPCError.type 为 ResponseType 枚举，值即 HTTP 状态码
      if (err instanceof XRPCError && err.type >= 400 && err.type < 500) {
        return null
      }
      return event
    },
  })
}

export { Sentry }
