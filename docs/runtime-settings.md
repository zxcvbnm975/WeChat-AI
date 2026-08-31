# 运行时配置（管理面板）

`/admin` → **设置** 页可以改绝大多数原本只能写在 `.env` 里的配置。

## 优先级

```
.env（进程启动时读一次）  ←  默认值
        ↓ 被覆盖
wa:settings:runtime（Redis JSON）  ←  管理面板写入
        ↓
生效配置（进程内的同一个 cfg 对象）
```

- Redis 里**没有**某一项时，就用 `.env` 的值。
- 面板里把某项改回 `.env` 默认值，会**删除**该覆盖 —— 以后再改 `.env` 又能生效。
- 「全部恢复默认」删除整份 Redis 覆盖文档。

## 版本、传播与节点一致性

每个节点每 **5 秒** 读一次 `wa:settings:runtime`，有变化才写入本进程配置并推给各服务。
所以：改动在**本节点立即生效**，其他节点**最多 5 秒**。没有用 pub/sub —— 一次 GET
相对请求路径上的 Redis 流量可以忽略，也省掉一条订阅连接。

每次实际修改、全部恢复默认或历史回滚都会生成单调递增的 `revision` 与 16 位 SHA-256
摘要。最近 50 个加密快照保存在 `wa:settings:runtime:history`，回滚会创建一个新版本，
不会改写或删除旧历史。密钥差异只展示「已设置 / 已清空 / 默认」，接口不返回密文或明文。

每个 **API 进程**（包括 `WORKER_ENABLED=false`）都会独立登记带 TTL 的配置心跳，后台「设置 →
配置生效状态」显示：已同步、配置落后、等待重启、摘要不一致或加载失败。节点退出会主动注销，
异常退出的记录会在 20 秒 TTL 到期后清理。平台模型和主域名等启动期配置保存后会明确标出
哪些节点仍在等待进程重启。配置不一致只产生后台警告，**不会**让 `/health/ready` 失败，
避免滚动发布期间所有节点同时被负载均衡摘除。

## 范围

**不可配置（env-only）**，因为它们要么在能读 Redis 之前就得正确，要么改了会破坏已有数据：

| 变量 | 原因 |
|------|------|
| `REDIS_URL` | 鸡生蛋：覆盖本身存在 Redis 里 |
| `LLM_PROVIDER_SECRET` | 改了之后用户自定义模型 key 和后台保存的平台密钥都无法解密 |
| `LLM_ALLOW_PRIVATE_NETWORK` / `LLM_ALLOW_INSECURE_HTTP` | 平台出站安全边界，只允许运维在服务器上放行 |
| `WECHAT_AI_TOKEN` / `LINUXDO_ADMIN_IDS` | 权限根，改错会把自己锁在外面 |
| `SESSION_COOKIE_NAME` / `COOKIE_SECURE` | 改了当场踢掉所有会话 |
| `CORS_ORIGINS` | 主域名以外的额外跨域白名单 |
| `WECHAT_AI_HOST` / `WECHAT_AI_PORT` | 监听端口在 `listen()` 时固定 |
| `METRICS_*` / `OTEL_*` | 监控访问令牌与外部导出地址属于部署级安全边界 |
| `RATE_LIMIT_KEY_SECRET` | Redis 限流键的 HMAC 根密钥；所有节点必须一致，轮换会重置现有窗口 |
| `ORIGIN_PROXY_SECRET` | 与 Cloudflare Worker 共享，用于认证其转发的真实客户端 IP |

平台级 `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` 与 `PUBLIC_BASE_URL`
可以由超管在「平台与站点」分组修改。四项会写入 Redis 并覆盖 `.env` 默认值，
但都标记为**需重启**：必须重启每一个 API 进程/容器后，模型客户端、识图回退、
静态页 canonical/OG URL 和提示文案才会全部切到新值。后台的「重启 Worker」只会
重启机器人轮询，不能代替进程重启。

`PUBLIC_BASE_URL` 是应用使用的规范公网地址，不会自动修改 DNS、TLS 证书、反向代理、
Cloudflare Custom Domain、Worker `ORIGINS` 或 `LINUXDO_REDIRECT_URI`。换域名时必须在
部署平台和 OAuth 应用后台同步修改；若静态 HTML 经过 Cloudflare 缓存，重启后还应清理缓存。

