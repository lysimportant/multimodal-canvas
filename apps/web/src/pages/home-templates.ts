import type { CanvasDocument, MediaType, NodeMode, VideoMode } from '@multimodal-canvas/domain';

/** 首页 Skill 分类：覆盖短剧漫剧、影视镜头、视觉资产、品牌电商、动漫二次元、自媒体爆款与效率工具。 */
export const HOME_TEMPLATE_CATEGORIES = [
  '短剧漫剧',
  '影视镜头',
  '视觉资产',
  '品牌电商',
  '动漫二次元',
  '自媒体爆款',
  '效率工具',
] as const;

export type HomeTemplateCategory = (typeof HOME_TEMPLATE_CATEGORIES)[number];

/** Skill 产出的主媒体形态。 */
export type HomeTemplateKind = 'video' | 'image';

/** 节点拓扑预览与画布文档构建共用的轻量节点定义。 */
export type HomeTemplateNodeSpec = {
  id: string;
  label: string;
  mediaType: MediaType;
  mode: NodeMode;
  position: { x: number; y: number };
  prompt?: string;
  videoMode?: VideoMode;
  videoRecreationDraft?: true;
  parameters?: Record<string, unknown>;
};

/** 节点连线定义，端口严格遵守 domain isPortConnectionAllowed 规则。 */
export type HomeTemplateEdgeSpec = {
  id: string;
  sourceNodeId: string;
  sourceHandle: `output:${MediaType}`;
  targetNodeId: string;
  targetHandle: string;
  order: number;
};

/** 首页 Skill 元数据；只含脱敏结构、原创指令与公开许可署名，不含凭据或私有资产。 */
export type HomePublicTemplate = {
  id: string;
  slug: string;
  title: string;
  description: string;
  usageGuide: string;
  inputPlaceholder: string;
  skillDirective: string;
  /** 关联 domain PROMPT_SKILLS 的稳定 ID，用于首页调用真实文本大模型改写提示词。 */
  promptSkillId?: string;
  kind: HomeTemplateKind;
  category: HomeTemplateCategory;
  sourceLabel: string;
  sourceRepoUrl?: string;
  license: string;
  coverSrc?: string;
  coverGradient: [string, string];
  tags: readonly string[];
  models: readonly string[];
  referenceSlots: readonly string[];
  promptPattern: string;
  nodes: readonly HomeTemplateNodeSpec[];
  edges: readonly HomeTemplateEdgeSpec[];
};

/** 制图工作台支持的 5 种轻量直出模式。 */
export type HomeImageStudioMode = 'mjSingle' | 't2i' | 'edit' | 'turnaround' | 'emptyScene';

export const HOME_STYLE_OPTIONS = [
  '国漫 3D 半写实',
  '日漫 2D 赛璐璐',
  '写实电影质感',
  '商业产品广告',
] as const;

export const HOME_ASPECT_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'] as const;

export const HOME_RATIO_META: Record<
  (typeof HOME_ASPECT_RATIOS)[number],
  { label: string; w: number; h: number }
> = {
  '16:9': { label: '横屏', w: 28, h: 16 },
  '9:16': { label: '竖屏', w: 16, h: 28 },
  '1:1': { label: '方形', w: 22, h: 22 },
  '4:3': { label: '标准', w: 24, h: 18 },
  '3:4': { label: '人像', w: 18, h: 24 },
  '21:9': { label: '超宽', w: 30, h: 13 },
};

export const HOME_RESOLUTION_META: ReadonlyArray<{ value: string; label: string; hint: string }> = [
  { value: '', label: '默认', hint: '模型自动' },
  { value: '1K', label: '1K', hint: '标准快出' },
  { value: '2K', label: '2K', hint: '高清推荐' },
  { value: '4K', label: '4K', hint: '超清细节' },
];

/**
 * 22 个精选 LoveTV Skill（10 个图片 Skill + 12 个视频 Skill）。
 * 融合 LoveTV 内部创作规范与明确 MIT 开源仓库思路，全部使用原创名称、原创 slug 与本地/渐变封面。
 */
