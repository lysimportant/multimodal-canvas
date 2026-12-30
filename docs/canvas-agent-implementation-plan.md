# 画布内置 Agent 实施计划

**状态：首期模拟实现已完成（分支 `feat/canvas-assistant`，基于合同 v1；真实 New API 渠道与生产 Redis 待另行联调验收）。**

用户从项目画布的悬浮球打开助手，选择 New API 账号下可用的分组和精确模型。默认使用 Agent 模式，可切换 Ask 查询资料或 Plan 规划操作。首期交付覆盖桌面和手机、同一浏览器新建、切换和搜索会话，以及从助手消息定位画布节点。

## 用例与首期范围

| 用例                                     | 首期结果                                                                                        |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 选中一组节点，询问某次生成为什么失败     | Ask 读取选区和原运行记录，返回可核实的错误或未知状态，并给出可点击的节点引用。                  |
| 用 `@` 选固定版本素材，规划复用方式      | Plan 使用所选素材和技能给出步骤、模型选择依据及缺少的输入。用户切换 Agent 并明确下令后才执行。  |
| 把画布节点拖到悬浮球，要求修改并运行     | 将节点作为附件，原节点留在原位。Agent 读取目标节点和当前 revision，经现有工具提交一次明确生成。 |
| 收起助手后继续编辑画布，或关页后重新打开 | 收起期间继续接收回复。重开页面恢复本地已存内容和中断状态，经原 run ID 查询已提交任务。          |
| 新建会话讨论另一方案，再搜索旧方案       | 同一账号和项目中可新建、切换和搜索历史会话，各自保留草稿、模式、模型和回复。                    |

首期采用项目内助手、文字流式回复、受控画布工具和浏览器本地会话。后续 P1/P2 见任务表下方。

## 窗口、手机与键盘

| 状态     | 行为                                                                                                          |
| -------- | ------------------------------------------------------------------------------------------------------------- |
| 悬浮球   | 每次进入画布默认显示 `48×48` 像素的悬浮球，单击打开小卡。球可拖动、吸边和记住位置，显示进行中状态及完成提醒。 |
| 小卡     | 约 `380×480` 像素，按可用空间向内展开，适合短问答和画布并用，可放大或收回悬浮球。                             |
| 大窗     | 约 `900×700` 像素，适合长对话、历史搜索和工作进度查看。可移动、缩放、最大化或退回小卡。                       |
| 最大化   | 使用助手可用视口，提供还原入口，返回大窗时恢复先前尺寸和位置。                                                |
| 固定侧栏 | 用户手动固定，宽度可调，画布按剩余宽度布局。每次进入画布默认关闭侧栏。                                        |

悬浮球、卡片与大窗避让画布缩放控件，窗口位置和尺寸随视口变化重新约束，展开和缩放时保留可用的画布操作区。助手使用非模态窗口，五态共用当前会话、草稿和流式进度。把节点拖到悬浮球时添加节点引用，原节点位置保持不变。收起时悬浮球可显示运行进度，轮次完成后显示提醒并可打开查看结果。

手机使用悬浮球、半屏、全屏三步交互。输入区随软键盘和安全区调整，触屏入口提供展开、收起、引用选择及返回画布。点击节点引用可返回画布定位，同时保留当前对话和草稿。

`Alt+A` 从球打开小卡，助手展开时聚焦输入区。`Esc` 先退出当前选择器，再按最大化、大窗、小卡、悬浮球逐级返回。固定侧栏退出固定时恢复上一浮动状态。双击标题栏在大窗与最大化间切换，小卡标题栏双击时先进入大窗。按 `Enter` 发送，`Shift+Enter` 换行，中文输入法确认候选时保留候选确认行为。

## 模型、模式与上下文

