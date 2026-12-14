# 外部通知投递 IPC v2

`send_external_notifications_v2({ configs, title, content })` 按配置顺序返回结果数组。`test_external_notification_v2({ config, locale? })` 返回单个结果，由后端按语言生成固定示意文本，默认使用简体中文。两者共用发送流程。

| 字段 | 约定 |
| --- | --- |
| `id`, `type` | 取自渠道配置。 |
| `success`, `error` | 仅 `accepted` 时 `success` 为 true，且 `error` 为 null。其他状态提供可展示的安全摘要。 |
| `status` | `accepted`、`failed`、`partial`、`unknown`、`not_attempted`。任一已发起的段结果未知时，整体优先标为 `unknown`。 |
| `phase` | `validation`、`token`、`connect`、`send`、`response`、`finished`。默认 `validation`。`connect` 表示本地已准备好发起请求。 |
| `acceptedSegments`, `totalSegments` | 已确认段数初始为 0。分段或单段请求准备完成前，`totalSegments` 为 null。 |
| `currentSegment` | `index` 从 1 开始，准备首段之前为 null。`state` 为 `not_started`、`in_flight`、`accepted`、`rejected` 或 `unknown`。初始为 `not_started`，冻结快照时在途段转为 `unknown`。 |
| `safeErrorCode` | 无错误时为 null。白名单为 `invalid_config`、`invalid_url`、`client_init`、`token_failed`、`deadline`、`request_failed`、`webhook_http_error`、`qq_rejected`、`qq_response_unconfirmed`、`response_read_failed`、`interrupted`。 |

旧批量接口仍返回 `id`、`type`、`success`、`error`。旧测试接口继续接收标题及正文，返回原有成功或错误形状。前端按发起时分配的代次更新整批和每个渠道的最近结果。

Webhook 的受理以 HTTP 2xx 为准。Windows 真机测试中，扫码绑定的 QQ 机器人成功向绑定者发送测试通知。接口返回 HTTP 200，JSON 含字符串类型的 `id` 和 `timestamp`，未返回 `code`、`retcode` 或 `errcode`。

QQ 投递需要收到 2xx 和有效的 UTF-8 JSON 回执。`id` 必须为非空字符串，`timestamp` 必须为非空字符串或整数，所有出现的业务错误码必须为零。回执关键字段重复时，视为无法确认受理。每段确认受理后才继续下一段。已发起但无法确认受理的请求返回 `unknown`，停止后续段和自动补发。回执无消息 ID 且返回已知的明确拒收码时，返回 `qq_rejected`，并按先前是否有分段已受理显示失败或部分受理。失效令牌从缓存中移除，下次投递重新获取。旧命令也采用这些判定。

QQ 的绝对截止取渠道启动后 45 秒和批次启动后 60 秒中的较早时刻。令牌获取和每段消息请求各有最多 15 秒，含响应体读取。批次截止后取消并等待子任务退出，再冻结各渠道快照。本地取消无法撤销远端处理。受理状态也无法确认终端展示或已读。
