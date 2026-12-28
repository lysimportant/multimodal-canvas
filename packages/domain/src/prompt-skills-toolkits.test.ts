/** 工具包目录的来源约束回归；不读取外部资料目录，也不代表真实模型效果验收。 */
import { describe, expect, it } from 'vitest';
import {
  canvasDocumentSchema,
  createPromptOptimizationCanvas,
  getPromptSkill,
  parsePromptOptimizationOutput,
  PROMPT_SKILLS,
  type PromptDocument,
} from './index.js';

/** 保留旧目录的选择顺序和持久化 ID，不把本轮新增预设插入其中。 */
const originalIds = [
  'novel-premise',
  'novel-outline',
  'novel-draft',
  'novel-revise',
  'character',
  'xianxia-dress-character',
  'character-views',
  'scene',
  'scene-views',
  'prop',
  'extract-assets',
  'screenplay',
  'storyboard',
  'image-quality',
  'camera',
  'expression',
  'action',
  'skill-authoring',
] as const;

/** 本次发布明确追加的预设和中文名称；两项既有专用技能不升级版本。 */
const additions = [
  ['novel-adaptation', '小说授权改编'],
  ['story-analysis', '故事结构拆解'],
  ['video-breakdown', '视频逐镜拆解'],
  ['short-video', '短视频创意编排'],
  ['extract-assets-3d', '三维动画资产提取'],
  ['extract-assets-live-action', '仿真人影视资产提取'],
  ['prop-views', '道具多视图与细节'],
  ['screenplay-urban', '都市言情改编'],
  ['screenplay-historical', '历史古代改编'],
  ['screenplay-xianxia', '神魔修仙改编'],
  ['screenplay-fantasy', '传统玄幻改编'],
  ['storyboard-10s', '十秒分镜编排'],
  ['storyboard-15s', '十五秒分镜编排'],
  ['visual-effects', '视觉特效设计'],
] as const;

/**
 * 取得被测预设指令，避免缺项时可选链让断言误过。
 * @param id 应用内稳定技能 ID。
 * @returns 当前目录中的完整优化指令。
 * @throws 预设缺失时明确报告对应 ID。
 */
function instructionFor(id: string): string {
  const skill = getPromptSkill(id);
  if (!skill) throw new Error(`目录缺少技能：${id}`);
  return skill.instruction;
}

/** 合成模型名和模板占位符必须逐字保留；相似资源标记仍是普通用户文本。 */
const literalInput =
  '模型 Fixture-Video.V2+Preview；保留 {{duration}}、${style}、/v1/videos/generations 和字面量 [[SKILL_REF_1]]。资料：';

/** 文本优化只收到引用说明；不可访问的视频仍保留版本与占位原因。 */
const resourceInput: PromptDocument = {
  version: 1,
  blocks: [
    { type: 'text', text: literalInput },
    {
      type: 'mention',
      mentionId: 'toolkit-character',
      assetId: 'asset-private-character',
      assetVersion: 3,
      label: '角色设计',
      mediaType: 'image',
      semanticRole: 'character',
      entityName: '角色甲',
      scope: 'scene',
      binding: { entityName: '角色甲', semanticRole: 'character', scope: 'scene' },
    },
    { type: 'text', text: '；声音：' },
    {
      type: 'mention',
      mentionId: 'toolkit-voice',
      assetId: 'asset-private-voice',
      assetVersion: 2,
      label: '配音参考',
      mediaType: 'audio',
      semanticRole: 'voice',
    },
    { type: 'text', text: '；未提供画面描述的视频：' },
    {
      type: 'mention',
      mentionId: 'toolkit-video',
      assetId: 'asset-private-video',
      assetVersion: 7,
      label: '待核实片段',
      mediaType: 'video',
      placeholder: true,
      placeholderReason: 'version_missing',
      semanticRole: 'reference',
    },
  ],
};

/** 避让用户字面量后的协议标记，仅替换资源块，不重写模型名和普通模板变量。 */
const expectedPrompt =
  `${literalInput}[[_SKILL_REF_1]]；声音：[[_SKILL_REF_2]]；` +
  '未提供画面描述的视频：[[_SKILL_REF_3]]';

