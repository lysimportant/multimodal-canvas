# LoveTV Windows 客户端与独立授权服务

本目录实现方案 A。官方 Windows 客户端启动时先验证设备授权，然后在独立 WebView2 窗口打开现有画布。现有 Web、Canvas API、Worker、MCP、New API、数据库结构和部署入口都不依赖本目录。设备冻结、到期或授权服务停机不会阻断网页版。两端使用同一个线上账号体系，浏览器中的 Cookie 和未同步草稿不会复制到桌面端。

0.9.0 是本机预览版。未签名的 Preview 安装包仅供内部使用，不要分发给客户。授权只约束官方客户端，无法阻止别人使用仍然开放的 Web 服务，也不提供硬件真实性证明。

## 在本机体验

在仓库根目录使用 Windows PowerShell。管理员需要 Node.js 24.12 或更新的兼容版本，当前 Node 24 的内置 SQLite 仍可能提示实验性警告。客户电脑只需 Windows x64 和 WebView2，安装包缺少运行组件时会调用微软引导程序。

1. 使用已有本机画布入口 `http://localhost:8080`。本目录不会启动、停止或配置现有网站。默认构建只允许主画布同源导航。如需独立 New API 登录，使用下文的 `--with-navigation` 构建。运营包解压后在包含 `desktop` 的目录运行脚本。
2. 在运营者自己的终端执行 `.\desktop\preview.ps1`，按提示输入自备的 32–256 位随机可见 ASCII 管理密钥，不含空格。输入时不回显。仅检查环境可用 `.\desktop\preview.ps1 -Check`。
3. 运营者打开 `http://127.0.0.1:8788/admin/`，输入相同的管理密钥并连接。点击「生成激活码」，选择数量和时长。完整激活码只出现一次，关闭前妥善保存。不要将管理密钥、数据库或授权服务交给客户。
4. 安装 LoveTV Preview 或运行同一次构建生成的独立 EXE。粘贴激活码后按回车，进入已有画布登录页。下次启动会自动验证。窗口默认只有一个实例，退出时确认已保存。
5. 管理员可按设备或尾号查找授权，冻结、解冻、延长有效期、解绑。换机需要先确认授权归属，再解绑并在新机输入原码。不要只凭末四位决定换绑。关闭预览服务前先确认已保存。脚本将许可保存在 `desktop/.data/preview.sqlite`，不会写入项目的 Prisma 数据库。

预览服务仅监听本机的 8787 和 8788 端口。如果端口被占用，启动失败时请检查服务状态，不要停掉无关进程。预览服务与正式服务需要使用不同的数据库、激活码和密钥。

## 独立授权服务

部署方式见 [Linux 单机说明](deploy/README.md)。使用独立的主机和域名，无需改动现有 Web 的代理、镜像、Compose 或数据库。也可单独运行 `node desktop/service/server.mjs`。使用受控服务环境注入下列设置。禁止把管理密钥写入客户端、网址或命令历史。

| 服务变量                        | 用途                                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `CANVAS_DESKTOP_ADMIN_KEY_FILE` | 推荐。管理密钥文件的绝对路径，允许单个末尾换行。与明文变量二选一                                        |
| `CANVAS_DESKTOP_ADMIN_KEY`      | 32–256 个可见 ASCII 字符，不含空格。使用高熵随机值，轮换时重启服务                                      |
| `CANVAS_DESKTOP_TRUST_PROXY`    | 默认 `0`，按 TCP 来源限流。同机专用反代设为 `1` 并保持回环监听                                          |
| `CANVAS_DESKTOP_LICENSE_DB`     | 单机持久 SQLite 文件，建议使用服务账户专享的绝对路径。默认相对当前目录的 `.data/desktop-license.sqlite` |
| `CANVAS_DESKTOP_LICENSE_HOST`   | 默认为 `127.0.0.1`，建议保留                                                                            |
| `CANVAS_DESKTOP_LICENSE_PORT`   | 客户端接口端口，默认 8787                                                                               |
| `CANVAS_DESKTOP_ADMIN_PORT`     | 管理端口，默认 8788，固定回环地址                                                                       |

独立 HTTPS 入口只转发 `POST /v1/challenge`、`POST /v1/activate`、`POST /v1/verify`。关闭请求正文日志。管理页、管理接口及 `GET /healthz` 只在本机 8788 端口提供，禁止公开代理。健康检查仅指示管理进程可响应。远程运营使用受控的本地端口转发。

