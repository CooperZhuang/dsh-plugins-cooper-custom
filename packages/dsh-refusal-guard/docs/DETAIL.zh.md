# 拒答守护

DeepSeek 会以 `stop_reason: "refusal"` 结束流，DSH 把它报成 `CONTENT_REFUSED`，已经流出来的半截回复被撤回，整轮以「DeepSeek refused to answer under its content safety review」失败。拒答不是确定性的：同一段上下文下一次采样就可能过。于是抽到一次坏样本就赔掉整轮，还得你手打一句「继续」。

本插件只接管这一个失败码，挂在 agent loop 每次模型请求尝试结束后派发的 `agent/request-finish` 上，先检查结束原因（只有 `error` / `aborted` 才继续），再按顺序做两件事。

1. **重试同一步。** 最多 `maxRetries` 次，指数退避。重试发的是同一个请求（前缀缓存基本命中），对用户不可见；下一样本过了就什么都没发生。
2. **排一条续跑消息。** 重试全被拒时，通过 `Agent.followup()` 排一条 user 角色消息，然后让失败保持终态：这一轮照样以错误结束，排下的消息紧接着自己开下一轮，告诉模型「回复被内容审查拦了，换个说法继续」。

## 它不做什么

- 不改请求。loop 组装的请求是会话日志的纯函数，插件只读失败信息，不动内容。
- 不绕过内容审查。真被卡死的话题，预算用完后照样失败；插件省掉的只是「一次坏样本」的代价。
- 只认一个失败码。传输、额度、鉴权、上下文超限各有自己的处理。

## 配置

profile 的 `cordis.patch.yml` 里 `refusal-guard` 这一行。行级 `config` 是整块替换，要保留的值必须重述。

| 键 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | `false` 挂上空壳并留日志。 |
| `code` | `CONTENT_REFUSED` | 要接管的失败码。 |
| `maxRetries` | `2` | 排续跑消息前的同一步重试次数；`0` 表示直接续跑。 |
| `initialDelayMs` | `800` | 首次退避，之后翻倍。 |
| `maxDelayMs` | `6000` | 单次等待上限。 |
| `maxAutoContinuations` | `2` | 单会话可收到的续跑条数上限，防止卡死话题打转。 |
| `continuePrompt` | 见 `index.js` | 续跑消息的面模型文本。 |

## 日志

每个决定写一行 `[refusal-guard]` 前缀的日志，插件自己的历史在宿主日志里可查：

- `mounted pid=… failureCode=… retries=… continuations=…`
- `<会话>:<轮>:<步> CONTENT_REFUSED refused; retry 1/2 in 800ms`
- `<会话>:<轮>:<步> CONTENT_REFUSED refused after 2 retries; queued auto-continuation 1/2 — it opens the next turn`

## 限制

- 重试会再计一次输入 token（主要是前缀缓存读）；被拒的那次输出本来就已经计费。
- 续跑消息在会话日志里是一条真的 user 角色消息。它的 source 是 `cordis-host-runner` 而非 `user`，可以和你亲手打的区分开；但记录里仍然会多出一个以错误结束的轮次。
- 如果 profile 里已经把 `CONTENT_REFUSED` 加进某个提供方的 `retryableCodes`，那边也会重试；本插件 `maxRetries` 大于 0 时两份预算会叠加。选一个负责人：要么保持提供方策略原样，要么调高它的重试码并把这里设成 `maxRetries: 0`。
