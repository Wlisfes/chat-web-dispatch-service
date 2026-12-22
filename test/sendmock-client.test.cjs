const test = require('node:test')
const assert = require('node:assert/strict')
const { createHmac } = require('node:crypto')
require('reflect-metadata')
const { ConfigService } = require('@nestjs/config')
const {
    SendmockClient,
    SendmockRequestError,
    normalizeSendmockAddress,
    resolveSendmockClientConfig
} = require('../dist/modules/dispatch/sendmock.client')
const { signSendmockMetadata } = require('@wlisfes/chat-web-base-schema/utils')

const SECRET = 'sendmock-test-secret'
const sendmock = {
    baseUrl: 'http://chat-web-sendmock:8025/',
    apiToken: 'dispatch-test-token',
    metadataSecret: SECRET,
    statusCallbackUrl: 'http://chat-web-hooks-service:5110/sendmock/sms/webhook',
    timeout: 1234
}

function createClient(configuration = sendmock) {
    return new SendmockClient(new ConfigService({ sendmock: configuration }))
}

function jsonResponse(status, body) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

test('签名协议与 Hooks 已发布的独立向量一致，且不修改原 metadata', () => {
    const original = { msgId: '123456', msgKeyId: 789, channel: 'sandbox' }
    const signed = signSendmockMetadata(original, SECRET)
    assert.equal(signed.signature, 'v1=XK1y_2d1hd-1JYTRlpE2gSXMhtJxSB5QZb27HswnaFc')
    assert.deepEqual(original, { msgId: '123456', msgKeyId: 789, channel: 'sandbox' })
})

test('号码统一为带加号的 E.164，字母发送者 ID 与非数字内容保持原样', () => {
    assert.equal(normalizeSendmockAddress('8613800138000'), '+8613800138000')
    assert.equal(normalizeSendmockAddress('008613800138000'), '+8613800138000')
    assert.equal(normalizeSendmockAddress(' +8613800138000 '), '+8613800138000')
    assert.equal(normalizeSendmockAddress('MyBrand'), 'MyBrand')
    assert.equal(normalizeSendmockAddress(''), '')
})

test('使用 Bearer token 调用原生短信接口，携带回调地址和可验签的 metadata', async () => {
    const client = createClient()
    let request
    client.fetchImpl = async (url, init) => {
        request = { url, init }
        return jsonResponse(201, { id: 'SM1', status: 'queued', error_code: null, error_message: null, extra: 'ignored' })
    }
    const result = await client.sendSms({
        msgId: 'order-123',
        msgKeyId: 789,
        from: '8613800000000',
        to: '8613800138000',
        body: '您的验证码是 123456'
    })
    assert.equal(request.url, 'http://chat-web-sendmock:8025/api/v1/sms')
    assert.equal(request.init.method, 'POST')
    assert.equal(request.init.headers.Authorization, 'Bearer dispatch-test-token')
    assert.equal(request.init.headers['Content-Type'], 'application/json')
    assert.equal(request.init.headers.Accept, 'application/json')
    assert.equal(request.init.signal instanceof AbortSignal, true)
    const body = JSON.parse(request.init.body)
    const unsigned = JSON.stringify({ channel: 'sms', msgId: 'order-123', msgKeyId: 789 })
    const expected = createHmac('sha256', SECRET).update(`sendmock.metadata.v1\n${unsigned}`, 'utf8').digest('base64url')
    assert.deepEqual(body, {
        from: '+8613800000000',
        to: '+8613800138000',
        body: '您的验证码是 123456',
        status_callback: 'http://chat-web-hooks-service:5110/sendmock/sms/webhook',
        metadata: { msgId: 'order-123', msgKeyId: 789, channel: 'sms', signature: `v1=${expected}` }
    })
    assert.deepEqual(result, { id: 'SM1', status: 'queued', error_code: null, error_message: null })
})