开启代理模式后，公开接口只接受来自 `127.0.0.1` 的请求。反代必须用 TCP 对端地址覆盖 `X-Canvas-Client-IP`。缺失、多值和非法地址返回 400。此模式假设机器上其他本地进程可信，入口前没有 CDN。按来源 IP 每分钟 challenge 与 verify 各 120 次，activate 25 次。共用公网出口的客户仍共享额度。挑战和限流窗口保存在单进程内，重启后清空。请勿启动多个负载均衡副本。

## 备份与恢复

在受保护的目录保存快照。下列命令中的路径为占位符，实际运行请使用绝对路径。可在线备份，只读检查 SQLite 完整性和当前授权表结构。备份包含设备和授权摘要，应按敏感数据管理。

```powershell
node desktop/service/backup.mjs backup <源许可库> <全新快照路径>
node desktop/service/backup.mjs verify <快照路径>
node desktop/service/backup.mjs restore <快照路径> <全新恢复库路径>
```

目标父目录必须已存在且支持硬链接。发现重名主文件或 `-wal`、`-shm`、`-journal` 文件会拒绝发布。恢复只生成新文件，不会自动更换在用数据库。切换前停写、另外备份最新库，核对快照时间以及之后的发码、冻结和换绑记录。恢复旧快照会回退这些状态。确认后再将独立服务指向新库，验证授权状态，保留原库以备回退。

## Windows 构建

构建机需要 Windows 11 x64、MSVC C++ 工具、Windows SDK、Rust 稳定版、Tauri CLI 2.13.1 及 Node.js 24。默认通过 `cargo tauri` 调用，也可以将 `LOVETV_TAURI_CLI` 设为本地 npm Tauri CLI 的 `tauri.js` 绝对路径。无需改根工作区依赖。

```powershell
node desktop/build.mjs --help
node desktop/build.mjs --preview
# 若本地画布需要跨域登录，改用以下命令，替换成实际的公开来源
$env:LOVETV_NAVIGATION_ORIGINS = 'https://login.example.com,https://pay.example.com'
node desktop/build.mjs --preview --with-navigation
```

正式包编译时从构建进程读取以下三个公开值。示例域名需要替换成实际部署来源。

```powershell
$env:LOVETV_WEB_ORIGIN = 'https://canvas.example.com'
$env:LOVETV_LICENSE_ORIGIN = 'https://license.example.com'
$env:LOVETV_NAVIGATION_ORIGINS = 'https://login.example.com,https://pay.example.com'
node desktop/build.mjs --release --check
node desktop/build.mjs --release
```

`--check` 校验格式，不访问远程服务。正式版只接受规范的 HTTPS 来源，授权服务与可导航来源必须独立。登录和支付跳转涉及的来源须逐个列出，不支持通配符。预览构建使用固定回环地址和独立应用标识，仅显式加 `--with-navigation` 时接收额外的 HTTPS 来源。默认输出在 `desktop/src-tauri/target/release/bundle/nsis/`，指定 `CARGO_TARGET_DIR` 后位于其 `release/bundle/nsis/` 下。客户端不包含服务端源文件或管理密钥。

上线前需配置并验证 Windows 代码签名，在干净电脑验证安装、卸载、升级、WebView2 安装和实际登录支付渠道。当前使用手动安装更新，未启用自动更新。若要回退，停止分发客户端并保留独立授权数据库，恢复之前的已签名版本即可，Web 无需任何回退或迁移。

## 授权及数据边界

- 激活码为 160 位随机数，服务只保存摘要和末四位。首次激活时开始计时，0 天为永久。一个授权只允许一个设备公钥，一个设备公钥也只可绑定一条许可。同设备重复激活不重新起算。解绑不会重置过期时间或解冻。
- Windows CNG 在当前系统用户下创建不可导出的 P-256 密钥，优先平台 TPM，明确不可用时回退软件提供程序。同一物理机换 Windows 账户、重装系统或清除 TPM 后可能需要换绑。没有采集硬盘序列号、MAC 或客户文件。服务器验证一次性挑战签名，不能由此证明客户端程序未被修改。
- 在线授权有效期最多 300 秒，使用服务器返回的剩余时长及单调时钟，通常提前 60 秒续验。冻结或解绑在后续验签时生效，并非实时推送。到期或被拒绝后主画布隐藏并禁用，保留未关闭的原文档，验证成功可恢复。退出确认不会自动替网页提交保存。后台任务仍由原服务决定。
- 原生授权命令只开放给本地激活窗口。线上窗口没有桌面命令权限。HTML5 拖放由画布处理。主窗口可打开钱包，钱包可继续打开收银台，最多两层子窗口。每层均检查授权与来源，复用 WebView2 环境，保留原始表单 POST。未列出的登录、支付和外部链接会被拦截。
- 真实 TPM、真实账号回调与支付、云端任务、导出、目录权限及 8 GB 设备重媒体性能需要发布前另行验收。安装包大小不能表示运行内存。

