import type { CanvasDocument, MediaType, NodeMode, VideoMode } from '@multimodal-canvas/domain';

/** 首页公开模板分类，覆盖漫剧分镜、定妆、复刻、广告与通用工作流。 */
export const HOME_TEMPLATE_CATEGORIES = [
  '短剧漫剧',
  '角色定妆',
  '视频复刻',
  '商业广告',
  '专业影视',
  '动漫游戏',
  '场景空场',
  '通用工作流',
] as const;

export type HomeTemplateCategory = (typeof HOME_TEMPLATE_CATEGORIES)[number];

/** 模板产出的主媒体形态。 */
export type HomeTemplateKind = 'video' | 'image';

/** 模板节点拓扑预览与画布文档构建共用的轻量节点定义。 */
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

/** 模板连线定义，端口严格遵守 domain isPortConnectionAllowed 规则。 */
export type HomeTemplateEdgeSpec = {
  id: string;
  sourceNodeId: string;
  sourceHandle: `output:${MediaType}`;
  targetNodeId: string;
  targetHandle: string;
  order: number;
};

/** 首页公开模板元数据；只含脱敏结构与提示词范式，不含凭据或私有资产。 */
export type HomePublicTemplate = {
  id: string;
  title: string;
  description: string;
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

/** 制图工作台支持的 4 种轻量出图模式。 */
export type HomeImageStudioMode = 't2i' | 'edit' | 'turnaround' | 'emptyScene';

export const HOME_STYLE_OPTIONS = [
  '国漫 3D 半写实',
  '日漫 2D 赛璐璐',
  '写实电影质感',
  '商业产品广告',
] as const;

export const HOME_ASPECT_RATIOS = ['16:9', '9:16', '1:1', '3:4'] as const;

/**
 * 12 个精选公开模板：融合 LoveTV 内部创作规范与 MIT 开源项目思路。
 * 所有封面均使用站内公开静态资源或 CSS 渐变，避免外链热图在国内直连失效。
 */
export const HOME_PUBLIC_TEMPLATES: readonly HomePublicTemplate[] = [
  {
    id: 'lovetv-guoman-3d-storyboard',
    title: '国漫 3D 单集分镜直出流',
    description: '角色参考 + 平视单视角空场直连 30s 视频节点，按连续时间段组织景别、动作与声音。',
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
    id: 'lovetv-character-turnaround',
    title: '角色纯白底三视图与换装链',
    description: '16:9 纯白底左中右协调取景（胸像 / 肩线正面穿着 / 完整背面），同源派生换装变体。',
    kind: 'image',
    category: '角色定妆',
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
    title: '平视单视角无人物空场母版',
    description: '先直出建筑几何合理的 16:9 纯净空场母版，再由母版派生同场景反打独立视角。',
    kind: 'image',
    category: '场景空场',
    sourceLabel: 'LoveTV 官方',
    license: '内置规范',
    coverSrc: '/demo/field-study-poster.jpg',
    coverGradient: ['#2d5f50', '#18332c'],
    tags: ['无人物空场', '几何一致', '反打派生'],
    models: ['Nano Banana Pro', 'GPT-Image-1'],
    referenceSlots: ['〔空间描述〕文本节点已预置，可直接修改'],
    promptPattern:
      '16:9 平视单视角纯净无人物空场图：〔场景名与时段光向〕，明确门、窗、过道与主家具的相对位置及真实步距，建筑透视自然无拼图分割线，无水印无字幕。',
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
    id: 'lovetv-riman-2d-pv',
    title: '日漫 2D 赛璐璐 PV 工作流',
    description: '预设极细彩色二次元线稿、二分赛璐璐平涂与 24fps 番剧节拍，杜绝混入 3D 渲染词。',
    kind: 'video',
    category: '动漫游戏',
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
          '现代日本高预算 TV 番剧 2D 赛璐璐手绘动画，24fps，极细彩色线稿与硬边二分阴影。〔镜头描述：角色在背景前转身抬眸，发丝随风轻扬〕。',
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
    id: 'lovetv-video-recreation',
    title: '参考视频拆解复刻工作流',
    description: '一键创建 LoveTV 原生短视频复刻草稿节点，进入画布上传原片并逐项绑定新角色或商品。',
    kind: 'video',
    category: '视频复刻',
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
    id: 'gh-zenstory-video-director',
    title: '短剧分镜转视频提示词导演',
    description:
      '借鉴 drama-skills 视频提示词结构：起手姿态 → 核心动作 → 微表情 → 运镜 → 声音与落点。',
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
    id: 'gh-songguoxs-cinematic-5part',
    title: 'Seedance 五段式电影镜头设计',
    description:
      '借鉴 seedance-prompt-skill 五段结构：核心主题、人物设定、氛围画质、运镜规则、时间轴。',
    kind: 'video',
    category: '专业影视',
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
    title: 'AI 电影高燃打斗调度分镜',
    description: '借鉴 awesome-seedance 动作调度范式，拆解起手、交锋、反击与落位，避免画面混乱。',
    kind: 'video',
    category: '专业影视',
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
    id: 'gh-zenstory-character-sheet',
    title: '剧本拆解批量角色设定卡',
    description:
      '借鉴 drama-skills 资产流程，先由文本节点提炼人物视觉特征，再连接生图节点出定妆图。',
    kind: 'image',
    category: '角色定妆',
    sourceLabel: 'zenstory-ai/drama-skills',
    sourceRepoUrl: 'https://github.com/zenstory-ai/drama-skills',
    license: 'MIT',
    coverGradient: ['#6e5c42', '#2f281f'],
    tags: ['剧本提炼', '角色档案', 'MIT 开源'],
    models: ['Nano Banana Pro', 'GPT-Image-1'],
    referenceSlots: ['在左侧文本节点粘贴剧本片段即可'],
    promptPattern:
      '【角色名】〔角色名〕\n【风格档位】与项目主风格保持一致\n【核心辨识特征】脸型骨相、发式、瞳色、主色系服装与随身物件\n【构图要求】纯白背景、平视居中、无文字无水印。',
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
  {
    id: 'gh-nanobanana-cinema-still',
    title: '大师级电影感剧照提示词',
    description:
      '借鉴 awesome-nanobanana-pro 高质感视觉构图，用前景/主体/光线/色调四层快速出剧照。',
    kind: 'image',
    category: '场景空场',
    sourceLabel: 'ZeroLu/awesome-nanobanana-pro',
    sourceRepoUrl: 'https://github.com/ZeroLu/awesome-nanobanana-pro',
    license: 'MIT',
    coverGradient: ['#3a6159', '#192a2a'],
    tags: ['电影剧照', '光影氛围', 'MIT 开源'],
    models: ['Nano Banana Pro', 'GPT-Image-1'],
    referenceSlots: ['无必填参考图，可直接修改描述出图'],
    promptPattern:
      '电影感剧照构图：前景〔虚化遮挡元素〕，中景主体〔人物或关键场景物件〕，光线〔逆光/侧光与色温对比〕，材质〔真实细腻纹理〕，整体冷暖平衡，16:9 横屏，无字幕无水印。',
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
    id: 'gh-ecommerce-product-ad',
    title: '电商白底产品多机位广告成片',
    description: '一张产品图同时派生场景海报与 15 秒微距光影宣传视频，兼顾主图与短视频投放。',
    kind: 'video',
    category: '商业广告',
    sourceLabel: 'awesome-nanobanana-pro & seedance',
    sourceRepoUrl: 'https://github.com/ZeroLu/awesome-nanobanana-pro',
    license: 'MIT',
    coverGradient: ['#7d6240', '#2e241b'],
    tags: ['电商广告', '海报+视频', 'MIT 开源'],
    models: ['Nano Banana Pro', 'Seedance 2.5'],
    referenceSlots: ['〔产品白底主图〕（image）'],
    promptPattern:
      '保持〔产品名〕包装外观、字样与比例完全一致；海报节点营造自然棚拍布景与高光轮廓，视频节点以缓慢环绕与微距光影流动展示质感。',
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
    id: 'lovetv-en-drama-16x9',
    title: '英文出海短剧 16:9 节奏分镜',
    description: '针对海外横屏短剧快节奏钩子与情绪特写设计，预置英文台词口型与环境声结构。',
    kind: 'video',
    category: '通用工作流',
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
  options: { userPrompt?: string; styleLabel?: string; aspectRatio?: string } = {},
): CanvasDocument {
  const nodes: CanvasDocument['nodes'] = template.nodes.map((spec) => {
    const isPrimaryGenerate = spec.mode === 'generate';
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
