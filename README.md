# multimodal-canvas

以 PC Web 为主的多模态创作画布。用户组织文字、图片、音频和视频节点，通过连线与资源引用执行模型任务，保存画布、素材版本和结果。

## 当前职责

| 组件                | 负责                                                       |
| ------------------- | ---------------------------------------------------------- |
| Canvas Web          | 节点编辑、参数输入、资源引用、任务与结果展示               |
| Canvas API / Worker | 身份和资源归属、任务持久化、防重、请求序列化、结果归档     |
| New API             | 身份授权、分组和模型权限、能力判断、价格、预扣、计费及账单 |
| PostgreSQL          | 用户映射、画布、资源元数据、Run 和执行授权                 |
| Redis               | 队列与运行配置                                             |
| 香港 OSS            | 私有素材原件和派生文件的主存储                             |

Canvas 不维护钱包、报价、预估费用或金额账本，也不按模型名或目录能力再次限制用户的时长、模式、数量、比例、分辨率和媒体引用。用户输入经对应协议转发，由 New API / 上游判断是否支持。登录、所有权、数据结构、资源版本、路径安全和发送防重仍由 Canvas 保证。

图片常用比例按短边 16 px 对齐生成请求尺寸，菜单与摘要按相同规则读回，保存或刷新后仍显示所选比例。无法转换为像素的自定义清晰度、比例保留原值交给上游；修改质量不会将其替换为默认尺寸。视频和推理强度兼容读取已有参数别名，用户明确重新选择时收敛对应字段；音频语速等数值为 0 时仍显示已设置值。

## 画布操作

用鼠标左键双击画布空白处、节点或选区可打开对应的操作菜单。右键保留浏览器原生菜单。多选或成组后，从外框右侧的「＋」拖到已有节点可批量连线，拖到空白处可选择新建下游节点。选区端口使用当前选中的可见节点，分组端口使用该组的可见成员。一次撤销可还原整次连线。

## 生成请求与并发

图片、视频、文本和音频等生成请求没有 Canvas 设置的最大并发数。管理员和用户都无需配置并发。已登录用户直接提交生成请求时，API 不按活跃任务数拒绝，也不扣减普通接口的每分钟请求额度。身份、资源归属、幂等和重复发送检查仍生效。

「设置 → 节点默认 → 新节点默认生成数量」只决定新节点点击一次生成几份结果，保存在当前浏览器，支持超过 20 的正安全整数。每份都有独立目标和运行记录，可能独立计费。视频超分每次生成一份，不同节点可同时提交。

Web 在改动画布前预检整张画布保存后的字节数，超出预算时提示并停止提交。API 通过 `x-canvas-body-limit-bytes` 返回 `API_BODY_LIMIT_BYTES`，旧服务未提供时按 16 MiB 预检。画布保存成功后，Web 同时发出各份请求，收到一份回执就跟踪该份结果。某份失败不影响其他份。停止操作只能取消尚未发送到上游的任务。

每份有独立的幂等键。仅当 API 明确在受理前返回限流或画布版本冲突时，Web 才会沿用原键重试，每种情况每份最多一次。限流按服务端返回的 1 至 60 秒等待，版本冲突需重读画布并确认该目标及其上游输入未变。断网或受理结果不明时不自动重发，请先核对运行记录。

API 先持久化运行，直接派发当前请求，后台单独补发未发布记录。Worker 开始处理一项任务时就可以继续领取下一项，无需等前一项完成。BullMQ 仍负责可靠传递和故障恢复。浏览器连接、数据库、Redis、网络和上游服务都有实际容量，派发和传输仍需要时间。大量媒体同时返回时，内存、磁盘和带宽压力可能导致延迟或失败。部署时请监测这些资源、队列等待时长和上游错误率。

升级前记录旧并发值。先更新全部 API 实例，避免旧实例继续写回队列设置，再更新 Worker 和 Web。管理员「生成并发」和 `/v1/admin/generation-concurrency` 接口已移除，旧的 `WORKER_CONCURRENCY` 和 `RUN_MAX_ACTIVE_PER_PROJECT` 不再生效。新版 Worker 启动时会移除当前队列的旧全局并发值，无需数据库迁移。回退到旧版时，需在新版 Worker 停止后按记录重新设置旧值。

## 短视频复刻

用鼠标左键双击画布空白处，选择「新建短视频复刻节点」，在该位置创建草稿节点；首次点击节点聚焦并可拖动，再次点击同一节点打开居中的三栏编辑窗口，在左栏选择或上传完整视频并绑定明确版本。来源、时长和文件名与「分析视频」标题同行；视频下方紧接分析模型选择与分析按钮，摘要与未确认证据通过 Tab 切换。分析默认选择 `qwen3.8-omni-flash`，下拉框仅展示文本模型。中栏场景及每个人物、商品均横排展示，每项最高 130px，包含名称、原视频缩略图、替换资源选择与上传；悬停名称查看外观与出现时间，点击缩略图预览。每项可以保留原对象，或通过项目资源搜索、上传选择替换图片。替换商品须填写用途与已确认卖点。