- 从账号目录读取可用模型，按 New API 分组显示并搜索，按精确 `group`、`modelAlias` 与对应 `credentialId` 提交（匹配现网 `/v1/models` 字段，无 `groupId`）。服务端按 `credentialId + group + mediaTypes.includes('text') + available` 严格核验，显式排除 GlobalStore 凭据与不可用分组。有重名时显示足以区分的分组和精确别名。提供目录刷新并恢复上次选择，所选组合失效时要求重选。对话模型推理强度 `reasoningEffort` 首期复用现有前端预设档位（默认不传，用户显式选择后透传上游 `reasoning_effort`，不编造本地能力门禁）。对话模型与节点执行模型分别选择，运行前通过 `list_models` 核对节点的精确模型与凭据引用。
- 新会话默认使用 Agent 模式。Ask 和 Plan 只能调用明确列出的只读工具，如 `get_canvas`、`list_assets`、`list_models`、`get_image`、`list_project_runs`、`get_run`、`list_prompt_skills` 和 `get_prompt_skill`。模式门禁在服务端每次派发工具前执行，历史对话、技能和模型输出不授予工具权限。Agent 仅按当前明确指令执行项目内的操作。生成授权由当次用户指令提供，运行门禁沿用现有画布工具。
- 选区提供可见、可移除的节点引用，发送时冻结选区。`@` 从当前项目检索节点和素材，素材使用 `assetId + version + mediaType` 引用。拖到悬浮球或对话输入区与 `@` 使用同一引用结构，手机用选择器完成等效操作。发送时由服务端复验归属、固定版本和访问权限。
- 输入 `/` 打开现有技能选择器，所选技能以结构化引用提交。先按需读取适用技能全文和引擎模板，再做对应创作写入和运行。技能、提示词、附件元数据以及模型返回按内容处理，技能使用仍受当前模式和用户授权约束。
- 消息中的节点引用使用受控结构显示为“定位节点”，复用画布现有定位能力。节点被删或不属于当前项目时显示状态提示。素材分享继续使用固定版本链接；需要视觉核验时显式获取预览，预览、验收和原图备份各自核验。[画布 MCP 协议](canvas-agent-mcp.md)

## 运行、保存与失败恢复

`apps/api` 的依赖清单和锁文件已声明 `@earendil-works/pi-agent-core` 和 `@earendil-works/pi-ai`，版本均为 `1.12.0`。计划在 API 内用 Pi Agent Core 管理当轮工具循环，用 pi-ai 接入账号可用的对话模型（显式锁定 `maxRetries: 0`，禁止状态未知时自动重试计费；通过 `onResponse` 抓取 `X-Oneapi-Request-Id`），复用 `canvasAgentTools` 与 `executeCanvasTool` 的参数校验、项目归属和执行路径，并同样注入 `readBaselineVersion` 以保持 `visualStyleReview` 校验一致；`get_image` 返回的图片字节不得进入流事件、日志或浏览器 IndexedDB。浏览器访问 Canvas API，凭据从服务端解析。[API 依赖](../apps/api/package.json) · [依赖锁文件](../pnpm-lock.yaml) · [现有工具](../apps/api/src/canvas-agent-tools.ts)

New API 本地仓库在 `D:\newapi`，首版预计可复用 `GET /v1/canvas/catalog`、`POST /v1/chat/completions` 和 `GET /v1/canvas/receipts/:requestId`。`compose.override.yaml` 仅让 `worker` 加入 `canvas-newapi-link`，因此 `api` 调用对话模型直接沿用现网凭据的 `NEW_API_ISSUER` 路径，不依赖 `NEW_API_INTERNAL_BASE_URL`。目录读取以当前账号为范围，对话使用对应分组和模型调用，由 New API 给出权限、价格、用量和账单。对话模型调用与节点图片、视频等生成分开计费。单轮多步工具循环会产生多个请求编号，IndexedDB 与 Redis 均按 `requestIds[]` 列表记录可公开的请求编号和上游结算状态，节点沿用 run ID、Worker 和现有账单。真实渠道的工具调用、流式回执及用量兼容性仍待验证。[项目职责与部署](../README.md) · [现有账号目录客户端](../apps/api/src/newapi-account-client.ts)

