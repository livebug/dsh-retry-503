# dsh-retry-503

模型在代理回合中的请求返回 HTTP 503 或 429 时等待并重试，避免临时性的服务不可用或限流直接结束本轮。

[English](README.md) | 中文

## 功能

- 重试代理回合中返回 HTTP 503 或 429 的模型请求。
- 也能处理响应体让内置策略把它归类为非重试错误的情况，例如带 `INVALID_REQUEST` 响应体的 503，或没有被归类为 `RATE_LIMIT` 的 429。
- 默认策略：每个步骤最多重试 10 次，退避 2 秒到 60 秒，带 20% 抖动（总计约 6 分钟）。
- 计入内置 `dsh-llm-retry` 已经做过的重试，并复用它的重试 id，聊天界面显示为一条合并的重试链。
- 服务端返回 `Retry-After` 时按它等待，但不超过 `maxDelayMs`。
- 本轮取消、插件被禁用或移除时，会中止正在进行的等待。
- 其他错误仍交给内置策略；后台直接发起的 `ctx.llm.stream()` 调用（如会话标题生成）不会重试。
- 每次重试都会产生一次新的计费请求。

## 为什么需要它

一些 OpenAI 兼容服务会返回 HTTP 503，响应体类似：

```json
{
  "message": "The service is temporarily unavailable. Please try again later.",
  "type": "invalid_request_error",
  "code": "21201"
}
```

内置重试策略会把它归类为 `INVALID_REQUEST`，因此不会重试。本插件改为按 HTTP 状态匹配，于是本轮会等待并再次尝试。

HTTP 429 通常会被归类为 `RATE_LIMIT`，由内置策略重试。本插件也按 HTTP 状态匹配，因此能覆盖被误分类的 429，并在内置预算用完后沿同一条重试链继续。

## 前置条件

- DSH `0.2.x`、`0.3.x` 或 `0.4.x`（已在 `0.2.2-rc.5`、`0.3.0-rc.5` 和 `0.4.1-alpha.2` 上验证）。
- 标准 base profile 已经提供 agent loop 和 `dsh-llm-retry`。

## 兼容性

- DSH 0.2 和 0.3 在 `agent/request-error` 上分发失败事件；DSH 0.4 改为 `agent/request-finish`。插件同时监听两者并统一其载荷。
- DSH 0.2 的 Session 提供 `snapshotEvents` 而没有 `readEvents`；插件在缺少 `readEvents` 时会回退到它。
- `engines.dsh` 范围为 `>=0.2.0-0 <0.5.0-0`。

## 安装

在**插件**页：**已安装 → 添加插件**，粘贴：

```text
https://github.com/livebug/dsh-retry-503
```

或者使用 `plugin_manager`：

```text
install_bundle  target: git+https://github.com/livebug/dsh-retry-503.git
```

本地开发：把 `install_bundle` 指向这个目录，会以链接方式安装，改动经 HMR 即时生效。

## 配置

插件插入 `retry-503` 行，默认配置如下：

```yaml
- id: retry-503
  config:
    statuses: [503, 429]
    maxRetries: 10
    initialDelayMs: 2000
    maxDelayMs: 60000
    jitterRatio: 0.2
```

没有设置页面。在 profile 的 `cordis.patch.yml` 里覆盖该行即可修改：

```yaml
- id: retry-503
  config:
    statuses: [503, 429]
    maxRetries: 20
    initialDelayMs: 3000
    maxDelayMs: 120000
    jitterRatio: 0.2
```

在插件页禁用该行即可关闭重试，恢复原行为。

行 id 仍保留为 `retry-503`，以兼容已有的 profile 覆盖配置；插件现在同时处理 429。

## 行为

| 情况 | 结果 |
|---|---|
| HTTP 503 且被归类为 `INVALID_REQUEST`（例如 SCNet） | 由本插件重试 |
| HTTP 503 且被归类为 `SERVER` | 内置策略先重试，然后本插件沿同一条链继续，直到预算用完 |
| HTTP 429（通常为 `RATE_LIMIT`） | 内置策略符合条件时先重试；本插件也按 HTTP 状态匹配，并沿同一条链继续 |
| 其他错误 | 仍由现有策略处理，保持不变 |
| 重试预算用完 | 交给其他恢复监听器，随后结束本轮 |
| 本轮取消或插件禁用 | 中止正在进行的等待 |
| 后台直接调用 `ctx.llm.stream()`（如会话标题生成） | 不重试 |

插件按 provider、turn、step 读取 `llm/retry` 事件。如果内置策略已经进行了超过 `maxRetries` 次重试，本插件不再追加。

## 开发

插件是纯 JavaScript，没有构建步骤，也没有运行时依赖。

```sh
node --test test/retry-503.test.mjs
```

## 许可证

MIT