分析模板同时记录镜头、动作、秒数与可辨认的逐句人物台词，台词保留原语、说话人及起止秒数；听不清的内容标为未知，不从字幕猜测。分析完成后，右栏直接显示可编辑的中文广告分镜，每个镜头列出时长、画面比例、参考图、景别与运镜、动作、环境、光线、色调、卖点呈现、转场和负面提示；旧分析缺少的细节标为待补充，不编造商品功效。右栏可放大编辑完整提示词；已有英文自动提示词可用现有分析重新整理，不重跑分析。未完成对象选择时保留明确占位，生成预检仍要求完整配置。视频生成模型与视频参数入口同排居中；模型下拉框仅展示视频模型，清晰度、秒数、比例组合在同一个视频参数浮卡中，未重新选择时沿用冻结来源默认值，Skill 与生成按钮相邻。人物或商品绑定变化会重建提示词，因此请在完成绑定后修改台词。复刻自动生成的提示词包含文字分析与明确绑定的图片；分析来源视频仅用于分析和追溯，不作为最终生成输入。尚无新结果时节点回显冻结的分析视频，成功生成后改为回显新视频。浏览节点、更换替换素材和恢复画布不会自动调用模型；输入是否支持仍由 New API / 上游确认。截图是原视频帧或局部裁剪，不是透明抠图；无法确认定位时显示提示。节点外框仅随用户拖拽调整。

配置兼容、回退注意事项与验收证据见 [短视频复刻流程](docs/video-recreation-workflow.md)。

## 画布同步

打开项目时，若 `GET /v1/projects/{projectId}/canvas` 返回 `x-canvas-positions: 1`，仅移动已有节点（含框选移动、撤销和重做）可使用 `PATCH /v1/projects/{projectId}/canvas/positions`。请求携带基准修订号和变动节点的绝对坐标。服务端在同一事务中检查项目归属和修订号，整批成功后只返回新修订号和更新数量。任一节点缺失时整批回滚。

若响应还返回 `x-canvas-layout: 1`，仅调整已有分组框及其成员节点坐标时可使用 `PATCH /v1/projects/{projectId}/canvas/layout`。请求同时提交组和节点的绝对坐标，节点坐标允许为空以支持空组。服务端在同一事务检查修订号及所有目标，组框与节点须整批成功。组名、尺寸、成员或其他内容变化仍使用完整画布保存。

未声明相应能力、基准不确定或同时修改内容、尺寸、分组成员、连线等时，继续提交完整画布并保留原有引用校验。新旧 API 混合部署时，只有明确缺少相应路由或收到与该接口匹配的 `501` 错误码（`canvas_positions_unsupported` 或 `canvas_layout_unsupported`），才会用原修订号改发一次全量保存，并在本次打开的项目中停用该增量能力。

坐标保存遇到断网、回执异常或修订冲突时，浏览器会保留草稿并读取最新画布核对。节点按唯一 ID 比较，连线、分组和素材引用仍保留顺序。其他标签页、设备或 Agent 更新画布时，页面会等当前编辑结束，先备份有差异的本地草稿，再尝试合并独立编辑。无法合并时加载远端版本并提示已备份，备份失败则保留当前内容并重试同步。

从画布的项目菜单切换或新建项目时，页面先保存当前编辑。若等待保存超过 10 秒，页面会提示并留在原项目，已发出的保存仍可完成。文件还在上传时可选择留下继续上传。浏览器后退、关闭页面或退出账号仍可能中止未完成的上传。服务端已受理的生成会继续运行，切回项目可查看结果。

同一标签页离开项目后会关闭旧项目的事件流，并取消不再使用的画布、素材版本和预览读取。使用浏览器历史快速返回同一项目时，若前次保存尚未结束，页面从离开时算起最多等 800 毫秒，再读取画布并核对草稿。在其他标签页打开的项目仍会接收运行状态。没有待保存或待核对的编辑时，后台标签页只记录最高画布修订号，回到前台再合并刷新。多个标签页仍共享设备内存和网络带宽。

排查批量写入时，按请求 ID 查 API 的 `canvas batch saved` 日志。坐标接口批量成功时记录提交的节点数 `updatedCount`，`mode=layout` 还记录提交的分组数 `updatedGroupCount`。全量保存通过 Prisma 差异更新多个已有节点时，`nodeChanges.updated` 记录更新行数，`moved`、`resized`、`removedStale` 和 `parametersPresenceChanged` 分别统计坐标、尺寸、旧运行标记清理、参数对象有无的变化。一个节点可计入多类，新增和删除的节点不计入更新行数。

## Docker 部署

需要 Docker Engine / Docker Desktop（Linux containers）与 Compose 2.24.4 或更高版本。应用镜像固定 Node 24.12.0 / pnpm 11.19.0；宿主机不必安装 Node。

1. 在中国香港地域创建私有 OSS 桶，准备下表所列的独立 RAM 读写凭据。
2. 在独立的 New API 登记 Canvas 的 client、instance 与精确回调地址。
3. 将 `.env.compose.example` 或 `.env.compose.server.example` 复制为私有 `.env.compose`，填写 OSS 和 New API 配置。

必填配置：