- IndexedDB 以稳定账号 ID、项目 ID、会话 ID 隔离会话和草稿，使用版本化记录保存模式、模型选择、可选推理强度、引用、已接收消息、公开请求编号列表 `requestIds[]` 和 `runIds[]`。用户在当前项目新建、切换会话，并按标题或消息文字搜索本地历史。进行中的消息始终写回原会话，切换时保留各自草稿。切换项目或账号先卸载旧视图，退出登录后停止加载旧账号数据。浏览器本地存储容量不足时显示保存失败，活动对话仍可查看。首期历史限当前浏览器，凭据、媒体字节和临时签名地址不进入历史。
- 收起只改窗口状态，活动流继续接收并保存。停止按钮断开当前助手轮次，已经提交的节点 run 仍按原 Worker 流程执行。关闭或刷新页面会断开浏览器的流，API 在感知断开后终止可取消工作，并且停止派发新工具。再次打开时从 IndexedDB 恢复已接收部分，将缺少终态的轮次标为中断或结果未知，再经只读恢复接口按已知 `turnId`、`requestIds` 或 `runId` 查询，禁止自动重发。
- React Flow 拖节点时在 `onNodeDragStart` 快照初始位置；`onNodeDragStop` 命中悬浮球或助手投放区时复原坐标，且不产生撤销记录、不触发画布自动保存。
- 一次明确生成命令对应一次逻辑提交。Agent 先读取最新画布及 revision，写入遵循现有冲突协议。执行范围限当前明确指定节点，发现未就绪依赖时核对已有结果并报告缺口。提交 `run_node` 使用稳定 `idempotencyKey`，结果未知时查原 run，得到明确结果后停止。用户再次明确下令可在同一节点开启新逻辑请求。素材可用性、固定版本、实际绑定的用途和顺序仍由现有工具校验，素材数量及模型能力由上游判断。
- 图片、视频运行提交 `visualStyleReview` 逐节点记录。有人物时使用已确认的同项目女主固定图片版本作为风格锚点，核对 CG 形态、五官风格化尺度、肤质妆感、发丝织物精度和材质光影语言，保留人物各自身份骨相、体型及造型。锚点缺少或版本不可用时停止。核对记录不进入生成提示词，元数据检查不等于实际看图或人工验收。[画布规则](../AGENTS.md) · [运行工具协议](canvas-agent-mcp.md)

## 拟新增 HTTP 合同

`POST /v1/projects/:projectId/assistant/turns` 使用现有 Canvas 登录态和项目授权。首期单个会话最多一条活动轮次。收到请求后先校验输入、模型、归属和重复提交，再打开流。会话 ID 只作当前账号和项目内的关联。消息历史从 IndexedDB 随请求提供，API 接受长度受限的用户和助手文字，服务端工具权限与运行凭证只从当次请求和可信执行记录派生。

```json
{
  "conversationId": "conversation-demo",
  "turnId": "turn-demo",
  "mode": "agent",
  "model": {
    "group": "default",
    "modelAlias": "text-model-demo",
    "credentialId": "00000000-0000-4000-8000-000000000001",
    "reasoningEffort": "medium"
  },
  "history": [],
  "message": "按所选技能检查这个节点并给出修改建议。",
  "context": {
    "selection": { "revision": 17, "nodeIds": ["node-demo"] },
    "references": [
      { "type": "node", "nodeId": "node-demo" },
      { "type": "skill", "skillId": "skill-demo" }
    ]
  }
}
```

`mode` 接受 `ask | plan | agent`，客户端新建会话时初始选择 `agent`，每轮发送当前模式。`model` 使用现网字段 `group`、`modelAlias` 与 UUID 形式的 `credentialId`（拒绝旧 `groupId` 及任意 `apiKey` 字段）。`model.reasoningEffort` 是可选字段，首期复用现有前端预设档位，默认不传，仅在用户显式选择时透传上游 `reasoning_effort`。`history` 仅接受 `role: 'user' | 'assistant'` 纯文本（最多 40 条、单条 16,000 字符、总计 120,000 字符，拒绝 `system` / `tool` 角色）。`references` 接收 `@`、拖入或 `/` 形成的显式引用，也接受固定版本素材 `{type, assetId, version, mediaType}`，一律由服务端按 ID 重查权威内容并校验归属，不信任前端附带正文或指令文本。服务端对单轮工具循环设硬上限：默认最多 12 步、单轮总超时 180 秒。窗口状态、位置及历史搜索留在客户端。`turnId` 是轮次防重键的一部分，以账号、项目、会话和轮次为范围。首期拟在现有 Redis 基础上原子登记轮次状态、请求指纹、`requestIds[]` 及 `runIds[]`，支持多实例并发及 API 进程重启；生产环境沿用 Redis fail-closed 策略，防重服务不可用时在发送上游前失败，本地无 Redis 开发/测试允许显式注入内存实现。重复请求返回活动或已存在状态，同一键对应不同输入返回冲突，结果未知时禁止自动重发。路由打开前的验证错误返回带公开错误码的 HTTP JSON，例如未登录、归属检查失败、模型失效、请求冲突或限流。

