const test = require('node:test')
const assert = require('node:assert/strict')
const { DispatchSendService } = require('../dist/modules/dispatch/dispatch.send.service')
const { SendmockChannelRegistry } = require('../dist/modules/dispatch/sendmock.channel.registry')
const { SendmockChannel } = require('../dist/modules/dispatch/sendmock.channel')
const { DispatchSubmitRecorder } = require('../dist/modules/dispatch/dispatch.submit.service')
const { SendmockRequestError } = require('../dist/modules/dispatch/sendmock.client')
const { WalletService } = require('../dist/modules/wallet/wallet.service')

const record = { keyId: 99, portKeyId: 2001, simbankKeyId: 3001, sendStatus: 'submitted' }
const payload = {
    message: {
        msgId: 'm1',
        toNumber: '8613800138000',
        content: '您的验证码是 123456',
        segments: 1,
        countryKeyId: 1077
    },
    route: { channelKeyId: 1001, channelAlias: 'C1' }
}

function recorder(affected = 1) {
    const calls = []
    return {
        calls,
        complete: async (keyId, outcome, msgId) => (calls.push({ keyId, outcome, msgId }), affected > 0)
    }
}

function cache(sender = { sim: '8613800000000', port: 1, userKeyId: 7, payMode: 'postpaid' }) {
    return {
        senderOf: () => sender
    }
}

function client(response = { id: 'SM_PENDING_1', status: 'queued', error_code: null, error_message: null }) {
    const calls = []
    return {
        calls,
        send: async (channel, input) => {
            calls.push({ channel, ...input })
            if (response instanceof Error) {
                throw response
            }
            return response
        }
    }
}

test('SendMock 受理后保持 submitted 等待回调，并传递消息ID、记录主键、号码和正文', async () => {
    const sendmock = client()
    const rec = recorder()
    const outcome = await new DispatchSendService(sendmock, rec, cache()).send(payload, record)
    assert.deepEqual(sendmock.calls, [
        {
            channel: 'sms',
            msgId: 'm1',
            msgKeyId: 99,
            from: '8613800000000',
            to: '8613800138000',
            body: '您的验证码是 123456'
        }
    ])
    assert.equal(outcome.pending, true)
    assert.equal(outcome.sendStatus, 'submitted')
    assert.equal(outcome.statusCode, 'SENDMOCK_QUEUED')
    assert.match(outcome.statusMessage, /SM_PENDING_1/)
    assert.equal(rec.calls.length, 0, '受理时不写回最终结果')
})

test('SIM 号码为空时使用端口快照，sent 与 accepted 仍保持待回调状态', async () => {
    for (const status of ['sent', 'accepted']) {
        const sendmock = client({ id: 'SM2', status, error_code: null, error_message: null })
        const outcome = await new DispatchSendService(sendmock, recorder(), cache({ sim: null, port: 2001, payMode: 'postpaid' })).send(
            payload,
            record
        )
        assert.equal(sendmock.calls[0].from, '2001')
        assert.equal(outcome.pending, true)
        assert.equal(outcome.statusCode, `SENDMOCK_${status.toUpperCase()}`)
    }
})

test('SendMock 同步返回 delivered 时写回 delivered 结果', async () => {
    const rec = recorder()
    const sendmock = client({ id: 'SM_DELIVERED', status: 'delivered', error_code: null, error_message: null })
    const outcome = await new DispatchSendService(sendmock, rec, cache()).send(payload, record)
    assert.equal(outcome.sendStatus, 'delivered')
    assert.equal(outcome.saved, true)
    assert.equal(rec.calls[0].keyId, 99)
    assert.equal(rec.calls[0].outcome.statusCode, 'DELIVERED')
    assert.match(rec.calls[0].outcome.statusMessage, /SM_DELIVERED/)
    assert.ok(rec.calls[0].outcome.sendTime instanceof Date)
})

