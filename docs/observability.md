# 健康检查、Prometheus、OpenTelemetry 与告警

## 健康检查分层

| 接口 | 用途 | 失败条件 |
|------|------|----------|
| `GET /health` | 进程存活探针，不访问 Redis 或外部服务 | 仅进程无法响应 |
| `GET /health/ready` | 负载均衡接流量探针，结果缓存 5 秒 | Redis 不可用；或联网搜索依赖的工具网关不可用 |
| `GET /api/v1/admin/observability` | 超管健康详情、内置告警、队列/配置/遥测状态 | 需要超管会话 |

Worker 停止、消息死信、配置等待重启、OTLP 导出失败属于**降级/告警**，不会让
`/health/ready` 返回失败。这样网页管理和故障修复入口仍可访问，也不会在滚动发布时把所有
API 节点同时摘流量。后台入口：`/admin` → **系统** → **健康与告警**。

## Prometheus

Prometheus 端点默认关闭。监控访问边界只允许服务器环境变量配置，不能从超管后台放宽：

```env
METRICS_ENABLED=true
METRICS_TOKEN=一段独立的长随机令牌
```

抓取请求：

```bash
curl -H "Authorization: Bearer $METRICS_TOKEN" https://your.domain/metrics
```

- 未启用返回 `404`；令牌缺失或错误返回 `401`。
- 响应使用 Prometheus text format `0.0.4` 和明确的 Content-Type。
- 路由标签使用 Fastify 路由模板而不是实际 ID，避免标签基数无限增长。
- 指标不包含用户消息、Cookie、API Key 或 URL 查询参数。

示例抓取配置和规则位于 `ops/prometheus/`。

| 核心指标 | 说明 |
|----------|------|
| `wechat_ai_health_ready` | 当前节点是否可以接流量 |
| `wechat_ai_health_component_ok{component}` | Redis、工具网关、Worker、队列、配置状态 |
| `wechat_ai_http_requests_total` | 按方法、路由模板、状态段统计请求 |
| `wechat_ai_http_request_duration_seconds` | 请求延迟直方图 |
| `wechat_ai_http_5xx_ratio` | 最近五分钟 5xx 比例 |
| `wechat_ai_redis_commands_total` | 当前进程 Redis 命令结果 |
| `wechat_ai_redis_command_duration_seconds` | Redis 延迟直方图 |
| `wechat_ai_inbox_depth` / `wechat_ai_inbox_capacity` | Redis Streams 队列用量 |
| `wechat_ai_inbox_dead_letters` | 死信数量 |
| `wechat_ai_runtime_config_nodes{status}` | 配置节点收敛状态 |
| `wechat_ai_alert_active{alert}` | 内置告警是否活动 |
| `wechat_ai_rate_limit_decisions_total{scope,result,source}` | 分布式限流允许、拒绝、后端错误与本地降级 |

## OpenTelemetry（OTLP/HTTP JSON）

不配置 endpoint 时完全关闭。基础 endpoint 自动使用 `/v1/metrics` 和 `/v1/traces`；
signal-specific endpoint 按标准原样使用：

```env
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318
OTEL_EXPORTER_OTLP_PROTOCOL=http/json
OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer%20replace-me
OTEL_SERVICE_NAME=wechat-ai
OTEL_METRIC_EXPORT_INTERVAL=30000
OTEL_TRACES_SAMPLER_ARG=0.1
```

也可分别配置 `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` 和
`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`。

- 当前轻量导出器只接受 `http/json`，其他协议会停用导出并在后台告警。
- HTTP trace 使用 W3C `traceparent` 继承上下游 Trace ID；响应也返回 `traceparent`。
- 采样率为 `0..1`；HTTP 5xx 即使未采样也保留。
- Span 只记录方法、路由模板和状态码，不记录请求体、查询参数、用户标识或凭据。
- 最多缓冲 2,000 个 Span；导出失败会保留并重试，超过上限计入 dropped 指标。
- 导出请求 5 秒超时、禁止重定向、永不阻塞业务请求；停机时尽力刷新一次。

## 内置告警

后台和管理数据流会显示告警与恢复事件：Redis/必需工具网关不可用、Worker 未运行、
Inbox 达到 80%/95%、存在死信、配置加载失败或未收敛、五分钟 HTTP 5xx 达到 5%/20%、
事件循环延迟达到 1/5 秒、Prometheus 令牌缺失、OTLP 导出失败。

「健康与告警」底部同时显示分布式限流开关、Redis 后端最近错误和公共资源本地降级次数。
Prometheus 规则会在限流 Lua 出错、发生本地降级或拒绝比例持续过高时告警。

内置告警用于即时诊断；跨主机通知、静默和升级策略交给 Prometheus Alertmanager 或
OpenTelemetry 后端。随项目提供的 Prometheus 规则使用持续时间门槛，避免瞬时抖动就通知。