## 桌面端内存与交互

画布、项目切换、节点模型、素材和下载逻辑来自客户端连接的 Web 站点。网页更新部署后，客户端重新加载页面即可使用兼容的新代码。仅在本地构建 Web 不会更新其他站点。桌面侧的授权、窗口、内存策略和装饰效果调整随 EXE 更新。

### 下载与保存

- 下载沿用 Web 已实现的固定版本、可用缓存、签名下载、直连和回退路径。桌面端与浏览器不共享缓存。保存位置、文件名和安全检查由 WebView2 与系统策略处理。客户端不另发请求，不复制文件内容，也不会自动重试。
- 在主画布触发连续下载且 WebView2 请求权限时，客户端检查设备授权、请求来源和当前页面，弹出「LoveTV · 连续下载」。仅当你刚刚发起多文件下载时才选「是」。默认选「否」，不将选择保存到浏览器配置。页面重载或授权锁定后，旧确认失效。旧版运行时缺少所需接口时沿用 WebView2 默认行为。
- 页面先取回文件再交给 WebView2 时，前段进度仍看节点提示。交给 WebView2 后，客户端汇总原生下载的已收字节和总字节，显示在 Windows 任务栏。大小未知时显示不定进度，全部完成或中断后清除。小文件可能很快完成。任务栏更新按 150 毫秒节流，新增和结束任务立即更新。原生下载进行时跳过前台空闲回收。该策略不改变网络带宽或下载速度上限。

### GPU 与画布交互

密集画布中符合条件的连线可以由网页通过 WebGL2 批量绘制，无法使用时网页可回退到 Canvas 2D 或 SVG。桌面端没有强制指定显卡。WebGL2 路径命中也不能证明使用了独显，模型推理仍由服务端和上游负责。

- 按当前挂载的节点数决定策略。大型项目若只挂载少量节点，仍按普通画布处理。挂载至少 64 个节点时，滚轮缩放等非鼠标拖动的视口移动会临时提示 WebView2 合成共享视口。
- 0.7 让前台同时挂载至少 128 个节点的画布提前获得一个共享视口合成提示，平移停稳后仍可复用。失焦、低于门槛或离开该画布时撤销这项常驻提示。客户端不逐节点请求独立合成层，实际图层和释放时间由 WebView2 决定。
- 达到 128 个节点时，图片等预览的加载图标保持静止，加载文字照常更新。未选中且内部没有焦点的卡片不绘制阴影和过渡，避免每次开始和结束平移时同时重绘大量卡片。回到普通密度后恢复原样式。此调整不改变播放、下载、选中和编辑逻辑。
- 0.8 在前台达到同一门槛时，只给就绪的连线容器设置布局与样式隔离，限制起拖时 SVG 组显隐引起的布局计算，不裁剪连线。图片沿用网页异步解码，不额外调用 `decode()`，不另存图片副本。
- 连线层仅在批绘就绪且有实际批次时，随视口移动或节点拖动临时启用合成提示。停稳后撤销该提示。
- 移动期间暂停下载提示背景模糊、阴影和生成卡片的装饰网格，保留状态文字、进度和交互。停稳后恢复原样。是否使用独立合成层取决于运行时与设备。

