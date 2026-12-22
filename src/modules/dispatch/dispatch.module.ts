import { Module } from '@nestjs/common'
import { DispatchChannelNotifier } from '@/modules/dispatch/dispatch.notifier'
import { DispatchSubmitCacheService } from '@/modules/dispatch/dispatch.submit.cache'
import { DispatchService } from '@/modules/dispatch/dispatch.service'
import { DispatchSubmitRecorder } from '@/modules/dispatch/dispatch.submit.service'
import { DispatchSendService } from '@/modules/dispatch/dispatch.send.service'
import { SendmockChannelRegistry } from '@/modules/dispatch/sendmock.channel.registry'
import { SendmockClient } from '@/modules/dispatch/sendmock.client'
import { SendmockSmsAdapter } from '@/modules/dispatch/sendmock.sms.adapter'
import { WalletModule } from '@/modules/wallet/wallet.module'

/** 短信消费模块：只消费队列，不提供接口。入库后调用 SendMock 原生短信接口；异步结果写回和供应商计费由回调链路处理。 */
@Module({
    imports: [WalletModule],
    providers: [
        SendmockClient,
        SendmockSmsAdapter,
        SendmockChannelRegistry,
        DispatchChannelNotifier,
        DispatchSubmitCacheService,
        DispatchSubmitRecorder,
        DispatchSendService,
        DispatchService
    ]
})
export class DispatchModule {}
