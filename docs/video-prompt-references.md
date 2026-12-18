# 视频提示词资源引用规则

核对日期：2026-12-18。默认采用下列官方及中文指南的示例写法，不表示模型只接受这一种语言。

| 模型                       | 图片            | 视频            | 音频            |
| -------------------------- | --------------- | --------------- | --------------- |
| Manju                      | `@图片1`        | `@视频1`        | `@音频1`        |
| Seedance                   | 图片1           | 视频1           | 音频1           |
| HappyWan / Wan 3.0         | 图1             | 视频1           | 音频1           |
| MiniMax H3                 | `<Picture 1>`   | `<Video 1>`     | `<Audio 1>`     |
| Kling（含 4.5 / Omni）     | `<<<image_1>>>` | `<<<video_1>>>` | `<<<voice_1>>>` |
| Muse（Meta）               | `@Image1`       | `@Video1`       | `@Audio1`       |
| 通用英文（含 Google Omni） | `Image 1`       | `Video 1`       | `Audio 1`       |

模型别名按家族归并：`minimax-h3-1`、`minimax-h3`、`MiniMax-H3`、`moon-minimax-h3`，以及 933 / ManSui 等渠道使用独立 `h3` 段的别名（如 `mt-h3`）都按 MiniMax H3 的尖括号语法编号；包含独立 `kling` 词段（如 `kling-4.5`、`kling-video/v4.5-preview`、`kling-3.0-omni`）使用三尖括号下划线语法；包含独立 `muse` 词段（如 `muse-video-2.0`）使用 `@ImageN` 语法；`happywan` / `wan3` 归并到 Wan 家族；冻结的 `videoReferences` 只声明请求媒体能力，不把专有语法降级成通用编号。家族表未收录的模型（含 Google Gemini Omni 系列及英文 API）退回通用 `Image N` / `Video N` / `Audio N`。H3 官方指南只定义 `<Subject N>`、`<Picture N>`、`<Video N>`、`<Audio N>` 四类标签，没有 `<Project>` 这一类。

## 来源

