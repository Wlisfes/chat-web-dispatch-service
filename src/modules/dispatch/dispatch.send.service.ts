import { Injectable } from '@nestjs/common'
import { type ChannelQueuePayload } from '@wlisfes/chat-web-base-schema/rabbitmq'
import { WalletService } from '@/modules/wallet/wallet.service'
import { DispatchSubmitCacheService } from '@/modules/dispatch/dispatch.submit.cache'
import { DispatchSubmitRecorder } from '@/modules/dispatch/dispatch.submit.service'
import { SendmockChannel, type SendmockDeliveryResult } from '@/modules/dispatch/sendmock.channel'
import { SendmockChannelRegistry } from '@/modules/dispatch/sendmock.channel.registry'
import { SendmockRequestError } from '@/modules/dispatch/sendmock.client'
import * as SrmSchema from '@wlisfes/chat-web-base-schema/chat-web-srm-mysql'
import * as constants from '@/modules/dispatch/dispatch.constants'

/** 已有最终结果的发送记录，重投时不再重复发送。 */
const SETTLED_STATUSES = new Set<SrmSchema.TbSrmSimbankMessageSendStatus>([
    SrmSchema.TbSrmSimbankMessageSendStatus.SUCCESS,
    SrmSchema.TbSrmSimbankMessageSendStatus.FAILED,
    SrmSchema.TbSrmSimbankMessageSendStatus.REJECTED,
    SrmSchema.TbSrmSimbankMessageSendStatus.DELIVERED
])

const PENDING_STATUSES = new Set(['queued', 'sent', 'accepted'])
const FAILED_STATUSES = new Set(['undelivered', 'failed', 'rejected'])

/** 本次提交的处理结果，用于日志。 */
export interface DispatchSendOutcome {
    /** true 表示已有最终结果，本次跳过发送。 */
    skipped: boolean
    /** true 表示 SendMock 已受理，发送记录保持 submitted，等待异步结果写回。 */
    pending?: boolean
    sendStatus: SrmSchema.TbSrmSimbankMessageSendStatus
    statusCode?: string
    statusMessage?: string
    /** false 表示结果未写入：记录状态已被其他流程推进。 */
    saved?: boolean
    /** 本次提交使用的端口。 */
    portKeyId?: number
}

/**
 * 发送记录写入后通过通道注册表调用 SendMock：同步送达或失败直接写回结果，已受理则保持 submitted。
 * 回调地址和带签名的 metadata 由 SendMock 客户端生成，异步结果由回调链路写回。
 * 重投时已有最终结果则跳过；仍为 submitted 时重新调用，SendMock 不提供业务幂等去重。
 */
@Injectable()
export class DispatchSendService {
    constructor(
        private readonly sendmockChannels: SendmockChannelRegistry,
        private readonly submitRecorder: DispatchSubmitRecorder,
        private readonly submitCache: DispatchSubmitCacheService,
        private readonly walletService?: WalletService
    ) {}

    public async send(payload: ChannelQueuePayload, record: constants.SimbankMessageResult): Promise<DispatchSendOutcome> {
        if (SETTLED_STATUSES.has(record.sendStatus)) {
            return { skipped: true, sendStatus: record.sendStatus }
        }
        return await this.submit(payload, record)
    }

    /** 保留提交前的预付余额校验，再把通道快照中的发送号码、正文和目标号码交给 SendMock。 */
    private async submit(payload: ChannelQueuePayload, record: constants.SimbankMessageResult): Promise<DispatchSendOutcome> {
        const { message, route } = payload
        const sender = this.submitCache.senderOf(route.channelKeyId, record.portKeyId)
        if (!sender) {
            return await this.finish(record, {
                sendStatus: SrmSchema.TbSrmSimbankMessageSendStatus.REJECTED,
                statusCode: constants.SENDMOCK_SENDER_UNAVAILABLE_CODE,
                statusMessage: `发送缓存缺少通道端口快照：channelKeyId=${route.channelKeyId}，portKeyId=${record.portKeyId}`,
                sendTime: new Date()
            })
        }
        if (this.walletService) {
            const decision = await this.walletService.canSend(sender.userKeyId, sender.payMode)
            if (!decision.allowed) {
                return await this.finish(record, {
                    sendStatus: SrmSchema.TbSrmSimbankMessageSendStatus.REJECTED,
                    statusCode: constants.INSUFFICIENT_BALANCE_CODE,
                    statusMessage: decision.reason || '预付余额不足',
                    sendTime: new Date()
                })
            }
        }
        let result: SendmockDeliveryResult
        try {
            result = await this.sendmockChannels.send(SendmockChannel.Sms, {
                msgId: message.msgId,
                msgKeyId: record.keyId,
                from: sender.sim || String(sender.port),
                to: message.toNumber,
                body: message.content
            })
        } catch (error) {
            return await this.submissionFailed(record, error)
        }
        return await this.handleResult(record, result)
    }