test('Nacos sendmock 配置缺失或字段无效时给出可定位的中文错误，且不发出请求', async () => {
    const configService = new ConfigService({})
    const client = new SendmockClient(configService)
    let called = false
    client.fetchImpl = async () => ((called = true), jsonResponse(201, {}))
    await assert.rejects(
        client.sendSms({ msgId: 'm1', msgKeyId: 1, from: '1', to: '2', body: 'x' }),
        /缺少 SendMock 配置，请在 Nacos 配置 sendmock 节点/
    )
    assert.equal(called, false)
    assert.throws(() => resolveSendmockClientConfig(undefined), /缺少 SendMock 配置/)
    assert.throws(() => resolveSendmockClientConfig({ ...sendmock, apiToken: ' ' }), /缺少 apiToken/)
    assert.throws(() => resolveSendmockClientConfig({ ...sendmock, metadataSecret: '' }), /缺少 metadataSecret/)
    assert.throws(() => resolveSendmockClientConfig({ ...sendmock, statusCallbackUrl: 'file:///tmp/x' }), /仅支持 HTTP 或 HTTPS/)
    assert.throws(() => resolveSendmockClientConfig({ ...sendmock, baseUrl: 'not a url' }), /baseUrl 不是有效 URL/)
    assert.throws(() => resolveSendmockClientConfig({ ...sendmock, timeout: 0 }), /timeout 必须是大于 0 的毫秒数/)
    assert.equal(resolveSendmockClientConfig({ ...sendmock, timeout: undefined }).timeout, 5000)
})

test('SendMock 返回 4xx/5xx 时保留 HTTP 状态、错误码、消息和 field', async () => {
    const client = createClient()
    client.fetchImpl = async () =>
        jsonResponse(400, { error: { code: 'sms_rejected', message: 'Rejected with error 21211 (magic number)' } })
    await assert.rejects(
        client.sendSms({ msgId: 'm1', msgKeyId: 1, from: '1', to: '2', body: 'x' }),
        error =>
            error instanceof SendmockRequestError &&
            error.status === 400 &&
            error.code === 'sms_rejected' &&
            error.message.includes('HTTP 400 [sms_rejected]：Rejected with error 21211')
    )
    client.fetchImpl = async () => jsonResponse(400, { error: { code: 'invalid_input', message: 'body is required', field: 'body' } })
    await assert.rejects(
        client.sendSms({ msgId: 'm1', msgKeyId: 1, from: '1', to: '2', body: 'x' }),
        /HTTP 400 \[invalid_input\]：body is required；字段=body/
    )
})

test('SendMock 网关错误没有 JSON 时保留 HTTP 状态和响应摘要', async () => {
    const client = createClient()
    client.fetchImpl = async () => new Response('upstream gateway unavailable', { status: 502, statusText: 'Bad Gateway' })
    await assert.rejects(
        client.sendSms({ msgId: 'm1', msgKeyId: 1, from: '1', to: '2', body: 'x' }),
        error =>
            error instanceof SendmockRequestError &&
            error.status === 502 &&
            error.code === 'http_502' &&
            error.message.includes('HTTP 502 [http_502]：upstream gateway unavailable')
    )
})

test('请求超时、连接失败和无效的 2xx 响应都转换成包含原因的客户端错误', async () => {
    const input = { msgId: 'm1', msgKeyId: 1, from: '1', to: '2', body: 'x' }
    const client = createClient()
    client.fetchImpl = async () => {
        throw Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' })
    }
    await assert.rejects(
        client.sendSms(input),
        error => error instanceof SendmockRequestError && error.message === 'SendMock 请求超时（1234ms）'
    )
    client.fetchImpl = async () => {
        throw new TypeError('fetch failed', {
            cause: Object.assign(new Error('connect ECONNREFUSED 172.18.0.9:8025'), { code: 'ECONNREFUSED' })
        })
    }
    await assert.rejects(client.sendSms(input), /SendMock 请求失败：connect ECONNREFUSED 172\.18\.0\.9:8025（ECONNREFUSED）/)
    client.fetchImpl = async () => jsonResponse(201, { status: 'queued' })
    await assert.rejects(client.sendSms(input), /SendMock 响应缺少消息 ID 或状态/)
    client.fetchImpl = async () => new Response('', { status: 201 })
    await assert.rejects(client.sendSms(input), /SendMock 响应缺少消息 ID 或状态/)
})
