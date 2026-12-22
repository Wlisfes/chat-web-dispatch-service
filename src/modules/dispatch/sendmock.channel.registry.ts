import { Injectable } from '@nestjs/common'
import { SendmockChannel, type SendmockChannelAdapter, type SendmockDeliveryResult } from '@/modules/dispatch/sendmock.channel'
import { SendmockRequestError } from '@/modules/dispatch/sendmock.client'
import { SendmockSmsAdapter } from '@/modules/dispatch/sendmock.sms.adapter'

/**
 * 发送通道注册表。业务层只选择通道并传入通道自己的参数，
 * 增加邮件或 WhatsApp 时注册对应适配器即可，无需在发送流程中增加条件分支。
 */
@Injectable()
export class SendmockChannelRegistry {
    private readonly adapters: ReadonlyMap<SendmockChannel, SendmockChannelAdapter>

    constructor(smsAdapter: SendmockSmsAdapter) {
        this.adapters = new Map<SendmockChannel, SendmockChannelAdapter>([[smsAdapter.channel, smsAdapter]])
    }

    public async send(channel: SendmockChannel, request: unknown): Promise<SendmockDeliveryResult> {
        const adapter = this.adapters.get(channel)
        if (!adapter) {
            throw new SendmockRequestError(`SendMock 暂未接入 ${channel} 通道，当前仅支持短信发送`, 'unsupported_channel')
        }
        return await adapter.send(request)
    }
}