test('SendMock 同步返回失败时保留错误码、详细原因和消息ID', async () => {
    const rec = recorder()
    const reason = 'Message filtered: Twilio or the carrier filtered the message, for example because of its content.'
    const sendmock = client({ id: 'SM_FAILED_1', status: 'undelivered', error_code: '30003', error_message: reason })
    const outcome = await new DispatchSendService(sendmock, rec, cache()).send(payload, record)
    assert.equal(outcome.sendStatus, 'failed')
    assert.equal(outcome.statusCode, '30003')
    assert.equal(rec.calls[0].outcome.statusMessage, `${reason}（SendMock 消息 ID：SM_FAILED_1）`)
    assert.ok(rec.calls[0].outcome.sendTime instanceof Date)
})

test('SendMock 模拟号码拒绝时写回 failed 并提取供应商错误码', async () => {
    const rec = recorder()
    const error = new SendmockRequestError(
        'SendMock HTTP 400 [sms_rejected]：Rejected with error 21211 (magic number)',
        'sms_rejected',
        400
    )
    const outcome = await new DispatchSendService(client(error), rec, cache()).send(payload, record)
    assert.equal(outcome.sendStatus, 'failed')
    assert.equal(outcome.statusCode, '21211')
    assert.match(rec.calls[0].outcome.statusMessage, /SendMock 拒绝发送/)
    assert.match(rec.calls[0].outcome.statusMessage, /Rejected with error 21211/)
})

test('SendMock 连接失败或超时时记为 rejected，不抛错且保留详细原因', async () => {
    const rec = recorder()
    const sendmock = client(new SendmockRequestError('SendMock 请求失败：connect ECONNREFUSED（ECONNREFUSED）'))
    const outcome = await new DispatchSendService(sendmock, rec, cache()).send(payload, record)
    assert.equal(outcome.sendStatus, 'rejected')
    assert.equal(outcome.statusCode, 'SENDMOCK_UNAVAILABLE')
    assert.equal(rec.calls[0].outcome.statusMessage, 'SendMock 发送失败：SendMock 请求失败：connect ECONNREFUSED（ECONNREFUSED）')
    assert.equal(rec.calls[0].outcome.sendTime.getTime() > 0, true)
})

test('SendMock 返回非预期状态码时写回 rejected，保留状态码且不误判为待回调', async () => {
    const rec = recorder()
    const sendmock = client(new SendmockRequestError('SendMock HTTP 500 [internal_error]：operation failed', 'internal_error', 500))
    const outcome = await new DispatchSendService(sendmock, rec, cache()).send(payload, record)
    assert.equal(outcome.sendStatus, 'rejected')
    assert.equal(outcome.statusCode, 'SENDMOCK_INTERNAL_ERROR')
    assert.match(rec.calls[0].outcome.statusMessage, /HTTP 500 \[internal_error\]：operation failed/)
})

test('SendMock 返回未知短信状态时记为 rejected，避免记录永久停在 submitted', async () => {
    const rec = recorder()
    const sendmock = client({ id: 'SM_UNKNOWN', status: 'paused', error_code: null, error_message: null })
    const outcome = await new DispatchSendService(sendmock, rec, cache()).send(payload, record)
    assert.equal(outcome.sendStatus, 'rejected')
    assert.equal(outcome.statusCode, 'SENDMOCK_UNKNOWN_STATUS')
    assert.match(outcome.statusMessage, /paused/)
})

test('提交缓存缺少端口快照时拒绝发送，避免使用错误号码', async () => {
    const sendmock = client()
    const rec = recorder()
    const outcome = await new DispatchSendService(sendmock, rec, { senderOf: () => undefined }).send(payload, record)
    assert.equal(outcome.sendStatus, 'rejected')
    assert.equal(outcome.statusCode, 'SENDMOCK_SENDER_UNAVAILABLE')
    assert.equal(sendmock.calls.length, 0)
    assert.equal(rec.calls.length, 1)
})