- 仅主窗口中与画布地址完全同源的顶层文档加载桌面样式和空闲判断。整个功能随客户端发布，浏览器访问的资源、登录流程和后端协议不变。外部登录站点、钱包和收银台不加载这些逻辑。
- 画布当前挂载至少 100 个节点，或已启用 Canvas 连线图层时，平移或缩放期间暂时隐藏 SVG 背景网格。停稳后还原。大型虚拟画布即使只挂载少量可见节点也能生效。
- 图片、视频、连线、工具栏和输入事件由网页照常处理。客户端不拦截、延迟或重写缩略图请求，不改原图或视频质量。网页结构改变或样式被页面策略阻止时，桌面端的网格优化可能不再生效。
- 主窗口最小化或授权锁定时，客户端告知支持的 WebView2 隐藏渲染区域并降低内存目标。只有授权有效且窗口已还原时才恢复。切到其他应用不会直接触发最小化逻辑。
- 当 Windows 报告已安装物理内存不超过 8 GiB，或程序可用并行度不超过 4 时，自动减少连线装饰、生成动画和移动时未选中节点的阴影。未能读取的指标不参与判断。不会向服务器上报配置或降低输出质量。
- 客户端约每 3 秒检查一次，授权即将续验时暂缓。多指操作、拖动、加载遮罩、项目或模型菜单、编辑、弹窗、节点下载遮罩和播放音视频时跳过。检查只返回一个布尔值，不记录键值、坐标或画布内容。满足条件后提示 WebView2 降低内存目标约 1 秒。
- 0.9 额外监听主窗口同源项目间的站内导航。WebView2 通知和画布路由信号须同时命中。连续切换共用一次检查，从最后一次切换起约 380 毫秒后执行。只有旧大画布已移除、静默至少 180 毫秒且通过交互保护时才提示回收。新项目可继续加载缩略图，后续仍有停稳回收。两次提前回收至少间隔 2 秒。
- 在中间项目尚未就绪时继续切换，保留旧大画布的弱引用，最初信号超过 1.5 秒即失效。快速返回来源项目、离开项目或路由不匹配时取消。检查时仍在操作、加载遮罩尚未消失或运行时不支持通知时，沿用定时检查。不会强制清空缓存。已失效会话的延迟回调不能触发新会话回收。
- 页面仍忙时合并内存检查，等待超过 12 秒才允许替换无响应的检查。超过 2 秒的结果、旧回调和已失效授权会话不能发起回收。对已回收、仍挂载且尚无后续任务的画布，定时检查直接返回，无需反复遍历节点。
- 首次看到大画布时，Canvas 连线图层就绪且距上次操作至少 1.5 秒可提前回收一次。在第一次回收检查前就切走的项目不会占用这次机会。0.8 通过弱引用跟踪最近一次观察到的画布挂载。已回收过或因图片加载推迟过时，切换后需连线就绪满 3 秒、无操作满 3 秒，且距上次回收至少 9 秒，低配模式为 6 秒。加载中断或检测到再次切换时重新计时。短于轮询间隔的中间项目可能被跳过。实际释放时间取决于 WebView2。
- 首次打开或切换后的提前回收若遇到节点图片仍在加载，每次挂载最多推迟一次检查，避免刚加载就请求释放缓存。未入屏的空占位不计入。对稍后完成解码的素材，同一画布在提前回收后至少 45 秒可再回收一次，低配模式为 30 秒。切走后不把这次机会带给其他画布。
- 普通空闲回收需要有新操作并停稳至少 20 秒。后续回收和普通空闲回收共享 60 秒间隔，触发其中一次就取消另一项待处理请求。一直静置不会循环回收。
- 客户端不会强制挂起脚本、清理登录数据或刷新文档。旧版 WebView2 缺少内存接口时跳过。缓存释放后第一次移动可能需要重新绘制，内存可能再次上升。没有固定内存上限或帧率保证。

## 隔离验证

以下命令在源码仓库根目录运行。UI 测试复用仓库的 Playwright 依赖和系统 Edge。带 `--web` 的测试将 Web 资源构建到独立临时目录，点击真实登录、充值与导出菜单。认证、项目、钱包和支付服务均为回环模拟服务。不会连接现有网站或产生真实费用。