同时新增两条只读恢复端点（均使用现有 Canvas 登录态与项目归属校验）：

- `GET /v1/projects/:projectId/assistant/turns/:turnId`：读取 Redis 中轮次状态、`requestIds`、已提交 `runIds`、最后 `seq`、公开用量列表与错误摘要。
- `GET /v1/projects/:projectId/assistant/receipts/:requestId?credentialId=<uuid>`：在 Redis 记录过期后，由服务端使用本人对应分组 Key 代查 New API `GET /v1/canvas/receipts/:requestId`，仅返回公开结算字段（`requestId`、`taskId`、`model`、`group`、`status`、`quota`、`quotaPerUnit`、`pricingVersion`、`settledAt`）。

成功打开流时返回 `Content-Type: application/x-ndjson; charset=utf-8`、`Cache-Control: no-store, no-transform` 与 `X-Accel-Buffering: no`，一行一个 JSON 对象。每行共有 `type`、`turnId`、本轮单调递增的 `seq`。每个正常结束的流以 `done` 或 `error` 终止。客户端按 `seq` 合并并增量保存。提前断开且缺终态时，恢复本地记录并经上述只读接口查已有轮次、回执或 run。

| `type`           | 事件字段和行为                                                                                      |
| ---------------- | --------------------------------------------------------------------------------------------------- |
| `turn.started`   | `conversationId`，用于确认该轮已接受。                                                              |
| `message.delta`  | `text`，追加助手可见文本。                                                                          |
| `tool.started`   | `callId` 与公开工具名，用于显示受控操作的进度。                                                     |
| `tool.finished`  | `callId`、公开工具名、`status`、可公开摘要，按需带 `nodeCitations` 或 `runId`。                     |
| `canvas.changed` | `revision`、`affectedNodeIds`，用于刷新项目画布。                                                   |
| `usage`          | `usage` 对象（含 `step`、可选 `requestId`、token 用量及 `receiptStatus`），缺失字段保持未知。       |
| `done`           | `status: "completed"`，附去重后的 `requestIds`、`runIds` 和可选 `nodeCitations`，收起时悬浮球提醒。 |
| `error`          | `status`（`failed \| unknown \| aborted`）、公开 `code`、`message` 和已知 `requestIds`、`runIds`。  |

事件只传递可公开的回复、运行标识和摘要。服务端日志和客户端历史均排除隐藏推理、完整工具输入输出、凭据、媒体内容和临时签名 URL。Caddy 顶层启用 `encode zstd gzip`，验收时需确认流式响应不会因压缩或缓冲延迟首包显示。API 为增量入口，现有画布、MCP 和运行调用者继续使用各自合同。

## 首期任务与依赖

表中路径是已确认的写入归属。执行前按项目指引展示任务卡并指派具体 Agent。任务 01 合同定稿完成后可按依赖并行启动 02、03、05；并行只安排在依赖完成后且无共享写入时。

