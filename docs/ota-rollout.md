# OTA 签名、灰度发布与自动回滚

这套 OTA 流程用于日常业务源码热修。基础镜像、Node/system package、Dockerfile 或不可写容器仍应发布新镜像。

## 安全闭环

1. 发布机用 **Ed25519 私钥离线签名**，私钥不上传网站、不写 Redis。
2. 超管上传 `files.json` 时，API 用环境变量中的公钥验签。
3. 节点应用文件前再次验签；即使 Redis 中的 release 被篡改也不会执行。
4. 更新前生成完整变更文件备份和 pending marker。Docker 的不可变启动保护器负责处理写入中断、新版本启动失败和健康确认超时。
5. 灰度协调器先更新金丝雀节点，通过稳定观察期后再逐批推进。任一批失败立即停止扩散，并下发上一 release 的回滚任务。

信任公钥、是否强制签名和灰度安全参数都只允许通过部署环境配置，超管后台不能降低这条边界。
配置公钥后，未显式设置 `OTA_REQUIRE_SIGNATURE` 也会自动进入强制验签；只有明确设为 `false` 才用于短期迁移兼容。

## 一次性生成签名密钥

```bash
openssl genpkey -algorithm Ed25519 -out wechat-ai-ota-private.pem
openssl pkey -in wechat-ai-ota-private.pem -pubout -out wechat-ai-ota-public.pem
```

- `wechat-ai-ota-private.pem` 只保存在发布机或 CI Secret 中。
- `wechat-ai-ota-public.pem` 分发到每个 API/Worker 节点，建议只读挂载为 Docker Secret。

节点配置：

```env
OTA_REQUIRE_SIGNATURE=true
OTA_SIGNING_PUBLIC_KEY_FILE=/run/secrets/wechat-ai-ota-public.pem
OTA_ROLLOUT_CANARY_COUNT=1
OTA_ROLLOUT_BATCH_SIZE=3
OTA_ROLLOUT_BAKE_SEC=60
OTA_ROLLOUT_NODE_TIMEOUT_SEC=600
OTA_BOOT_STABILITY_SEC=30
OTA_BOOT_CONFIRM_TIMEOUT_SEC=180
```

`OTA_BOOT_CONFIRM_TIMEOUT_SEC` 应大于 `OTA_BOOT_STABILITY_SEC`，并留出 Redis/Worker 初始化时间。
生产多节点还应为每个节点设置固定且唯一的 `WORKER_ID`。协调器可以按 hostname/label/region 识别一次普通重启后的新随机 ID，但固定 ID 能消除同机多进程时的歧义。

## 打包与发布

```bash
node scripts/release-pack.mjs --sign-key ./wechat-ai-ota-private.pem
```

也可以把私钥路径放在发布机的 `OTA_SIGNING_PRIVATE_KEY_FILE`。输出的
`dist/release/<版本>/files.json` 会带 `signature.algorithm/keyId/value`。

在 `/admin` → **部署节点**：

1. 点“上传通道包”，选择签名后的 `files.json`。
2. 确认页面显示“已签名”和预期的 `keyId`。
3. 点“启动灰度发布”。后台先更新金丝雀、观察稳定期，再逐批推进。
4. 发布中可点“停止并回滚”。发生失败时系统也会自动进入回滚。

自动回滚版本优先选择目标节点当前正在运行、且仍保存在 release 历史中的版本；否则选择目标版本之前最新的 release。首次 OTA 前应先保留一份可用 release，否则启用自动回滚的灰度任务会以 `ota_rollback_release_not_found` 拒绝启动。

## 两层回滚

| 层 | 触发 | 恢复方式 |
|---|---|---|
| 节点本地启动保护 | 文件写入中断、安装失败、新版本无法启动或未在时限内确认 | `.wa-backup` + `.wa-ota-pending.json` 恢复旧文件和 `.wa-version` |
| 舰队灰度协调 | 节点更新失败、离线超时、观察期失败、超管中止 | 停止后续批次，向已进入发布流程的节点下发上一 release |

`scripts/ota-launcher.mjs` 被明确排除在 OTA 白名单之外，只能随新 Docker 镜像更新，避免待验证代码改坏自己的恢复程序。老镜像必须至少重建一次，才能获得本地启动保护；灰度协调和 release 回滚不受此限制。

## 管理 API

| Method | Path | 说明 |
|---|---|---|
| GET | `/api/v1/admin/releases/rollouts/current` | 当前活动灰度任务及逐节点状态 |
| GET | `/api/v1/admin/releases/rollouts` | 最近灰度/回滚历史 |
| POST | `/api/v1/admin/releases/rollouts` | 创建任务；支持 `version/canaryCount/batchSize/bakeSeconds/autoRollback` |
| POST | `/api/v1/admin/releases/rollouts/:id/abort` | 停止扩散；默认 `{ rollback: true }` |

原有单节点更新与 `/nodes/update-outdated` 仍保留为人工应急接口，不作为后台默认发布路径。