| 变量                                              | 含义                                                                                                                          |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `S3_ENDPOINT`                                     | `https://s3.oss-cn-hongkong.aliyuncs.com`，可访问 OSS 香港内网的服务也可用 `https://s3.oss-cn-hongkong-internal.aliyuncs.com` |
| `S3_BUCKET`                                       | 已存在的香港 OSS 私有桶                                                                                                       |
| `S3_ACCESS_KEY`、`S3_SECRET_KEY`                  | API 上传与 Worker 归档使用的主桶写入和清理权限                                                                                |
| `OSS_VIDEO_READ_KEY`、`OSS_VIDEO_READ_SECRET`     | API 读取主桶、核对对象和签发短期 GET 所用的凭据。启用地区副本时按需授予对应副本读取与清理权限                                 |
| `OSS_PRIMARY_READ_KEY`、`OSS_PRIMARY_READ_SECRET` | Compose 仅将这组独立主桶读凭据传给 Worker，用于读取冻结素材                                                                   |
| `NEW_API_ISSUER`                                  | 浏览器和 API、Worker 均可访问的 New API 来源                                                                                  |

Docker 固定使用 `S3_REGION=cn-hongkong`，并设置 S3 兼容校验和选项为 `WHEN_REQUIRED`。上传经 API 代理。下载默认 `S3_DOWNLOAD_MODE=direct`，API 核对账号与固定版本后签发香港 OSS 公网短期 GET 地址，即使服务端走内网端点也是如此。`S3_DOWNLOAD_MODE=proxy` 关闭通用主桶签发。单次访问可传 `mode: "proxy"` 强制本站代理。长期 RAM 凭据只在服务端使用。直连需要为实际画布 HTTPS 来源配置桶 CORS，允许 GET、HEAD、Range 和 If-Range，并暴露 Content-Range、Content-Length、Content-Disposition、ETag 和 Accept-Ranges。

新对象按媒体类型写到 `S3_KEY_PREFIX`（默认 `assets`）下的 `picture/`、`video/`、`audio/` 等目录，新派生文件使用对应原件的 `.derivatives/` 旁路目录。历史资源仍按数据库登记的对象键读取。切换主桶前须确保目标桶可按原键读取既有原件和派生文件。

### 生成资源保留期

非管理员生成的资源从原生成时间起默认保留 **21 天（504 小时）**，API 启动时及此后每分钟检查到期资源。仍存在且符合旧 72 小时默认期限的资源自动按原起点延长，无须回填数据库。已清除的文件无法通过这项更新恢复。管理员生成资源、手动上传和无主历史资源继续免于自动清除。该期限与本地缓存和分享链接的有效期分别计算。

### 手动上传与服务器磁盘

#### 远端会话的临时文件

服务器合并 `compose.override.yaml` 后，API 独占 `api_upload_spool` 卷。启用时使用配套的新 API 镜像，确保非 root 进程可以写入 `API_UPLOAD_SPOOL_DIR` 指向的绝对路径。启动时会试写并移除探测文件，路径无效或不可写时启动失败。仅使用 `compose.yaml` 时默认关闭。回退时移除 API 的该环境变量并重建 API，保留卷和其他服务的配置，无需数据库迁移。

- 启用临时目录、远端存储支持文件流、上传会话与素材共用同一 Prisma 客户端时，代理上传初始化可返回 `inlineCompletion: true`。网页仅对匹配该会话的 API 相对路径使用 `PUT ?complete=personal` 或 `PUT ?complete=project&projectId=编码后的项目ID`。项目归属先校验，再核对长度与 SHA-256、探测媒体、生成预览。超过 2 MiB 的原件边接收边落临时文件，带确定长度和 Content-MD5 写入正式对象一次，省去远端暂存写入与回读。小文件仍在内存校验。正式版本入库与消费会话在同一事务内完成。
- 收到 `201` 时直接核对素材回执。混合版本部署中若代理返回 `204`，网页仅补一次原有的 `POST /v1/assets/uploads/complete`。回执丢失、超时或结果不明时先刷新资源库核对，不自动重传。旧客户端不带参数时仍先写远端暂存，完成时再回读校验。预签名直传、本地优先、旧适配器和 multipart 保留原流程。回退网页或 API 无需修改数据库。
- 同一会话可能已有旧客户端写入的暂存对象。一次完成的事务提交后，API 在后台尝试删除该会话独占的暂存键。每个 S3 存储实例使用独立清理连接池，每个目标最多 4 个连接。3 秒后发出中止信号，关停时最多等待 3 秒。删除失败会记录告警，可能留下远端暂存对象，不影响正式版本。需要监测清理失败及存储容量。
- 每个 API 进程内的 FFprobe 与 FFmpeg 共享 1 至 4 个子进程槽位，取决于运行时可用 CPU 数量。等待时间计入原有超时，取消或等待超时后不会再启动。探测或预览失败时仍可保存原件，可能暂缺媒体信息或封面。此设置仅用于本机媒体处理，不限制用户提交生成请求。
- 单文件仍限 512 MiB。正常结束、传输失败或客户端断开时释放请求临时文件。空间不足返回 `507 upload_storage_full`，不会自动改用内存重传。反向代理的 PUT 超时须覆盖请求体接收、媒体处理、对象写入及数据库提交，保留查询参数并关闭对上传的自动重试。
- 按同时处理的文件总量预留磁盘空间，监控可用容量、写入延迟、清理失败日志和数据库共盘时的 I/O 等待。进程被强制终止可能留下文件。重启不会自动清空共享卷，处理遗留文件前需确认所有使用该卷的实例都已停止相关上传。反向代理应支持流式转发，并允许项目规定的请求体大小。

#### 可选的本地优先上传