其余全部在面板里，包括 `TOOLS_BASE_URL` / `TOOLS_API_KEY`（密钥在 UI 里只显示掩码）。
Redis 限流开关与各入口阈值位于「分布式限流」分组，保存后热生效；算法、故障策略与
响应头详见 [`docs/rate-limiting.md`](./rate-limiting.md)。

`apps/api/src/runtime-config.test.ts` 有一条守卫用例：**任何新增的 AppConfig 字段**要么进
`SETTING_SPECS`，要么进那份 env-only 名单，否则测试直接失败。

`DEFAULT_PERSONA_SLUG` 刻意不在面板里：`cfg.defaultPersonaSlug` 在代码里没有任何消费方，
默认人设走的是数据库 `is_default`（管理台「人设」→ 设默认）。放进面板只会得到一个
「保存成功但什么都没发生」的控件。

## 需重启的项

绝大多数配置是热生效的。以下几项写入 Redis 后会打上橙色「需重启」徽章：

| 项 | 为什么 |
|----|--------|
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | 共享平台模型客户端在启动时构造；识图配置还可能回退到它 |
| `PUBLIC_BASE_URL` | 静态 SEO URL、部分提示文案在启动时生成；外部 DNS/OAuth 配置也需同步 |
| `WORKER_ENABLED` | `worker.start()` 只在启动时跑一次 |
| `REPLY_CONCURRENCY` | 消费者池在 `start()` 一次性拉起，没有单消费者取消机制，缩容做不到 |
| `LOG_LEVEL` | Fastify 创建实例时固化 logger |
| `STICKER_MAX_BYTES` | 路由注册时固化 `bodyLimit` |

## 热生效是怎么做到的

`cfg` 对象**按引用**传给 `registerRoutes` 和各个服务，所以：

- **路由**：87 处 `ctx.cfg.*` 是每请求读的，原地改 `cfg` 就够了，零改动。
- **在构造时快照选项的服务**：由 `runtime-config-apply.ts` 显式推送 ——
  `ChatService` / `TryChatService` / `BotWorkerManager` / `ActivityBus` 各有一个
  `applyRuntimeOptions`（或 `applyRuntimeConfig`）。

几个需要特殊处理、否则会静默失效的地方：

- `ChatService.webSearch` 原本在构造函数里判断一次，`WEB_SEARCH_ENABLED=false` 启动就永远
  是 `null`。现在按 tools 配置的指纹惰性重建。
- `BotWorkerManager` 的 10 个 `readonly` 标量改成可写，且 setter 里复刻了构造函数的
  clamp —— 面板不能写进一个构造函数本来会拒绝的值（比如 `leaseRenewSec=0`）。
- `leaseRenewSec` 还决定 `setInterval` 周期，改动时重新装载定时器。
- `ProactiveScheduler.globalEnabled` 被 `start()` 闩住（早退且留下 `stopped=true`），
  false→true 必须重新进 `start()`，光改标志没用。
- `setRedisCommandHook` 现在无条件安装，否则 `DATA_STREAM_ENABLED` 这个开关永远是死的。

## API

**整个页面（含只读）限超管。** 超管 = 仍是管理员的用户里 `created_at` 最早那位。

| Method | Path | 权限 | 说明 |
|--------|------|------|------|
| GET | `/api/v1/admin/settings/runtime` | **超管** | 分组 + 全部项（当前值 / env 默认值 / 是否已覆盖 / 是否需重启）+ 交叉校验警告 |
| PATCH | `/api/v1/admin/settings/runtime` | **超管** | `{ patch: {key: value}, reset: [key] }` |
| POST | `/api/v1/admin/settings/runtime/reset` | **超管** | 删除全部覆盖 |
| POST | `/api/v1/admin/settings/runtime/rollback` | **超管** | `{ revision }` 回滚到历史快照并创建新版本 |

连读也限超管：这个面板能拿到 tools 网关密钥，能整个集群关掉 worker，
payload 本身也把每一个调参项和当前生效值列了出来。普通管理员访问返回
403 `super_admin_required`。

前端跟着服务端一起收口，和「节点 / 广播 / 数据流」用同一套三处门禁：
`switchTab` 拦截并回落到「系统」页、`boot()` 隐藏侧栏按钮与 `<section>`、
命令面板（Ctrl/⌘K）过滤掉该条目。

三个写操作都会记审计（`runtime_settings_updated` / `runtime_settings_reset` /
`runtime_settings_rolled_back`），
含变更的 key 列表与需重启的 key。

密钥字段（`type: "secret"`）的约定：

