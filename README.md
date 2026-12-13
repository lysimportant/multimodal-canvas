# multimodal-canvas

以 PC Web 为主的多模态创作画布。用户组织文字、图片、音频和视频节点，通过连线与资源引用执行模型任务，保存画布、素材版本和结果。

## 当前职责

| 组件                | 负责                                                       |
| ------------------- | ---------------------------------------------------------- |
| Canvas Web          | 节点编辑、参数输入、资源引用、任务与结果展示               |
| Canvas API / Worker | 身份和资源归属、任务持久化、防重、请求序列化、结果归档     |
| New API             | 身份授权、分组和模型权限、能力判断、价格、预扣、计费及账单 |
| PostgreSQL / Neon   | 用户映射、画布、资源元数据、Run 和执行授权                 |
| Redis               | 队列与运行配置                                             |
| Cloudflare R2       | 私有素材对象；部署必需，不使用 MinIO                       |

Canvas 不维护钱包、报价、预估费用或金额账本，也不按模型名或目录能力再次限制用户的时长、模式、数量、比例、分辨率和媒体引用。用户输入经对应协议转发，由 New API / 上游判断是否支持。登录、所有权、数据结构、资源版本、路径安全和发送防重仍由 Canvas 保证。

图片常用比例按短边 16 px 对齐生成请求尺寸，菜单与摘要按相同规则读回，保存或刷新后仍显示所选比例。无法转换为像素的自定义清晰度、比例保留原值交给上游；修改质量不会将其替换为默认尺寸。视频和推理强度兼容读取已有参数别名，用户明确重新选择时收敛对应字段；音频语速等数值为 0 时仍显示已设置值。

## 短视频复刻

右键画布空白处，选择「新建短视频复刻节点」，在该位置创建草稿节点；首次点击节点聚焦并可拖动，再次点击同一节点打开居中的三栏编辑窗口，在左栏选择或上传完整视频并绑定明确版本。来源、时长和文件名与「分析视频」标题同行；视频下方紧接分析模型选择与分析按钮，摘要与未确认证据通过 Tab 切换。分析默认选择 `qwen3.8-omni-flash`，下拉框仅展示文本模型。中栏场景及每个人物、商品均横排展示，每项最高 130px，包含名称、原视频缩略图、替换资源选择与上传；悬停名称查看外观与出现时间，点击缩略图预览。每项可以保留原对象，或通过项目资源搜索、上传选择替换图片。替换商品须填写用途与已确认卖点。

分析模板同时记录镜头、动作、秒数与可辨认的逐句人物台词，台词保留原语、说话人及起止秒数；听不清的内容标为未知，不从字幕猜测。分析完成后，右栏直接显示可编辑的中文广告分镜，每个镜头列出时长、画面比例、参考图、景别与运镜、动作、环境、光线、色调、卖点呈现、转场和负面提示；旧分析缺少的细节标为待补充，不编造商品功效。右栏可放大编辑完整提示词；已有英文自动提示词可用现有分析重新整理，不重跑分析。未完成对象选择时保留明确占位，生成预检仍要求完整配置。视频生成模型与视频参数入口同排居中；模型下拉框仅展示视频模型，清晰度、秒数、比例组合在同一个视频参数浮卡中，未重新选择时沿用冻结来源默认值，Skill 与生成按钮相邻。人物或商品绑定变化会重建提示词，因此请在完成绑定后修改台词。复刻自动生成的提示词包含文字分析与明确绑定的图片；分析来源视频仅用于分析和追溯，不作为最终生成输入。尚无新结果时节点回显冻结的分析视频，成功生成后改为回显新视频。浏览节点、更换替换素材和恢复画布不会自动调用模型；输入是否支持仍由 New API / 上游确认。截图是原视频帧或局部裁剪，不是透明抠图；无法确认定位时显示提示。节点外框仅随用户拖拽调整。

配置兼容、回退注意事项与验收证据见 [短视频复刻流程](docs/video-recreation-workflow.md)。

## 画布同步

其他标签页、设备或外部 Agent 更新画布时，若本页有未保存编辑或不同的本地草稿，会暂停自动保存并提示「画布存在外部更新」。「保留本地草稿」只关闭提示，仍需处理版本差异才能继续保存。

