# chat-web-dispatch-service

短信发送调度服务。消费通道队列 `chat.sms.channel.*`，选择端口并校验供应商预付余额，通过 SendMock 原生 `POST /api/v1/sms` 接口发送，同时把发送记录写入 SRM 库。不提供业务 HTTP 接口，只有健康检查。异步送达结果由回调链路写回，供应商计费由 Hooks 处理。

SendMock 发送传输按通道注册：业务层选择通道，适配器负责请求格式，公共客户端负责鉴权和 HTTP。签名 metadata 携带 `channel`，目前只登记短信适配器；邮件和 WhatsApp 需要分别实现适配器并接入各自的发送流程，未登记的通道会明确拒绝。当前队列、端口缓存和 SRM 写回仍只处理短信。

- 端口：`5080`
- Redis database：`5`
- 钱包 Redis：Nacos `walletRedis`，读取 Finance Redis index `3` 的供应商余额
- Nacos Data ID：`chat-web-dispatch-service.yaml`（本地开发为 `chat-web-dispatch-service-development.yaml`）
- 数据库配置键：`database.chat-web-srm`，读写发送记录，只读通道、端口、设备、供应商和报价
- RabbitMQ 虚拟主机：`/chat-sms`
- SendMock 配置：Nacos `sendmock`，包含 `baseUrl`、`apiToken`、`metadataSecret`、`statusCallbackUrl` 和可选的 `timeout`（默认 5000 毫秒）

Dispatch 使用 Bearer token 调用 `/api/v1/sms`，通过 `@wlisfes/chat-web-base-schema/utils` 的 `signSendmockMetadata` 给请求中的 `metadata` 增加 HMAC-SHA256 签名，与 Hooks 共用同一套签名和验签实现。`baseUrl` 在容器环境可设为 `http://chat-web-sendmock:8025`，`statusCallbackUrl` 设为 `http://chat-web-hooks-service:5110/sendmock/sms/webhook`。真实 token 和签名密钥只保存在 Nacos 与本地环境变量，不写入代码或模板。

本地启动前复制 `.env.example` 为 `.env` 并填写 Nacos 连接信息，然后执行 `yarn dev`。

生产部署由 main 分支流水线构建镜像并部署到 chat-home-server。服务不建独立业务库，也不对外暴露 `/api/dispatch` 或 `/feign/dispatch`。详见 deploy/RUNBOOK.md。