Compose 默认不启用 `UPLOAD_LOCAL_FIRST`，也不挂载 `local_uploads` 命名卷，上传经 API 代理直接写入对象存储。仅在显式配置 `UPLOAD_LOCAL_FIRST=true` 与 `UPLOAD_LOCAL_ROOT`（以及 `S3_UPLOAD_MODE=proxy`、对象存储配置，且 API/Worker 共享同一持久卷）时才启用可选的本地优先磁盘缓存；以下条目说明该可选模式的行为。

- 已登录用户打开画布时，若 API 启用了本地优先上传，画布响应会带上 `imageUploadMode: "project-multipart"`。Web 通过一次 `POST /v1/assets/uploads/project/:projectId` 发送单张图片（FormData 的 `file` 字段），省去浏览器预读、计算摘要和创建上传会话。未声明此能力的服务以及其他文件类型通过上传会话协商完成方式。失败不会自动切换协议重发。
- API 校验项目归属、文件类型和大小，计算 SHA-256，将文件与待归档记录持久化到卷，提交资产和固定版本后返回。常见静态 PNG、JPEG 和 WebP 直接从文件头读取尺寸，无法可靠识别时回退到已配置的 ffprobe。原件此时即可预览、分享、下载和引用，无需等待远端归档和缩略图生成。
- 画布选图或拖入后先显示临时预览。每个文件经服务器确认就按预留位置加入画布，可立即连线。符合缓存条件的图片（单张不超过 8 MiB）优先复用本地文件显示，临时地址不写入项目。批量上传最多同时传输两个文件，在途合计不超过 512 MiB，传输中仍可继续选择文件。同批节点保留选择顺序，期间没有其他编辑时可一次撤销。失败文件不生成节点。
- 分阶段上传先创建会话，再上传内容并调用 `POST /v1/assets/uploads/complete`。API 核对会话归属、项目、文件类型、长度与 SHA-256，完成资产和版本提交后确认上传。
- 远端上传会话与资产共用同一 Prisma 客户端时，API 在创建资产和版本的事务中消费会话。两个实例同时完成同一会话只会创建一份素材，事务竞争失败返回 `409`，会话已不存在时返回 `404`。相同文件的独立会话仍可分别完成。若提交回执丢失，请先核对素材列表，避免重复上传。暂存清理失败不会撤销已提交的素材。
- API 后台任务生成缩略图、视频封面或音频波形，并按已登记的对象键归档到香港 OSS。归档先核对原件的 SHA-256，单次 PUT 使用 Content-MD5，再通过 HEAD 核对长度和 ETag。重启后重新扫描 `pending/`，复用同键且已核验的对象。OSS 不可用时保留本地原件并退避重试，最长间隔 15 分钟。预览解码失败不阻止原件归档。
- API 和 Worker 优先读取卷中对应固定版本的文件。本地命中时通过本站访问。确认 OSS 归档成功后，本地缓存继续保留 24 小时，随后定期回收。本地缓存缺失时按固定版本读取香港 OSS。
- 上线前确认卷可写、磁盘可用空间和备份策略。监控卷占用、`pending/` 中任务的数量与最早时间，以及 API 日志中的 `upload_archive_pending`、`upload_scan_failed` 和 `upload_cache_sweep_failed`。磁盘满时上传返回 507。未归档文件只有卷上的副本，须将该卷与数据库一起备份，不能随容器重建而删除。每套数据库、桶和对象前缀应独占自己的上传卷。
- 停用时在部署环境设置 `UPLOAD_LOCAL_FIRST=false` 并更新 API。新上传使用远端会话，现有会话和待归档任务继续使用卷。回退到不支持本地卷的版本前，确认没有进行中的本地上传、`pending/` 已清空且香港 OSS 可以读取原件。保留命名卷。

### 账号与站点

`NEW_API_CLIENT_ID`、`NEW_API_INSTANCE_ID`、`NEW_API_REDIRECT_URI` 与 New API 的登记一致。`CANVAS_WEB_URL` 是用户实际访问的来源，默认 `http://localhost:8080`，回调路径为 `/v1/auth/newapi/callback`。管理员配置使用 New API 不可变用户 ID。
同源网关部署不需要 `CORS_ORIGIN`；只有浏览器从其他来源访问 API 时才显式设置 HTTPS origin 列表。

### 本机独立启动

本机没有 `canvas-newapi-link` 共享网络时，从项目根目录用 `-f compose.yaml` 只加载主文件，并在本机的 `.env.compose` 中留空 `NEW_API_INTERNAL_BASE_URL`。本栈使用自己的 PostgreSQL、Redis 和默认网络。

```bash
docker compose -f compose.yaml --env-file .env.compose config --quiet
docker compose -f compose.yaml --env-file .env.compose build
docker compose -f compose.yaml --env-file .env.compose up -d --no-build --wait
docker compose -f compose.yaml --env-file .env.compose ps -a
docker compose -f compose.yaml --env-file .env.compose stop
```

本机访问 `http://localhost:8080`。服务只发布 Web 回环端口，数据库、Redis 与 API 不对宿主机开放。`build` 只构建镜像，`up` 将镜像及网络配置应用到容器。完整启动依赖迁移服务执行 `prisma migrate deploy`，停止服务保留数据卷。

### 服务器部署和更新