点击工具栏「获取最新画布」或提示中的「获取最新画布，不再提示」，先将不同的本地内容保存为独立副本，再加载最新远端画布，并开启自动同步。之后遇到远端更新，自动备份本地差异并同步，不再反复弹出冲突提示；正在编辑或保存时会等待操作结束。选择只保存在当前浏览器，按账户和画布隔离，重新打开仍生效。可点击「停止自动同步」恢复手动处理，或通过「恢复本地副本」取回内容；恢复副本也会停止自动同步，避免刚恢复的内容再次被替换。浏览器无法保存副本时会显示错误并保留当前画布。

## Docker 部署

需要 Docker Engine / Docker Desktop（Linux containers）与 Compose 2.24.4 或更高版本，Neon 覆盖层使用 `!override`。应用镜像固定 Node 24.12.0 / pnpm 11.19.0；宿主机不必安装 Node。

1. 创建私有 Cloudflare R2 bucket，为该 bucket 创建有对象读写权限的 API Token，取得 S3 endpoint、access key 和 secret key。
2. 在独立的 New API 登记 Canvas 的 client、instance 与精确回调地址。
3. 将 `.env.compose.example` 复制为 `.env.compose`，填写 R2 和 New API 配置。真实配置不能提交到 Git。

必填配置：

| 变量                             | 含义                                            |
| -------------------------------- | ----------------------------------------------- |
| `S3_ENDPOINT`                    | `https://<account-id>.r2.cloudflarestorage.com` |
| `S3_BUCKET`                      | 已存在的私有 R2 bucket                          |
| `S3_ACCESS_KEY`、`S3_SECRET_KEY` | 限定该 bucket 的对象读写凭据                    |
| `NEW_API_ISSUER`                 | 浏览器和 API/Worker 均可访问的 New API 来源     |

`S3_REGION=auto`；R2 所需的 AWS 附加校验和选项由运行配置设置为 `WHEN_REQUIRED`。上传与下载经 API，不能把长期 R2 密钥交给浏览器。bucket 必须预先创建，启动不会修改 Cloudflare 账户或设置。

`NEW_API_CLIENT_ID`、`NEW_API_INSTANCE_ID`、`NEW_API_REDIRECT_URI` 与 New API 的登记一致。`CANVAS_WEB_URL` 是用户实际访问的来源，默认 `http://localhost:8080`，回调路径为 `/v1/auth/newapi/callback`。管理员配置使用 New API 不可变用户 ID。
同源网关部署不需要 `CORS_ORIGIN`；只有浏览器从其他来源访问 API 时才显式设置 HTTPS origin 列表。

默认使用本栈 PostgreSQL 和 Redis：

```bash
docker compose --env-file .env.compose -f compose.yaml config --quiet
docker compose --env-file .env.compose -f compose.yaml up -d --build --wait
docker compose --env-file .env.compose -f compose.yaml ps -a
docker compose --env-file .env.compose -f compose.yaml stop
```

本机访问 `http://localhost:8080`。服务只发布 Web 回环端口，数据库、Redis 与 API 不对宿主机开放。停止保留数据卷；启动包含 `prisma migrate deploy`，应用既有版本迁移，不能指向未经核对的数据库。

Windows PowerShell 5.1+ 可使用 `scripts/docker.ps1`，Linux Bash 可使用 `scripts/docker.sh`。`Build` / `build` 只构建镜像，`Start` / `start` 才启动并执行迁移：

```powershell
.\scripts\docker.ps1 -Action Build
.\scripts\docker.ps1 -Action Start -NoBrowser
.\scripts\docker.ps1 -Action Status
.\scripts\docker.ps1 -Action Stop
```

```bash
bash scripts/docker.sh build
bash scripts/docker.sh start
bash scripts/docker.sh status
bash scripts/docker.sh stop
```

外部数据库加 `-Neon` / `--neon`，公网入口加 `-Server` / `--server`。旧 `-LocalNewApi` 和本机自签 HTTPS 配套入口已退出，不启动内置 New API 或 Mock，不再依赖 `.local-tests/newapi-account/local-docker`。