export const HOME_PUBLIC_TEMPLATES: readonly HomePublicTemplate[] = [
  // ---------- 短剧漫剧（3 个 video） ----------
  {
    id: 'lovetv-guoman-3d-storyboard',
    slug: '/guoman-3d-episode',
    title: '国漫 3D 单集分镜直出',
    description: '角色参考 + 平视单视角空场直连 30s 视频节点，按连续时间段组织景别、动作与声音。',
    usageGuide:
      '输入本段核心剧情动作与对白，点击发送即可生成含角色、空场与 30s 视频节点的工作流画布。',
    inputPlaceholder: '描述本段 30s 剧情动作与台词，例如：主角推门发现旧信封并抬头望向窗外…',
    skillDirective:
      '国漫审美半写实 3D CG 动画，16:9 横屏，30 秒连续分镜。保持参考图角色面部结构、发丝与服装一致，场景门窗家具与空场光向统一。\n剧情执行：{{input}}\n按「起手静态首帧 → 有序动作与微表情 → 自然尾帧落位 → 环境声与对白」分段推进，镜头轴线稳定。',
    kind: 'video',
    category: '短剧漫剧',
    sourceLabel: 'LoveTV 官方',
    license: '内置规范',
    coverSrc: '/demo/vista-ember.webp',
    coverGradient: ['#3b6c94', '#1c2b44'],
    tags: ['30s 直出', '单视角场景', '角色一致'],
    models: ['Seedance 2.5', 'Wan 3'],
    referenceSlots: ['〔角色名〕定妆参考图（image）', '〔场景名〕平视单视角空场图（image）'],
    promptPattern: [
      '【固定资产】',
      '1. 〔角色名〕：保持已定稿面部结构、发丝与服装一致。',
      '2. 〔场景名〕：保持门窗、家具与光向与空场母版一致。',
      '',
      '【视频风格】国漫审美半写实 3D CG 动画，16:9，30 秒，自然光影层次。',
      '',
      '00:00–00:06 秒（中全景 + 正面 + 缓缓推进）',
      '首帧：〔角色名〕站在〔场景名〕入口静止起手，光从侧窗落入。',
      '画面：推门迈入站稳，目光环顾室内并发现桌上物件。',
      '尾帧：自然停步朝向桌面，呼吸平稳。',
      '声音：轻缓雨声、推门木响、脚步停顿声。',
    ].join('\n'),
    nodes: [
      {
        id: 'tpl_char_ref',
        label: '〔角色名〕参考图',
        mediaType: 'image',
        mode: 'source',
        position: { x: 80, y: 120 },
      },
      {
        id: 'tpl_scene_ref',
        label: '〔场景名〕空场图',
        mediaType: 'image',
        mode: 'source',
        position: { x: 80, y: 360 },
      },
      {
        id: 'tpl_video_30s',
        label: '30s 分镜视频',
        mediaType: 'video',
        mode: 'generate',
        videoMode: 'omni_reference',
        position: { x: 460, y: 220 },
        parameters: { duration: 30, aspectRatio: '16:9' },
        prompt:
          '00:00–00:06 秒（中全景 + 正面 + 缓缓推进）\n首帧：〔角色名〕站在〔场景名〕入口静止起手。\n画面：推门迈入站稳，目光落向桌面。\n尾帧：自然停步，视线稳定。\n声音：环境底声与细微动作声。',
      },
    ],
    edges: [
      {
        id: 'e_char_video',
        sourceNodeId: 'tpl_char_ref',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_video_30s',
        targetHandle: 'input:referenceImage',
        order: 0,
      },
      {
        id: 'e_scene_video',
        sourceNodeId: 'tpl_scene_ref',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_video_30s',
        targetHandle: 'input:referenceImage',
        order: 1,
      },
    ],
  },
  {
    id: 'gh-zenstory-video-director',
    slug: '/drama-shot-director',
    title: '短剧分镜动作导演',
    description:
      '借鉴 drama-skills 视频提示词结构：起手姿态 → 核心动作 → 微表情 → 运镜 → 声音与落点。',
    usageGuide: '输入一场简短戏剧冲突，自动按表演弧线组织动作脚本节点并连线到 15s 短剧视频节点。',
    inputPlaceholder: '输入一句戏剧冲突，例如：质问对手时将合同轻轻推过桌面…',
    skillDirective:
      '按五层表演弧线执行短剧镜头：{{input}}。\n依次呈现起手静止姿态、明确动作触发与接触落点、眼神呼吸微表情变化、稳定景别与运镜推进、自然环境底声与收势姿态。',
    kind: 'video',
    category: '短剧漫剧',
    sourceLabel: 'zenstory-ai/drama-skills',
    sourceRepoUrl: 'https://github.com/zenstory-ai/drama-skills',
    license: 'MIT',
    coverGradient: ['#2f5872', '#172936'],
    tags: ['分镜转词', '表演弧线', 'MIT 开源'],
    models: ['Seedance 2.5', 'Wan 3'],
    referenceSlots: ['〔角色参考图〕（image）', '〔场景参考图〕（image）'],
    promptPattern:
      '起手姿态：〔人物静立或持物起手〕\n核心动作：〔触发事件 → 动作方向 → 接触物体 → 落点〕\n微表情与层次：〔眼神、呼吸、停顿反馈〕\n运镜与构图：〔景别、角度、推进/固定〕\n声音与终点：〔对白/环境底声与自然收势姿态〕',
    nodes: [
      {
        id: 'tpl_zs_script',
        label: '分镜动作脚本',
        mediaType: 'text',
        mode: 'source',
        position: { x: 80, y: 120 },
        prompt: '起手姿态 → 核心动作 → 微表情反应 → 运镜 → 声音与终点姿态。',
      },
      {
        id: 'tpl_zs_ref',
        label: '角色与场景图',
        mediaType: 'image',
        mode: 'source',
        position: { x: 80, y: 340 },
      },
      {
        id: 'tpl_zs_video',
        label: '短剧视频节点',
        mediaType: 'video',
        mode: 'generate',
        videoMode: 'omni_reference',
        position: { x: 460, y: 220 },
        parameters: { duration: 15, aspectRatio: '16:9' },
        prompt: '按上游分镜动作脚本执行连续表演与自然声音，保持参考图角色外观稳定。',
      },
    ],
    edges: [
      {
        id: 'e_zs_script_vid',
        sourceNodeId: 'tpl_zs_script',
        sourceHandle: 'output:text',
        targetNodeId: 'tpl_zs_video',
        targetHandle: 'input:prompt',
        order: 0,
      },
      {
        id: 'e_zs_ref_vid',
        sourceNodeId: 'tpl_zs_ref',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_zs_video',
        targetHandle: 'input:referenceImage',
        order: 1,
      },
    ],
  },
  {
    id: 'lovetv-guofeng-xuanhuan-script',
    slug: '/guofeng-drama-flow',
    title: '国风玄幻短剧分镜流',
    description: '面向古风仙侠/玄幻题材的 30s 三节点工作流，预置云雾层次、灵光特效与衣袂物理动态。',
    usageGuide:
      '输入本场仙侠剧情与术法光效，创建画布后接入角色与空场图即可确认生成 30s 国风玄幻镜头。',
    inputPlaceholder: '描述国风玄幻场景与动作，例如：云台剑修拂袖凝出淡青灵阵迎风而立…',
    skillDirective:
      '国漫东方玄幻半写实 3D CG 动画，16:9 横屏，30 秒。保留参考图角色面容与古风服饰纹理，画面表现：{{input}}。\n强调流光粒子克制自然、发丝与广袖随风物理摆动、远山云海空气透视与清冽电影级光影。',
    kind: 'video',
    category: '短剧漫剧',
    sourceLabel: 'LoveTV 官方',
    license: '内置规范',
    coverGradient: ['#2d4d6e', '#1a1f36'],
    tags: ['国风玄幻', '衣袂物理', '30s 工作流'],
    models: ['Seedance 2.5', 'Wan 3'],
    referenceSlots: ['〔角色参考图〕（image）', '〔玄幻场景空场图〕（image）'],
    promptPattern: [
      '【东方玄幻风格】半写实 3D 国漫质感，清冷晨雾与暖金逆光对比，衣袂与发丝物理摆动细腻。',
      '00:00–00:10 秒（全景 + 低机位 + 缓慢环绕）建立云台/殿宇空间与风势。',
      '00:10–00:22 秒（中景 + 侧前方 + 平稳推进）角色起手结印或拔剑，灵光沿衣袖自然散开。',
      '00:22–00:30 秒（近景 + 正面 + 固定）目光沉静收势，余韵飘散。',
    ].join('\n'),
    nodes: [
      {
        id: 'tpl_gf_char',
        label: '国风角色参考图',
        mediaType: 'image',
        mode: 'source',
        position: { x: 80, y: 120 },
      },
      {
        id: 'tpl_gf_scene',
        label: '玄幻场景空场图',
        mediaType: 'image',
        mode: 'source',
        position: { x: 80, y: 360 },
      },
      {
        id: 'tpl_gf_video',
        label: '30s 国风玄幻分镜',
        mediaType: 'video',
        mode: 'generate',
        videoMode: 'omni_reference',
        position: { x: 460, y: 220 },
        parameters: { duration: 30, aspectRatio: '16:9' },
        prompt:
          '东方玄幻半写实 3D 国漫风格，16:9，云雾层次与逆光体积光自然。角色在空场中稳步起势，广袖与发丝随气流摆动，灵光凝而不燥，收势沉稳。',
      },
    ],
    edges: [
      {
        id: 'e_gf_char_vid',
        sourceNodeId: 'tpl_gf_char',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_gf_video',
        targetHandle: 'input:referenceImage',
        order: 0,
      },
      {
        id: 'e_gf_scene_vid',
        sourceNodeId: 'tpl_gf_scene',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_gf_video',
        targetHandle: 'input:referenceImage',
        order: 1,
      },
    ],
  },

  // ---------- 影视镜头（2 个 video + 1 个 image） ----------
  {
    id: 'gh-songguoxs-cinematic-5part',
    slug: '/cinema-lens-architect',
    title: '五段式电影镜头设计',
    description:
      '借鉴 seedance-prompt-skill 五段结构：核心主题、人物设定、氛围画质、运镜规则、时间轴。',
    usageGuide: '写下你的镜头想法，Skill 会自动套用五段式结构创建电影感视频工作流。',
    inputPlaceholder: '写下你的核心镜头情绪，例如：雨夜霓虹街角，主角驻足回望亮起的出租车…',
    skillDirective:
      '五段式电影镜头设计：{{input}}。\n依次包含核心主题与情绪张力、主体位置与环境光向、电影级色彩分级与体积光、平滑稳定运镜规则（轴线不跳切），以及 0–5s 建立空间、5–10s 核心动作、10–15s 情绪收束的时间轴。',
    kind: 'video',
    category: '影视镜头',
    sourceLabel: 'songguoxs/seedance-prompt-skill',
    sourceRepoUrl: 'https://github.com/songguoxs/seedance-prompt-skill',
    license: 'MIT',
    coverGradient: ['#584a70', '#211c2b'],
    tags: ['五段式', '运镜控制', 'MIT 开源'],
    models: ['Seedance 2.5'],
    referenceSlots: ['〔主体参考图〕（image）'],
    promptPattern: [
      '【核心主题】〔一句话概括镜头冲突与情绪〕',
      '【人物与场景】〔主体动作位置、道具与环境光向〕',
      '【氛围与画质】电影级色彩分级，自然体积光，真实材质细节。',
      '【运镜规则】中景起手缓缓推至近景，轴线稳定不跳切。',
      '【分镜时间轴】0–5s 建立空间；5–10s 核心动作；10–15s 情绪收束。',
    ].join('\n'),
    nodes: [
      {
        id: 'tpl_sg_text',
        label: '五段式提示词草稿',
        mediaType: 'text',
        mode: 'source',
        position: { x: 80, y: 120 },
        prompt:
          '【核心主题】\n【人物与场景】\n【氛围与画质】电影级色彩分级\n【运镜规则】轴线稳定平滑推镜\n【分镜时间轴】0–5s / 5–10s / 10–15s',
      },
      {
        id: 'tpl_sg_img',
        label: '电影主体参考图',
        mediaType: 'image',
        mode: 'source',
        position: { x: 80, y: 340 },
      },
      {
        id: 'tpl_sg_video',
        label: '电影感视频节点',
        mediaType: 'video',
        mode: 'generate',
        videoMode: 'omni_reference',
        position: { x: 450, y: 220 },
        parameters: { duration: 15, aspectRatio: '16:9' },
        prompt: '依据上游五段式结构与主体参考图生成连贯电影感镜头。',
      },
    ],
    edges: [
      {
        id: 'e_sg_text_vid',
        sourceNodeId: 'tpl_sg_text',
        sourceHandle: 'output:text',
        targetNodeId: 'tpl_sg_video',
        targetHandle: 'input:prompt',
        order: 0,
      },
      {
        id: 'e_sg_img_vid',
        sourceNodeId: 'tpl_sg_img',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_sg_video',
        targetHandle: 'input:referenceImage',
        order: 1,
      },
    ],
  },
  {
    id: 'gh-zerolu-action-blocking',
    slug: '/film-action-choreo',
    title: '高燃影视打斗调度',
    description: '借鉴 awesome-seedance 动作调度范式，拆解起手、交锋、反击与落位，避免画面混乱。',
    usageGuide: '输入双人或多人交锋动作，创建画布后分别上传角色 A/B 参考图即可确认运行。',
    inputPlaceholder: '描述双方出招与环境反馈，例如：长巷中闪身格挡反击，溅起地面积水…',
    skillDirective:
      '影视动作打斗调度：{{input}}。\n保持空间方向清晰、动作受力逻辑真实：0–4s 低机位全景对峙蓄势；4–10s 横向跟拍清晰交锋与衣物摆动，接触瞬间力量感突出；10–15s 借势后撤落地稳住重心。',
    kind: 'video',
    category: '影视镜头',
    sourceLabel: 'ZeroLu/awesome-seedance',
    sourceRepoUrl: 'https://github.com/ZeroLu/awesome-seedance',
    license: 'MIT',
    coverGradient: ['#8a3f3a', '#351b1e'],
    tags: ['动作调度', '节奏卡点', 'MIT 开源'],
    models: ['Seedance 2.5', 'Wan 3'],
    referenceSlots: ['〔角色 A〕参考图（image）', '〔角色 B〕参考图（image）'],
    promptPattern:
      '00:00–00:04 秒（全景 + 侧面低机位 + 横向跟拍）双方对峙蓄势，脚步扬起微尘。\n00:04–00:10 秒（中景 + 跟随 + 急推）出招交锋，衣袂物理摆动清晰，接触瞬间短暂减速强调力量感。\n00:10–00:15 秒（近景 + 俯拍 + 稳定）借势后撤落地稳住重心。',
    nodes: [
      {
        id: 'tpl_act_a',
        label: '角色 A 参考图',
        mediaType: 'image',
        mode: 'source',
        position: { x: 80, y: 120 },
      },
      {
        id: 'tpl_act_b',
        label: '角色 B 参考图',
        mediaType: 'image',
        mode: 'source',
        position: { x: 80, y: 340 },
      },
      {
        id: 'tpl_act_video',
        label: '动作打斗镜头',
        mediaType: 'video',
        mode: 'generate',
        videoMode: 'omni_reference',
        position: { x: 460, y: 220 },
        parameters: { duration: 15, aspectRatio: '16:9' },
        prompt:
          '低机位横向跟拍双人动作交锋，动作清晰、空间方向连贯、落地缓冲自然，伴随衣风与碰撞音效。',
      },
    ],
    edges: [
      {
        id: 'e_act_a_vid',
        sourceNodeId: 'tpl_act_a',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_act_video',
        targetHandle: 'input:referenceImage',
        order: 0,
      },
      {
        id: 'e_act_b_vid',
        sourceNodeId: 'tpl_act_b',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_act_video',
        targetHandle: 'input:referenceImage',
        order: 1,
      },
    ],
  },
  {
    id: 'gh-nanobanana-cinema-still',
    slug: '/cinema-still-prompt',
    title: '电影级剧照光影出图',
    description:
      '借鉴 awesome-nanobanana-pro 高质感视觉构图，用前景/主体/光线/色调四层快速出剧照。',
    usageGuide: '直接输入画面主题并选择图片模型，即可在首页一键生成电影级质感剧照。',
    inputPlaceholder: '输入你想拍的电影感画面，例如：黄昏便利店门前，女孩手捧热饮望向雨幕…',
    skillDirective:
      '电影级剧照摄影，{{input}}。前中远景层次分明，主次构图克制高级，自然侧逆光与空气透视塑造立体感，冷暖色温平衡，细腻胶片颗粒与真实材质纹理，纯净无文字无水印。',
    kind: 'image',
    category: '影视镜头',
    sourceLabel: 'ZeroLu/awesome-nanobanana-pro',
    sourceRepoUrl: 'https://github.com/ZeroLu/awesome-nanobanana-pro',
    license: 'MIT',
    coverGradient: ['#3a6159', '#192a2a'],
    tags: ['电影剧照', '光影氛围', 'MIT 开源'],
    models: ['Nano Banana Pro', 'GPT-Image-1'],
    referenceSlots: ['无必填参考图，可直接修改描述出图'],
    promptPattern:
      '电影级剧照构图：清晰的前中远景层次、自然侧逆光与冷暖色温对比、细腻空气颗粒与真实材质纹理，横屏电影画幅，无字幕无水印。',
    nodes: [
      {
        id: 'tpl_nb_still',
        label: '电影感剧照',
        mediaType: 'image',
        mode: 'generate',
        position: { x: 260, y: 200 },
        parameters: { aspectRatio: '16:9' },
        prompt:
          '电影感剧照构图：层次清晰的前中远景、自然侧逆光、真实空气颗粒与柔和冷暖色调，16:9，无文字水印。',
      },
    ],
    edges: [],
  },
  {
    id: 'lovetv-mj-cinema-single',
    slug: '/mj-cinema-single',
    title: 'MJ 电影级单图提示词',
    description:
      '专为 Midjourney 单图直出优化，将简短想法扩展为电影光影、镜头构图与真实材质细节提示词。',
    usageGuide:
      '选好 Midjourney 或其他图片模型后，输入一句话画面想法即可在首页直接出图，支持附带风格或角色参考图。',
    inputPlaceholder: '输入一句话画面想法，例如：雨夜霓虹街角打伞回眸的少女，电影宽银幕光影…',
    skillDirective:
      'Midjourney 电影级单图摄影与视觉表达：{{input}}。强化主体视觉焦点与前中远景纵深层次，电影级冷暖侧逆光与细腻空气体积感，真实胶片颗粒与精致材质肌理，构图高级克制，纯净画面无文字无水印。',
    promptSkillId: 'image-quality',
    kind: 'image',
    category: '影视镜头',
    sourceLabel: 'LoveTV 官方',
    license: '内置规范',
    coverGradient: ['#48587a', '#1b2030'],
    tags: ['Midjourney', '单图直出', '电影光影'],
    models: ['Midjourney V8', 'Midjourney V7'],
    referenceSlots: ['无必填参考图，可上传风格或主体参考图'],
    promptPattern:
      'Midjourney 电影级单图构图：主体醒目、前中远景层次清晰、冷暖侧逆光与细腻胶片材质肌理，纯净画面无文字无水印。',
    nodes: [
      {
        id: 'tpl_mj_single',
        label: 'MJ 单图直出',
        mediaType: 'image',
        mode: 'generate',
        position: { x: 260, y: 200 },
        parameters: { aspectRatio: '16:9' },
        prompt:
          'Midjourney 电影级单图摄影构图，清晰的主体视觉焦点、电影级冷暖侧逆光与细腻胶片材质，16:9，无文字水印。',
      },
    ],
    edges: [],
  },
  {
    id: 'lovetv-mj-flagship-donghua',
    slug: '/mj-flagship-donghua',
    title: '旗舰版 MJ 提示词（国漫白玉 CG）',
    description:
      'V7.3 官方合规 3D 国漫唯美 CG 旗舰配方：通体德化白玉瓷肌、双脸型/男主底座、高调冷白泛光与单概念 --no，支持先调文本模型改写再出图。',
    usageGuide:
      '选中 Midjourney 模型并输入关键词（如：校园男子）后，点击「优化提示词」由文本模型按 V7.3 规则改写为对应性别的完整英文提示词，确认后再生成。',
    inputPlaceholder:
      '输入角色、性别与穿搭（如：校园男子 / 黑茶色长发少女，奶白露肩毛衣），再点「优化提示词」…',
    skillDirective:
      'Stylized 3D Chinese anime game CG illustration, donghua character art, {{input}}, translucent snow-white Dehua porcelain and white-jade skin, bright high-key dreamy white glow, soft pearlescent bloom, dreamy pastel mist bokeh --no photorealistic, cosplay, pores, freckles, moles, tan, bronze, caucasian, pixar, doll',
    promptSkillId: 'midjourney-flagship-prompt',
    kind: 'image',
    category: '动漫二次元',
    sourceLabel: 'LoveTV 旗舰',
    license: '内置规范',
    coverGradient: ['#5c4d7d', '#1c182a'],
    tags: ['Midjourney', '旗舰版', '3D国漫白玉'],
    models: ['Midjourney V8', 'Midjourney V7'],
    referenceSlots: ['无必填参考图，可附角色/氛围参考图'],
    promptPattern:
      'Stylized 3D Chinese anime game CG illustration, donghua art, three-quarter portrait of a sweet youthful Chinese heroine, serene gaze. Soft rounded oval East Asian face, short midface, full cheeks, rounded chin, petite nose, clear dark-tea brown eyes, coral petal lips. Translucent snow-white Dehua porcelain and white-jade skin, uniformly ultra-fair across face, neck, shoulders, hands, and legs, faint peach-blossom blush. Sleek silky long dark-tea brown hair, wispy bangs, pearl choker. Fine plush cream-lilac off-shoulder angora sweater, clasped hands, layered lilac-white chiffon mini skirt, knit socks. Bright high-key white glow, blurred lilac-white foreground sparkle haze, milky-white mist bokeh --no photorealistic, cosplay, pores, freckles, moles, tan, bronze, caucasian, pixar, doll',
    nodes: [
      {
        id: 'tpl_mj_flagship_donghua',
        label: '旗舰版 MJ 国漫白玉 CG',
        mediaType: 'image',
        mode: 'generate',
        position: { x: 260, y: 200 },
        parameters: {
          aspectRatio: '3:4',
          midjourney: { stylize: 550, weird: 0, chaos: 10 },
        },
        prompt:
          'Stylized 3D Chinese anime game CG illustration, donghua art, three-quarter portrait of a sweet youthful Chinese heroine, serene gaze. Soft rounded oval East Asian face, short midface, full cheeks, rounded chin, petite nose, clear dark-tea brown eyes, coral petal lips. Translucent snow-white Dehua porcelain and white-jade skin, uniformly ultra-fair across face, neck, shoulders, hands, and legs, faint peach-blossom blush. Bright high-key white glow, milky-white mist bokeh --no photorealistic, cosplay, pores, freckles, moles, tan, bronze, caucasian, pixar, doll',
      },
    ],
    edges: [],
  },

  // ---------- 视觉资产（3 个 image） ----------
  {
    id: 'lovetv-character-turnaround',
    slug: '/character-three-view',
    title: '角色纯白底三视图与换装',
    description: '16:9 纯白底左中右协调取景（胸像 / 肩线正面穿着 / 完整背面），同源派生换装变体。',
    usageGuide:
      '输入角色外观与服装设定（可附风格锚点参考图），在首页直接出三视图或克隆完整换装链画布。',
    inputPlaceholder: '描述角色外观与服饰，例如：黑发清冷剑客，月白暗纹交领长袍，束发玉簪…',
    skillDirective:
      '16:9 纯白背景（#FFFFFF）三块独立协调取景的人物参考页，角色设定：{{input}}。左栏为唯一正面平视居中头顶至胸口肖像（头顶留白），中栏为沿衣料肩线水平裁切的正面穿着栏（肩线上方纯白留白与右栏头部等高，无头颈发丝），右栏为带完整头部的正后方全身。正背同身高同尺度同站姿，肩线、腰线与足底逐条水平对齐，双手自然下垂不持物，浅色衣物保留清晰细轮廓线，无分隔线、无外框、无标签文字。',
    promptSkillId: 'character-views',
    kind: 'image',
    category: '视觉资产',
    sourceLabel: 'LoveTV 官方',
    license: '内置规范',
    coverSrc: '/demo/vista-moon.webp',
    coverGradient: ['#4f6d92', '#26364e'],
    tags: ['纯白底三栏', '风格锚点', '同源换装'],
    models: ['Nano Banana Pro', 'GPT-Image-1'],
    referenceSlots: ['〔女主锚点〕已确认固定风格图（image，可选）'],
    promptPattern:
      '16:9 纯白背景（#FFFFFF）三块独立协调取景：左为正面平视头顶至胸口肖像（头顶留白），中为沿肩线水平裁切的正面穿着栏（无头颈发丝），右为带完整头部的正后方全身。正背同身高同站姿，肩线/腰线/足底水平对齐，双手自然下垂无标签无分隔线。',
    nodes: [
      {
        id: 'tpl_style_anchor',
        label: '风格锚点图',
        mediaType: 'image',
        mode: 'source',
        position: { x: 80, y: 200 },
      },
      {
        id: 'tpl_turnaround',
        label: '〔角色名〕三视图页',
        mediaType: 'image',
        mode: 'generate',
        position: { x: 420, y: 200 },
        parameters: { aspectRatio: '16:9' },
        prompt:
          '16:9 纯白背景（#FFFFFF）三栏人物参考页：左正面平视胸像，中肩线裁切正面穿着（无头颈），右完整正后方全身，正背同尺度对齐，无文字无边框。',
      },
      {
        id: 'tpl_outfit_variant',
        label: '换装变体',
        mediaType: 'image',
        mode: 'generate',
        position: { x: 760, y: 200 },
        parameters: { aspectRatio: '16:9' },
        prompt: '保持原定妆面部结构、发丝与比例不变，仅替换为〔新服装设定〕，沿用纯白底三栏布局。',
      },
    ],
    edges: [
      {
        id: 'e_anchor_turn',
        sourceNodeId: 'tpl_style_anchor',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_turnaround',
        targetHandle: 'input:referenceImage',
        order: 0,
      },
      {
        id: 'e_turn_variant',
        sourceNodeId: 'tpl_turnaround',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_outfit_variant',
        targetHandle: 'input:referenceImage',
        order: 0,
      },
    ],
  },
  {
    id: 'lovetv-empty-scene-master',
    slug: '/scene-single-plate',
    title: '平视单视角无人物空场',
    description: '先直出建筑几何合理的 16:9 纯净空场母版，再由母版派生同场景反打独立视角。',
    usageGuide:
      '输入空间结构、门窗朝向与光影时段，可直接生成单视角空场图，或克隆画布派生反打机位。',
    inputPlaceholder: '描述室内外空间与光向，例如：现代极简客厅，左侧落地窗午后暖阳，浅灰布艺沙发…',
    skillDirective:
      '16:9 平视单视角纯净无人物空场图：{{input}}。严格保证门、窗、台阶、栏杆与家具建筑几何透视合理无粘连伪影，明确空间相对步距与统一自然光向，画面中无任何人物、无拼图分割线、无水印与无关文字。',
    promptSkillId: 'scene',
    kind: 'image',
    category: '视觉资产',
    sourceLabel: 'LoveTV 官方',
    license: '内置规范',
    coverSrc: '/demo/field-study-poster.jpg',
    coverGradient: ['#2d5f50', '#18332c'],
    tags: ['无人物空场', '几何一致', '反打派生'],
    models: ['Nano Banana Pro', 'GPT-Image-1'],
    referenceSlots: ['〔空间描述〕文本节点已预置，可直接修改'],
    promptPattern:
      '16:9 平视单视角纯净无人物空场图，明确门、窗、过道与主家具的相对位置及真实步距，建筑透视自然无拼图分割线，无水印无字幕。',
    nodes: [
      {
        id: 'tpl_scene_desc',
        label: '场景空间描述',
        mediaType: 'text',
        mode: 'source',
        position: { x: 80, y: 200 },
        prompt: '16:9 平视单视角无人物空场图：〔场景名〕，明确门窗位置、家具尺度、材质与自然光向。',
      },
      {
        id: 'tpl_master_view',
        label: '主视角空场母版',
        mediaType: 'image',
        mode: 'generate',
        position: { x: 410, y: 200 },
        parameters: { aspectRatio: '16:9' },
        prompt: '按上游空间描述生成 16:9 平视单视角无人物空场图，几何合理，无文字无拼图分割线。',
      },
      {
        id: 'tpl_reverse_view',
        label: '同场景反打视角',
        mediaType: 'image',
        mode: 'generate',
        position: { x: 750, y: 200 },
        parameters: { aspectRatio: '16:9' },
        prompt:
          '保持主视角空场母版的装修材质、色彩与光向完全一致，生成 180° 反打方向的独立平视空场图。',
      },
    ],
    edges: [
      {
        id: 'e_desc_master',
        sourceNodeId: 'tpl_scene_desc',
        sourceHandle: 'output:text',
        targetNodeId: 'tpl_master_view',
        targetHandle: 'input:prompt',
        order: 0,
      },
      {
        id: 'e_master_rev',
        sourceNodeId: 'tpl_master_view',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_reverse_view',
        targetHandle: 'input:referenceImage',
        order: 0,
      },
    ],
  },
  {
    id: 'gh-zenstory-character-sheet',
    slug: '/script-cast-sheets',
    title: '剧本拆解角色定妆卡',
    description:
      '借鉴 drama-skills 资产流程，先由文本节点提炼人物视觉特征，再连接生图节点出定妆图。',
    usageGuide: '输入剧本角色简介或造型关键词，在首页可直接出定妆单图，也可一键建文本+生图双节点。',
    inputPlaceholder: '粘贴角色简介，例如：女医生，齐肩低马尾，金丝眼镜，白大褂内搭深蓝针织衫…',
    skillDirective:
      '角色视觉定妆参考图：{{input}}。纯白干净背景，正面平视半身至全身居中构图，清晰突出面部骨相特征、发型层次、主色系服装材质与随身辨识物件，自然柔和棚拍光影，无标签无文字无水印。',
    kind: 'image',
    category: '视觉资产',
    sourceLabel: 'zenstory-ai/drama-skills',
    sourceRepoUrl: 'https://github.com/zenstory-ai/drama-skills',
    license: 'MIT',
    coverGradient: ['#6e5c42', '#2f281f'],
    tags: ['剧本提炼', '角色档案', 'MIT 开源'],
    models: ['Nano Banana Pro', 'GPT-Image-1'],
    referenceSlots: ['在左侧文本节点粘贴剧本片段即可'],
    promptPattern:
      '角色视觉定妆图：清晰呈现脸型骨相、发式、瞳色、主色系服装与随身物件；纯白背景、平视居中、自然棚拍光线、无文字无水印。',
    nodes: [
      {
        id: 'tpl_cs_text',
        label: '角色视觉设定卡',
        mediaType: 'text',
        mode: 'source',
        position: { x: 80, y: 200 },
        prompt:
          '【角色名】〔角色名〕\n【核心辨识特征】脸型、发型、主色服装与配饰\n【构图要求】纯白底、平视、无文字水印。',
      },
      {
        id: 'tpl_cs_img',
        label: '角色定妆生成图',
        mediaType: 'image',
        mode: 'generate',
        position: { x: 430, y: 200 },
        parameters: { aspectRatio: '16:9' },
        prompt: '根据上游角色设定卡生成高清定妆参考图，人物比例自然，背景干净。',
      },
    ],
    edges: [
      {
        id: 'e_cs_text_img',
        sourceNodeId: 'tpl_cs_text',
        sourceHandle: 'output:text',
        targetNodeId: 'tpl_cs_img',
        targetHandle: 'input:prompt',
        order: 0,
      },
    ],
  },

  // ---------- 品牌电商（2 个 video + 1 个 image） ----------
  {
    id: 'gh-ecommerce-product-ad',
    slug: '/product-ad-studio',
    title: '电商白底产品光影成片',
    description: '一张产品图同时派生场景海报与 15 秒微距光影宣传视频，兼顾主图与短视频投放。',
    usageGuide:
      '输入产品卖点与目标氛围，创建画布后接入白底产品主图，可同时产出海报与 15s 广告视频。',
    inputPlaceholder: '输入产品卖点与场景调性，例如：磨砂玻璃精华瓶，清透晨露石材台面…',
    skillDirective:
      '商业产品广告：{{input}}。严格保持产品包装外观、瓶身标识与真实比例完全一致；海报构图高端克制，视频以缓慢环绕与微距光影流动呈现材质光泽与细节质感。',
    kind: 'video',
    category: '品牌电商',
    sourceLabel: 'ZeroLu/awesome-nanobanana-pro',
    sourceRepoUrl: 'https://github.com/ZeroLu/awesome-nanobanana-pro',
    license: 'MIT',
    coverGradient: ['#7d6240', '#2e241b'],
    tags: ['电商广告', '海报+视频', 'MIT 开源'],
    models: ['Nano Banana Pro', 'Seedance 2.5'],
    referenceSlots: ['〔产品白底主图〕（image）'],
    promptPattern:
      '保持产品包装外观、字样与比例完全一致；海报节点营造自然棚拍布景与高光轮廓，视频节点以缓慢环绕与微距光影流动展示质感。',
    nodes: [
      {
        id: 'tpl_ad_product',
        label: '产品白底主图',
        mediaType: 'image',
        mode: 'source',
        position: { x: 80, y: 220 },
      },
      {
        id: 'tpl_ad_poster',
        label: '商业场景海报',
        mediaType: 'image',
        mode: 'generate',
        position: { x: 430, y: 110 },
        parameters: { aspectRatio: '3:4' },
        prompt: '保持产品包装与标识准确不变，置入极简高端石材与柔和自然光影台面，商业摄影质感。',
      },
      {
        id: 'tpl_ad_video',
        label: '15s 产品广告视频',
        mediaType: 'video',
        mode: 'generate',
        videoMode: 'omni_reference',
        position: { x: 430, y: 330 },
        parameters: { duration: 15, aspectRatio: '9:16' },
        prompt: '产品居中稳定，镜头缓慢环绕微距推进，柔和光斑掠过材质边缘，干净高级商业广告节奏。',
      },
    ],
    edges: [
      {
        id: 'e_ad_poster',
        sourceNodeId: 'tpl_ad_product',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_ad_poster',
        targetHandle: 'input:referenceImage',
        order: 0,
      },
      {
        id: 'e_ad_video',
        sourceNodeId: 'tpl_ad_product',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_ad_video',
        targetHandle: 'input:referenceImage',
        order: 0,
      },
    ],
  },
  {
    id: 'lovetv-product-360-turntable',
    slug: '/product-360-spin',
    title: '产品 360° 环拍微距展',
    description: '围绕单张商品主图生成匀速平滑 360° 环绕旋转与材质高光微距展示视频。',
    usageGuide: '输入商品材质与背景基调，创建画布后放入清晰商品图，适合数码、香氛与首饰展示。',
    inputPlaceholder: '描述商品材质与棚拍光效，例如：钛金属降噪耳机，暗调磨砂展台轮廓逆光…',
    skillDirective:
      '商业产品 360° 环拍展示，15 秒连续运镜：{{input}}。商品居中稳定不畸变，匀速平滑环绕一周并结合柔和棚拍轮廓光扫过边缘材质，无杂乱背景与跳切。',
    kind: 'video',
    category: '品牌电商',
    sourceLabel: 'LoveTV 官方',
    license: '内置规范',
    coverGradient: ['#5c4c38', '#221c18'],
    tags: ['360° 环拍', '微距高光', '商品展示'],
    models: ['Seedance 2.5', 'Wan 3'],
    referenceSlots: ['〔商品主图〕（image）'],
    promptPattern: [
      '00:00–00:05 秒（中景 + 平视 + 匀速环绕）商品居中立于极简展台，灯光勾勒立体轮廓。',
      '00:05–00:11 秒（特写 + 侧向微距 + 慢速扫过）高光沿着材质纹理滑行，突出工艺细节。',
      '00:11–00:15 秒（中景 + 正面 + 缓慢回拉）平稳收束于品牌经典正面视角。',
    ].join('\n'),
    nodes: [
      {
        id: 'tpl_360_src',
        label: '商品主图',
        mediaType: 'image',
        mode: 'source',
        position: { x: 80, y: 200 },
      },
      {
        id: 'tpl_360_vid',
        label: '15s 360° 环拍视频',
        mediaType: 'video',
        mode: 'generate',
        videoMode: 'omni_reference',
        position: { x: 440, y: 200 },
        parameters: { duration: 15, aspectRatio: '1:1' },
        prompt:
          '商品严格保持原结构与纹理不变，置于极简棚拍展台，镜头匀速平滑 360° 环绕，轮廓光自然扫过表面。',
      },
    ],
    edges: [
      {
        id: 'e_360_src_vid',
        sourceNodeId: 'tpl_360_src',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_360_vid',
        targetHandle: 'input:referenceImage',
        order: 0,
      },
    ],
  },
  {
    id: 'lovetv-brand-kv-poster',
    slug: '/brand-kv-visual',
    title: '品牌 KV 电商主图海报',
    description: '高质感棚拍布景与版式留白构图，支持上传商品图直接生图或一键建立电商海报画布。',
    usageGuide: '可直接在首页上传商品参考图并输入布景氛围出图，也可克隆画布批量调整不同比例海报。',
    inputPlaceholder:
      '描述品牌 KV 氛围与留白，例如：原木桌面手工咖啡礼盒，顶部留出标题空间，柔和晨光…',
    skillDirective:
      '高端商业品牌 KV 主图摄影：{{input}}。严格保留参考商品的外观比例与核心辨识特征，搭建克制精致的道具材质与自然柔光布景，视觉重心清晰，画面预留干净负空间方便后期排版，真实阴影接触自然，无乱码文字与水印。',
    kind: 'image',
    category: '品牌电商',
    sourceLabel: 'LoveTV 官方',
    license: '内置规范',
    coverGradient: ['#6e503d', '#241b17'],
    tags: ['品牌 KV', '留白构图', '商业静物'],
    models: ['Nano Banana Pro', 'GPT-Image-1'],
    referenceSlots: ['〔商品原图〕（image，可选）'],
    promptPattern:
      '高端商业品牌 KV 静物摄影，精致自然的道具与材质台面，柔和侧光与真实接地阴影，顶部或侧边保留干净留白区方便排版，无水印无杂乱文字。',
    nodes: [
      {
        id: 'tpl_kv_src',
        label: '商品原图',
        mediaType: 'image',
        mode: 'source',
        position: { x: 80, y: 200 },
      },
      {
        id: 'tpl_kv_img',
        label: '商业 KV 主图海报',
        mediaType: 'image',
        mode: 'generate',
        position: { x: 440, y: 200 },
        parameters: { aspectRatio: '3:4' },
        prompt:
          '保持商品外观与包装比例准确不变，置入高端极简商业布景，柔和自然光影与干净排版留白区。',
      },
    ],
    edges: [
      {
        id: 'e_kv_src_img',
        sourceNodeId: 'tpl_kv_src',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_kv_img',
        targetHandle: 'input:referenceImage',
        order: 0,
      },
    ],
  },

  // ---------- 动漫二次元（2 个 video + 1 个 image） ----------
  {
    id: 'lovetv-riman-2d-pv',
    slug: '/anime-cel-24fps',
    title: '日漫 2D 赛璐璐 PV 动画',
    description: '预设极细彩色二次元线稿、二分赛璐璐平涂与 24fps 番剧节拍，纯正手绘番剧质感。',
    usageGuide: '输入 PV 关键镜头动作，创建画布后连入 2D 角色人设图与背景美术稿即可确认生成。',
    inputPlaceholder: '描述番剧 PV 动作，例如：樱花坡道上少女回眸微笑，长发与裙摆随风扬起…',
    skillDirective:
      '纯正现代日本高预算 TV 番剧 2D 赛璐璐手绘动画，24fps 番剧节拍，极细干净二次元彩色线稿，清透锐利二分赛璐璐平涂与硬边阴影，分层渐变通透动漫瞳孔，细腻番剧空气透视光影：{{input}}。',
    kind: 'video',
    category: '动漫二次元',
    sourceLabel: 'LoveTV 官方',
    license: '内置规范',
    coverSrc: '/demo/vista-aurora.webp',
    coverGradient: ['#4f4a8b', '#1b2646'],
    tags: ['2D 赛璐璐', '24fps 番剧', '彩色线稿'],
    models: ['Seedance 2.5', 'Wan 3'],
    referenceSlots: ['〔2D 角色人设图〕（image）', '〔2D 背景美术稿〕（image）'],
    promptPattern:
      '纯正现代日本高预算 TV 番剧 2D 赛璐璐手绘动画，24fps 番剧节拍，极细干净二次元彩色线稿，清透锐利二分赛璐璐平涂与硬边阴影，分层渐变通透动漫瞳孔，细腻空气透视光影，16:9。',
    nodes: [
      {
        id: 'tpl_2d_char',
        label: '2D 角色人设图',
        mediaType: 'image',
        mode: 'source',
        position: { x: 80, y: 120 },
      },
      {
        id: 'tpl_2d_bg',
        label: '2D 背景美术稿',
        mediaType: 'image',
        mode: 'source',
        position: { x: 80, y: 340 },
      },
      {
        id: 'tpl_2d_pv',
        label: '24fps 番剧 PV 视频',
        mediaType: 'video',
        mode: 'generate',
        videoMode: 'omni_reference',
        position: { x: 450, y: 220 },
        parameters: { duration: 15, aspectRatio: '16:9' },
        prompt:
          '现代日本高预算 TV 番剧 2D 赛璐璐手绘动画，24fps，极细彩色线稿与硬边二分阴影。角色在背景前转身抬眸，发丝随风轻扬。',
      },
    ],
    edges: [
      {
        id: 'e_2d_char_pv',
        sourceNodeId: 'tpl_2d_char',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_2d_pv',
        targetHandle: 'input:referenceImage',
        order: 0,
      },
      {
        id: 'e_2d_bg_pv',
        sourceNodeId: 'tpl_2d_bg',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_2d_pv',
        targetHandle: 'input:referenceImage',
        order: 1,
      },
    ],
  },
  {
    id: 'lovetv-guofeng-ink-anime',
    slug: '/ink-wash-animation',
    title: '新中式工笔重彩动画',
    description: '结合传统矿物质重彩设色、铁线描勾勒与水墨留白晕染，打造东方审美动画短片。',
    usageGuide: '输入意境与动作节奏，克隆画布后上传国风美术设定图即可生成 15s 重彩动画镜头。',
    inputPlaceholder: '描述国风意境动作，例如：丹鹤掠过青绿山水云间，水墨浪花轻溅收束…',
    skillDirective:
      '新中式工笔重彩手绘动画，15 秒：{{input}}。融合矿物青绿与朱砂设色、挺拔均匀的东方线描勾勒、宣纸肌理与水墨留白过渡，镜头运镜舒缓优雅，韵律如传统国画长卷缓缓展开。',
    kind: 'video',
    category: '动漫二次元',
    sourceLabel: 'LoveTV 官方',
    license: '内置规范',
    coverGradient: ['#3a6e6b', '#1e2c33'],
    tags: ['工笔重彩', '青绿山水', '东方动画'],
    models: ['Seedance 2.5', 'Wan 3'],
    referenceSlots: ['〔国风美术设定图〕（image）'],
    promptPattern:
      '新中式工笔重彩手绘动画：青绿矿物设色与宣纸肌理，铁线描轮廓细腻清晰，前景云气如墨晕自然流动，镜头横移缓推展现东方长卷意境。',
    nodes: [
      {
        id: 'tpl_ink_src',
        label: '国风美术设定图',
        mediaType: 'image',
        mode: 'source',
        position: { x: 80, y: 200 },
      },
      {
        id: 'tpl_ink_vid',
        label: '15s 工笔重彩动画',
        mediaType: 'video',
        mode: 'generate',
        videoMode: 'omni_reference',
        position: { x: 440, y: 200 },
        parameters: { duration: 15, aspectRatio: '16:9' },
        prompt: '新中式工笔重彩手绘动画，青绿矿物设色与宣纸纹理，云雾随墨晕舒展，运镜如画卷缓移。',
      },
    ],
    edges: [
      {
        id: 'e_ink_src_vid',
        sourceNodeId: 'tpl_ink_src',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_ink_vid',
        targetHandle: 'input:referenceImage',
        order: 0,
      },
    ],
  },
  {
    id: 'lovetv-anime-key-visual',
    slug: '/anime-key-visual',
    title: '二次元番剧主视觉海报',
    description: '高预算番剧级 2D 赛璐璐主视觉构图，支持首页直接出图打造角色宣传图与封面。',
    usageGuide: '输入角色特点与戏剧光影氛围，选择图片模型后即可直接生成高清 2D 番剧主视觉。',
    inputPlaceholder: '描述角色与光影张力，例如：银发少女立于黄昏屋顶，风起裙摆与飘散书页…',
    skillDirective:
      '高预算日本 TV 番剧 2D 赛璐璐手绘主视觉海报：{{input}}。极细干净二次元彩色线稿，通透分层渐变动漫瞳孔，清透锐利二分赛璐璐光影与硬边明暗块面，大动态透视与飘逸发丝衣褶，细腻番剧背景空气透视与色彩氛围，纯净无文字无水印。',
    kind: 'image',
    category: '动漫二次元',
    sourceLabel: 'LoveTV 官方',
    license: '内置规范',
    coverGradient: ['#5f4c94', '#1d1c3d'],
    tags: ['番剧 KV', '2D 赛璐璐', '彩色线稿'],
    models: ['Nano Banana Pro', 'GPT-Image-1'],
    referenceSlots: ['无必填参考图，可附角色草图增强一致性'],
    promptPattern:
      '高预算日本 TV 番剧 2D 赛璐璐手绘主视觉：极细彩色线稿、清透二分硬边阴影、分层渐变瞳孔与戏剧化斜向天光，人物居中偏黄金分割，无文字无水印。',
    nodes: [
      {
        id: 'tpl_akv_img',
        label: '番剧主视觉海报',
        mediaType: 'image',
        mode: 'generate',
        position: { x: 260, y: 200 },
        parameters: { aspectRatio: '3:4' },
        prompt:
          '高预算日本 TV 番剧 2D 赛璐璐手绘主视觉，极细彩色线稿与硬边二分光影，通透瞳孔与空气透视背景，无文字水印。',
      },
    ],
    edges: [],
  },

  // ---------- 自媒体爆款（2 个 image + 1 个 video） ----------
  {
    id: 'lovetv-viral-cover-maker',
    slug: '/viral-cover-design',
    title: '爆款短视频吸睛封面',
    description: '高点击视觉焦点与干净标题安全区构图，适配首页直出 B 站、小红书与短视频封面。',
    usageGuide: '选择画面比例（如 3:4 或 16:9），输入主题核心冲突即可直接生成高辨识度封面底图。',
    inputPlaceholder:
      '描述封面主体与情绪反差，例如：桌面整洁效率工具对比，温暖聚光灯焦点，上方留白…',
    skillDirective:
      '爆款自媒体吸睛封面视觉底图：{{input}}。主体极其醒目清晰，强化明暗色彩对比与视觉焦点引导，背景适度简洁不杂乱，画面上方或一侧预留干净标题安全留白区，整体质感通透有吸引力，不生成乱码文字与水印。',
    kind: 'image',
    category: '自媒体爆款',
    sourceLabel: 'LoveTV 官方',
    license: '内置规范',
    coverGradient: ['#8c4f3d', '#2c1c21'],
    tags: ['封面底图', '强焦点', '留白排版'],
    models: ['Nano Banana Pro', 'GPT-Image-1'],
    referenceSlots: ['无必填参考图，可上传主体素材强化还原'],
    promptPattern:
      '高点击自媒体封面底图：主体居中或黄金分割锐利清晰，明暗与冷暖高对比引导视线，预留整洁标题安全区，画面纯净无乱码文字与水印。',
    nodes: [
      {
        id: 'tpl_vc_img',
        label: '爆款封面底图',
        mediaType: 'image',
        mode: 'generate',
        position: { x: 260, y: 200 },
        parameters: { aspectRatio: '3:4' },
        prompt:
          '高辨识度自媒体封面底图，强视觉焦点与高对比色彩，预留整洁标题留白区，无文字无水印。',
      },
    ],
    edges: [],
  },
  {
    id: 'lovetv-portrait-editorial',
    slug: '/studio-portrait-photo',
    title: '电影感写实人像摄影',
    description: '聚焦自然肌肤纹理、真实眼神光与细腻侧逆光影，适合博主写真、故事封面与形象照。',
    usageGuide: '输入人物神态、服装与光线环境，直接出图或上传参考图保持身份特征。',
    inputPlaceholder: '描述人像与拍摄氛围，例如：午后窗边咖啡馆，年轻设计师回眸浅笑，柔和自然侧光…',
    skillDirective:
      '电影感写实人像摄影：{{input}}。自然真实的皮肤肌理与眼神高光，服饰布料细节细腻，柔和窗光或侧逆光勾勒发丝轮廓，色彩克制温润，构图自然松弛，纯净无文字无水印。',
    kind: 'image',
    category: '自媒体爆款',
    sourceLabel: 'LoveTV 官方',
    license: '内置规范',
    coverGradient: ['#6e595e', '#271e24'],
    tags: ['写实人像', '自然光影', '质感肌肤'],
    models: ['Nano Banana Pro', 'GPT-Image-1'],
    referenceSlots: ['〔本人/角色参考图〕（image，可选）'],
    promptPattern:
      '电影感写实人像摄影，自然真实肌肤质感与眼神光，柔和侧逆光勾勒发丝边缘，背景简洁有层次，真实自然色彩，无水印无文字。',
    nodes: [
      {
        id: 'tpl_pe_img',
        label: '写实人像摄影',
        mediaType: 'image',
        mode: 'generate',
        position: { x: 260, y: 200 },
        parameters: { aspectRatio: '3:4' },
        prompt:
          '电影感写实人像摄影，自然肌肤肌理与眼神高光，柔和自然侧光，温润胶片色调，无文字水印。',
      },
    ],
    edges: [],
  },
  {
    id: 'lovetv-talking-head-reel',
    slug: '/creator-talking-reel',
    title: '口播知识号镜头编排',
    description: '口播文案脚本 + 主讲人参考图直连 15s 视频节点，预设自然手势与微幅推镜节奏。',
    usageGuide: '输入核心观点台词，创建画布后上传主讲人参考图即可编排竖屏或横屏口播演示视频。',
    inputPlaceholder: '输入 1–2 句开场口播词与手势节奏，例如：其实剪辑快不是手速快，而是分镜清晰…',
    skillDirective:
      '知识口播短视频镜头，15 秒：{{input}}。保持主讲人形象、服装与办公环境一致，神态亲切自信，配合克制自然的手势与眼神交流，镜头轻微平滑推进增强节奏感，人声清晰干净。',
    kind: 'video',
    category: '自媒体爆款',
    sourceLabel: 'LoveTV 官方',
    license: '内置规范',
    coverGradient: ['#3a5e78', '#182633'],
    tags: ['口播导演', '自然手势', '观点开场'],
    models: ['Seedance 2.5', 'Wan 3'],
    referenceSlots: ['〔主讲人参考图〕（image）'],
    promptPattern:
      '主讲人正对镜头坐在整洁明亮桌面后，眼神自然亲切，开场 3s 抛出核心观点并配合克制手势，镜头极轻微缓推，收尾微笑停顿，声音清晰自然。',
    nodes: [
      {
        id: 'tpl_th_script',
        label: '口播文案脚本',
        mediaType: 'text',
        mode: 'source',
        position: { x: 80, y: 120 },
        prompt: '开场钩子（0–4s）→ 核心观点（4–12s）→ 轻松收尾（12–15s）。',
      },
      {
        id: 'tpl_th_host',
        label: '主讲人参考图',
        mediaType: 'image',
        mode: 'source',
        position: { x: 80, y: 340 },
      },
      {
        id: 'tpl_th_vid',
        label: '15s 口播成片',
        mediaType: 'video',
        mode: 'generate',
        videoMode: 'omni_reference',
        position: { x: 450, y: 220 },
        parameters: { duration: 15, aspectRatio: '9:16' },
        prompt: '按上游口播文案与主讲人参考图生成自然流畅口播画面，表情真诚、手势克制、轻微缓推。',
      },
    ],
    edges: [
      {
        id: 'e_th_script_vid',
        sourceNodeId: 'tpl_th_script',
        sourceHandle: 'output:text',
        targetNodeId: 'tpl_th_vid',
        targetHandle: 'input:prompt',
        order: 0,
      },
      {
        id: 'e_th_host_vid',
        sourceNodeId: 'tpl_th_host',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_th_vid',
        targetHandle: 'input:referenceImage',
        order: 1,
      },
    ],
  },

  // ---------- 效率工具（2 个 video + 1 个 image） ----------
  {
    id: 'lovetv-video-recreation',
    slug: '/video-shot-recreate',
    title: '参考视频拆解复刻',
    description: '一键创建 LoveTV 原生短视频复刻草稿节点，进入画布上传原片并逐项绑定新角色或商品。',
    usageGuide:
      '点击发送创建含复刻草稿的画布，上传参考原视频后按步骤拆解镜头并替换为你自己的素材。',
    inputPlaceholder: '可备注你要替换的对象，例如：把原片主角换成我的产品或定妆角色…',
    skillDirective:
      '参考视频拆解复刻规划：{{input}}。严格保留原视频运镜节奏、景别切换与剪辑拍点，逐项替换为指定新角色或新商品并保持光影自然融合。',
    kind: 'video',
    category: '效率工具',
    sourceLabel: 'LoveTV 官方',
    license: '内置规范',
    coverGradient: ['#6e4866', '#281d30'],
    tags: ['原片拆解', '角色替换', '商品绑定'],
    models: ['Seedance 2.5', 'Kling'],
    referenceSlots: ['进入画布后选择或上传原参考视频'],
    promptPattern:
      '进入画布选中「短视频复刻」节点 → 上传原参考视频 → 手动点击分析拆解 → 替换为你自己的角色图或商品图 → 确认后生成新视频。',
    nodes: [
      {
        id: 'tpl_recreate_draft',
        label: '短视频复刻',
        mediaType: 'video',
        mode: 'generate',
        videoRecreationDraft: true,
        position: { x: 260, y: 200 },
      },
    ],
    edges: [],
  },
  {
    id: 'lovetv-image-detail-restore',
    slug: '/photo-detail-restore',
    title: '图片画质精修与去瑕疵',
    description: '针对模糊老图、低清截图与轻微噪点进行清晰度修复、去杂物与自然光影还原。',
    usageGuide:
      '在首页点击左上 + 上传待精修原图并简述修复要求，直接出图；也可克隆画布走图生图编辑流。',
    inputPlaceholder: '说明需要修复的细节，例如：提升面部清晰度、去除背景路人与噪点、保留原色彩…',
    skillDirective:
      '高精度图像画质精修与去瑕疵：{{input}}。严格保持原图主体面部结构、姿态、构图与色彩基调不变，自然清除压缩伪影、噪点与杂物，细腻恢复五官、发丝与织物材质清晰度，光影过渡真实不假锐化。',
    kind: 'image',
    category: '效率工具',
    sourceLabel: 'LoveTV 官方',
    license: '内置规范',
    coverGradient: ['#365a6e', '#172630'],
    tags: ['画质修复', '去瑕疵', '图生图编辑'],
    models: ['Nano Banana Pro', 'GPT-Image-1'],
    referenceSlots: ['〔待精修原图〕（image）'],
    promptPattern:
      '严格保持原图主体结构、姿态与色彩基调不变，清除噪点与压缩伪影，自然恢复五官、发丝及材质细节清晰度，不产生过度锐化痕迹。',
    nodes: [
      {
        id: 'tpl_fix_src',
        label: '待精修原图',
        mediaType: 'image',
        mode: 'source',
        position: { x: 80, y: 200 },
      },
      {
        id: 'tpl_fix_edit',
        label: '画质精修结果',
        mediaType: 'image',
        mode: 'generate',
        position: { x: 440, y: 200 },
        parameters: { aspectRatio: '16:9' },
        prompt:
          '保持原图主体结构与色调一致，去除噪点、压缩伪影与杂物，自然提升五官、发丝与材质细节清晰度。',
      },
    ],
    edges: [
      {
        id: 'e_fix_src_edit',
        sourceNodeId: 'tpl_fix_src',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_fix_edit',
        targetHandle: 'input:imageEdit',
        order: 0,
      },
    ],
  },
  {
    id: 'lovetv-en-drama-16x9',
    slug: '/overseas-drama-16x9',
    title: '英文出海短剧 16:9 分镜',
    description: '针对海外横屏短剧快节奏钩子与情绪特写设计，预置英文台词口型与环境声结构。',
    usageGuide: '输入英文对白与戏剧冲突，创建画布后接入主角与空场图即可生成 15s 出海短剧片段。',
    inputPlaceholder: '输入冲突与英文台词，例如："You knew about this all along." 震惊转冷笑…',
    skillDirective:
      '16:9 海外横屏短剧写实影视质感，15 秒快节奏冲突钩子：{{input}}。0–4s 快速建立冲突动作；4–11s 匹配自然英文对白口型与情绪特写递进；11–15s 眼神定格留出悬念。',
    kind: 'video',
    category: '效率工具',
    sourceLabel: 'LoveTV 官方',
    license: '内置规范',
    coverGradient: ['#3a527a', '#1b273d'],
    tags: ['出海短剧', '情绪钩子', '英文台词'],
    models: ['Seedance 2.5', 'Wan 3'],
    referenceSlots: ['〔主角参考图〕（image）', '〔场景空场图〕（image）'],
    promptPattern:
      '16:9 写实影视质感，快节奏开场钩子。00:00–00:04 秒建立冲突动作；00:04–00:11 秒英文自然对白与反应特写；00:11–00:15 秒悬念收束停格眼神。',
    nodes: [
      {
        id: 'tpl_en_char',
        label: '主角参考图',
        mediaType: 'image',
        mode: 'source',
        position: { x: 80, y: 120 },
      },
      {
        id: 'tpl_en_scene',
        label: '场景空场图',
        mediaType: 'image',
        mode: 'source',
        position: { x: 80, y: 340 },
      },
      {
        id: 'tpl_en_video',
        label: '出海短剧 15s 片段',
        mediaType: 'video',
        mode: 'generate',
        videoMode: 'omni_reference',
        position: { x: 450, y: 220 },
        parameters: { duration: 15, aspectRatio: '16:9' },
        prompt: '16:9 写实影视风格，自然英文对白口型与情绪特写递进，保持角色与场景与参考图一致。',
      },
    ],
    edges: [
      {
        id: 'e_en_char_vid',
        sourceNodeId: 'tpl_en_char',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_en_video',
        targetHandle: 'input:referenceImage',
        order: 0,
      },
      {
        id: 'e_en_scene_vid',
        sourceNodeId: 'tpl_en_scene',
        sourceHandle: 'output:image',
        targetNodeId: 'tpl_en_video',
        targetHandle: 'input:referenceImage',
        order: 1,
      },
    ],
  },
];

