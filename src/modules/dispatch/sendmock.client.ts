import { Injectable } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { signSendmockMetadata } from '@wlisfes/chat-web-base-schema/utils'
import { SendmockChannel } from '@/modules/dispatch/sendmock.channel'

const DEFAULT_TIMEOUT_MS = 5_000
const MAX_ERROR_BODY_LENGTH = 500

export interface SendmockClientConfig {
    baseUrl: string
    apiToken: string
    metadataSecret: string
    statusCallbackUrl: string
    timeout: number
}

export interface SendmockSendInput {
    msgId: string
    msgKeyId: number
    from: string
    to: string
    body: string
}

export interface SendmockSmsResult {
    id: string
    status: string
    error_code: string | null
    error_message: string | null
}

/** SendMock 的 HTTP 错误；code 和 status 用于区分模拟拒绝、配置问题和通道不可用。 */
export class SendmockRequestError extends Error {
    constructor(
        message: string,
        public readonly code?: string,
        public readonly status?: number
    ) {
        super(message)
        this.name = 'SendmockRequestError'
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requiredText(raw: Record<string, unknown>, key: string, label: string): string {
    const value = raw[key]
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(`SendMock 配置缺少 ${label}`)
    }
    return value.trim()
}

function validateUrl(value: string, label: string): string {
    let parsed: URL
    try {
        parsed = new URL(value)
    } catch {
        throw new Error(`SendMock 配置 ${label} 不是有效 URL`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`SendMock 配置 ${label} 仅支持 HTTP 或 HTTPS`)
    }
    return value.replace(/\/+$/, '')
}

/** 解析并校验 Nacos 的 sendmock 节点，错误信息直接说明需要补充的配置项。 */
export function resolveSendmockClientConfig(raw: unknown): SendmockClientConfig {
    if (!isRecord(raw)) {
        throw new Error('缺少 SendMock 配置，请在 Nacos 配置 sendmock 节点')
    }
    const timeout = raw.timeout === undefined ? DEFAULT_TIMEOUT_MS : Number(raw.timeout)
    if (!Number.isFinite(timeout) || timeout <= 0) {
        throw new Error('SendMock 配置 timeout 必须是大于 0 的毫秒数')
    }
    return {
        baseUrl: validateUrl(requiredText(raw, 'baseUrl', 'baseUrl'), 'baseUrl'),
        apiToken: requiredText(raw, 'apiToken', 'apiToken'),
        metadataSecret: requiredText(raw, 'metadataSecret', 'metadataSecret'),
        statusCallbackUrl: validateUrl(requiredText(raw, 'statusCallbackUrl', 'statusCallbackUrl'), 'statusCallbackUrl'),
        timeout
    }
}

/** 通道号码可能不带加号，转发前统一成 E.164；字母发送者 ID 保持原样。 */
export function normalizeSendmockAddress(value: string): string {
    const address = String(value ?? '').trim()
    if (/^00\d+$/.test(address)) {
        return `+${address.slice(2)}`
    }
    if (/^\d+$/.test(address)) {
        return `+${address}`
    }
    return address
}

function responseError(response: Response, body: unknown, text: string): SendmockRequestError {
    const detail = isRecord(body) && isRecord(body.error) ? body.error : undefined
    const code = typeof detail?.code === 'string' && detail.code.length > 0 ? detail.code : `http_${response.status}`
    const message = typeof detail?.message === 'string' && detail.message.length > 0 ? detail.message : text.trim()
    const field = typeof detail?.field === 'string' && detail.field.length > 0 ? `；字段=${detail.field}` : ''
    const description = `SendMock HTTP ${response.status} [${code}]：${message || response.statusText || '未返回错误说明'}${field}`
    return new SendmockRequestError(description.slice(0, MAX_ERROR_BODY_LENGTH), code, response.status)
}

function validateSmsResult(body: unknown): SendmockSmsResult {
    if (!isRecord(body) || typeof body.id !== 'string' || body.id.length === 0 || typeof body.status !== 'string') {
        throw new SendmockRequestError('SendMock 响应缺少消息 ID 或状态，无法确认短信是否已受理')
    }
    return {
        id: body.id,
        status: body.status,
        error_code: typeof body.error_code === 'string' ? body.error_code : null,
        error_message: typeof body.error_message === 'string' ? body.error_message : null
    }
}

function transportError(error: unknown, timeoutMs: number): SendmockRequestError {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        return new SendmockRequestError(`SendMock 请求超时（${timeoutMs}ms）`, 'timeout')
    }
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : undefined
    const causeCode = isRecord(error) && isRecord(error.cause) && typeof error.cause.code === 'string' ? error.cause.code : undefined
    const reason = cause?.message || (error instanceof Error ? error.message : String(error))
    return new SendmockRequestError(`SendMock 请求失败：${reason}${causeCode ? `（${causeCode}）` : ''}`)
}

@Injectable()
export class SendmockClient {
    /** 测试可替换传输实现；生产使用 Node.js 内置 fetch。 */
    public fetchImpl: typeof fetch = fetch

    constructor(private readonly configService: ConfigService) {}

    /** 原生短信 HTTP 传输；回调 metadata 携带通道，旧版接收端会忽略新增的签名字段。 */
    public async sendSms(input: SendmockSendInput): Promise<SendmockSmsResult> {
        const config = resolveSendmockClientConfig(this.configService.get<unknown>('sendmock'))
        const metadata = signSendmockMetadata(
            { msgId: input.msgId, msgKeyId: input.msgKeyId, channel: SendmockChannel.Sms },
            config.metadataSecret
        )
        const payload = {
            from: normalizeSendmockAddress(input.from),
            to: normalizeSendmockAddress(input.to),
            body: input.body,
            status_callback: config.statusCallbackUrl,
            metadata
        }
        let response: Response
        let text: string
        try {
            response = await this.fetchImpl(`${config.baseUrl}/api/v1/sms`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${config.apiToken}`,
                    'Content-Type': 'application/json',
                    Accept: 'application/json'
                },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(config.timeout)
            })
            text = await response.text()
        } catch (error) {
            throw transportError(error, config.timeout)
        }
        let body: unknown
        try {
            body = text ? JSON.parse(text) : undefined
        } catch {
            body = undefined
        }
        if (!response.ok) {
            throw responseError(response, body, text)
        }
        return validateSmsResult(body)
    }
}