从 Windows 本地打包并上传到 `root@47.242.207.224:/opt/multimodal-canvas`，可双击仓库根目录的 `deploy-server.bat`。脚本在本机构建 Linux/amd64 镜像、打包应用与依赖镜像、校验 SHA-256，然后通过 OpenSSH 上传，在服务器执行 `docker compose up -d --no-build --pull never --wait`。服务器使用其已有的 `.env.compose`；本地 `.env.compose` 只供本机构建前校验，不会上传或覆盖服务器文件。使用密码登录时，OpenSSH 会在上传和远端启动时各提示一次；也可事先配置 SSH 密钥。现有容器用于自动判定数据库与公网网关模式；首次部署或无法判定时，明确指定模式：

```bat
deploy-server.bat -Database Local -Gateway On
rem 或：deploy-server.bat -Database Neon -Gateway Off
deploy-server.bat -PackageOnly
```

`-PackageOnly` 只在 `.local-deploy` 生成压缩包，不连接服务器。使用内置 PostgreSQL 且已有运行中的数据库容器时，远端脚本会在更新前将 `pg_dump` 备份到 `.deploy-backups/<发布编号>/canvas.pgdump`；先前的 Compose 文件也存放在该目录。部署会运行已有的 `prisma migrate deploy`，保留服务器环境文件和 Docker 数据卷；切换数据库模式需单独迁移数据，脚本会拒绝对现有服务直接切换。

### 可选 Neon

不使用 Neon 时无需填写 `DATABASE_URL`，运行默认 PostgreSQL 即可。

使用 Neon 时，将 `DATABASE_URL` 设为 Neon 的直连地址（主机名不含 `-pooler`），保留 `sslmode=require`，选择靠近部署机的区域。迁移与 API/Worker 使用同一数据库：

```bash
docker compose --env-file .env.compose -f compose.yaml -f compose.neon.yaml config --quiet
docker compose --env-file .env.compose -f compose.yaml -f compose.neon.yaml up -d --build --wait
docker compose --env-file .env.compose -f compose.yaml -f compose.neon.yaml ps -a
docker compose --env-file .env.compose -f compose.yaml -f compose.neon.yaml stop
```

所有操作保留相同文件组合与项目名，不能把默认 PostgreSQL 栈和 Neon 栈当成可随意互换的数据库。切换数据库必须另行迁移现有数据，不自动复制或覆盖。

### 公网 HTTPS

配置自己的 DNS、`MC_DOMAIN` 和对应的 HTTPS `CANVAS_WEB_URL` 后，启用 `server` profile：

```bash
docker compose --env-file .env.compose -f compose.yaml --profile server up -d --build --wait
```

Neon 部署同时加上 `-f compose.neon.yaml`。New API 回调应匹配公网 HTTPS 来源。供应商媒体引用通过本站短时签名 API 读取 R2 冻结版本，公网网关须支持 GET / HEAD / Range，并隐藏日志中的签名参数；不要求公开 bucket。localhost 素材不能直接供远端供应商读取。

### 资源回显

私有资源弹窗重新核对当前账户和资源版本的短期签名，不沿用节点保存的旧地址。图片、音频或视频读取失败时，Web 自动申请一次 API 代理签名；仍失败则显示重试入口，点击后重新授权。明确的媒体解码错误或主动中止不会自动重试，外部资源不向本站申请授权。

资源预览默认居中且最大不超过视口宽高的四分之三。图片保持完整比例，大图只缩小到可用区域，小图不自动放大；节点右下角预览入口不会改变节点外框尺寸。

原文件与固定版本内容接口支持 GET / HEAD 和单段 `Range`，返回实际长度及 `Accept-Ranges: bytes`；范围读取返回 206，非法或多段范围返回 416。R2 内容按需流式读取，HEAD 不下载完整对象。`POST /v1/assets/:assetId/access-url` 可传 `mode: "proxy"` 强制使用短期签名代理，省略时仍遵循部署下载方式；所有权和冻结版本校验保持生效。

### 视频任务取消与取回