/**
 * 将用户简短输入与所选 Skill 的适配指令合成为最终发送提示词。
 * styleLabel 由 generateImage 单独处理，避免重复拼接。
 */
export function composeSkillPrompt(template: HomePublicTemplate | null, userInput: string): string {
  const trimmed = userInput.trim();
  if (!template) return trimmed;

  const directive = template.skillDirective.trim();
  const pattern = template.promptPattern.trim();

  if (
    trimmed &&
    ((pattern && trimmed.includes(pattern)) || (directive && trimmed.includes(directive)))
  ) {
    return trimmed;
  }

  if (directive.includes('{{input}}')) {
    if (!trimmed) return pattern;
    return directive.replaceAll('{{input}}', trimmed);
  }

  return [trimmed, directive || pattern].filter(Boolean).join('\n');
}

/** 拼接风格与用户输入，避免空串产生多余标点。 */
function mergePromptText(base: string, styleLabel?: string, userPrompt?: string): string {
  const parts: string[] = [];
  if (styleLabel?.trim()) parts.push(`风格参考：${styleLabel.trim()}`);
  if (userPrompt?.trim()) parts.push(userPrompt.trim());
  if (parts.length === 0) return base;
  if (base.trim()) parts.push(base.trim());
  return parts.join('\n\n');
}