```powershell
node --test desktop/service/*.test.mjs desktop/deploy/*.test.mjs desktop/tests/*.test.mjs
node desktop/tests/ui.mjs
node --test desktop/tests/dense-pan.test.mjs
cargo fmt --manifest-path desktop/src-tauri/Cargo.toml --check
cargo clippy --manifest-path desktop/src-tauri/Cargo.toml --release --locked --all-targets -- -D warnings
cargo test --manifest-path desktop/src-tauri/Cargo.toml --release --locked
pnpm --filter '@multimodal-canvas/web...' run build
node desktop/tests/windows.mjs --web
node desktop/tests/windows.mjs --web --https --memory
node desktop/tests/windows.mjs --web --media=120 --baseline
node desktop/tests/windows.mjs --web --media=120
node desktop/tests/windows.mjs --web --media=360
node desktop/tests/windows.mjs --web --media=360 --previous
node desktop/tests/windows.mjs --web --media=1200
node desktop/tests/windows.mjs --web --media=1200 --previous
node desktop/tests/windows.mjs --web --media=360 --baseline
node desktop/tests/windows.mjs --web --https --media=1200 --v04
node desktop/tests/windows.mjs --web --https --media=1200 --lite
node desktop/tests/windows.mjs --web --https --switches=18 --v04
node desktop/tests/windows.mjs --web --https --switches=18 --lite
node desktop/tests/windows.mjs --web --https --switches=30 --soak --lite
node desktop/tests/windows.mjs --web --https --switches=3 --features --lite --v08
node desktop/tests/windows.mjs --web --https --switches=3 --features --lite
node desktop/tests/windows.mjs --web --https --switches=3 --features --lite --v07
node desktop/tests/windows.mjs --web --https --switches=3 --recovery --lite
node desktop/tests/windows.mjs --web --https --switches=3 --recovery --lite --v07
node desktop/tests/windows.mjs --web --https --switches=3 --recovery --lite --dwell
node desktop/tests/windows.mjs --web --https --switches=3 --recovery --lite --dwell --v07
node desktop/tests/windows.mjs --web --https --switches=3 --features --lite --v06
node desktop/tests/windows.mjs --web --https --switches=3 --features --lite --v05
node desktop/tests/windows.mjs --web --https --switches=3 --features --lite --no-webgl
node desktop/tests/windows.mjs --web --https --switches=3 --features --lite --lose-webgl
node desktop/tests/windows.mjs --https --downloads=allow
node desktop/tests/windows.mjs --https --downloads=deny
```

原生联调用临时 CNG 密钥、临时 WebView2 配置目录、内存 SQLite 和随机回环端口验证激活、免输码验证、跨来源登录回调、二级收银台 POST、合成工作流导出哈希、冻结以及恢复同一文档。下载重定向和临时信任根只编译进测试程序。测试使用 `.local-tests/desktop-smoke/` 保存隔离构建与临时文件。

`--https` 需要 Caddy 2.10.2 及 OpenSSL 3，可用 `LOVETV_CADDY`、`LOVETV_OPENSSL` 指定路径。测试使用部署模板及临时证书，不修改系统证书库。`--memory` 在支持私有工作集计数器的 Windows 11 上汇总测试进程和独立 WebView2 配置下的进程。隐藏空画布在常规、低内存目标下各采样 5 次，间隔 500 毫秒。该短时指标不包含独立授权服务，也不能代表可见窗口、重素材、显存或低配电脑的实际开销。

`--media` 使用合成项目与仓库内演示素材，分别构造 120、360 或 1200 个节点。图片缩略图复用演示图片字节，视频验证海报、按需请求和首帧解码。1200 节点测试还检查虚拟裁剪、移出和新进入视口的节点及连线图层。测试依次模拟 90 次平移、90 次滚轮缩放和空闲后的 24 次平移，核对视口变换、网格恢复、预览可见性、目标图片与海报、节点命中、连线端口、导出字节及授权恢复后的文档。帧间隔来自隐藏宿主中 WebView2 的 `requestAnimationFrame`，记录第 95 百分位、超过 50 毫秒的次数与恢复首帧。它们不等同于显示器实际帧率。

手势测试期间约每 100 毫秒采样一次宿主与 WebView2 进程私有工作集。记录总量最高时各进程组的同次读数，以及各组各自的峰值。各组峰值可能来自不同时间，不能直接相加。短于采样间隔的峰值可能遗漏。加载、停稳、空闲和后台阶段各取 5 次采样的中位数。测试在加载采样后以及停稳 20 秒后直接触发客户端的回收判断，后台阶段直接调用内存策略。

仅测试程序支持策略对照。`--v04` 使用 0.4 的开场间隔，关闭后续回收和低配样式。`--previous` 保留 0.3 的网格、空闲和后台策略。`--baseline` 关闭桌面样式、空闲回收和渲染区域可见性同步，保留最初的后台低内存目标。`--lite` 强制开启当前低配策略，无法模拟低配硬件。

`--switches` 支持 3 到 30 的 3 的倍数。三个独立合成项目各有 1200 个节点、720 条连线和同名节点。脚本用页面菜单切换模型和项目，通过本地模拟 API 校验保存顺序、修订、凭据、提示词和素材归属。约每 200 毫秒采样一次私有工作集，最后一次返回后另取 5 次中位数。短测不能代表全天使用。