test('重投时已有最终结果的记录跳过 SendMock 调用', async () => {
    for (const sendStatus of ['success', 'failed', 'rejected', 'delivered']) {
        const sendmock = client()
        const rec = recorder()
        const outcome = await new DispatchSendService(sendmock, rec, cache()).send(payload, { ...record, sendStatus })
        assert.equal(outcome.skipped, true)
        assert.equal(sendmock.calls.length, 0)
        assert.equal(rec.calls.length, 0)
    }
})

test('写回结果只更新仍为 submitted 的记录', async () => {
    let captured
    const dataSource = {
        createQueryBuilder: () => {
            const builder = {
                update: () => builder,
                set: values => ((captured = { values }), builder),
                where: (sql, params) => ((captured.where = { sql, params }), builder),
                updateEntity: () => builder,
                execute: async () => ({ affected: 0 })
            }
            return builder
        }
    }
    const saved = await new DispatchSubmitRecorder(dataSource, {}).complete(99, {
        sendStatus: 'success',
        statusCode: 'OK',
        statusMessage: 'x'.repeat(600),
        sendTime: new Date()
    })
    assert.equal(saved, false)
    assert.equal(captured.where.params.submitted, 'submitted')
    assert.equal(captured.values.statusMessage.length, 512)
})

test('重投时记录仍为 submitted：再次调用 SendMock', async () => {
    const sendmock = client()
    const outcome = await new DispatchSendService(sendmock, recorder(), cache()).send(payload, record)
    assert.equal(sendmock.calls.length, 1)
    assert.equal(outcome.pending, true)
})

test('预付供应商发送前直接读取 Redis 余额，余额不足时不调用 SendMock', async () => {
    const reads = []
    const walletRedis = { hGet: async (key, field) => (reads.push([key, field]), '0') }
    const sendmock = client()
    const rec = recorder()
    const submitCache = cache({ sim: '8613800000000', port: 1, userKeyId: 7, payMode: 'prepaid' })
    const outcome = await new DispatchSendService(sendmock, rec, submitCache, new WalletService(walletRedis)).send(payload, record)
    assert.deepEqual(reads, [['chat-web-finance:srm:balances', '7']])
    assert.equal(sendmock.calls.length, 0)
    assert.equal(outcome.statusCode, 'INSUFFICIENT_BALANCE')
})

test('后付供应商不读取 Redis 余额，预付余额充足时允许调用 SendMock', async () => {
    let reads = 0
    const walletRedis = { hGet: async () => (reads++, '10') }
    const wallet = new WalletService(walletRedis)
    assert.deepEqual(await wallet.canSend(7, 'postpaid'), { allowed: true })
    assert.equal(reads, 0)
    assert.deepEqual(await wallet.canSend(7, 'prepaid'), { allowed: true, balance: 10 })
    const sendmock = client()
    const outcome = await new DispatchSendService(
        sendmock,
        recorder(),
        cache({ sim: null, port: 2001, userKeyId: 7, payMode: 'prepaid' }),
        wallet
    ).send(payload, record)
    assert.equal(reads, 2)
    assert.equal(sendmock.calls.length, 1)
    assert.equal(outcome.pending, true)
})

test('通道注册表按标识选择适配器，未接入邮件或 WhatsApp 时拒绝且不调用短信适配器', async () => {
    const sent = []
    const smsAdapter = {
        channel: 'sms',
        send: async input => {
            sent.push(input)
            return { id: 'SM_OK', status: 'queued', error_code: null, error_message: null }
        }
    }
    const registry = new SendmockChannelRegistry(smsAdapter)
    const smsInput = { msgId: 'm1', msgKeyId: 99, from: '1001', to: '1002', body: '验证码' }
    assert.deepEqual(await registry.send(SendmockChannel.Sms, smsInput), {
        id: 'SM_OK',
        status: 'queued',
        error_code: null,
        error_message: null
    })
    for (const channel of [SendmockChannel.Email, SendmockChannel.WhatsApp]) {
        await assert.rejects(
            registry.send(channel, {}),
            error => error instanceof SendmockRequestError && error.code === 'unsupported_channel' && error.message.includes(channel)
        )
    }
    assert.deepEqual(sent, [smsInput])
})