/**
 * 将公开模板转为可安全保存的初始 CanvasDocument（revision=0）。
 * 绝不写入 assetId 或 credentialId，确保脱敏且不触发任何自动生成。
 */
export function buildTemplateCanvasDocument(
  template: HomePublicTemplate,
  options: {
    userPrompt?: string;
    styleLabel?: string;
    aspectRatio?: string;
    selectedModel?: { id: string; credentialId?: string } | null;
  } = {},
): CanvasDocument {
  const nodes: CanvasDocument['nodes'] = template.nodes.map((spec) => {
    const isPrimaryGenerate = spec.mode === 'generate';
    const applySelectedModel =
      isPrimaryGenerate && spec.mediaType === template.kind && Boolean(options.selectedModel?.id);
    const nextPrompt =
      isPrimaryGenerate && (options.userPrompt?.trim() || options.styleLabel?.trim())
        ? mergePromptText(spec.prompt ?? '', options.styleLabel, options.userPrompt)
        : spec.prompt;
    const nextParameters =
      spec.parameters || (isPrimaryGenerate && options.aspectRatio)
        ? {
            ...(spec.parameters ?? {}),
            ...(isPrimaryGenerate && options.aspectRatio
              ? { aspectRatio: options.aspectRatio }
              : {}),
          }
        : undefined;
    return {
      id: spec.id,
      type: spec.mediaType,
      position: { x: spec.position.x, y: spec.position.y },
      data: {
        label: spec.label,
        mediaType: spec.mediaType,
        mode: spec.mode,
        ...(applySelectedModel && options.selectedModel
          ? {
              modelAlias: options.selectedModel.id,
              ...(options.selectedModel.credentialId
                ? { credentialId: options.selectedModel.credentialId }
                : {}),
            }
          : {}),
        ...(nextPrompt !== undefined ? { prompt: nextPrompt } : {}),
        ...(spec.videoMode ? { videoMode: spec.videoMode } : {}),
        ...(spec.videoRecreationDraft ? { videoRecreationDraft: true as const } : {}),
        ...(nextParameters ? { parameters: nextParameters } : {}),
      },
    };
  });

  const edges: CanvasDocument['edges'] = template.edges.map((edge) => ({
    id: edge.id,
    sourceNodeId: edge.sourceNodeId,
    sourceHandle: edge.sourceHandle,
    targetNodeId: edge.targetNodeId,
    targetHandle: edge.targetHandle,
    order: edge.order,
  }));

  return {
    revision: 0,
    nodes,
    edges,
  };
}

