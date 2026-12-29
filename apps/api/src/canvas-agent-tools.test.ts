import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import type { CanvasDocument } from '@multimodal-canvas/domain';

import { canvasAgentTools, executeCanvasTool } from './canvas-agent-tools';
import { registerCanvasMcp } from './canvas-mcp';

describe('画布 MCP 工具契约', () => {
  it('编辑与运行工具的说明直接给出字段契约，避免 Agent 猜测', () => {
    const tools = canvasAgentTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    expect(byName.get('get_canvas')?.description).toContain('编辑或运行画布前先调用');
    expect(byName.get('get_canvas')?.description).toContain('已知固定图片版本可直接 get_image');
    expect(byName.get('get_canvas')?.description).toContain('节点已删除不能说明项目资产不存在');
    const assets = byName.get('list_assets')!.description;
    expect(assets).toContain('命中并核验可用版本后停止');
    expect(assets).toContain('文件复用搜索只查当前画布上的节点');
    expect(assets).toContain('不搜索侧边栏资源库、项目素材库或整个个人资源库');
    expect(assets).toContain('也不自动回退搜索');
    expect(assets).toContain('nodes（nodeId、label、version）');
    expect(assets).toContain('空列表只表示当前画布没有可复用文件');
    expect(assets).toContain('node.data.assetId 填候选素材 ID');
    expect(assets).toContain('create_node 操作顶层 assetVersion 填所选版本');
    expect(assets).toContain('服务端生成对应固定版本 contentUrl');
    const imageReader = byName.get('get_image')!.description;
    expect(imageReader).toContain('variant:original');
    expect(imageReader).toContain('无需浏览器或桌面控制');
    const sharing = byName.get('create_asset_share_link')!;
    expect(sharing.description).toContain('CANVAS_WEB_URL');
    expect(sharing.description).toContain('不返回图片字节');
    expect(sharing.description).toContain('默认永久有效');
    expect(sharing.description).toContain('不默认嵌图');
    expect(sharing.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    for (const name of ['run_node', 'apply_canvas_operations']) {
      expect(byName.get(name)?.description).toContain('videoPromptPrefix 和 videoPromptSuffix');
      expect(byName.get(name)?.description).toContain('每条明确生成命令只生成一次');
      expect(byName.get(name)?.description).toContain('不新建“修正版/重试版”生成节点');
      expect(byName.get(name)?.description).toContain('成功或失败后停止');
      expect(byName.get(name)?.description).toContain('不自动重试');
      expect(byName.get(name)?.description).not.toContain('generation_approval_required');
      expect(byName.get(name)?.description).not.toContain('首次生成＋最多一次重试');
    }
    expect(imageReader).toContain('直接调用 get_image 核对该固定版本的可读性、内容和用途');
    expect(imageReader).toContain('不能自动语义匹配');
    expect(byName.get('apply_canvas_operations')?.description).toContain('"type":"create_node"');
    expect(byName.get('apply_canvas_operations')?.description).toContain(
      'width、height 等显示尺寸写在 node 顶层',
    );
    expect(byName.get('apply_canvas_operations')?.description).toContain(
      '按 data.parameters.aspectRatio 推导长方形卡片',
    );
    expect(byName.get('apply_canvas_operations')?.description).toContain('position 可以省略');
    expect(byName.get('apply_canvas_operations')?.description).toContain(
      '在源节点右侧就近按思维导图对称展开',
    );
    expect(byName.get('apply_canvas_operations')?.description).toContain(
      '垂直含外置标题栏与 16px 净边距',
    );
    expect(byName.get('apply_canvas_operations')?.description).toContain('素材引用与连线必须双写');
    expect(byName.get('apply_canvas_operations')?.description).toContain(
      '每条非文本媒体 mention 都必须对应一条已连接的有效来源入边',
    );
    expect(byName.get('apply_canvas_operations')?.description).toContain(
      '禁止带入 空场母版、人物页、V00、段号站位图 等节点或资产元数据',
    );
    expect(byName.get('apply_canvas_operations')?.description).toContain(
      '禁止携带 **00:05–00:10 秒** 等 Markdown 排版标记',
    );
    expect(byName.get('apply_canvas_operations')?.description).toContain(
      '创建或修改图片节点时必须核对节点引用图片',
    );
    expect(byName.get('apply_canvas_operations')?.description).toContain(
      '串角、串版本、串项目均为错误引用',
    );
    expect(byName.get('apply_canvas_operations')?.description).toContain(
      '状态/换装变体必须由定稿编辑源派生',
    );
    expect(byName.get('run_node')?.description).toContain('状态/换装变体必须由定稿编辑源派生');
    expect(byName.get('apply_canvas_operations')?.description).toContain(
      '按 imageEditSource 的固定 assetId@version 把该来源投影成资产源',
    );
    expect(byName.get('run_node')?.description).toContain('pin 与来源节点最新成功结果不一致');
    expect(byName.get('run_node')?.description).toContain(
      '创建或修改图片节点时必须核对节点引用图片',
    );
    expect(byName.get('apply_canvas_operations')?.description).toContain(
      '参考图输入边优先直连原生成节点',
    );
    expect(byName.get('run_node')?.description).toContain('参考图输入边优先直连原生成节点');
    expect(byName.get('apply_canvas_operations')?.description).toContain('delete_node');
    expect(byName.get('apply_canvas_operations')?.description).toContain('upsert_group');
    expect(byName.get('apply_canvas_operations')?.description).toContain('同剧人物画风统一');
    expect(byName.get('run_node')?.description).toContain('同剧人物画风统一');
    for (const name of ['apply_canvas_operations', 'run_node']) {
      const description = byName.get(name)!.description;
      expect(description).toContain('本项目已确认女主的固定版本及其可见风格规格');
      expect(description).toContain('所有角色');
      expect(description).toContain('不自动绑定为其他角色的身份输入');
      expect(description).toContain('visualStyleReview.nodes');
      expect(description).toContain('不会读取图片字节');
      expect(description).not.toContain('男性默认沿用女主同款画风');
    }
    expect(byName.get('apply_canvas_operations')?.description).toContain('update_node');
    expect(byName.get('run_node')?.description).toContain('idempotencyKey');
    expect(byName.get('apply_canvas_operations')?.description).toContain('不是验证或测试环境');
    expect(byName.get('apply_canvas_operations')?.description).toContain('3D CG / 2.5D CG');
    expect(byName.get('apply_canvas_operations')?.description).toContain('禁止默认退回手绘平涂');
    expect(byName.get('apply_canvas_operations')?.description).toContain(
      '生成人物定妆图或人物参考图时',
    );
    const layout = byName.get('apply_canvas_operations')!.description;
    expect(layout).toContain('左侧为唯一正面大幅肖像，从头顶至胸口');
    expect(layout).toContain('按约 40%/30%/30% 起稿');
    expect(layout).toContain('中间为不带头部的正面穿着栏，正面沿衣料肩线水平裁切');
    expect(layout).toContain('肩线以上整块为纯白');
    expect(layout).toContain('最右为带完整头部的正后方穿着栏');
    expect(layout).toContain('新图不再产出侧面');
    expect(layout).toContain('正面栏沿肩线裁切后保持同尺度');
    expect(layout).toContain('鞋底基线对齐');
    expect(layout).toContain('更换角色或服装时，只替换该角色身份');
    expect(layout).toContain('纯白纯色背景（#FFFFFF）');
    expect(layout).not.toContain('右侧 60% 全高均分正面、90°侧面、背面三栏');
    expect(byName.get('apply_canvas_operations')?.description).toContain('双手自然垂放于身侧');
    expect(byName.get('apply_canvas_operations')?.description).toContain(
      '只改 mention 或只改边都视为未完成',
    );
    expect(byName.get('run_node')?.description).toContain('只改 mention 或只改边都视为未完成');
    expect(byName.get('apply_canvas_operations')?.description).toContain(
      '视频参考边的顺序必须与【固定资产】顺序一致',
    );
    expect(byName.get('apply_canvas_operations')?.description).toContain('不得出现重复 order');
    expect(byName.get('run_node')?.description).toContain(
      '视频参考边的顺序必须与【固定资产】顺序一致',
    );
    expect(byName.get('run_node')?.description).toContain('新图不再产出侧面');
    expect(byName.get('apply_canvas_operations')?.description).toContain('人体比例自然协调');
    expect(byName.get('apply_canvas_operations')?.description).toContain(
      '不另设材质球或服饰样本区',
    );
    expect(byName.get('apply_canvas_operations')?.description).toContain('颜色清晰、有层次');
    expect(byName.get('apply_canvas_operations')?.description).toContain('纯白纯色背景（#FFFFFF）');
    const edit = byName.get('apply_canvas_operations')!.description;
    expect(edit).toContain('图片 mention＋一个空格＋姓名');
    expect(edit).toContain('先放 promptDocument 图片 mention 块');
    expect(edit).toContain('图片 mention 必须 inline:true');
    expect(edit).toContain('不设 executionOnly');
    expect(edit).toContain('兼容既有“姓名＋一个空格＋图片 mention”的相邻结构');
    expect(edit).toContain('不为调换顺序重复插入姓名');
    expect(edit).toContain('姓名已由相邻 text 块写出时不设置 entityName');
    expect(edit).toContain('每项素材/固定版本/用途只在【固定资产】绑定一次');
    expect(edit).toContain('镜头正文只使用稳定人物名、场景名和剧情道具名');
    expect(edit).not.toContain('跨镜可各自再挂');
    expect(edit).not.toContain('保留具体清单：禁止多指');
    expect(edit).toContain('minimax-h3-1 自动使用 H3 的 <Picture N>');
    expect(edit).toContain('重复 mention 复用同一编号和发送项');
    expect(edit).toContain('不同版本或用途保持独立');
    expect(edit).not.toContain('minimax-h3-1 使用通用 Image N');
    expect(edit).toContain('属于预览、提交或外部裸文本的输出语法');
    expect(edit).toContain('画布编辑态不手写');
    expect(edit).toContain('【固定资产】→【视频生成风格类型】→连续时间段正文');
    expect(edit).toContain('仅当用户明确要求 H3 原生协议导出时');
    expect(edit).toContain('当前画布不会自动把图片或人物外观转换成 <Subject N> 定义');
    expect(edit).toContain('批量写入后必须逐节点打开“查看真实提示词”');
    expect(edit).not.toContain('H3 把角色外观写进');
    expect(edit).not.toContain('只适用于不经过 promptDocument 的手写文本');
    expect(byName.get('run_node')?.description).toContain('禁止为验证');
    expect(byName.get('get_run')?.description).toContain('list_project_runs');
    expect(edit).toContain('跨 EP 复用已有参考图');
    expect(edit).toContain('新剧本的参考图全部新生成');
    expect(edit).toContain('开工前完整阅读适用技能（硬门禁）');
    expect(edit).toContain('无法归属本剧本资产台账的图片');
    expect(edit).toContain('在 data.imageEditSource 写 sourceNodeId、assetId 与 version');
    expect(edit).toContain('成图用 get_image 对照原图核对脸部未变');
    expect(byName.get('run_node')?.description).toContain('开工前完整阅读适用技能（硬门禁）');
    expect(byName.get('run_node')?.description).toContain('本项目已验收登记的角色图不重新生成');
    expect(byName.get('list_prompt_skills')?.description).toContain(
      '选定后必须用 get_prompt_skill 读取完整指令',
    );
    expect(byName.get('get_prompt_skill')?.description).toContain(
      '必须读取并遵守完整 instruction 后才开始创作',
    );
    expect(edit).toContain('从本段分镜列出每位出场角色、每个场景及关键道具');
    expect(edit).toContain('实际画布 assetId@assetVersion');
    expect(edit).toContain('只有一张无关图片或只在文字中提到素材不算覆盖');
    expect(byName.get('run_node')?.description).toContain('禁止纯文字视频生成');
    expect(byName.get('run_node')?.description).toContain('当前运行时只检查是否至少存在图片引用');
    expect(byName.get('run_node')?.description).toContain('逐项判定对应关系');
    expect(edit).toContain('node.data.assetId 填候选素材 ID');
    expect(edit).toContain('create_node 操作顶层 assetVersion 填 get_image 已核实的版本');
    expect(edit).toContain('服务端据此生成固定版本 contentUrl');
    expect(edit).toContain('素材校验只覆盖本批新增或改绑的引用');
    expect(edit).toContain('确认没有可用候选或可恢复备份后才补图');
    expect(edit).toContain('用户明确要求从空白重做时，不把无关素材搜索设为生成门槛');
    expect(edit).toContain('候选身份、用途或版本不明确时暂停并报告');
    expect(edit).toContain('MCP 不执行自动图像语义匹配');
    expect(byName.get('run_node')?.description).toContain('固定版本优先');
    expect(byName.get('run_node')?.description).toContain('不调用 list_assets 重查');
    expect(byName.get('run_node')?.description).toContain('复用完全相同的 assetId@assetVersion');
    expect(byName.get('run_node')?.description).toContain('MCP 不执行自动图像语义匹配');
    expect(edit).toContain('禁止为已有生成节点重复新建 source 节点');
    expect(edit).toContain(
      '仅当画布上完全没有持有该版本的节点时，才创建 source 节点：node.data.assetId 填候选素材 ID',
    );
  });

  it('模型选择与写入运行说明传达默认引擎、完整阅读和逐镜连续性规则', () => {
    const byName = new Map(canvasAgentTools().map((tool) => [tool.name, tool]));
    for (const name of ['list_models', 'apply_canvas_operations', 'run_node']) {
      const description = byName.get(name)!.description;
      expect(description).toContain('两者均未指定时默认 Seedance 2.5');
      expect(description).toContain('用户当次明确指定优先，其次沿用项目已确认的引擎');
      expect(description).toContain('不视为用户或项目确认');
      expect(description).toContain('存在引擎冲突或默认不可用时，先询问用户再写入或运行');
    }
    for (const name of ['apply_canvas_operations', 'run_node']) {
      const description = byName.get(name)!.description;
      expect(description).toContain('写入或修改创作节点、提示词、模型配置以及运行生成前');
      expect(description).toContain('完整读取本次适用的技能全文及对应引擎模板');
      expect(description).toContain('只读查询完成前置发现');
      expect(description).toContain('每项素材/固定版本/用途只在【固定资产】绑定一次');
      expect(description).toContain('时间段正文中对白引号「…」之外每一次出现已绑定固定资产名称');
      expect(description).toContain('都必须紧贴前置同一素材的 inline mention');
      expect(description).toContain('不得漏插任意一次');
      expect(description).toContain('mention 后必须保留原名');
      expect(description).toContain('资源与名称共存');
      expect(description).toContain('按资产去重、不重复发送');
      expect(description).toContain('随后直接写“0–3秒：画面、动作、对白、声音……”');
      expect(description).toContain('其时间轴必须从 00:00（0 秒）起算');
      expect(description).toContain('禁止把整集累计时间码');
      expect(description).toContain('不增加【分镜】、【镜头N】、【时间】或【镜头】包装');
      expect(description).toContain('内部剧本和分镜脚本的编号不受影响');
      expect(description).toContain('不宣称所有引擎的官方指南一律禁用镜号');
      expect(description).toContain('六字段及 [Shot N] 标签；它们不进入默认画布稿');
      expect(description).not.toContain('【固定资产】→【视频生成风格类型】→【分镜】');
      expect(description).not.toContain('【镜头N】/【时间】/【镜头】/正文/【连续性】');
      expect(description).toContain('每镜只写一个【连续性】承接：…；切出：…；风险：…字段');
      expect(description).toContain('左右手/持物及相关声光与对白进度');
      expect(description).toContain('风险按本镜实际需要填写，无则省略');
      expect(description).not.toContain('跨镜可各自再挂');
      expect(description).not.toContain('保留具体清单：禁止多指');
      expect(description).toContain('实际图片 mention＋一个空格＋人物占位图');
      expect(description).toContain('固定 assetId/assetVersion');
      expect(description).toContain('来源节点只连到该视频的 input:referenceImage');
      expect(description).toContain('明确用途为构图/空间参考');
      expect(description).toContain('只参考站位、朝向、轴线和动作方向');
      expect(description).toContain('姓名标签对应提示词中的同名角色');
      expect(description).toContain('角色身份/外形/服装以各自正式人物参考图为准');
      expect(description).toContain('生成视频不得复现姓名、箭头、轴线或图例');
      expect(description).toContain('中性人形仅表示空间位置，不把它计为人物身份、场景或道具参考');
      expect(description).toContain('人物占位图统一使用画布图片生成节点制作');
      expect(description).toContain('每个视频节点必须有自己的占位图生成节点和唯一固定占位图资产');
      expect(description).toContain('一个占位图节点及其资产只能绑定一个视频节点');
      expect(description).toContain('同一视频节点重跑继续使用自己的固定占位图');
      expect(description).toContain(
        '每张图各自在对应视频【固定资产】中使用“实际图片 mention＋一个空格＋人物占位图”引用一次',
      );
      expect(description).toContain('角色、场景和道具等常规参考图仍按项目台账复用');
      expect(description).toContain(
        '依据同版分镜与轴线和已确认场景，生成清晰的俯视/正交空间调度图',
      );
      expect(description).toContain('验收并登记固定 assetId@version');
      expect(description).toContain('不把本地制作后上传写为默认流程');
      expect(description).toContain('待画布图片节点生成/验收的缺口，不伪造绑定');
      expect(description).toContain('不把字面 @图片 当作真实引用');
    }
  });

  it('工具清单与执行入口共用同一份 schema', () => {
    expect(canvasAgentTools().map((tool) => tool.name)).toEqual([
      'get_canvas',
      'list_assets',
      'list_models',
      'get_image',
      'create_asset_share_link',
      'apply_canvas_operations',
      'run_node',
      'get_run',
      'cancel_run',
      'list_project_runs',
      'list_prompt_skills',
      'get_prompt_skill',
    ]);
  });

  it('模型、编辑和生成工具把数量接受权交给上游，禁止 Agent 为凑上限删引用', () => {
    const byName = new Map(canvasAgentTools().map((tool) => [tool.name, tool]));
    for (const name of ['list_models', 'apply_canvas_operations', 'run_node']) {
      expect(byName.get(name)?.description).toContain('参考素材数量及是否接受由上游决定');
      expect(byName.get(name)?.description).toContain('画布不按模型目录中的数量上限拦截');
      expect(byName.get(name)?.description).toContain('擅自删减引用');
    }
    const edit = byName.get('apply_canvas_operations')!.description;
    expect(edit).toContain('不把无关备用节点一起接入');
    expect(edit).toContain('没有提示词不等于无用');
    expect(edit).toContain('mention/resourceRefs 的固定版本和用途');
    expect(edit).toContain('重复连接幂等、固定版本及用途去重、文件可读性校验和实际发送素材清单');
  });

  it('MCP 初始化直接传达同一数量政策，读取说明不调用生成执行器', async () => {
    const app = Fastify({ logger: false });
    const execute = vi.fn(async () => ({}));
    registerCanvasMcp(app, { tools: canvasAgentTools(), execute });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/projects/synthetic-policy/mcp',
        headers: { accept: 'application/json, text/event-stream' },
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: LATEST_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'reference-policy-test', version: '1.0.0' },
          },
        },
      });
      expect(response.statusCode).toBe(200);
      const instructions = response.json().result.instructions as string;
      expect(instructions).toContain('参考素材数量及是否接受由上游决定');
      expect(instructions).toContain('创建或修改图片节点时必须核对节点引用图片');
      expect(instructions).toContain('不得只在文字里写素材名而不连线');
      expect(instructions).toContain('画布不按模型目录中的数量上限拦截');
      expect(instructions).toContain('Agent 不得为了凑上限擅自删减引用');
      expect(instructions).toContain('不把无关备用节点一起接入');
      expect(instructions).toContain('没有提示词不等于无用');
      expect(instructions).toContain('并同步核对 mention/resourceRefs 的固定版本和用途');
      expect(instructions).toContain('参考图已承载脸型、发型、服饰等静态外观');
      expect(instructions).toContain('镜头正文仍须保留本镜的动作、可见表情、持物、起始状态和末态');
      expect(instructions).toContain('两者均未指定时默认 Seedance 2.5');
      expect(instructions).toContain('每镜只写一个【连续性】承接：…；切出：…；风险：…字段');
      expect(instructions).not.toContain('保留具体清单：禁止多指');
      expect(instructions).toContain('按实际渠道冻结契约和真实发送顺序渲染编号');
      expect(instructions).toContain('历史写法或缺失素材逐项单列');
      expect(instructions).toContain('所有视频引擎共用人物风格与参考图规则');
      expect(instructions).toContain('缺图时先用图片节点制作人物、场景参考图');
      expect(instructions).toContain('【固定资产】→【视频生成风格类型】→连续时间段正文');
      expect(instructions).toContain('随后直接写“0–3秒：画面、动作、对白、声音……”');
      expect(instructions).toContain('实际图片 mention＋一个空格＋人物占位图');
      expect(instructions).toContain('本项目已确认女主的固定版本及其可见风格规格');
      expect(instructions).toContain('visualStyleReview.nodes');
      expect(instructions).toContain('程序不自动识别女主或完成视觉匹配');
      expect(instructions).toContain('姓名是唯一人物映射依据');
      expect(instructions).toContain('中性人形仅表示空间位置');
      expect(instructions).toContain('生成视频不得复现姓名、箭头、轴线或图例');
      expect(instructions).not.toContain('【固定资产】→【视频生成风格类型】→【分镜】');
      expect(instructions).toContain('仅当用户明确要求 H3 原生协议导出时');
      expect(instructions).not.toContain('H3 把角色外观写进');
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('运行查询把筛选和游标交给授权项目路由，并保留分页信息', async () => {
    const page = { runs: [{ id: 'newest-run' }], hasMore: true, nextCursor: 'next-page' };
    const invoke = vi.fn(async () => page);
    const context = { projectId: 'project/one', invoke };
    expect(await executeCanvasTool('list_project_runs', {}, context)).toEqual({
      ...page,
      projectId: 'project/one',
    });
    expect(invoke).toHaveBeenLastCalledWith('GET', '/v1/projects/project%2Fone/runs?limit=20');
    await executeCanvasTool(
      'list_project_runs',
      { limit: 50, nodeId: 'node & one', cursor: 'opaque_cursor' },
      context,
    );
    expect(invoke).toHaveBeenLastCalledWith(
      'GET',
      '/v1/projects/project%2Fone/runs?limit=50&nodeId=node+%26+one&cursor=opaque_cursor',
    );
    const description = canvasAgentTools().find(
      (tool) => tool.name === 'list_project_runs',
    )!.description;
    expect(description).toContain('最新优先');
    expect(description).toContain('nextCursor');
  });

  it.each([{ limit: 51 }, { nodeId: '' }, { cursor: '' }, { projectId: 'foreign' }])(
    '运行列表拒绝无效参数或扩大项目范围 %j',
    async (args) => {
      const invoke = vi.fn(async () => ({ runs: [] }));
      await expect(
        executeCanvasTool('list_project_runs', args, { projectId: 'project', invoke }),
      ).rejects.toMatchObject({ code: 'invalid_arguments' });
      expect(invoke).not.toHaveBeenCalled();
    },
  );
});

