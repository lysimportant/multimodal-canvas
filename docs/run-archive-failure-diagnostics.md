# 运行归档失败：可诊断化与重试配置

本文件记录“生成已完成，但结果归档失败”场景下的可诊断信息、可读错误文案与队列重试配置。
它不改变生成与计费语义：失败重试只重新归档，不会重新向上游提交生成请求。

## 背景

真实故障（EP001 段1 · 施压 0–30s，run `b3b9ca5d-ebf3-414b-a010-4fc51754d68f`）：

1. New API 任务已完成并回执，Worker 把结果地址暂存到 Redis（24h TTL），随后开始下载 67.7MB 视频归档。
2. 第一次下载约 2 分 36 秒后，响应体在传输中途被重置（Node `Error('aborted')` / `ECONNRESET`）。
3. 由于是 HTTPS 结果地址，`result-archiver.downloadToFile` 原样抛出底层错误；旧实现把这次错误冻结为
   `payload.firstArchiveError`，之后所有重试的 `run.error` 都显示首错的 `aborted`。
4. 后续重试时上游素材接口已固定返回 `502 artifact_request_rejected`（“Artifact redirect was rejected”），
   但界面上看不到这个真实原因，也无法判断失败发生在哪个阶段。

## Worker 侧行为

### providerJob.payload 归档诊断字段

| 字段                | 类型                                   | 含义                                             |
| ------------------- | -------------------------------------- | ------------------------------------------------ |
| `firstArchiveError` | `string`                               | 首次归档失败原因（保留原语义，不再用于最终提示） |
| `lastArchiveError`  | `string`                               | 最近一次归档失败原因（每次失败更新）             |
| `archiveAttempt`    | `number`                               | 本次失败是第几次队列尝试（1-based）              |
| `archiveStage`      | `'download' \| 'storage' \| 'archive'` | 最近一次失败发生的阶段                           |
| `archiveFailures`   | `{ attempt, message, at }[]`           | 最近 5 次失败记录（`at` 为 ISO 时间）            |

字段经 `sanitizeProviderJobPayload` 白名单持久化，`archiveFailures` 会做形状校验并截断为最近 5 条；
消息经 URL/data/base64 脱敏，不会写入签名参数。

### run.error 文案

- 第 1 次尝试：`生成已完成，归档失败：<最近错误>。仅重试归档，不会重新生成`
- 第 N(≥2) 次尝试：`生成已完成，归档失败（第 N 次尝试）：<最近错误>。仅重试归档，不会重新生成`
- 当最近错误与首次错误不同时，末尾追加 `（首次失败：<首次错误>）`，同时保留本次真实原因和根因线索；
  两者相同时不重复展示。

### 可读错误

- HTTP 失败（非视频 401/403/404/410）：`上游结果下载失败（HTTP <status>）`；响应体为 JSON 时追加
  `，<error.code>：<error.message>`（最多 4KB、消息截断）。
- 下载流中断：`上游结果传输中断（已接收 <N> 字节，<ErrorName>：<message>，code <code>）`。
- 对象存储上传连接中断：`对象存储上传连接中断（<detail>）`。
- 创建或写入归档暂存文件时，磁盘空间耗尽（`ENOSPC`）或超出配额（`EDQUOT`）显示
  `归档临时存储空间不足`，阶段为 `archive`，不会显示本地路径。
- 保底文案（watchdog/取消）保持 `provider result download cancelled or timed out`，
  取消仍走 CANCELLED 状态，不会包装成归档失败。

### URL 结果暂存与满盘处置

Worker 将远端图片、视频、音频和文本流式写入独立临时文件，同时计算字节数和 SHA-256。
文件完整后优先用 `putFile` 写入主存储。仅支持 `put` 的旧主存储和图片副本仍可使用，写入时会把暂存文件读入内存。

URL 结果下载、FFprobe 探测、缩略图、视频预览和末帧提取共用 `RESULT_ASSET_ARCHIVE_DIR`。视频超分仍使用独立的 `VIDEO_UPSCALE_TEMP_DIR`。

API 和 Worker 提取缩略图、封面、波形或末帧时，FFmpeg 输入解码、滤镜和输出编码各配置 1 个线程。720p 预览的输出编码保留 2 个线程。设置作用于每个 FFmpeg 进程，生成请求仍可同时提交。排查突发延迟时，同时检查容器内存峰值、进程和线程数、CPU 限流时间、归档盘空间及写入延迟。不同文件并行读写产生的压力可能大于重复读取同一文件。