/**
 * 从首页居中创作框直接构建最小起盘画布文档（revision=0）。
 * 短漫剧模式默认建视频生成节点，综合模式默认建图片生成节点 + 灵感文本节点。
 */
export function buildComposerCanvasDocument(input: {
  prompt: string;
  styleLabel?: string;
  aspectRatio?: string;
  mode?: 'general' | 'drama';
}): CanvasDocument {
  const mode = input.mode ?? 'general';
  const aspectRatio = input.aspectRatio ?? '16:9';
  const promptText = mergePromptText('', input.styleLabel, input.prompt);

  if (mode === 'drama') {
    return {
      revision: 0,
      nodes: [
        {
          id: 'home_story_text',
          type: 'text',
          position: { x: 100, y: 180 },
          data: {
            label: '分镜灵感脚本',
            mediaType: 'text',
            mode: 'source',
            ...(promptText ? { prompt: promptText } : {}),
          },
        },
        {
          id: 'home_story_video',
          type: 'video',
          position: { x: 460, y: 180 },
          data: {
            label: '分镜视频',
            mediaType: 'video',
            mode: 'generate',
            videoMode: 'omni_reference',
            parameters: { duration: 15, aspectRatio },
            ...(promptText ? { prompt: promptText } : {}),
          },
        },
      ],
      edges: [
        {
          id: 'e_home_story_video',
          sourceNodeId: 'home_story_text',
          sourceHandle: 'output:text',
          targetNodeId: 'home_story_video',
          targetHandle: 'input:prompt',
          order: 0,
        },
      ],
    };
  }

  return {
    revision: 0,
    nodes: [
      {
        id: 'home_idea_image',
        type: 'image',
        position: { x: 240, y: 180 },
        data: {
          label: '初始画面',
          mediaType: 'image',
          mode: 'generate',
          parameters: { aspectRatio },
          ...(promptText ? { prompt: promptText } : {}),
        },
      },
    ],
    edges: [],
  };
}