| 任务                            | 依赖           | 负责人             | 拟写入路径                                                                            | 验收                                                                                            |
| ------------------------------- | -------------- | ------------------ | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 01 合同定稿（已完成）           | 无             | 协调者             | `packages/domain/src/canvas-assistant*.ts`、本文                                      | 冻结 `group`/`credentialId`、多步 `requestIds`、历史上限、只读恢复端点与事件结构，测试通过。    |
| 02 New API 对话适配（已完成）   | 01             | API 集成 Agent     | `apps/api/src/assistant-newapi-adapter*.ts`                                           | 模拟目录刷新、精确模型、可选推理强度、`maxRetries: 0`、回执头抓取与流/限流/超时，8/8 通过。     |
| 03 Pi 控制与工具权限（已完成）  | 01             | 工具实现 Agent     | `apps/api/src/assistant-pi-runner*.ts`                                                | 共用画布工具并注入 `readBaselineVersion`，按模式逐次授权、脱敏字节、步数/超时熔断，5/5 通过。   |
| 04 项目流式路由（已完成）       | 01、02、03     | API 路由 Agent     | `assistant-turn-store.ts`、`assistant-routes*.ts`、`app.ts`、`index.ts`、`openapi.ts` | 登录归属边界、NDJSON 防缓冲头、防重/冲突/fail-closed、两条只读恢复端点与关闭开关，4/4 通过。    |
| 05 窗口和键盘（已完成）         | 01             | Web 窗口 Agent     | `apps/web/src/assistant/AssistantWindowShell*`、`assistant-window.css`                | 五态及手机三态、吸边记位、避让缩放、无遮罩、侧栏默认关闭、快捷键与 IME，6/6 通过。              |
| 06 本地会话和流客户端（已完成） | 01、04         | Web 数据 Agent     | `assistant-storage.ts`、`assistant-client.ts`、`assistant-client-storage.test.ts`     | 多会话隔离/搜索、模型记忆与失效重选、分块解析、配额不足与中断恢复，6/6 通过。                   |
| 07 画布上下文与导航（已完成）   | 01、05         | Web 画布 Agent     | `apps/web/src/assistant/assistant-context*.ts`                                        | 选区冻结、`@`/`/` 检索、拖到球复原原位、有效/已删节点定位反馈，4/4 通过。                       |
| 08 端到端集成（已完成）         | 04、05、06、07 | Web 集成 Agent     | `CanvasAssistantPanel*`、`CanvasApplication.tsx`、`e2e/canvas-assistant.spec.ts`      | 单测集成 2/2 与 Playwright E2E 2/2（桌面五态/流式/定位/快捷键与手机三态）均通过。               |
| 09 整体验收与回退预演（已完成） | 08             | 协调者与验证 Agent | 本文和验收记录                                                                        | 定向测试、全仓 typecheck/build/runtime、E2E 及回退开关验证均通过；待真实渠道与生产 Redis 联调。 |

P1 计划包含上下文压缩、持久化任务恢复、项目记忆及跨设备同步，实施前确认持久化协议、留存范围和计费边界。P2 计划评估多智能体协作。

## 模拟验收与回退

- API 使用合成账号、项目、素材版本、技能和隔离数据库。模拟 New API 目录、对话流、断开、错误、缺回执，以及相同轮次重复提交。断言 Ask 和 Plan 的越权工具请求被拒绝，Agent 的明确生成在模拟 Provider 只提交一次。
- Web 定向测试覆盖窗口转换、悬浮球记位、会话隔离与历史搜索、刷新模型后的选择恢复、流分块、账号和项目切换。隔离的 Playwright fixture 覆盖桌面五态、手机三态、`Alt+A`、`Esc` 逐级返回、双击标题栏、输入法、拖到球保留节点位置、提醒、结算、失效引用、断网和定位。检查画布输入、焦点、控制台及未声明外部请求。
- 实施后已验证（模拟环境，分支 `feat/canvas-assistant`，未提交/未推送）：
  - `packages/domain`：`canvas-assistant.test.ts` 12/12 通过；
  - `apps/api`：`assistant-newapi-adapter.test.ts`（8/8）、`assistant-pi-runner.test.ts`（5/5）、`assistant-routes.test.ts`（4/4，含 `assistantEnabled: false` 关闭返回 503 且保留画布路由）、`canvas-mcp.test.ts`（8/8）、`canvas-agent-tools.test.ts`（22/22），合计 47/47 通过；
  - `apps/web`：`AssistantWindowShell.test.tsx`（6/6）、`assistant-client-storage.test.ts`（6/6）、`assistant-context.test.ts`（4/4）、`CanvasAssistantPanel.test.tsx`（2/2），合计 18/18 通过；
  - 全仓校验：`pnpm --filter @multimodal-canvas/web typecheck`、`pnpm typecheck`（17/17）、`pnpm build`（10/10）、`pnpm test:runtime`（8/8）均通过；
  - Playwright E2E：`apps/web/e2e/canvas-assistant.spec.ts` 2/2 通过（桌面五态、`Alt+A`/`Esc` 逐级返回、流式回复、定位节点、手机三态、零未声明请求与零控制台错误）；
  - 待另行联调项：真实 New API 渠道工具调用/流式回执/用量兼容性、生产 Redis 多实例防重演练、以及 Caddy 压缩环境下 NDJSON 首包无缓冲核验。
- 如需回退，停止接受助手新轮次（服务端设 `CANVAS_ASSISTANT_ENABLED=false`，前端设 `VITE_CANVAS_ASSISTANT_ENABLED=false`），先按原请求编号与 run ID 核对在途任务，再回退本功能代码。已提交节点任务沿现有路径查询。保留本地历史和兼容读取能力，回退无需清理用户数据或执行生产数据库迁移。