`--soak` 配合 6 至 30 次切换，首项目用密集布局，每轮就绪后停留 4.8 秒，检查旧画布脱离、当前画布唯一、缩略图、视频海报与连线。逐轮记录私有工作集采样峰值，分段从发起切换时开始，可能包含前一项目的尾部开销。弱引用可达性与 JS 堆读数仅作诊断，回收时机由引擎决定。

`--features` 和 `--soak` 可加 `--jpeg-dir=<目录>`，从本地读取由三张演示图等比缩放的 640×320 JPEG 文件 `aurora.jpg`、`ember.jpg`、`moon.jpg`。只替换合成图片缩略图响应，原尺寸头和原图仍为 2560×1280。省略参数时使用大 WebP 作为压力场景。`--features` 会核验密集画布 96 张图片的自然尺寸和布局。`--v08` 在测试程序中关闭 0.9 的快速切换回收和稳定画布的检查捷径。两组共用图片布局、回调超时与授权保护。

`--features` 需使用带 WebGL2 批量连线实现的 Web 版本。首个项目让 240 个节点密集重叠，依次测试首次平移、96 张图加载完成并挂载 48 个视频海报后的平移、滚轮缩放，每段 60 帧。记录首帧间隔、P95 帧间隔和超过 50 毫秒的帧数。检查 240 个标签的可见样式、节点命中抽样、144 条连线的绘制标记、失焦和恢复时的合成提示。覆盖区域内节点可能相互遮挡，海报计数只检查挂载状态。第二个项目检查普通画布样式恢复，点击视频下载，验证移动中的进度提示，再于同一配置中导出工作流 JSON，分别校验文件 SHA-256。

`firstMotionMs` 从分发输入开始算到首次在动画回调里读到视口变换，`dispatchMs` 只计首批事件同步分发，`firstFrame` 是相邻帧时间戳之差，可能包含输入前的工作。以上均以毫秒计，不能直接代表显示器呈现时间。首个连线层就绪时开始统计图片，`halfMs`、`allMs` 记录 48 和 96 个图片元素加载并拥有自然尺寸的时间，包含请求、挂载等开销，不能单独衡量解码或 GPU 上传。返回项目后还会检查图片和连线恢复。

`--recovery` 配合 `--web --switches=3`。默认使用普通布局快速切换。额外加 `--dwell` 可在首项目多停留 4 秒再连续切换，覆盖首次使用后的冷却期。返回项目后继续按原有节奏检查回收条件，每约 500 毫秒采样一次私有工作集和低内存目标，共 20 次，再取 5 次停稳采样。也可单独为 `--features` 增加 `--recovery`。密集场景有手势和下载，不能与普通布局混为一组。

`--v07` 只在测试程序中关闭 0.8 样式、图片加载保护和新切换策略，复用同一 Web 构建进行对照。`--v06` 再关闭 0.7 新增样式，`--v05` 继续关闭 0.6 新增样式。`--no-webgl` 在隔离测试文档中模拟 OffscreenCanvas 无法创建 WebGL2 上下文。`--lose-webgl` 对已批绘的上下文调用 WebGL 测试扩展，触发重绘并检查二维回退和连线数量。

仅联调程序在 `--features` 下通过 Windows PDH 读取 GPU 进程内存计数器，按本次宿主和隔离 WebView2 的 PID 筛选。分别记录首个密集项目和整个切换过程的采样峰值。专用与共享 GPU 内存按进程计账，共享资源可能重复计入，不能与私有工作集或彼此相加推算实际物理显存。计数器不可用时输出 `null`。采样约每 200 毫秒一次，可能遗漏瞬时峰值。客户端预览包不含这项采集。

`--downloads=allow` 在回环服务上依次下载 1、4、32 MiB 合成附件并导出工作流，核对每个附件的请求次数、长度和 SHA-256，以及原生下载事件与进度清理。`--downloads=deny` 核对拒绝连续下载后只有首个文件落盘。测试程序以模拟回答处理 WebView2 的实际权限事件，生产程序使用 Windows 确认框。发布前仍需人工验证确认框、取消和恢复下载、真实对象存储、客户目录权限和企业策略。

测试程序还会统计每段手势期间任意 100 毫秒内启动的缩略图请求数最大值。只统计手势结束时已有资源计时记录的请求，结果可能遗漏尚未完成的请求。独立的模拟服务另行统计截至两段手势停稳后的请求总数。两项统计都不上传网址、素材或遥测数据。