/** 从「制图工作台」一键构建出图/编辑/三视图/空场初始画布文档（revision=0）。 */
export function buildImageStudioCanvasDocument(input: {
  mode: HomeImageStudioMode;
  prompt: string;
  aspectRatio: string;
  styleLabel?: string;
}): CanvasDocument {
  const modePromptDefaults: Record<HomeImageStudioMode, { label: string; hint: string }> = {
    mjSingle: {
      label: 'MJ 单图直出节点',
      hint: 'Midjourney 电影级单图构图，主体醒目，电影侧逆光与细腻胶片材质，无文字无水印。',
    },
    t2i: {
      label: '文生图节点',
      hint: '电影感主画面，主体清晰，光影层次自然，无文字无水印。',
    },
    edit: {
      label: '图生图编辑节点',
      hint: '保持参考图主体面部与结构不变，按要求调整光影、服装或局部细节。',
    },
    turnaround: {
      label: '角色三视图页',
      hint: '16:9 纯白背景（#FFFFFF）三栏人物参考页：左正面平视胸像，中肩线水平裁切正面穿着（无头颈），右完整正后方全身，同尺度水平对齐。',
    },
    emptyScene: {
      label: '平视空场单视角',
      hint: '16:9 平视单视角纯净无人物空场图，门窗家具透视合理，无拼图分割线。',
    },
  };
  const meta = modePromptDefaults[input.mode];
  const mergedPrompt = mergePromptText(
    input.prompt.trim() ? '' : meta.hint,
    input.styleLabel,
    input.prompt,
  );

  if (input.mode === 'edit') {
    return {
      revision: 0,
      nodes: [
        {
          id: 'img_studio_source',
          type: 'image',
          position: { x: 80, y: 200 },
          data: {
            label: '待编辑原图',
            mediaType: 'image',
            mode: 'source',
          },
        },
        {
          id: 'img_studio_edit',
          type: 'image',
          position: { x: 430, y: 200 },
          data: {
            label: meta.label,
            mediaType: 'image',
            mode: 'generate',
            parameters: { aspectRatio: input.aspectRatio },
            prompt: mergedPrompt,
          },
        },
      ],
      edges: [
        {
          id: 'e_img_studio_edit',
          sourceNodeId: 'img_studio_source',
          sourceHandle: 'output:image',
          targetNodeId: 'img_studio_edit',
          targetHandle: 'input:imageEdit',
          order: 0,
        },
      ],
    };
  }

  if (input.mode === 'turnaround') {
    return {
      revision: 0,
      nodes: [
        {
          id: 'img_studio_anchor',
          type: 'image',
          position: { x: 80, y: 200 },
          data: {
            label: '风格锚点图（可选）',
            mediaType: 'image',
            mode: 'source',
          },
        },
        {
          id: 'img_studio_turnaround',
          type: 'image',
          position: { x: 430, y: 200 },
          data: {
            label: meta.label,
            mediaType: 'image',
            mode: 'generate',
            parameters: { aspectRatio: input.aspectRatio },
            prompt: mergedPrompt,
          },
        },
      ],
      edges: [
        {
          id: 'e_img_studio_turnaround',
          sourceNodeId: 'img_studio_anchor',
          sourceHandle: 'output:image',
          targetNodeId: 'img_studio_turnaround',
          targetHandle: 'input:referenceImage',
          order: 0,
        },
      ],
    };
  }

  return {
    revision: 0,
    nodes: [
      {
        id: 'img_studio_generate',
        type: 'image',
        position: { x: 240, y: 200 },
        data: {
          label: meta.label,
          mediaType: 'image',
          mode: 'generate',
          parameters: { aspectRatio: input.aspectRatio },
          prompt: mergedPrompt,
        },
      },
    ],
    edges: [],
  };
}
