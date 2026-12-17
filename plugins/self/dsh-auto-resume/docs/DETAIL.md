# 断网自动续跑

网络一断，本轮就废了——这是这个插件要解决的问题。

DSH 本来就会重试一次失败的模型请求，但重试次数是有限的（`@deepseek-ai/dsh-llm-retry` 加上各提供方自己的 `retryPolicy`，例如走 trae 车道时是 2 次）。次数用光之后，本轮以 `本轮运行失败 / 渠道网络请求失败（直连；UND_ERR_CONNECT_TIMEOUT）` 收尾，然后就没有然后了：活停在半路，得等你回来手动敲一句「继续」。

这个插件盯着**已经落盘的 `turn/end` 事件**：只要这一轮是因为网络类故障（`TRANSPORT`、`TIMEOUT`、`SERVER`、`RATE_LIMIT` 等）失败的，就替你发一条**普通用户消息「继续」**，把干到一半的活接着往下推。

## 为什么是「事件」而不是「每 30 秒查一次」

会话日志是唯一事实来源。一轮失败不管你是盯着屏幕还是去干别的了，都会作为 `turn/end` 写进日志；重启之后同一份日志会重放出同样的判断。所以：

- 不需要 `setInterval` 轮询，不占 CPU，也不会漏掉「你不在的时候断的网」；
- 不需要记住「这一轮我续过了没有」——那种写在内存里的状态一崩溃就丢。

节奏上它仍然像个看门狗：第一次续跑等 `baseDelayMs`（默认 2 秒），之后每次翻倍退避到 `maxDelayMs`（默认 60 秒）封顶。

## 它不会做的事（这些失败**不**续跑）

| 失败 | 为什么不管 |
|---|---|
| `AUTH` / `INVALID_CREDENTIAL` | 密钥失效，再试一百次也一样 |
| `QUOTA` / `ACCOUNT_QUOTA` | 额度耗尽，续跑只是继续失败 |
| `CONTEXT_WINDOW_EXCEEDED` | 上下文超限，需要压缩而不是重试 |
| `CONTENT_REFUSED` | 内容被拒 |
| `aborted` | 你自己按了停止 |

另外：

- **有上限**。`maxAttemptsPerWindow`（默认 6 次 / 30 分钟）用满后不是放弃，而是等到时间窗空出一个名额再继续；`maxTotalAttempts`（默认 40 次）是每个会话的硬顶。
- **有熔断**。连续 `breakerFailures`（默认 8）次「续了又失败」会打开熔断，冷却 `breakerCooldownMs`（默认 5 分钟）后再试，防止一条彻底断掉的链路变成死循环烧额度。
- **不抢你的话**。如果你已经自己排了一条消息在输入队列里，插件会跳过这次续跑。
- **不管子 agent**。子 agent 的回合由父回合管，默认不动它。

## 配置

装好之后在 profile 的 `cordis.patch.yml` 里改 `auto-resume` 这一行即可（插件的 `cordis.patch.yml` 已经写好默认值）：

```yaml
- id: auto-resume
  config:
    enabled: true
    prompt: '继续'
    maxAttemptsPerWindow: 6
    windowMs: 1800000
    maxTotalAttempts: 40
    baseDelayMs: 2000
    maxDelayMs: 60000
    breakerFailures: 8
    breakerCooldownMs: 300000
    resumableCodes: [TRANSPORT, TIMEOUT, SERVER, RATE_LIMIT, EMPTY_RESPONSE, STREAM_CLOSED, STREAM_CUT, MALFORMED_RESPONSE, UNKNOWN]
```

想更激进就把 `resumableCodes` 加上 `MALFORMED_RESPONSE`，或者把 `baseDelayMs` 调到 1000；想更保守就把 `maxAttemptsPerWindow` 降到 3。

## 观察

插件触发时会写日志（`auto-resume: ...`），可以用 `/export` 或会话日志查看。触发后的对话里会出现一条来源为你的「继续」消息，和你自己敲的完全一样——因为它就是一条普通用户消息。

## 已知限制

- 只是**重发提示**，不是断点续传：模型会看到完整对话（包括它自己断掉的那半截），但不会从断掉的那个 token 接着吐。
- 如果断流发生在工具执行中途，工具那一步的结果可能未定义，模型会被要求自己核对当前状态。
- 插件只在 DSH 进程活着的时候工作；进程本身崩掉要靠重启 + 会话恢复。