- [Manju 视频接口](https://manju.my/docs/#basics)（2026-12-14 核对）：精确型号 `seedance-2.5` 自动使用 `@图片1` / `@视频1` / `@音频1`。`newapi-video-v1` 分别按顶层 `reference_images`、`reference_videos`、`reference_audios` 的数组顺序编号，提示词只放在 `prompt`，可选 `metadata` 仅用于自定义 JSON 对象（UTF-8 编码至多 2048 字节）。其他渠道的 Seedance 别名不套用此映射。
- [Seedance 中文官方指南](https://docs.volcengine.com/docs/ark/seedance-2-5-prompt-guide?lang=zh)与火山方舟 API 文档（2026-12-18 核对）：在 `content` 数组 + `role: reference_image / reference_video / reference_audio` 的 API 请求中，中文提示词推荐无空格、无 `@` 的 `图片1 / 视频1 / 音频1`（带 `@` 的 `@图片1` 主要用于即梦 Web UI 及 Manju 渠道）；此链接替代无法直接读取的飞书分享页。
- [Wan 3.0 / HappyWan 中文官方指南](https://help.aliyun.com/zh/model-studio/wan3-video-generation-prompt-guide)（2026-12-18 核对）：图片、视频、音频分别编号，在中文正文用“图N、视频N、音频N”引用（英文用 `Image N / Video N / Audio N`）；同一素材可多处引用。
- 快手 Kling（含 Kling 4.5 / Omni）原生 API 规范（2026-12-18 核对）：使用三尖括号占位符 `<<<image_1>>>` / `<<<video_1>>>` / `<<<voice_1>>>`（主体使用 `<<<element_1>>>`）。
- Meta Muse（Muse Video 2）Model API 文档（2026-12-18 核对）：配合 `reference_images` 数组使用 `@Image1` / `@Video1` / `@Audio1`。
- Google Gemini Omni（含 `gemini-omni-1.2-flash`、`omni_720P`）提示词指南（2026-12-18 核对）：英文正文使用自然语言 `Image 1` / `Video 1` / `Audio 1`（不带尖括号）。
- [H3 中文指南（第三方整理）](https://minimax3.com/zh/blog/minimax-h3-prompt-guide)：标记保留英文类别、尖括号及编号前的空格。
- [MiniMaxAI 官方全参考提示词指南](https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/docs/VIDEO_PROMPT_WRITING_GUIDE_ref_en.md)：用于核对 H3 的 Picture、Video、Audio 与 Subject 语义。

## 显示、保存与提交

正文显示无边框缩略图或媒体图标，资源条显示顺序号。资源条序号是整个列表的位置；模型素材编号按图片、视频、音频分别计数，两者不混用。

保存结构化资产身份、冻结版本和引用位置，不把模型标记写回编辑文档。提交时先确定实际发送素材及顺序，再在每个内联引用原位置替换为当前模型的标记。切换模型后重新渲染，同一文档可重复提交而不残留上一模型的标记。

例如正文中的“让[人物图片]沿着[参考视频]的路线走，使用[声音]”提交到 Wan 3.0 后成为“让图1沿着视频1的路线走，使用音频1”。三个标记分别绑定实际请求中的第一张图片、第一段视频、第一段音频。

- 同资产、同版本、同角色的重复内联引用复用编号和发送项；不同版本保留独立身份。
- 重复 mention 的编号身份按 `assetId + assetVersion + mediaType + role` 判断；同一固定素材跨镜重复出现不会继续递增编号，不同用途仍保持独立。
- 素材数量是否被接受由上游决定；编号渲染不增加数量硬限制，也不为凑上限截断引用。
- 资源条显式排序参与实际发送顺序。素材缺失或冻结身份不匹配时报错，不借最新版本猜测。
- 仅附加到资源条的资料参与编号，但不自动在正文末尾添加引用。
- 只替换结构化内联媒体引用，不用正则改写普通文本中的 `Image1`、图1、文件名或用户自写标签。
- 图片和视频节点的内联媒体引用只输出模型对应的编号，例如 `Image 1`（通用英文 / Google Omni / GPT & Gemini 图片）、`图1`（Wan / HappyWan / Seedream）、`图片1`（Seedance）、`@图片1`（Manju）、`<Picture 1>`（H3）、`<<<image_1>>>`（Kling）、`@Image1`（Muse）。不自动追加 `entityName`、`binding.entityName` 或文件名；用户在正文中写的姓名、括号和说明原样保留。
- 编号后紧接数字时补一个空格，例如 `[图片引用]2人同行` 在 Wan 中成为 `图1 2人同行`，避免误读成第 12 张图；用户原有普通文本不改写。
- 文本资源继续走正文水合流程；旧版非内联名称绑定保留兼容行为。
- 无资产身份的额外媒体参数可能改变最终顺序，不能与自动编号的内联引用混用。

## H3 的语义边界

`<Picture N>`、`<Video N>`、`<Audio N>` 用于引用上传素材；`<Subject N>` 表示用户定义的可复用可见内容。同一图片可以包含多个主体，同一主体也可以由多份素材共同定义，因此不能把每张图片自动改成一个 Subject。

当前实现不擅自生成 Subject 定义、保留强度或创作意图，也不改写用户已有的 Subject 文本。需要主体级控制时，应由用户明确写出主体定义及其来源。

三个引擎的写作骨架、音画绑定与后续 Skill 接入约定见 [提示词模板总结](./video-prompt-skill-templates.md)。本轮新增的显式名称保留和数字隔离只作用于提示词渲染；请求体回归对比覆盖提示词及对应文本副本以外的所有字段。

[H3 官方创建接口](https://platform.minimax.io/docs/api-reference/video-generation-v2-create) 要求 `first_frame/last_frame` 不与 `reference_image/reference_video/reference_audio` 混用；素材编号正确不代表这种组合被模型接受。可后续增加模式说明，本次不改变项目现有的模式选择与上游校验策略。