describe('三套工具包的应用预设目录', () => {
  it('保留旧十八项及工具包十四项顺序，后续独立预设追加且无重复', () => {
    const ids = PROMPT_SKILLS.map((skill) => skill.id);
    expect(ids.slice(0, 32)).toEqual([...originalIds, ...additions.map(([id]) => id)]);
    expect(ids.slice(32)).toEqual([
      'manju-director',
      'soft-anime-atmosphere',
      'midjourney-flagship-prompt',
    ]);
    expect(new Set(ids).size).toBe(PROMPT_SKILLS.length);
    expect(new Set(PROMPT_SKILLS.map((skill) => skill.name)).size).toBe(PROMPT_SKILLS.length);
    expect(new Set(PROMPT_SKILLS.map((skill) => skill.instruction.trim())).size).toBe(
      PROMPT_SKILLS.length,
    );
    for (const id of originalIds) {
      const expectedVersion =
        id === 'character' || id === 'character-views'
          ? '1.2.1'
          : id === 'xianxia-dress-character'
            ? '1.2.1'
            : id === 'extract-assets' || id === 'storyboard' || id === 'image-quality'
              ? '1.1.1'
              : id === 'skill-authoring'
                ? '1.0.0'
                : '1.1.0';
      expect(getPromptSkill(id)?.version, id).toBe(expectedVersion);
    }
    for (const [id, name] of additions) {
      const version = [
        'short-video',
        'extract-assets-3d',
        'storyboard-10s',
        'storyboard-15s',
      ].includes(id)
        ? '1.0.1'
        : '1.0.0';
      expect(getPromptSkill(id)).toMatchObject({ id, name, version });
    }
  });

  it('漫剧导演使用图片在前的画布引用合同，并隔离外部裸文本协议', () => {
    const instruction = instructionFor('manju-director');
    for (const rule of [
      '图片 mention＋一个空格＋姓名',
      '先放图片 mention 块，再接以一个空格开头的文本姓名',
      '图片 mention 必须设 inline:true',
      '不设 executionOnly',
      '兼容既有“姓名＋一个空格＋图片 mention”的相邻结构',
      '不为调换顺序重复插入姓名',
      '姓名已由相邻文本块写出时不再设置 entityName',
      '动作、可见表情、持物、起始状态和末态',
      '实际渠道冻结契约、模型家族语法和真实发送顺序',
      'minimax-h3-1 自动使用 H3 的 <Picture N>/<Video N>/<Audio N>',
      '同一 assetId+assetVersion+mediaType+role 的重复 mention 复用同一编号和发送项',
      '不同版本或用途保持独立',
      '参考素材数量及是否接受由上游决定',
      '属于预览、提交或外部裸文本的输出语法',
      '画布编辑态不手写',
      '显式 <Subject N> 定义属于外部裸文本协议',
      '当前画布不会自动把图片或人物外观编译成 <Subject N> 定义',
      '逐段、逐节点打开“查看真实提示词”',
      '历史写法和缺失素材逐项单列',
    ]) {
      expect(instruction, rule).toContain(rule);
    }
    expect(instruction).not.toContain('H3 把角色外观写进 <Subject N> 定义并引用 <Picture 1>');
    expect(instruction).not.toContain('text 块末尾只留「名字＋一个空格」，紧接着放 mention 块');
    expect(instruction).not.toContain(
      '编号由提交层按模型族渲染（Seedance 图 1、Wan3 图1、H3 <Picture 1>、通用 Image 1）',
    );
  });

  it('漫剧导演跨引擎使用 CG 画风与复用参考图，并拦截照片化提示词', () => {
    const instruction = instructionFor('manju-director');
    for (const rule of [
      '国漫审美的写实向 3D CG',
      '2.5D CG 仅按用户当次明确指定或项目已定值选用，不作为同级默认',
      '以已确认女主固定版本及其可见风格规格为唯一项目风格锚点',
      '通用、Seedance、Wan3、H3 的默认画布稿与普通文本稿',
      '【固定资产】→【视频生成风格类型】→直接时间段正文',
      '【固定资产】先逐项列出本段实际引用的角色、场景、关键道具图片及用途',
      '【视频生成风格类型】紧接其后',
      '风格段后直接从“0–3 秒：…”起行',
      '不增加剧情概述或段末补充',
      '仅用户明确要求 H3 原生协议导出时',
      '不把六字段作为默认提示词格式',
      '先查项目资产台账和人物设定卡，跨 EP 复用同一角色、场景的已验收图片和固定版本',
      '新剧本的人物、场景、道具参考图全部新生成',
      '人物合成参考图提示词模板：固定 16:9 横向',
      '左侧为唯一正面大幅肖像，从头顶至胸口',
      '中间为不带头部的正面穿着栏',
      '最右侧为完整正后方穿着栏',
      '不生成 90° 侧面',
      '肩线以上整块为纯白',
      '本项目已验收的角色图不重新生成，换装时以该图固定版本为编辑/参考源只改服装',
      '须完整读完本指令后再开工',
      '视频生成前另做逐段角色/场景资产覆盖清单',
      '逐项记录资产台账 ID/变体',
      '画布 assetId@assetVersion',
      '不得以“视频节点已连一张图”代替逐项核对',
      '由后续画布执行流程先调用图片生成节点补齐',
      '再将实际图片挂接视频节点',
      '本内置技能只产出文本，不声称自己已经调用节点',
      '所有视频引擎都不能只靠文字生成视频',
      '画布工具目前不自动理解分镜并验证每个实体对应的图片',
      '图片、视频及各引擎实际发送的全部提示词字段',
      '这些词即使带“非”“不要”“禁止”或出现在负向提示词，也不得送给生成模型',
      '不增加模型名、分辨率、时长、模式等参数提交前核验门槛',
    ]) {
      expect(instruction, rule).toContain(rule);
    }
    expect(instruction).not.toContain('半写实2.5D国漫＋电影感柔光');
    expect(instruction).not.toContain('3D CG 或 2.5D CG（默认适度风格化的数字渲染质感）');
    expect(instruction).not.toContain('按 v2 四段式组织');
    expect(instruction).not.toContain('默认用中文六段式');
    expect(instruction).not.toContain('纯文生段用 T2VA 三字段');
    expect(instruction).not.toContain('没有参考图时用稳定的文字外观锚点');
    expect(instruction).not.toContain('右侧 60% 全高均分正面、90°侧面、背面三栏');
  });

  it('漫剧导演每镜交接具体连续状态，不以固定负面清单代替', () => {
    const instruction = instructionFor('manju-director');
    for (const rule of [
      '最后只写一个 `【连续性】承接：…；切出：…；风险：…` 字段',
      '风险无实际需要时省略',
      '首镜接源剧本或上一编辑段，末镜交下一段或剧本终点',
      '动作阶段、可见神态与视线、世界位置与朝向、左右手及持物、相关声光和对白进度',
      '换机位按世界空间换算画面方位',
      '不能用固定负面清单或“同前镜”代替状态交接',
      '切出：上身微前倾、目光停在门口，双手仍保持原位，门轴声尾音延续',
    ]) {
      expect(instruction, rule).toContain(rule);
    }
    expect(instruction).not.toContain('【防穿帮约束】');
    expect(instruction).not.toContain('防穿帮固定清单');
  });

  it('默认视频稿直接写连续时间段，保留内部分镜及显式 H3 原生镜号', () => {
    const instruction = instructionFor('manju-director');
    const videoInstruction = instruction
      .split('视频提示词阶段（')[1]
      ?.split('人物占位图默认前置')[0];
    expect(videoInstruction).toBeDefined();
    for (const wrapper of ['【分镜】', '【镜头N】', '【镜头1】', '【时间】', '【镜头】']) {
      expect(videoInstruction, wrapper).not.toContain(wrapper);
    }
    for (const rule of [
      '0–3 秒：…',
      '3–6 秒：…',
      '时间首尾相接、不留空档，末点等于实际段长',
      '单个【连续性】字段，按承接、切出、按需风险组织',
      '纯剧本/分镜的内部镜号与字段保留',
      '仅用户明确要求 H3 原生协议导出时',
      '[Shot 1]（首镜不加时间戳）及 [Shot N] At MM:SS.mmm',
    ]) {
      expect(videoInstruction, rule).toContain(rule);
    }
    expect(instruction).toContain('【镜头1】\n【时间】：0–2 秒\n【镜头】：近景');
  });

  it('人物占位图一视频节点一独立资产，仅同节点复跑可复用', () => {
    const instruction = instructionFor('manju-director');
    for (const rule of [
      '每个视频节点必须拥有专属于该节点的一张占位图，由同版分镜、轴线和已确认场景在画布图片节点中独立生成',
      '每个视频节点必须拥有专属于该节点的一张占位图',
      '在画布图片节点中独立生成、验收并登记固定 assetId@assetVersion',
      '不得把同一占位图节点或资产绑定到多个视频节点，即使人物或场景相同',
      '仅同一视频节点再次运行时可复用它自己的占位图固定版本',
      '验收姓名、人形对应、站位、轴线、朝向、遮挡与分镜一致后，完成该视频节点专属图片的固定版本登记',
      '其真实 mention＋一个空格＋“人物占位图”只写入该视频节点的【固定资产】',
      '设置 inline:true、不设 executionOnly',
      '用 connect_nodes 将该图片节点的 output:image 接入该视频节点的 input:referenceImage',
      '每张占位图的 mention 和连线都只归属一个视频节点，不跨节点共享',
      '引用的固定版本、用途、顺序与连线一致',
      '人物占位图不替代人物身份、场景和道具参考；三类必需参考仍逐项覆盖',
      '每位出场人物用统一中性、无服装人形表示，旁边以准确可见文字标出姓名',
      '姓名是唯一人物映射依据，颜色只区分图示符号、不编码角色身份',
      '用途说明须把图中姓名标签映射到视频中的同名角色',
      '声明中性人形仅供空间参考、角色身份/外形/服装来自各自正式人物参考图；只读取站位、朝向、路线和机位轴侧',
      '成片不出现姓名标签或图示',
      '缺少该视频节点专属占位图时先生成、验收、登记再绑定，不伪造 mention',
      '图片提示词可包含这些姓名标签，但不得写入“人物占位图”、节点名、资产 ID、其他标签或编号',
      '本内置技能只交接执行要求，不声称自己已调用图片节点',
    ]) {
      expect(instruction, rule).toContain(rule);
    }
    expect(instruction).toContain('验收登记 → 人物占位图 → 验收固定版本 → 剧情图或关键帧 → 视频');
  });

  it('漫剧导演仅在固定资产绑定素材，镜头正文不重复引用', () => {
    const instruction = instructionFor('manju-director');
    for (const rule of [
      '每项素材/版本/用途只在【固定资产】绑定一次',
      '画布稿在此挂真实图片 mention＋语义短名',
      '裸文本在此写已核对的渠道编号',
      '镜头正文只写稳定人物名、场景名和剧情道具名',
      '切换版本或用途先在【固定资产】新增独立映射',
    ]) {
      expect(instruction, rule).toContain(rule);
    }
    expect(instruction).not.toContain('同一镜内同一素材只挂一次');
    expect(instruction).not.toContain('跨镜可各自再挂');
  });

  it('漫剧导演默认视频引擎为 Seedance，并要求写入或运行画布前完整读技能', () => {
    const instruction = instructionFor('manju-director');
    for (const rule of [
      '仅写剧本/分镜且未要求引擎提示词时，模型策略保持“不绑定具体视频模型”',
      '用户要求视频提示词或视频节点而未指定引擎时，默认使用 Seedance 2.5',
      '用户明确指定或项目已锁定的引擎优先',
      '自动选择的旧节点模型不等于用户确认',
      '明确设置有冲突或无法合理判定时先询问后开工',
      '通用模板仅用于引擎中立中间稿或用户明确要求的通用稿',
      '在 apply_canvas_operations 或 run_node 前完整读取本次适用的导演 Skill、引擎适配与模板，以及资产和引用规范',
      '先 list_prompt_skills，再 get_prompt_skill 读取完整 instruction',
      '只读摘要、片段、记忆或历史会话摘要不算读完',
      '未读完不得写入创作提示词或运行节点',
    ]) {
      expect(instruction, rule).toContain(rule);
    }
    expect(instruction).not.toContain('不要把“先去读某个文件”当作开工前置');
    expect(instruction).not.toContain('不需要读取、引用或查找任何外部文档路径');
  });

  it.each(['extract-assets', 'extract-assets-3d', 'extract-assets-live-action'])(
    '%s 区分来源事实、未知字段和设计建议，不混淆基础资产与状态变体',
    (id) => {
      const instruction = instructionFor(id);
      for (const constraint of [
        /stable (?:asset )?IDs/i,
        /source passages/i,
        /alias/i,
        /unknown/i,
        /(?:optional|labeled|distinct).{0,30}design proposals/i,
        /costume/i,
        /damage/i,
        /transformation/i,
        /variants/i,
        /(?:unseen|unknown reference|missing reference)/i,
      ]) {
        expect(instruction, `${id}: ${constraint}`).toMatch(constraint);
      }
    },
  );

  it('三维与仿真人分别约束统一造型语言和自然实物质感', () => {
    const animation = instructionFor('extract-assets-3d');
    const liveAction = instructionFor('extract-assets-live-action');
    expect(animation).toMatch(/3D animation/i);
    expect(animation).toMatch(/shared visual language/i);
    expect(animation).toMatch(/proportion/i);
    expect(animation).toMatch(/material/i);
    expect(animation).toMatch(/stylization/i);
    expect(liveAction).toMatch(/photorealistic|live-action/i);
    expect(liveAction).toMatch(/natural skin texture/i);
    expect(liveAction).toMatch(/fabric.{0,30}(?:weave|weight)/i);
    expect(liveAction).toMatch(/physically plausible scale/i);
    expect(liveAction).toMatch(/(?:without|avoid).{0,50}(?:retouching|whitening)/i);
  });

  it.each([
    ['character-views', [/same identity/i, /costume construction/i, /handedness/i, /variants/i]],
    [
      'scene-views',
      [/shared coordinate/i, /doors/i, /windows/i, /furniture/i, /world coordinates/i],
    ],
    ['prop-views', [/shared scale/i, /joins/i, /wear/i, /handedness/i, /open\/closed/i]],
  ] as const)('%s 保持跨视角身份或空间结构，不把状态变化当成新视角', (id, constraints) => {
    const instruction = instructionFor(id);
    for (const constraint of constraints) expect(instruction).toMatch(constraint);
    expect(instruction).toMatch(/(?:preserve|same|consistent|fixed)/i);
    expect(instruction).toMatch(/(?:requested|explicitly)/i);
  });

  it.each([
    ['screenplay-urban', [/social\/occupational/i, /relationship/i, /do not force a romance/i]],
    ['screenplay-historical', [/era/i, /hierarchy/i, /customs/i, /avoid modern/i]],
    ['screenplay-xianxia', [/ability limits\/costs/i, /missing world rules.{0,25}unknown/i]],
    ['screenplay-fantasy', [/world rules/i, /do not replace.{0,55}cultivation system/i]],
  ] as const)('%s 保留题材边界、对白策略和场次连续性', (id, constraints) => {
    const instruction = instructionFor(id);
    for (const constraint of constraints) expect(instruction).toMatch(constraint);
    expect(instruction).toMatch(/dialogue/i);
    expect(instruction).toMatch(/(?:policy|verbatim)/i);
    expect(instruction).toMatch(/episode\/scene/i);
    expect(instruction).toMatch(/(?:track|continuity|state)/i);
  });

  it.each([10, 15])('%s 秒预设仅补缺省时长，显式冲突保留用户目标并校验时间码', (seconds) => {
    const instruction = instructionFor(`storyboard-${seconds}s`);
    expect(instruction).toMatch(new RegExp(`${seconds}[- ]second default`, 'i'));
    expect(instruction).toMatch(/only when.{0,45}no duration/i);
    expect(instruction).toMatch(/(?:state|flag|identify).{0,35}conflict/i);
    expect(instruction).toMatch(/preserve.{0,35}user duration/i);
    expect(instruction).toMatch(/(?:consecutive|contiguous).{0,25}non-overlapping timecodes/i);
    expect(instruction).toMatch(/timecodes.{0,60}(?:summing|total).{0,35}target duration/i);
    expect(instruction).toMatch(/speech/i);
    expect(instruction).toMatch(/split/i);
    expect(instruction).toMatch(/screen direction/i);
  });

  it.each(['storyboard', 'short-video'])('%s 在未指定时长时询问，不套十秒或十五秒', (id) => {
    expect(instructionFor(id)).toMatch(
      /(?:otherwise|absent).{0,35}request.{0,75}(?:duration|rather than)/i,
    );
  });

  it('视频拆解明确只有文本与引用占位符，缺乏证据不得声称观看或听到内容', () => {
    const instruction = instructionFor('video-breakdown');
    expect(instruction).toMatch(/only text and resource placeholders/i);
    expect(instruction).toMatch(/not video pixels or audio/i);
    expect(instruction).toMatch(/never claim.{0,45}(?:watched|heard)/i);
    expect(instruction).toMatch(/transcript/i);
    expect(instruction).toMatch(/missing observations unknown/i);
    expect(instruction).toMatch(/separate observation, inference/i);
    expect(instruction).toMatch(/(?:do not|never).{0,55}fixed provider\/model/i);
    expect(instruction).not.toMatch(/seedance/i);
  });
});

