/** SendMock 回调签名和发送适配器共用的业务通道标识。 */
export enum SendmockChannel {
    Sms = 'sms',
    Email = 'email',
    WhatsApp = 'whatsapp'
}

/** 通道适配器统一返回的结果，业务结果处理不再依赖某一供应商的字段命名。 */
export interface SendmockDeliveryResult {
    id: string
    status: string
    error_code: string | null
    error_message: string | null
}

/** 各通道适配器实现同一契约，由注册表按通道选择实现。 */
export interface SendmockChannelAdapter {
    readonly channel: SendmockChannel
    send(request: unknown): Promise<SendmockDeliveryResult>
}
