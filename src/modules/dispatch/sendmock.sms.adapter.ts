import { Injectable } from '@nestjs/common'
import { SendmockChannel, type SendmockChannelAdapter, type SendmockDeliveryResult } from '@/modules/dispatch/sendmock.channel'
import { SendmockClient, SendmockRequestError, type SendmockSendInput } from '@/modules/dispatch/sendmock.client'

function readSmsInput(request: unknown): SendmockSendInput {
    if (typeof request !== 'object' || request === null) {
        throw new SendmockRequestError('SendMock 短信发送参数缺失', 'invalid_request')
    }
    const input = request as Partial<SendmockSendInput>
    if (
        typeof input.msgId !== 'string' ||
        typeof input.msgKeyId !== 'number' ||
        typeof input.from !== 'string' ||
        typeof input.to !== 'string' ||
        typeof input.body !== 'string'
    ) {
        throw new SendmockRequestError('SendMock 短信发送参数不完整', 'invalid_request')
    }
    return { msgId: input.msgId, msgKeyId: input.msgKeyId, from: input.from, to: input.to, body: input.body }
}

/** 原生短信适配器负责字段转换，HTTP 传输和状态归一化仍由公共客户端处理。 */
@Injectable()
export class SendmockSmsAdapter implements SendmockChannelAdapter {
    public readonly channel = SendmockChannel.Sms

    constructor(private readonly client: SendmockClient) {}

    public async send(request: unknown): Promise<SendmockDeliveryResult> {
        return await this.client.sendSms(readSmsInput(request))
    }
}