    /** HTTP 2xx 的短信终态直接落库；queued、sent、accepted 保持 submitted 等待回调。 */
    private async handleResult(record: constants.SimbankMessageResult, result: SendmockDeliveryResult): Promise<DispatchSendOutcome> {
        const status = result.status.toLowerCase()
        const messageId = `SendMock 消息 ID：${result.id}`
        if (status === 'delivered') {
            return await this.finish(record, {
                sendStatus: SrmSchema.TbSrmSimbankMessageSendStatus.DELIVERED,
                statusCode: 'DELIVERED',
                statusMessage: `短信已送达（${messageId}）`,
                sendTime: new Date()
            })
        }
        if (FAILED_STATUSES.has(status)) {
            const reason = result.error_message?.trim() || `SendMock 返回状态 ${status}`
            return await this.finish(record, {
                sendStatus: SrmSchema.TbSrmSimbankMessageSendStatus.FAILED,
                statusCode: result.error_code || `SENDMOCK_${status.toUpperCase()}`,
                statusMessage: `${reason}（${messageId}）`,
                sendTime: new Date()
            })
        }
        if (PENDING_STATUSES.has(status)) {
            return {
                skipped: false,
                pending: true,
                sendStatus: SrmSchema.TbSrmSimbankMessageSendStatus.SUBMITTED,
                statusCode: `SENDMOCK_${status.toUpperCase()}`,
                statusMessage: `SendMock 已受理，当前状态 ${status}（${messageId}）`,
                portKeyId: record.portKeyId
            }
        }
        return await this.finish(record, {
            sendStatus: SrmSchema.TbSrmSimbankMessageSendStatus.REJECTED,
            statusCode: 'SENDMOCK_UNKNOWN_STATUS',
            statusMessage: `SendMock 返回未知短信状态：${result.status}（${messageId}）`,
            sendTime: new Date()
        })
    }

    /** 区分模拟号码拒绝与请求失败：前者是明确的发送失败，后者保留服务端返回的错误码和原因。 */
    private async submissionFailed(record: constants.SimbankMessageResult, error: unknown): Promise<DispatchSendOutcome> {
        const detail = error instanceof Error ? error.message : String(error)
        if (error instanceof SendmockRequestError && error.code === 'sms_rejected') {
            const providerCode = /error\s+(\d+)/i.exec(detail)?.[1] ?? 'SMS_REJECTED'
            return await this.finish(record, {
                sendStatus: SrmSchema.TbSrmSimbankMessageSendStatus.FAILED,
                statusCode: providerCode,
                statusMessage: `SendMock 拒绝发送：${detail}`,
                sendTime: new Date()
            })
        }
        const statusCode =
            error instanceof SendmockRequestError && error.code
                ? `SENDMOCK_${error.code.toUpperCase()}`
                : constants.SENDMOCK_UNAVAILABLE_CODE
        return await this.finish(record, {
            sendStatus: SrmSchema.TbSrmSimbankMessageSendStatus.REJECTED,
            statusCode: statusCode.replace(/[^A-Z0-9_]/g, '_'),
            statusMessage: `SendMock 发送失败：${detail}`,
            sendTime: new Date()
        })
    }

    private async finish(record: constants.SimbankMessageResult, outcome: constants.SimbankMessageOutcome): Promise<DispatchSendOutcome> {
        const saved = await this.submitRecorder.complete(record.keyId, outcome)
        return {
            skipped: false,
            saved,
            sendStatus: outcome.sendStatus,
            statusCode: outcome.statusCode,
            statusMessage: outcome.statusMessage
        }
    }
}