describe('新增工具包预设的文本运行与引用合同', () => {
  it.each(additions)('%s 可跨四种目标媒体构造任务且仅发送脱敏引用说明', (id) => {
    const original = structuredClone(resourceInput);
    for (const mediaType of ['text', 'image', 'audio', 'video'] as const) {
      const canvas = createPromptOptimizationCanvas({
        skillId: id,
        input: resourceInput,
        mediaType,
      });
      expect(canvasDocumentSchema.safeParse(canvas).success).toBe(true);
      expect(canvas.nodes).toHaveLength(1);
      expect(canvas.edges).toEqual([]);
      expect(canvas.nodes[0]).toMatchObject({ type: 'text', data: { mediaType: 'text' } });
      const blocks = canvas.nodes[0]!.data.promptDocument!.blocks;
      expect(blocks).toHaveLength(1);
      const block = blocks[0]!;
      if (block.type !== 'text') throw new Error('工具包优化任务只能发送文本');
      expect(block.text).toContain(instructionFor(id));
      const payload = JSON.parse(block.text.trim().split('\n').at(-1)!);
      expect(payload).toEqual({
        prompt: expectedPrompt,
        references: [
          { token: '[[_SKILL_REF_1]]', label: '角色设计', mediaType: 'image' },
          { token: '[[_SKILL_REF_2]]', label: '配音参考', mediaType: 'audio' },
          { token: '[[_SKILL_REF_3]]', label: '待核实片段', mediaType: 'video' },
        ],
      });
      expect(block.text).not.toContain('asset-private-');
      expect(block.text).not.toContain('version_missing');
    }
    expect(resourceInput).toEqual(original);
  });

  it('本地模拟返回恢复绑定元数据，并保留模型名、模板变量和不可访问状态', () => {
    const result = parsePromptOptimizationOutput(
      JSON.stringify({ prompt: expectedPrompt }),
      resourceInput,
    );
    expect(result.promptDocument).toEqual(resourceInput);
  });
});