每个 Worker 进程的运行持久化、素材解析和结果归档共用一个 Prisma 连接池。增加 Worker 副本仍会增加连接池数量。关停时先等待在途任务，关闭队列后，归档器最多再等 15 秒完成后台处理，最后由持久化模块断开数据库。Compose 的 90 秒宽限期覆盖整个关停过程。长任务可能耗尽这一时间，更新前应先检查活动运行，重启后按原运行记录核对结果。

- 本机只加载 [compose.yaml](../compose.yaml) 时，未设置归档目录的 Worker 使用系统临时目录 `/tmp`，并发下载和其他临时操作共享 512 MiB 内存盘。
- 服务器自动叠加 [compose.override.yaml](../compose.override.yaml) 后，只有 Worker 将 `worker_archive` 命名卷挂载到 `/run/video-archive`。它与上传、媒体缓存分开，但可能和数据库等卷共用宿主机磁盘。首次启用前先构建新版 Worker 镜像，Docker 用镜像里的目录属主和权限初始化空卷。已有卷要单独确认运行用户可写。
- 需要指定磁盘时，在上述两份文件之后加载 [compose.video-archive.yaml](../compose.video-archive.yaml)，以主机目录替代同一挂载点的命名卷。按文件说明预建目录并检查权限。显式配置的目录须为绝对路径，不可写时不会改写到 `/tmp`。

Docker Worker 在领取任务前检查显式配置的绝对目录是否存在、可进入并可写。启动报 `INVALID_RUNTIME_RESULT_ASSET_ARCHIVE_DIR` 时，核对挂载和目录权限。预检不预留空间。
遇到满盘提示，检查 Worker 实际暂存目录所在文件系统的剩余空间、可用 inode 和配额。
容量需覆盖同时处理的源文件和派生文件，并为同盘服务保留余量。任务正常结束时会清理暂存文件。容器异常退出后，卷或主机目录可能留有文件，须先核对在途任务，避免误删。
恢复空间或调整挂载后，使用原 Run 的归档重试找回已有结果。
需要回退时，先确认在途归档已结束，再恢复上一版 Worker 镜像和对应覆盖配置，保留现有卷。

## 队列重试配置

API 在两种入队路径（首次创建 / Outbox 投递恢复）使用同一策略：

- `RUN_QUEUE_ATTEMPTS`：队列尝试次数，默认 `3`，允许 `1~10`。
- `RUN_QUEUE_BACKOFF_MS`：指数退避基数，默认 `2000`，允许 `100~60000`。

非法值会让 API 启动失败并给出明确错误，避免静默截断。`compose.yaml` 已透传这两个变量（留空即默认值）。

## 前端展示

`FailureDiagnostics` 已接入生产界面：`App` 把 `runRecords` 传给画布（`NodeRunContext`），
`AssetNode` 的「节点信息」对话框在最近一次运行失败/取消且命中归档失败时额外展示
（普通失败不渲染，避免信息噪音）：

- 顶部错误 Alert（`run.error` 的脱敏文本）；
- Descriptions 行：`归档阶段`、`归档尝试`、`首次归档错误`、`最近归档错误`（与错误 Alert 重复时省略）；
- 区块「本次运行归档重试记录」：逐条列出 `第 N 次：<错误>` 与本地时间；
- 区块「本次运行参考素材」：参考图名称、版本与资产短 ID。

所有展示文本经过同一套脱敏，不显示签名 URL、query/token 或内联 data URL。

对本次故障之前产生的历史运行：payload 里只有 `firstArchiveError`，因此只显示首次归档错误，
不显示阶段与尝试记录；新产生的归档失败会带全量诊断字段。

## 验证

- `pnpm --filter @multimodal-canvas/worker exec vitest run src/result-archiver.test.ts src/workflow-worker.test.ts src/result-recovery.integration.test.ts`
- `pnpm --filter @multimodal-canvas/web exec vitest run src/FailureDiagnostics.test.tsx src/workspace/AssetNode.test.tsx`
- `pnpm --filter @multimodal-canvas/api exec vitest run src/runs.test.ts`
- 三个包分别执行 `typecheck`。

已完成的真实归档失败无法补归档（上游 artifact 跳转被拒），但后续同类失败会展示真实阶段、最近错误和每次尝试记录，
并可通过环境变量调整自动重试次数与间隔。