视频生成点击取消、查询明确返回任务不存在（404/410）、或平台任务失败时，运行标记为失败，Worker 按原任务身份调用 NewAPI `/v1/canvas/tasks/:taskId/cancel` 退还费用。创建中取消会等待原创建响应以保留任务身份，不重发创建请求。NewAPI 使用终态 CAS 和计费回执防止迟到成功与重复退款；已成功的任务不退款。界面按权威回执显示「费用已退还」或「退款尚未确认」，未发送的任务显示未产生费用。需要同时更新 Canvas 和 NewAPI 并启用计费桥接；缺失任务身份、网关接口或记账异常不会被显示为退款成功。

历史已取消或失败的视频任务保留有效平台任务身份且尚未处理取消退款时，可在个人任务中心或管理员任务详情点击「查询并获取视频」。恢复复用原 Run、冻结输入与任务 ID，只查询、下载和归档原结果，不重新提交生成。取消退款后的任务保持失败，不能恢复为成功；需要再次生成时使用「重试生成」创建新任务。归档成功后，视频进入原任务用户的资源库；管理员操作不会把资源转给管理员。详情独立刷新，任务状态变化离开列表筛选后仍可查看结果。

任务详情对有权读取者显示已取得的上游任务 ID。个人任务详情可展开已保存的请求提示词及引用资源名称、ID 和版本；资源名称仅供识别，不作为授权或寻址依据。视频轮询不再因预设的总查询次数结束；单次 HTTP 请求仍有传输超时，已取得的原任务 ID 可继续只读查询。普通文字、图片、音频请求是同步调用，不能把超时后未知的提交结果当作可安全重发的任务。

取回仍须通过原执行授权、资源归属与平台任务身份核验。缺少持久授权、身份不匹配或授权已撤销的历史任务会明确报错，不凭一个任务 ID 绕过校验。此变更使用现有 Run/outbox 字段，不新增数据库迁移；回退代码不会删除已归档的视频资源。

登录用户的积分按上游 `1 元 = 100 积分` 展示，例如 `5.32 元 = 532 积分`。API 缓存和页面统一四舍五入到整数积分，不显示小数；不足 0.5 积分显示为 0。这只影响展示，不改变上游实际余额、计费精度或扣费规则。

## 本地开发与验证

登录使用 15 分钟访问凭证与可撤销的持久会话。配套 New API 的 `/api/canvas/account` 返回 `expires_at` 时，画布采用上游确认后的滚动期限，最长保留 400 天；持续使用可不断续期，关闭浏览器后仍可恢复。手动退出、撤销授权、禁用账号或清除 Cookie 后需要重新登录，超过 400 天完全未使用也会过期。旧版 New API 未返回续期期限时沿用原授权期限，不由画布擅自延长；启用长期登录需同时更新两端。

需要 Node 24.12.0、pnpm 11.19.0，使用锁文件和项目依赖：

```powershell
pnpm install --frozen-lockfile
pnpm db:generate
pnpm build
pnpm exec turbo run dev --parallel --env-mode=loose
```

先安全注入 `.env.example` 所列环境变量。开发入口不自动加载根 `.env`；`--env-mode=loose` 只透传进程已有变量，不启动数据库、Redis 或 R2。`pnpm db:generate` 不迁移数据库。开发 API 默认 3000、Web 默认 5173，单独启动 Web 使用 `pnpm --filter @multimodal-canvas/web dev`。

常规检查：

```powershell
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm build:runtime
git diff --check
```

Docker 入口与配置另做 Compose 渲染、Node 测试和脚本语法检查。设施集成只用明确的 `TEST_DATABASE_URL`、`TEST_REDIS_URL` 和测试专属 R2 bucket/prefix，不对生产对象执行测试清理。没有真实 R2 / Neon / New API 的测试结果，不能称为这些环境已验收。

## 数据、更新与回退

- `.env*`、密钥、上传素材、`.data` 和本地验收文件不进入 Git。
- 本轮重配不会停止旧容器，也不会删除 PostgreSQL、Redis、对象存储或密钥卷，不会迁移 R2 对象。旧素材必须先确认导入或备份方案，不能用删除旧卷代替迁移。
- 更新前记录提交和镜像，停止写入并一致备份数据库、Redis、R2 对象与加密密钥。密钥丢失后不能仅靠数据库恢复凭据。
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