describe('画布 MCP 视频参考与人物风格边界', () => {
  const video: CanvasDocument['nodes'][number] = {
    id: 'video',
    type: 'video',
    position: { x: 0, y: 0 },
    data: {
      label: '合成视频',
      mediaType: 'video',
      mode: 'generate',
      prompt: '3D CG 角色在门口转身，动作连续',
      parameters: { duration: 30, resolution: '768p' },
    },
  };
  const image: CanvasDocument['nodes'][number] = {
    id: 'image',
    type: 'image',
    position: { x: 0, y: 0 },
    data: {
      label: '合成角色参考',
      mediaType: 'image',
      mode: 'generate',
      prompt: '适度风格化的 3D CG 角色定妆图，纯白背景',
    },
  };
  const canvas = (
    nodes: CanvasDocument['nodes'],
    edges: CanvasDocument['edges'] = [],
  ): CanvasDocument => ({ revision: 1, nodes, edges });
  const contextFor = (document: CanvasDocument) => {
    const invoke = vi.fn(async (method: string, _path: string) =>
      method === 'GET' ? { canvas: document } : { run: { id: 'synthetic-run' } },
    );
    const readBaselineVersion = vi.fn(async (assetId: string, version: number) => ({
      assetId,
      version,
      mediaType: 'image',
      sizeBytes: 100,
    }));
    return { projectId: 'synthetic-project', invoke, readBaselineVersion };
  };
  const run = { nodeId: 'video', revision: 1, idempotencyKey: 'synthetic-key' };
  const reviewFor = (document: CanvasDocument) => ({
    baseline: { assetId: 'synthetic-image', version: 1 },
    style: {
      rendering: '国漫审美的写实向 3D CG',
      facialStylization: '柔和转折的半写实五官',
      skinAndMakeup: '通透柔润的皮肤与轻妆',
      hairAndFabric: '细密发丝与清楚织物纹理',
      materialAndLighting: '柔顺明暗过渡与细腻材质层次',
    },
    nodes: document.nodes
      .filter((node) => node.data.mode === 'generate')
      .map((node) => ({
        nodeId: node.id,
        scope: 'characters',
        matchesBaseline: true,
        preservesIdentity: true,
      })),
  });

  it.each(['真实人体比例', '非真人实拍', 'photoreal human skin', 'not live-action realism'])(
    '图片和视频提示词写入拒绝受限人物表述：%s',
    async (phrase) => {
      for (const mediaType of ['image', 'video'] as const) {
        const context = contextFor(canvas([]));
        await expect(
          executeCanvasTool(
            'apply_canvas_operations',
            {
              revision: 0,
              operations: [
                {
                  type: 'create_node',
                  node: {
                    id: 'new',
                    type: mediaType,
                    position: { x: 0, y: 0 },
                    data: { label: '合成', mediaType, mode: 'generate', prompt: phrase },
                  },
                },
              ],
            },
            context,
          ),
        ).rejects.toMatchObject({
          code: 'restricted_person_style',
          message: expect.not.stringContaining(phrase),
        });
        expect(context.invoke).not.toHaveBeenCalled();
      }
    },
  );

  it('正向 CG 图片与视频草稿可保存，模型参数不成为额外写入门槛', async () => {
    const context = contextFor(canvas([]));
    await executeCanvasTool(
      'apply_canvas_operations',
      {
        revision: 0,
        operations: [
          { type: 'create_node', node: image },
          { type: 'create_node', node: video },
        ],
      },
      context,
    );
    expect(context.invoke).toHaveBeenCalledTimes(1);
    expect(context.invoke).toHaveBeenCalledWith(
      'POST',
      expect.stringContaining('/canvas/operations'),
      expect.any(Object),
    );
  });

  it('更新视频的结构化或参数提示词也拒绝受限表述，旧节点读取仍可用', async () => {
    const context = contextFor(canvas([video]));
    await expect(
      executeCanvasTool(
        'apply_canvas_operations',
        {
          revision: 1,
          operations: [
            {
              type: 'update_node',
              nodeId: 'video',
              data: {
                promptDocument: { version: 1, blocks: [{ type: 'text', text: '仿真人角色' }] },
              },
            },
          ],
        },
        context,
      ),
    ).rejects.toMatchObject({ code: 'restricted_person_style' });
    expect(context.invoke).toHaveBeenCalledTimes(1);
    expect(context.invoke).toHaveBeenCalledWith('GET', expect.stringContaining('/canvas'));

    await expect(
      executeCanvasTool(
        'apply_canvas_operations',
        {
          revision: 1,
          operations: [
            {
              type: 'update_node',
              nodeId: 'video',
              data: { parameters: { negativePrompt: '真人脸模' } },
            },
          ],
        },
        context,
      ),
    ).rejects.toMatchObject({ code: 'restricted_person_style' });
    expect(
      ((await executeCanvasTool('get_canvas', {}, context)) as { canvas: CanvasDocument }).canvas,
    ).toEqual(canvas([video]));
  });

  it('图片没有显式提示词时，更新后成为回退提示词的标题也受拦截', async () => {
    const bareImage: CanvasDocument['nodes'][number] = {
      ...image,
      data: { label: '合成图片', mediaType: 'image', mode: 'generate' },
    };
    const context = contextFor(canvas([bareImage]));
    await expect(
      executeCanvasTool(
        'apply_canvas_operations',
        {
          revision: 1,
          operations: [{ type: 'update_node', nodeId: 'image', data: { label: '真人角色图' } }],
        },
        context,
      ),
    ).rejects.toMatchObject({ code: 'restricted_person_style' });
    expect(context.invoke).toHaveBeenCalledTimes(1);
  });

  it('纯文字视频运行拒绝，且不提交生成', async () => {
    const context = contextFor(canvas([video]));
    await expect(executeCanvasTool('run_node', run, context)).rejects.toMatchObject({
      code: 'image_reference_required',
    });
    expect(context.invoke).toHaveBeenCalledTimes(1);
  });

  it('固定版本图像引用和启用的上游图片节点均允许视频运行', async () => {
    const mentioned = {
      ...video,
      data: {
        ...video.data,
        promptDocument: {
          version: 1 as const,
          blocks: [
            { type: 'text' as const, text: '角色 ' },
            {
              type: 'mention' as const,
              mentionId: 'face',
              assetId: 'synthetic-image',
              assetVersion: 1,
              mediaType: 'image' as const,
              label: '角色图',
              inline: true as const,
            },
          ],
        },
      },
    };
    const edge = {
      id: 'image-to-video',
      sourceNodeId: 'image',
      targetNodeId: 'video',
      sourceHandle: 'output:image',
      targetHandle: 'input:referenceImage',
      order: 0,
    };
    const attached: CanvasDocument['nodes'][number] = {
      ...video,
      data: {
        ...video.data,
        resourceRefs: [
          {
            id: 'face',
            assetId: 'synthetic-image',
            assetVersion: 1,
            mediaType: 'image',
            name: '角色图',
            attached: true,
          },
        ],
      },
    };
    const fixedSource: CanvasDocument['nodes'][number] = {
      ...image,
      data: {
        label: '合成固定图片',
        mediaType: 'image',
        mode: 'source',
        assetId: 'synthetic-image',
        contentUrl: '/v1/assets/synthetic-image/versions/1/content',
      },
    };
    for (const document of [
      canvas([mentioned]),
      canvas([attached]),
      canvas([image, video], [edge]),
      canvas([fixedSource, video], [edge]),
    ]) {
      const context = contextFor(document);
      await executeCanvasTool(
        'run_node',
        { ...run, visualStyleReview: reviewFor(document) },
        context,
      );
      expect(context.invoke).toHaveBeenLastCalledWith(
        'POST',
        '/v1/nodes/video/runs',
        expect.any(Object),
      );
    }
    const disabled = contextFor(
      canvas([{ ...image, data: { ...image.data, enabled: false } }, video], [edge]),
    );
    await expect(executeCanvasTool('run_node', run, disabled)).rejects.toMatchObject({
      code: 'image_reference_required',
    });
  });

  it.each(['videoPromptPrefix', 'videoPromptSuffix'])('视频运行也检查独立的 %s', async (field) => {
    const context = contextFor(
      canvas([{ ...video, data: { ...video.data, [field]: '真实人体' } }]),
    );
    await expect(executeCanvasTool('run_node', run, context)).rejects.toMatchObject({
      code: 'restricted_person_style',
    });
    expect(context.invoke).toHaveBeenCalledTimes(1);
  });

  it('生成图片参考本身可以运行，受限旧提示词则在运行时拦截', async () => {
    const context = contextFor(canvas([image]));
    await executeCanvasTool(
      'run_node',
      { ...run, nodeId: 'image', visualStyleReview: reviewFor(canvas([image])) },
      context,
    );
    expect(context.invoke).toHaveBeenLastCalledWith(
      'POST',
      '/v1/nodes/image/runs',
      expect.any(Object),
    );

    const restricted = contextFor(
      canvas(
        [{ ...video, data: { ...video.data, prompt: '真实人体' } }, image],
        [
          {
            id: 'image-to-video',
            sourceNodeId: 'image',
            targetNodeId: 'video',
            sourceHandle: 'output:image',
            targetHandle: 'input:referenceImage',
            order: 0,
          },
        ],
      ),
    );
    await expect(executeCanvasTool('run_node', run, restricted)).rejects.toMatchObject({
      code: 'restricted_person_style',
    });
    expect(restricted.invoke).toHaveBeenCalledTimes(1);

    const fallbackTitle = contextFor(
      canvas([
        {
          ...image,
          data: { label: '真人角色图', mediaType: 'image', mode: 'generate' },
        },
      ]),
    );
    await expect(
      executeCanvasTool('run_node', { ...run, nodeId: 'image' }, fallbackTitle),
    ).rejects.toMatchObject({ code: 'restricted_person_style' });
  });
});