- GET 只返回掩码 `••••••••`，永远不回真值
- PATCH 传空字符串 = **不修改**
- PATCH 传 `-` = **清空**
- 把掩码原样回传会被忽略，不会变成字面值

密钥不会出现在设置接口响应、健康信息或审计详情中。非空密钥覆盖使用
`LLM_PROVIDER_SECRET` 派生的 AES-256-GCM 密钥加密后再写入 Redis；升级启动时会自动把
旧版明文覆盖迁移为带版本的密文。所有 API 节点必须配置完全相同且至少 8 字符的主密钥。
主密钥缺失时后台拒绝保存新密钥；主密钥不一致或密文损坏时，该节点不会使用不可读密文，
而是回退到环境变量并在设置警告中提示。Redis 和备份仍应使用 TLS、ACL 与访问限制保护。

平台 LLM 与视觉模型请求还会执行出站保护：默认只允许 HTTPS 公网地址；保存时和每次请求前
都会阻止回环、RFC1918、链路本地、云元数据地址及解析到这些网段的域名，并禁止 HTTP
重定向，避免 Bearer Key 跟随跳转泄露。确需连接私有部署时，只能由运维在环境变量中设置
`LLM_ALLOW_PRIVATE_NETWORK=true`；确需明文 HTTP 还要同时设置
`LLM_ALLOW_INSECURE_HTTP=true`。这两个开关不会出现在超管后台。

## 交叉校验

保存时会返回警告（只提示，不改用户填的值）：租约 TTL ≤ 续约间隔、延迟上下限倒挂、
`memoryFullInjectMax < memoryTopK`、开了联网但没配 tools 网关、配了网关但密钥为空、
二次过滤与模型直出 JSON 同时开启。

## Redis 读失败时的行为

「读不到」和「不存在」必须分开——把两者都当成「没有覆盖」会让一次网络抖动
把整个节点悄悄退回 `.env`（此前被面板收紧的开关会瞬间放开）。所以：

- **轮询读失败** → 保持上一份已知配置不动，打一条日志，`refresh()` 返回 false。
- **写路径读失败** → 直接拒绝，返回 **503**。绝不能基于失败的读做合并再写回，
  那会把其他所有覆盖一起抹掉。
- **例外：全部恢复默认**。它本来就要丢弃旧文档，所以读不到时也允许执行 ——
  这是文档损坏时唯一的产品内自救路径。

## 取值受限的项

`SettingSpec.options` 声明闭集，面板渲染成下拉框，服务端对不在集合里的值直接拒绝
（不做替换，免得把拼写错误藏起来）。目前只有 `LOG_LEVEL` 用到：pino 遇到未知级别会在
Fastify 建实例时抛错，而这一项又是「需重启」，一个拼写错误会在下次重启时让每个节点
反复崩溃，而且管理接口起不来、改不回去。

## 并发写

`patch()` 是读-改-写：读 Redis 当前文档 → 合并 → 整份写回。合并是**按文档**而不是按字段的，
所以两个超管在两个节点同时保存，后写的那份会带着自己的改动覆盖掉前一份的全部改动。

为此写路径使用所有权令牌锁 `wa:settings:runtime:lock`（`SET NX EX 30`，最多重试
5 次 × 120ms），把整个集群的读-改-写串起来。写入前会用 Lua 原子校验所有权并续期，
释放同样是 Lua compare-and-delete；旧请求即使延迟到锁过期之后，也不能删除后继请求的锁。
拿不到锁或写入前已失去所有权时返回 `409 runtime_settings_busy`，绝不无锁继续写。
锁只在写路径和旧密钥迁移时使用，5 秒轮询读路径完全不碰它。

## 多节点注意

`MAX_BOTS_PER_WORKER`、`LEASE_TTL_SEC`、`REBALANCE_SLACK` 参与的是**集群共享**的租约/再平衡
协议。因为覆盖存在 Redis、所有节点读同一份，各节点最终看到的是同一组值 —— 但在 5 秒收敛
窗口内可能短暂不一致，表现为一次多余的再平衡。改这几项建议避开高峰。

每个 Worker 进程启动时还会生成独立的实例令牌，租约值同时包含 `WORKER_ID` 和该令牌。
认领会原子写入租约与 Worker 索引；续约和释放均由 Lua 比较完整所有权后执行。因此即使
固定 `WORKER_ID` 的旧进程延迟退出，也无法续约或删除重启后新进程取得的租约。旧版仅保存
`WORKER_ID` 的租约仍可展示，但新进程不会继承，会在 TTL 到期后正常重新认领。
