import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import {
  CanvasMcpToolError,
  registerCanvasMcp,
  type CanvasMcpOptions,
  type CanvasMcpTool,
} from './canvas-mcp';

const tools: CanvasMcpTool[] = [
  {
    name: 'inspect_canvas',
    description: '读取合成画布内容',
    inputSchema: {
      type: 'object',
      properties: { label: { type: 'string' } },
      required: ['label'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
];
const apps: FastifyInstance[] = [];
const clients: Client[] = [];

/** 仅监听随机本机端口，执行器与项目均为合成数据，不使用真实鉴权或画布存储。 */
async function fixture(
  execute: CanvasMcpOptions['execute'] = async (_request, name, args) => ({ name, args }),
) {
  const app = Fastify({ logger: false });
  apps.push(app);
  app.addHook('onRequest', async (_request, reply) => {
    reply.header('x-fixture-host-header', 'preserved');
  });
  registerCanvasMcp(app, { tools, execute });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const url = new URL('/v1/projects/project-a/mcp', address);
  return {
    app,
    url,
    async post(body: unknown, headers: Record<string, string> = {}, target = url) {
      return fetch(target, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
          ...headers,
        },
        body: JSON.stringify(body),
      });
    },
    async client() {
      const client = new Client({ name: 'canvas-protocol-test', version: '1.0.0' });
      clients.push(client);
      const transport = new StreamableHTTPClientTransport(url);
      await client.connect(transport);
      return { client, transport };
    },
  };
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('画布无状态 Streamable HTTP MCP', () => {
  it('官方 Client 完成初始化、工具发现与调用，返回文本与结构化结果且不建立服务端会话', async () => {
    const f = await fixture();
    const { client, transport } = await f.client();
    expect(client.getServerVersion()).toEqual({ name: 'multimodal-canvas', version: '1.0.0' });
    expect(client.getServerCapabilities()).toMatchObject({ tools: { listChanged: false } });
    expect(client.getInstructions()).toContain('run_node 必须携带唯一幂等键');
    expect(client.getInstructions()).toContain('videoPromptPrefix 和 videoPromptSuffix');
    expect(client.getInstructions()).toContain('本项目已确认女主的固定版本及其可见风格规格');
    expect(client.getInstructions()).toContain('visualStyleReview.nodes');
    expect(client.getInstructions()).toContain('不自动绑定为其他角色的身份输入');
    expect(client.getInstructions()).toContain('不会读取图片字节');
    expect(client.getInstructions()).toContain('每条明确生成命令只生成一次');
    expect(client.getInstructions()).toContain('variant:original');
    expect(client.getInstructions()).toContain('素材交付默认使用 create_asset_share_link');
    expect(client.getInstructions()).toContain('不默认嵌图');
    expect(client.getInstructions()).toContain('不下载或另存本地');
    expect(client.getInstructions()).toContain('不另设画布审核、批准记录或审核按钮');
    expect(client.getInstructions()).toContain('不自动重试');
    expect(client.getInstructions()).not.toContain('generation_approval_required');
    expect(client.getInstructions()).not.toContain('首次生成＋最多一次重试');
    expect(client.getInstructions()).toContain(
      'create_node 的显示尺寸写在 node.width / node.height',
    );
    expect(client.getInstructions()).toContain('按 data.parameters.aspectRatio 推导长方形卡片');
    expect(client.getInstructions()).toContain(
      '省略时有源节点优先在源节点右侧就近按思维导图对称展开',
    );
    expect(client.getInstructions()).toContain(
      '保留水平 16px 与含外置顶栏的 44px 垂直间距（视觉净边距 16px）',
    );
    expect(client.getInstructions()).toContain('素材引用与连线必须双写');
    expect(client.getInstructions()).toContain('创建或修改图片节点时必须核对节点引用图片');
    expect(client.getInstructions()).toContain('串角、串版本、串项目均为错误引用');
    expect(client.getInstructions()).toContain('状态/换装变体必须由定稿编辑源派生');
    expect(client.getInstructions()).toContain('不得用纯文字 text-to-image 重画人物');
    expect(client.getInstructions()).toContain(
      '按 imageEditSource 的固定 assetId@version 把该来源投影成资产源',
    );
    expect(client.getInstructions()).toContain('pin 与来源节点最新成功结果不一致');
    expect(client.getInstructions()).toContain('视频参考边的顺序必须与【固定资产】顺序一致');
    expect(client.getInstructions()).toContain('图片1 必须对应固定资产第 1 行');
    expect(client.getInstructions()).toContain('边 order 是目标节点的全局顺序');
    expect(client.getInstructions()).toContain('参考图输入边优先直连原生成节点');
    expect(client.getInstructions()).toContain('同剧人物画风统一');
    expect(client.getInstructions()).toContain('编辑段或整集的最后一个镜头不写【连续性】');
    expect(client.getInstructions()).toContain('data.prompt 与 promptDocument 必须同步');
    expect(client.getInstructions()).toContain('新图不再产出侧面');
    expect(client.getInstructions()).toContain('双手自然垂放于身侧');
    expect(client.getInstructions()).toContain('只改 mention 或只改边都视为未完成');
    expect(client.getInstructions()).toContain(
      '时间段正文中对白引号「…」之外每一次出现已绑定固定资产名称',
    );
    expect(client.getInstructions()).toContain('都必须紧贴前置同一素材的 inline mention');
    expect(client.getInstructions()).toContain('不得漏插任意一次');
    expect(client.getInstructions()).toContain('mention 后必须保留原名');
    expect(client.getInstructions()).toContain('资源与名称共存');
    expect(client.getInstructions()).toContain('update_node');
    expect(client.getInstructions()).toContain('默认采用国漫审美的写实向 3D CG');
    expect(client.getInstructions()).toContain('2.5D CG 仅按用户明确要求或项目已定画风选用');
    expect(client.getInstructions()).toContain('所有视频引擎共用人物风格与参考图规则');
    expect(client.getInstructions()).toContain('缺图时先用图片节点制作人物、场景参考图');
    expect(client.getInstructions()).toContain('已知本项目素材的 assetId@version 时');
    expect(client.getInstructions()).toContain('不调用 list_assets 重查');
    expect(client.getInstructions()).toContain('找到并核验匹配候选即停止');
    expect(client.getInstructions()).toContain(
      '客户端预览被拦、分享链接异常或画布节点被删，不等于素材不可读',
    );
    expect(client.getInstructions()).toContain('文件复用搜索只查当前画布上的节点');
    expect(client.getInstructions()).toContain('不搜索侧边栏资源库、项目素材库或整个个人资源库');
    expect(client.getInstructions()).toContain('不自动转查侧边栏，也不自动生成');
    expect(client.getInstructions()).toContain('按节点名称、ID、项目资产台账身份/变体及用途筛选');
    expect(client.getInstructions()).toContain('再用 get_image 查看候选的指定版本');
    expect(client.getInstructions()).toContain('复用完全相同的 assetId@assetVersion');
    expect(client.getInstructions()).toContain('禁止为已有生成节点重复新建 source 节点');
    expect(client.getInstructions()).toContain(
      '仅当画布上完全没有持有该版本的节点时，才创建 source 节点：node.data.assetId 填候选素材 ID',
    );
    expect(client.getInstructions()).toContain('node.data.assetId 填候选素材 ID');
    expect(client.getInstructions()).toContain(
      'create_node 操作顶层 assetVersion 填 get_image 已核实版本',
    );
    expect(client.getInstructions()).toContain('服务端据此生成对应固定版本 contentUrl');
    expect(client.getInstructions()).toContain('确认没有可用候选或可恢复备份后才补图');
    expect(client.getInstructions()).toContain(
      '用户明确要求从空白重做时，不把无关素材搜索设为生成门槛',
    );
    expect(client.getInstructions()).toContain('候选身份、用途或版本不明确时暂停并报告');
    expect(client.getInstructions()).toContain('MCP 不执行自动图像语义匹配');
    expect(client.getInstructions()).toContain('开工前完整阅读适用技能（硬门禁）');
    expect(client.getInstructions()).toContain(
      '写入或修改创作节点、提示词、模型配置以及运行生成前',
    );
    expect(client.getInstructions()).toContain('完整读取本次适用的技能全文及对应引擎模板');
    expect(client.getInstructions()).toContain('只读查询完成前置发现');
    expect(client.getInstructions()).toContain('两者均未指定时默认 Seedance 2.5');
    expect(client.getInstructions()).toContain('用户当次明确指定优先，其次沿用项目已确认的引擎');
    expect(client.getInstructions()).toContain('不视为用户或项目确认');
    expect(client.getInstructions()).toContain(
      '存在引擎冲突或默认不可用时，先询问用户再写入或运行',
    );
    expect(client.getInstructions()).toContain('用 get_prompt_skill 读取完整 instruction');
    expect(client.getInstructions()).toContain(
      '未读完不得用 apply_canvas_operations 写入创作提示词，也不得 run_node',
    );
    expect(client.getInstructions()).toContain('用户说“图片”而类型不明');
    expect(client.getInstructions()).toContain(
      '每个新剧本/新项目的人物、场景、道具参考图都为本项目新生成',
    );
    expect(client.getInstructions()).toContain('同一项目内同一角色和场景跨 EP 复用已有图');
    expect(client.getInstructions()).toContain('本项目已验收登记的角色图不重新生成');
    expect(client.getInstructions()).toContain('把原图来源节点连到 input:imageEdit');
    expect(client.getInstructions()).toContain('不得借换装用纯文字重新生成整个人物');
    expect(client.getInstructions()).toContain('【固定资产】→【视频生成风格类型】→连续时间段正文');
    expect(client.getInstructions()).toContain('仅当用户明确要求 H3 原生协议导出时');
    expect(client.getInstructions()).toContain('禁止默认退回手绘平涂');
    expect(client.getInstructions()).toContain('生成人物定妆图或人物参考图时');
    expect(client.getInstructions()).toContain('左侧为唯一正面大幅肖像');
    expect(client.getInstructions()).toContain('中间为不带头部的正面穿着栏');
    expect(client.getInstructions()).toContain('正面沿衣料肩线水平裁切');
    expect(client.getInstructions()).toContain('肩线以上整块为纯白');
    expect(client.getInstructions()).toContain('最右为带完整头部的正后方穿着栏');
    expect(client.getInstructions()).toContain('新图不再产出侧面');
    expect(client.getInstructions()).toContain('更换角色或服装时，只替换该角色身份/面部锚点');
    expect(client.getInstructions()).toContain('纵向铺满全高');
    expect(client.getInstructions()).toContain('人体比例自然协调');
    expect(client.getInstructions()).toContain('不另设材质球或服饰样本区');
    expect(client.getInstructions()).toContain('颜色清晰、有层次');
    expect(client.getInstructions()).toContain('纯白纯色背景（#FFFFFF）');
    expect(client.getInstructions()).toContain('图片 mention＋一个空格＋姓名');
    expect(client.getInstructions()).toContain('先放 promptDocument 图片 mention 块');
    expect(client.getInstructions()).toContain('兼容既有“姓名＋一个空格＋图片 mention”的相邻结构');
    expect(client.getInstructions()).toContain('每项素材/固定版本/用途只在【固定资产】绑定一次');
    expect(client.getInstructions()).toContain('镜头正文只使用稳定人物名、场景名和剧情道具名');
    expect(client.getInstructions()).toContain('随后直接写“0–3秒：画面、动作、对白、声音……”');
    expect(client.getInstructions()).toContain('其时间轴必须从 00:00（0 秒）起算');
    expect(client.getInstructions()).toContain('禁止把整集累计时间码');
    expect(client.getInstructions()).toContain('不增加【分镜】、【镜头N】、【时间】或【镜头】包装');
    expect(client.getInstructions()).toContain('内部剧本和分镜脚本的编号不受影响');
    expect(client.getInstructions()).toContain('不宣称所有引擎的官方指南一律禁用镜号');
    expect(client.getInstructions()).toContain('六字段及 [Shot N] 标签；它们不进入默认画布稿');
    expect(client.getInstructions()).not.toContain('【固定资产】→【视频生成风格类型】→【分镜】');
    expect(client.getInstructions()).not.toContain('【镜头N】/【时间】/【镜头】/正文/【连续性】');
    expect(client.getInstructions()).toContain(
      '每镜只写一个【连续性】承接：…；切出：…；风险：…字段',
    );
    expect(client.getInstructions()).toContain('左右手/持物及相关声光与对白进度');
    expect(client.getInstructions()).toContain('风险按本镜实际需要填写，无则省略');
    expect(client.getInstructions()).not.toContain('跨镜可各自再挂');
    expect(client.getInstructions()).not.toContain('保留具体清单：禁止多指');
    expect(client.getInstructions()).toContain('实际图片 mention＋一个空格＋人物占位图');
    expect(client.getInstructions()).toContain('固定 assetId/assetVersion');
    expect(client.getInstructions()).toContain('来源节点只连接到该视频节点的 input:referenceImage');
    expect(client.getInstructions()).toContain('明确用途为构图/空间参考');
    expect(client.getInstructions()).toContain('只参考站位、朝向、轴线和动作方向');
    expect(client.getInstructions()).toContain('姓名是唯一人物映射依据');
    expect(client.getInstructions()).toContain('图中每个姓名标签对应视频中的同名角色');
    expect(client.getInstructions()).toContain('角色身份/外形/服装以各自正式人物参考图为准');
    expect(client.getInstructions()).toContain('生成视频不得复现姓名、箭头、轴线或图例');
    expect(client.getInstructions()).toContain(
      '中性人形仅表示空间位置，角色身份/外形/服装以各自正式人物参考图为准',
    );
    expect(client.getInstructions()).toContain('人物占位图统一使用画布图片生成节点制作');
    expect(client.getInstructions()).toContain(
      '每个视频节点必须有自己的占位图生成节点和唯一固定占位图资产',
    );
    expect(client.getInstructions()).toContain('一个占位图生成节点及其资产只能绑定一个视频节点');
    expect(client.getInstructions()).toContain('同一视频节点重跑时继续使用该节点自己的固定占位图');
    expect(client.getInstructions()).toContain(
      '每张图在对应视频【固定资产】中使用“实际图片 mention＋一个空格＋人物占位图”只引用一次',
    );
    expect(client.getInstructions()).toContain(
      '人物占位图例外，必须每个视频节点单独生成并绑定唯一固定资产',
    );
    expect(client.getInstructions()).toContain(
      '依据同版分镜与轴线和已确认场景，生成清晰的俯视/正交空间调度图',
    );
    expect(client.getInstructions()).toContain('验收并登记固定 assetId@version');
    expect(client.getInstructions()).toContain('不把本地制作后上传写为默认流程');
    expect(client.getInstructions()).toContain('待画布图片节点生成/验收缺口，不伪造绑定');
    expect(client.getInstructions()).toContain('不把字面 @图片 当作真实引用');
    expect(client.getInstructions()).toContain('minimax-h3-1 自动使用 H3 的 <Picture N>');
    expect(client.getInstructions()).toContain('重复 mention 复用同一编号和发送项');
    expect(client.getInstructions()).toContain('不同版本或用途保持独立');
    expect(client.getInstructions()).toContain('不能为了凑本地数量上限删减 mention');
    expect(client.getInstructions()).not.toContain('minimax-h3-1 使用通用 Image N');
    expect(client.getInstructions()).toContain('属于预览、提交或外部裸文本的输出语法');
    expect(client.getInstructions()).toContain(
      '当前画布不会自动把图片或人物外观转换成 <Subject N> 定义',
    );
    expect(client.getInstructions()).toContain('批量写入后必须逐节点打开“查看真实提示词”');
    expect(client.getInstructions()).not.toContain('H3 把角色外观写进');
    expect(client.getInstructions()).not.toContain('只适用于不经过 promptDocument 的手写文本');
    expect(transport.sessionId).toBeUndefined();
    expect((await client.listTools()).tools).toEqual(tools);
    const result = await client.callTool({ name: 'inspect_canvas', arguments: { label: '示例' } });
    const expected = { name: 'inspect_canvas', args: { label: '示例' } };
    expect(result).toEqual({
      content: [{ type: 'text', text: JSON.stringify(expected) }],
      structuredContent: expected,
    });
  });

  it('初始化返回 JSON 并保留宿主响应头，通知返回 202 空响应，ping 返回 JSON-RPC 结果', async () => {
    const f = await fixture();
    const initialize = await f.post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'synthetic-harness', version: '1.0.0' },
      },
    });
    expect(initialize.status).toBe(200);
    expect(initialize.headers.get('content-type')).toContain('application/json');
    expect(initialize.headers.get('x-fixture-host-header')).toBe('preserved');
    expect(initialize.headers.get('mcp-session-id')).toBeNull();
    expect(await initialize.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: { tools: {} } },
    });
    const notified = await f.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notified.status).toBe(202);
    expect(await notified.text()).toBe('');
    const ping = await f.post({ jsonrpc: '2.0', id: 'ping-1', method: 'ping' });
    expect(await ping.json()).toEqual({ jsonrpc: '2.0', id: 'ping-1', result: {} });
  });

  it('未知方法、未知工具与无效工具参数返回协议错误，执行器不被调用', async () => {
    const execute = vi.fn<CanvasMcpOptions['execute']>();
    const f = await fixture(execute);
    const requests = [
      [{ method: 'missing/method' }, ErrorCode.MethodNotFound],
      [
        { method: 'tools/call', params: { name: 'missing_tool', arguments: {} } },
        ErrorCode.InvalidParams,
      ],
      [
        { method: 'tools/call', params: { name: 'inspect_canvas', arguments: { label: 12 } } },
        ErrorCode.InvalidParams,
      ],
      [
        {
          method: 'tools/call',
          params: { name: 'inspect_canvas', arguments: { label: '示例' }, task: {} },
        },
        ErrorCode.InvalidParams,
      ],
    ] as const;
    for (const [request, code] of requests) {
      const response = await f.post({ jsonrpc: '2.0', id: 9, ...request });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ jsonrpc: '2.0', id: 9, error: { code } });
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it('业务错误具有可识别结构，未知异常不泄露原始消息或内部栈', async () => {
    let known = true;
    const f = await fixture(async () => {
      if (known)
        throw new CanvasMcpToolError(409, 'canvas_revision_conflict', '画布版本已变化', {
          expectedRevision: 4,
        });
      throw new Error('fixture-internal-exception-detail');
    });
    const { client } = await f.client();
    const call = () => client.callTool({ name: 'inspect_canvas', arguments: { label: '示例' } });
    const conflict = await call();
    expect(conflict).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          status: 409,
          code: 'canvas_revision_conflict',
          message: '画布版本已变化',
          details: { expectedRevision: 4 },
        },
      },
    });
    known = false;
    const unexpected = await call();
    expect(unexpected).toMatchObject({
      isError: true,
      structuredContent: { error: { status: 500, code: 'tool_execution_failed' } },
    });
    expect(JSON.stringify(unexpected)).not.toContain('fixture-internal-exception-detail');
    expect(JSON.stringify(unexpected)).not.toContain('stack');
  });

  it('并发请求即使 JSON-RPC id 相同也只使用各自用户和项目上下文', async () => {
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = 0;
    const f = await fixture(async (request, _name, args) => {
      entered += 1;
      if (entered === 2) release();
      await barrier;
      return { params: request.params, actor: request.headers['x-fixture-actor'], args };
    });
    const calls = ['first', 'second'].map(async (actor) => {
      const target = new URL(`/v1/projects/${actor}/mcp`, f.url);
      const response = await f.post(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'inspect_canvas', arguments: { label: actor } },
        },
        { 'x-fixture-actor': actor },
        target,
      );
      expect(response.headers.get('mcp-session-id')).toBeNull();
      return response.json();
    });
    const results = await Promise.all(calls);
    results.forEach((result, index) => {
      const actor = ['first', 'second'][index];
      expect(result).toMatchObject({
        id: 1,
        result: {
          structuredContent: { params: { projectId: actor }, actor, args: { label: actor } },
        },
      });
    });
  });

  it.each(['GET', 'DELETE'])('%s 不创建长连接或会话，明确返回 405 与允许方法', async (method) => {
    const f = await fixture();
    const response = await fetch(f.url, { method });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
    expect(await response.json()).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32000 },
    });
  });

  it('拒绝不支持的 Accept、协议版本和无效 JSON，且不执行工具', async () => {
    const execute = vi.fn<CanvasMcpOptions['execute']>();
    const f = await fixture(execute);
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    const notAcceptable = await f.post(ping, { accept: 'application/json' });
    expect(notAcceptable.status).toBe(406);
    const version = await f.post(ping, { 'mcp-protocol-version': '1900-01-01' });
    expect(version.status).toBe(400);
    const parseError = await fetch(f.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: '{invalid-json',
    });
    expect(parseError.status).toBe(400);
    expect(await parseError.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: ErrorCode.ParseError, message: '请求不是有效的 JSON' },
    });
    expect(execute).not.toHaveBeenCalled();
  });
});
