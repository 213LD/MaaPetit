# External Notification Delivery IPC v2

`send_external_notifications_v2({ configs, title, content })` returns one result per channel in configuration order. `test_external_notification_v2({ config, locale? })` returns one result and uses a built-in sample in the requested language. The default is Simplified Chinese. Both commands use the same delivery flow.

| Field | Contract |
| --- | --- |
| `id`, `type` | Copied from the channel configuration. |
| `success`, `error` | Only `accepted` has `success: true` and `error: null`. Other statuses include a safe summary for display. |
| `status` | `accepted`, `failed`, `partial`, `unknown`, or `not_attempted`. An attempted segment with an unknown result takes precedence over partial acceptance. |
| `phase` | `validation`, `token`, `connect`, `send`, `response`, or `finished`. The initial phase is `validation`. The `connect` phase means the local request is ready to start. |
| `acceptedSegments`, `totalSegments` | The accepted count starts at 0. The total is null until the segments or single request are prepared. |
| `currentSegment` | The index is one-based and starts at null. The state starts at `not_started` and can be `in_flight`, `accepted`, `rejected`, or `unknown`. The final snapshot records an in-flight segment as `unknown`. |
| `safeErrorCode` | Null on acceptance. Allowed codes are `invalid_config`, `invalid_url`, `client_init`, `token_failed`, `deadline`, `request_failed`, `webhook_http_error`, `qq_rejected`, `qq_response_unconfirmed`, `response_read_failed`, and `interrupted`. |

The legacy batch command still returns `id`, `type`, `success`, and `error`. The legacy test command still accepts the title and body and returns its original success or error shape. The UI tracks the latest batch and channel results in dispatch order.

Webhook acceptance requires HTTP 2xx. In a Windows test, a QR-bound QQ bot delivered a sample to its bound user. The HTTP 200 reply contained string values for `id` and `timestamp` and omitted `code`, `retcode`, and `errcode`.

QQ acceptance requires HTTP 2xx and a valid UTF-8 JSON receipt with a nonempty string `id` and a nonempty string or integer `timestamp`. Any error code present must be zero, and duplicate receipt fields invalidate the receipt. Each segment must be confirmed before the next starts. An unconfirmed attempt returns `unknown` and stops subsequent segments and automatic resends. An explicit known QQ rejection without a message ID returns `qq_rejected`. The channel shows as failed, or partially accepted if an earlier segment was accepted. A stale token is invalidated for the next dispatch. The legacy commands apply the same rules.

The QQ channel deadline is the earlier of 45 seconds after the channel starts and 60 seconds after the batch starts. Token acquisition and each message request have up to 15 seconds each, including the response body. At the batch deadline the sender cancels and awaits the remaining tasks before collecting results. Local cancellation cannot undo processing on the server. Acceptance records the service acknowledgment. Client display and read status remain unverified.