部署包同时包含 `compose.yaml` 和 `compose.override.yaml`，保留服务器自己的 `.env.compose` 和数据卷。服务器已有覆盖文件时，部署前先与仓库版本核对。确认外部网络 `canvas-newapi-link` 已存在，New API 已加入且在该网络的别名为 `new-api-internal`。在服务器的 `.env.compose` 中将 `NEW_API_INTERNAL_BASE_URL` 设置为该别名对应的服务地址。

在项目根目录直接运行以下命令，Compose 会自动发现并合并覆盖文件。只有 Worker 加入共享网络，同时保留 `default` 网络以访问 Redis、PostgreSQL 和 API。

服务器覆盖文件还会将 Worker 的结果暂存目录挂载到独立的 `worker_archive` 卷。首次启用时先构建新版 Worker 镜像，确保空卷初始化为运行用户可写。已指定主机暂存目录的部署继续将 `compose.video-archive.yaml` 放在最后加载。容量检查和回退见[归档暂存与满盘处置](docs/run-archive-failure-diagnostics.md#url-结果暂存与满盘处置)。

```bash
docker network inspect canvas-newapi-link --format '{{.Name}}'
docker compose --env-file .env.compose config --quiet
docker compose --env-file .env.compose build
docker compose --env-file .env.compose up -d --no-build --wait
```

更新时，依赖均健康且本次没有数据库迁移，可以按需更新目标服务，例如只更新 Worker。

```bash
docker compose --env-file .env.compose config --quiet
docker compose --env-file .env.compose build worker
docker compose --env-file .env.compose up -d --no-build --no-deps --wait worker
```

涉及迁移时，先备份 PostgreSQL 并验证可恢复，再走完整启动流程。已有部署若仍使用外部数据库，先单独迁移并核对数据，再切换到内置 PostgreSQL。

Worker 重建后，检查容器同时连在当前 Compose 项目的默认网络和 `canvas-newapi-link` 上，再从 Worker 访问 `new-api-internal` 的状态端点，验证别名解析和 HTTP 连通性。

```bash
docker inspect --format '{{range $name, $_ := .NetworkSettings.Networks}}{{println $name}}{{end}}' "$(docker compose --env-file .env.compose ps -q worker)"
docker compose --env-file .env.compose exec -T worker node -e 'const url = new URL(process.env.NEW_API_INTERNAL_BASE_URL); if (url.hostname !== "new-api-internal") process.exit(1); fetch(new URL("/api/status", url), {signal: AbortSignal.timeout(5000)}).then(r => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1));'
```

### 公网 HTTPS

配置自己的 DNS，并确保 `CANVAS_WEB_URL` 等于 `https://<MC_DOMAIN>`，再启用 `server` profile。

```bash
docker compose --env-file .env.compose --profile server config --quiet
docker compose --env-file .env.compose --profile server build
docker compose --env-file .env.compose --profile server up -d --no-build --wait
```

New API 回调应匹配公网 HTTPS 来源。`S3_PROVIDER_ENDPOINT` 留空，供应商通过本站短期签名 API 读取冻结版本，无需开放私有桶。公网网关须支持 GET、HEAD 和 Range，隐藏日志中的签名参数。远端供应商需要可访问的 `CANVAS_WEB_URL`。

### 可选 OSS 地区副本

香港和杭州副本默认关闭，启用时使用与主桶不同的私有桶。副本写入和清理未提交对象使用仅传给 Worker 的 `OSS_VIDEO_WRITE_KEY`、`OSS_VIDEO_WRITE_SECRET`。API 仍使用独立读凭据。桶权限、选路和停用步骤见 [OSS 生成原件副本](docs/video-mirror.md)。

### 资源回显

#### 视频先看，后台保存

上游提供可独立读取的视频直链时，Worker 校验公网地址、HTTPS 响应和视频类型，写入首个非空数据块后发布加密的临时播放票据，继续用同一条流归档。画布中可见的视频节点向 `POST /v1/runs/:runId/video-preview` 申请播放地址，仅项目所有者在当前归档尝试中可以获取。点击“提前播放”后浏览器从上游取片。即使用户关闭画布，Worker 仍会继续保存。没有合格直链、浏览器不支持或临时播放失败时，等待正常归档，不向浏览器转交 New API 请求头。

`newapi-video-v1` 查询存在 `video_access` 时，仅使用同时出现在原响应中且符合校验的 `direct` 地址。收到 `proxy`、提示无效或直链过期时，Worker 走当前任务的鉴权 `/content`。旧查询缺少该字段时沿用原解析。

临时预览不生成素材版本，不写入画布或原画缓存。普通临时票据最长 2 分钟，有可识别截止时间的签名视频最长 30 分钟，上游更早到期时以该时间为准。只有私有主存储和素材记录写入成功后，才可按正式版本下载、分享或复用。归档完成不会主动切断正在播放的临时视频。临时授权到期、退出或切换账号会停止预览。

Worker 和 API 的 `RESULT_CDN_HOSTS` 均留空时，所有插件共用公网 HTTPS 直链检查，无需逐个登记域名。配置逗号分隔的精确主机名可限定来源，填 `off` 可关闭上游授权。两端设置应一致。更新 Worker、API 和 Web 后对新任务生效。上游只返回任务编号或需要 New API 鉴权的内容地址时，画布仍等待归档。

临时预览支持纯路径、常见媒体参数、`sig`、`sign`、`signature` 和 S3 SigV4 GET。SigV4 的签名头限 `host`，可附带合规的 `response-content-disposition`、`x-id=GetObject`。上游在读取时验证签名。拒绝过期、重复参数、未知参数、登录凭据及私有存储地址。不要记录或转发签名链接。画布停止授权后，已经拿到原链接的人仍可能在上游到期前访问视频。

新版 Service Worker 从头播放临时视频时使用浏览器原生播放器，不要求上游向页面脚本开放跨域读取。跳到尚未缓冲的位置需要上游支持跨域分段读取，否则可能需要等待正式归档。请求不携带 Cookie、授权头或来源页。旧页面可能需要关闭站点标签页后重新打开。此路径只供临时播放使用。上游提供对象存储地址并不保证已命中 CDN 缓存。

#### 已归档素材

在单 API 实例内，Web 为登录用户从本站下载视频原件的 GET 请求添加 `X-Canvas-Download: 1`。按开始传输的顺序，前两个活跃账号不设应用层速率上限。同一账号只占一个位置，最后一条下载流结束或断开后，后续账号按顺序自动提速。其余账号立即开始传输，平分合计带宽上限，每个账号的多路下载共享该账号的额度。

Compose 默认设置 `VIDEO_DOWNLOAD_LIMIT_ENABLED=false`（关闭调度）。如需启用，在 `.env.compose` 中设置 `VIDEO_DOWNLOAD_LIMIT_ENABLED=true` 并更新 API；默认单账号上限 `VIDEO_DOWNLOAD_SLOW_BPS=524288`（512 KiB/s），低速账号合计上限 `VIDEO_DOWNLOAD_POOL_BPS=4194304`（4 MiB/s），单位均为字节每秒。API 使用正整数，超过 100 MiB/s 或配置无效时回到默认值。上述设置不影响播放、缓存命中、外部 CDN 和对象存储直连。未携带标记的旧客户端沿用原行为。此机制不预留物理带宽，多实例之间也不会共享名额。

生成视频的播放与下载使用固定版本。画布先取封面，点击播放时优先请求同版轻量预览。轻量预览缺失或无法播放时可读同版原画，支持手动切换画质。原画授权后可先查本页缓存和浏览器 IndexedDB，未命中再走合格的上游直链或香港 OSS。下载始终使用同版原件，可复用已授权的完整缓存。直连失败时由本站鉴权读取同版资源。

- 生成视频节点进入视口时，页面可以提前启动视频转发和打开本地缓存库。鼠标在播放或放大按钮停留 180 毫秒，或键盘聚焦后停留同样时间，才预先申请同版授权。点击前不读取视频正文。点击后复用授权，节点显示加载状态，直到开始播放。
- 上游视频播放请求等待响应头和首个数据块的总时限为 2.5 秒，播放中请求下一块的等待时限为 5 秒。上游下载请求等首个数据块最多 3 秒，此后空闲超时为 15 秒。超时中止上游读取，回退到本站同版资源。浏览器性能面板中的 `canvas.video.click-to-playing` 记录节点最近一次点击到触发 `playing` 事件的耗时。

- Compose 默认不挂载 `result_media_cache` 命名卷，也不设置 `RESULT_MEDIA_CACHE_ROOT`，媒体读取直接走对象存储。仅在显式设置绝对路径 `RESULT_MEDIA_CACHE_ROOT` 并给 API/Worker 挂载同一专用目录（Worker 读写、API 只读，单 Worker 写入）时才启用可选的服务器结果缓存及其 CDN 票据。无需迁移或回填历史素材。
- Worker 复用已归档的图片和视频原件、缩略图、封面及轻量预览。缓存单文件最多 256 MiB，总量最多 2 GiB，按写入时间淘汰，最多保留 12 小时。后台清理间隔 5 分钟，读侧到期即失效。缓存丢失、已满或写入失败不影响归档。主桶仍须单独备份。
- 归档完成后，Worker 将合格直链的加密票据绑定到素材、首版和原件摘要，与临时票据一起保存在共享卷的 `tickets/` 目录，最多 16,384 份、每份最多 16 KiB。优先清理过期票据，再按写入顺序淘汰。API 兼容原位置的 v1 票据，旧票据仍按原期限失效且不支持 SigV4。历史素材不会自动补发。不要记录或转发这些地址。
- 正式素材在 `RESULT_CDN_HOSTS` 留空时支持通过检查的纯路径地址（保留 12 小时）、只有有效期参数的直链及合规的 SigV4 直链。新票据以上游最早有效期为准，重播不续期。配置名单后只允许列出的主机，还可接受有明确期限的 `sign` 或 `signature`，且无查询参数的纯路径不再设本地时间上限。仅把允许长期直连且同一地址内容不可变的可信 CDN 加入名单。只符合临时预览条件的地址不会用于正式素材授权。
- 正式素材的上游播放、缓存和下载需要 CDN 支持浏览器匿名跨域 GET、Range 和 Content-Range 响应头。无法读取时客户端回退本站同版资源。播放和下载在当前页面共享最近 128 个失败地址，遇到 403、404、410 跳过该地址，暂时网络错误冷却 60 秒。新地址可直接使用，刷新或切换账号后重新判断。本站拒绝授权时停止。
- `POST /v1/assets/:assetId/access-url` 指定 `version`，传 `playback: "preview"` 请求轻量版，省略则申请原件。合格的上游首版原件返回 `source: "upstream"`。使用 `mode: "proxy"` 可为本次访问强制本站代理。授权到期取本站授权时限和上游票据期限中较早者。浏览器仅向本站发送会话凭据。
- 同源 HTTPS 或 localhost 下，浏览器按需注册 `/canvas-video.js`，仅处理本站 `/_canvas-video/` 下的随机视频入口。播放器与缓存共享一次读取，连续分段收齐后才可复用。本页复用缓存目标总量 256 MiB。较大的原画通过浏览器 Blob 分块暂存，每页一次最多组装一份，完成后直接写磁盘。轻量版与原画隔离。下载先重新授权，可复用完整原画，未命中时显示已收字节或进度，接收完毕后由浏览器保存。禁用 Service Worker 或不支持可转移流时仍支持原有播放路径。
- 浏览器将完整原画保存在单独的 IndexedDB 库 `multimodal-canvas-video-cache`，刷新后重新授权可复用。新写入不按时间过期，旧记录保留原期限。单片最多 512 MiB，桌面最多 10 GiB、移动设备最多 2 GiB。能获取配额时扣除同源其他占用，另预留配额的 10%（最多 1 GiB）。优先淘汰最久未使用的视频。浏览器也可能回收站点存储，存储不可用或原件超限时仍可播放。
- 在“设置 → 视频缓存”查看本机用量和当前上限，或单独清理本机视频缓存。缓存键按账号、角色、接口、固定版本和画质隔离，存储键摘要及视频数据，不保存临时地址。换号和退出时清理视频缓存，画布草稿独立保存。
- 可在浏览器性能面板查看最近的 `canvas.video.memory`、`canvas.video.disk`、`canvas.video.proxy`、`canvas.video.storage` 和 `canvas.video.upstream` 记录，分别表示本页缓存、IndexedDB、本站代理、对象存储直连和上游的响应头耗时。仅本页记录，不含资产 ID 或临时链接。回退时先将两端 `RESULT_CDN_HOSTS` 设为 `off` 并更新服务。如需完全停用服务器缓存，取消两端的 `RESULT_MEDIA_CACHE_ROOT` 配置并保留原数据卷。

私有资源弹窗重新核对当前账户和资源版本的短期签名，不沿用节点保存的旧地址。图片、音频或视频读取失败时，Web 自动申请一次 API 代理签名；仍失败则显示重试入口，点击后重新授权。明确的媒体解码错误或主动中止不会自动重试，外部资源不向本站申请授权。

资源预览默认居中且最大不超过视口宽高的四分之三。图片保持完整比例，大图只缩小到可用区域，小图不自动放大；节点右下角预览入口不会改变节点外框尺寸。

原文件与固定版本内容接口支持 GET、HEAD 和单段 `Range`，返回实际长度及 `Accept-Ranges: bytes`。范围读取返回 206，非法或多段范围返回 416。API 按需流式读取香港 OSS 对象，HEAD 只查询元数据。

### 视频任务取消与取回

视频生成点击取消、查询明确返回任务不存在（404/410）、或平台任务失败时，运行标记为失败，Worker 按原任务身份调用 NewAPI `/v1/canvas/tasks/:taskId/cancel` 退还费用。创建中取消会等待原创建响应以保留任务身份，不重发创建请求。NewAPI 使用终态 CAS 和计费回执防止迟到成功与重复退款；已成功的任务不退款。界面按权威回执显示「费用已退还」或「退款尚未确认」，未发送的任务显示未产生费用。需要同时更新 Canvas 和 NewAPI 并启用计费桥接；缺失任务身份、网关接口或记账异常不会被显示为退款成功。

历史已取消或失败的视频任务保留有效平台任务身份且尚未处理取消退款时，可在个人任务中心或管理员任务详情点击「查询并获取视频」。恢复复用原 Run、冻结输入与任务 ID，只查询、下载和归档原结果，不重新提交生成。取消退款后的任务保持失败，不能恢复为成功；需要再次生成时使用「重试生成」创建新任务。归档成功后，视频进入原任务用户的资源库；管理员操作不会把资源转给管理员。详情独立刷新，任务状态变化离开列表筛选后仍可查看结果。

任务详情对有权读取者显示已取得的上游任务 ID。个人任务详情可展开已保存的请求提示词及引用资源名称、ID 和版本；资源名称仅供识别，不作为授权或寻址依据。视频轮询不再因预设的总查询次数结束；单次 HTTP 请求仍有传输超时，已取得的原任务 ID 可继续只读查询。普通文字、图片、音频请求是同步调用，不能把超时后未知的提交结果当作可安全重发的任务。

取回仍须通过原执行授权、资源归属与平台任务身份核验。缺少持久授权、身份不匹配或授权已撤销的历史任务会明确报错，不凭一个任务 ID 绕过校验。此变更使用现有 Run/outbox 字段，不新增数据库迁移；回退代码不会删除已归档的视频资源。

登录用户的积分按上游 `1 元 = 100 积分` 展示，例如 `5.32 元 = 532 积分`。API 缓存和页面统一四舍五入到整数积分，不显示小数；不足 0.5 积分显示为 0。这只影响展示，不改变上游实际余额、计费精度或扣费规则。

## 本地开发与验证

使用本机 `http://localhost:8081` 助手预览时，可按 [本地执行器说明](docs/local-executor.md) 连接离线 Docker，在选定目录的文本副本上运行 Node 和 npm 验证任务。只使用画布和本地文件编辑功能时，无需启动执行器。

画布助手顶部的 **AGENTS.md** 可编辑或导入个人前置指令，最多 12,000 字符。内容和启用状态保存在 Canvas 服务器，同一账号在不同设备和项目之间共用。启用后服务器会在每轮任务前将指令发给所选模型，不会修改磁盘上的同名文件。升级后，在原浏览器打开助手即可同步旧版指令。仅当服务器从未保存过时才会导入旧记录。两台设备同时编辑时，后保存的一方可对照服务器版本和草稿再决定如何处理。

**Skill 库** 可搜索、多选内置和个人技能，也可上传 UTF-8 编码的 Markdown 或 TXT 文件。核对预览后点击“保存 Skill”写入当前账号的技能库，再点击“应用选择”绑定到当前会话。单个技能正文最多 12,000 字符，每轮去重后合计最多 48,000 字符。请勿在指令或技能里填写密钥。两者都不改变画布和本地文件的操作权限。

用 **提问目录** 搜索并跳到某一问，或用左右箭头逐问切换。点击助手回复标题可收起单条汇报，“执行详情”可独立展开。工具自动续跑沿用原提问。

登录使用 15 分钟访问凭证与可撤销的持久会话。配套 New API 的 `/api/canvas/account` 返回 `expires_at` 时，画布采用上游确认后的滚动期限，最长保留 400 天；持续使用可不断续期，关闭浏览器后仍可恢复。手动退出、撤销授权、禁用账号或清除 Cookie 后需要重新登录，超过 400 天完全未使用也会过期。旧版 New API 未返回续期期限时沿用原授权期限，不由画布擅自延长；启用长期登录需同时更新两端。

需要 Node 24.12.0、pnpm 11.19.0，使用锁文件和项目依赖：

```powershell
pnpm install --frozen-lockfile
pnpm db:generate
pnpm build
pnpm exec turbo run dev --parallel --env-mode=loose
```

先安全注入 `.env.example` 所列环境变量。开发入口不自动加载根 `.env`。`--env-mode=loose` 只透传进程已有变量，数据库、Redis 和香港 OSS 需自行准备。`pnpm db:generate` 不迁移数据库。开发 API 默认 3000、Web 默认 5173，单独启动 Web 使用 `pnpm --filter @multimodal-canvas/web dev`。

常规检查：

```powershell
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm build:runtime
git diff --check
```

Docker 入口与配置另做 Compose 渲染、Node 测试和脚本语法检查。设施集成只用明确的 `TEST_DATABASE_URL`、`TEST_REDIS_URL` 和测试专属 OSS 桶或前缀。真实 OSS 和 New API 的连通性、权限与读写需要在对应部署环境另行验收。

## 数据、更新与回退

- `.env*`、密钥、上传素材、`.data` 和本地验收文件不进入 Git。
- 切换主存储前单独规划对象复制和回退。按数据库登记的键核对目标桶中的原件及派生文件，并抽查长度、内容摘要和固定版本读取，确认可用后再切换。
- 更新前记录提交和镜像，停止写入并一致备份数据库、Redis、主桶对象与加密密钥。数据库和应用加密密钥须成对保留。
- `ASSET_ORPHAN_PRUNE_ENABLED` 默认关闭。只允许在单一数据库独占其活动对象前缀、且已核实恢复方案时启用。备份放在独立桶或活动 `S3_KEY_PREFIX` 之外的隔离前缀，禁止把隔离备份放进应用回收或生命周期删除的范围。
- 保留已发布 `prisma/migrations`。当前 Prisma Client 不包含旧费用字段和金额账本；既有数据库中的历史表/列保留，不自动执行 DROP。未来创建迁移时必须核对差异，不能让自动生成的迁移悄悄删除旧记录。
- Git 回退只能恢复源码与配置，不能撤销数据库迁移、恢复对象或更换过的密钥。回退应用前先核对数据兼容性，不运行 `down -v` 或 volume prune。
- 旧部署文档、验收检查点和方案已从工作区移除；历史记录可用 `git show 43d86c2:<path>` 查看，不代表当前部署能力。

## 素材与提示词来源

应用内提示词 Skill 的当前定义在 `packages/domain/src/prompt-skills.ts`。参考秋月盈、灰灰、洲洲工具包，来源分别为：

- 秋月盈：[工具包页面](https://lcn3xj0hi1iz.feishu.cn/wiki/Ppcywu3oIiQfsJkM3W0c0lsmnMe)
- 灰灰：[工具包页面](https://my.feishu.cn/wiki/QBw7w8MTkizHlYk8cUocqwstntg)
- 洲洲：[工具包页面](https://my.feishu.cn/wiki/O0kMwswPZipuzwkgSPRc0T4dnUc)

外部参考在 `G:/novel-studio/doument-canvas` 只读，不是运行依赖；旧来源映射保存在 Git 历史。留存快照不证明当前在线内容或版权许可。独立的仙妖裙装、柔光日系插画 Skill 来自用户参考图。

首页演示视频及品牌图来源分别保留在 `apps/web/public/demo/README.md`、`apps/web/public/brand/README.md`，不当作真实模型生成结果。