describe('工具包资产分类与镜头状态的新不变量', () => {
  it.each(['extract-assets', 'extract-assets-3d', 'extract-assets-live-action'])(
    '%s 只在来源支持时提取服饰妆造、生物、同类与混合群像',
    (id) => {
      const instruction = instructionFor(id);
      expect(instruction).toMatch(/(?:source-supported|evidenced in the source)/i);
      expect(instruction).toMatch(/clothing\s*\/\s*makeup variants/i);
      expect(instruction).toMatch(/creatures/i);
      expect(instruction).toMatch(/same[- ]type/i);
      expect(instruction).toMatch(/mixed[- ]identity\s*\/\s*species groups/i);
      expect(instruction).toMatch(/preserv\w* individual correspondence[^.]*group views/i);
    },
  );

  it.each(['extract-assets', 'extract-assets-3d', 'extract-assets-live-action'])(
    '%s 要求资产描述自包含，禁止同上省略且共享资源标记只绑定一次',
    (id) => {
      const instruction = instructionFor(id);
      expect(instruction).toMatch(/each asset description[^.]*self[- ]contained/i);
      expect(instruction).toMatch(/(?:do not omit|rather than)[^.]*same as above/i);
      expect(instruction).toMatch(/bind shared resource tokens\s+(?:once|exactly once)/i);
    },
  );

  it.each(['extract-assets-3d', 'extract-assets-live-action'])(
    '%s 的群像正背面保留个体对应，不套固定人数',
    (id) => {
      const instruction = instructionFor(id);
      expect(instruction).toMatch(/individual correspondence[^.]*front\s*\/\s*(?:rear|back)/i);
      expect(instruction).toMatch(/(?:without|do not impose)[^.]*fixed group count/i);
    },
  );

  it.each(['extract-assets-3d', 'extract-assets-live-action'])(
    '%s 默认不混合渲染风格，只有用户明确要求才允许混合',
    (id) => {
      const instruction = instructionFor(id);
      expect(instruction).toMatch(/do not mix[^.]*3D animation/i);
      expect(instruction).toMatch(/do not mix[^.]*live-action photorealism/i);
      expect(instruction).toMatch(/do not mix[^.]*unless[^.]*user explicitly requests a hybrid/i);
    },
  );

  it('人物群像视图保持每个个体身份和相对位置，人数服从用户而非六人示例', () => {
    const instruction = instructionFor('character-views');
    expect(instruction).toMatch(/requested group sheets/i);
    expect(instruction).toMatch(
      /preserve[^.]*identity[^.]*relative placement[^.]*each individual/i,
    );
    expect(instruction).toMatch(/each individual[^.]*front\s*\/\s*(?:rear|back) views/i);
    expect(instruction).toMatch(/honor[^.]*supplied group count[^.]*rather than imposing/i);
  });

  it.each(['storyboard', 'storyboard-10s', 'storyboard-15s'])(
    '%s 不把出画当成离场，只有已指定的离开或移动才能改变人物位置',
    (id) => {
      expect(instructionFor(id)).toMatch(
        /characters outside the frame[^.]*remain[^.]*established positions[^.]*until[^.]*exit or movement[^.]*specified/i,
      );
    },
  );

  it.each(['storyboard', 'storyboard-10s', 'storyboard-15s'])(
    '%s 不自动恢复场景和道具损坏，修复或状态变化必须有依据',
    (id) => {
      expect(instructionFor(id)).toMatch(
        /scene and prop damage[^.]*must not reset[^.]*without[^.]*evidenced repair or state change/i,
      );
    },
  );

  it.each(['storyboard', 'storyboard-10s', 'storyboard-15s'])(
    '%s 的光照、天气与时间跳跃需要来源支持的转场',
    (id) => {
      expect(instructionFor(id)).toMatch(
        /lighting, weather and time jumps[^.]*source-supported transition/i,
      );
    },
  );

  it.each(['storyboard', 'storyboard-10s', 'storyboard-15s'])(
    '%s 连续追踪武器、坐骑与法器的持有、祭出及回收状态',
    (id) => {
      const instruction = instructionFor(id);
      expect(instruction).toMatch(/track[^.]*held[^.]*deployed[^.]*recovered/i);
      expect(instruction).toMatch(/track[^.]*weapons, mounts or artifacts/i);
      expect(instruction).toMatch(/(?:do not|never) disappear between shots/i);
    },
  );
});
