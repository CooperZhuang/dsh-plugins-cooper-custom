# dsh-refusal-guard

DeepSeek 以内容安全审查拒答（`CONTENT_REFUSED`）时，先自动重试同一请求，仍被拒就给会话排一条续跑消息，让工作自己接着走，不必再手打「继续」。

A DSH Host plugin: retries a request DeepSeek refused under its content safety review, and when it keeps refusing, queues one continuation so the work continues by itself.

## 行为

1. 同一 step 重试 `maxRetries` 次（指数退避）；
2. 仍被拒 → 通过 `Agent.followup()` 排一条带 `cordis-host-runner` source 的续跑消息，这一轮仍以错误结束，下一轮自动开始干活。

不改请求内容，不绕过内容审查，只接管这一个失败码。

## 配置

```yaml
- id: refusal-guard
  config:
    enabled: true
    maxRetries: 2
    maxAutoContinuations: 2
    # code, initialDelayMs, maxDelayMs, continuePrompt 见 docs/DETAIL.zh.md
```

## 文档

- 中文：[docs/DETAIL.zh.md](docs/DETAIL.zh.md)
- English: [docs/DETAIL.md](docs/DETAIL.md)
