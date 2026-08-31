# Redis 多节点分布式限流

## 设计目标

应用在 Redis 中使用 Lua 原子执行精确滑动窗口。所有 API 和 Worker 副本共享同一份窗口，
因此轮询负载均衡源站、并发撞多个节点或重启单个节点都不会重置额度。

- Redis `TIME` 是统一时钟，不依赖各服务器本地时间是否完全同步。
- 每个窗口用有 TTL 的 Sorted Set，过期请求会在下一次判断时清除，空闲身份自动回收。
- 密码登录和注册会在一次 Lua 调用中同时检查 IP 与用户名；只有全部允许才统一记账。
- IP、用户名、用户 ID、bot/peer ID 在进入 Redis 键之前先用 HMAC-SHA256 摘要。
- Redis Cluster 下所有窗口键使用相同 hash tag，多身份 Lua 不会跨 slot。
- 首次请求用 `EVAL` 装载脚本，后续使用 `EVALSHA`，避免每个请求重复传输 Lua 正文；Redis
  重启出现 `NOSCRIPT` 时会自动重新装载。
- Redis 命令失败会打开 2 秒短断路器，避免故障期间每个请求重复等待远端连接重试；随后自动
  半开探测，成功即恢复共享窗口。

## 保护范围

| 范围 | 默认每分钟 | 身份维度 | Redis 故障策略 |
|------|-----------:|----------|----------------|
| 密码登录 | 20 | IP + 用户名 | 安全关闭，返回 503 |
| 本地注册 | 10 | IP + 用户名 | 安全关闭，返回 503 |
| OAuth 发起/回调 | 各 20 | IP | 安全关闭，返回 503 |
| 邀请码预检 | 40 | IP | 安全关闭，返回 503 |
| 网页试聊模型请求 | 10 | 登录用户 | 安全关闭，返回 503 |
| 微信联系人消息 | 20 | bot + peer | 安全关闭并发送“服务繁忙” |
| 公共表情 CDN | 120 | IP | 退回有界的单节点内存窗口 |

网页试聊的每日/每会话额度继续独立生效；分布式每分钟窗口主要吸收突发模型请求。
Cloudflare/WAF 的边缘限流也应保留，它能在请求到达应用和 Redis 之前拦截连接洪泛。

## 配置

除 HMAC 密钥以外的开关与阈值都可以在 `/admin` → **设置** → **分布式限流**热修改，
Redis 覆盖会在多节点间同步。环境变量提供默认值：

```env
RATE_LIMIT_ENABLED=true
RATE_LIMIT_AUTH_LOGIN_PER_MINUTE=20
RATE_LIMIT_AUTH_REGISTER_PER_MINUTE=10
RATE_LIMIT_AUTH_OAUTH_PER_MINUTE=20
RATE_LIMIT_INVITE_PEEK_PER_MINUTE=40
RATE_LIMIT_TRY_CHAT_PER_MINUTE=10
RATE_LIMIT_CDN_PER_MINUTE=120
PEER_RATE_PER_MINUTE=20
```

生产环境应额外设置一个独立长随机值，并在每个节点保持完全一致：

```env
RATE_LIMIT_KEY_SECRET=replace-with-a-long-random-rate-limit-secret
ORIGIN_PROXY_SECRET=replace-with-another-long-random-proxy-secret
```

未设置时会依次回退到 `LLM_PROVIDER_SECRET`、`WECHAT_AI_TOKEN`、`REDIS_URL`。显式配置更利于
密钥轮换和职责隔离。轮换该值不会暴露旧身份，但会切换 Redis 键空间，使当前一分钟窗口重置。

`ORIGIN_PROXY_SECRET` 需要同时配置为 Cloudflare Worker Secret 和每个 API 节点的环境变量。
设置后，应用只在 `X-WeChat-AI-Proxy-Secret` 恒定时间校验通过时信任
`CF-Connecting-IP`；永远不信任客户端可直接伪造的 `X-Forwarded-For`。为兼容旧部署，未设置
代理密钥时仍会读取 `CF-Connecting-IP`，因此生产环境还应限制源站防火墙只允许 Cloudflare，
并尽快配置该密钥。

## HTTP 约定

受保护请求返回：

- `RateLimit-Limit`：当前一分钟额度。
- `RateLimit-Remaining`：这次决定后的剩余额度。
- `RateLimit-Reset`：下一次窗口额度释放还需多少秒。
- `Retry-After`：仅拒绝时返回，客户端至少等待多少秒。

超过额度返回 `429` 和 `error=rate_limited`。安全关闭的入口在 Redis/Lua 不可用时返回 `503`
和 `error=rate_limit_unavailable`，避免 Redis 故障变成绕过登录和模型费用保护的通道。

## 监控与排障

超管后台「系统 → 健康与告警」显示 Redis Lua 后端最近错误、本地降级次数和拒绝总数。
Prometheus 指标：

```text
wechat_ai_rate_limit_decisions_total{scope,result,source}
```

`result` 是 `allowed`、`limited` 或 `error`；`source` 是 `redis`、`local_fallback` 或
`unavailable`。标签只有固定策略名，不包含 IP、用户名或用户 ID。配套告警位于
`ops/prometheus/wechat-ai-alerts.yml`。
