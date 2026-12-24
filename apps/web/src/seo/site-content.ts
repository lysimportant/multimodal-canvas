/** 用户确认的唯一公开地址；不从账号数据、查询参数或当前测试地址推导 SEO 链接。 */
export const SITE_ORIGIN = 'https://love.lolicon.beer';

/** 网站公开品牌，与包名和历史浏览器存储键无关。 */
export const SITE_NAME = 'LoveTV';

export const STARWHALE_ASSETS_HREF = '/brand/starwhale.html';
export const STARWHALE_CREATED_ON = '2026-12-24';
export const STARWHALE_ICON_ALT = 'LoveTV 星鲸品牌图标';

/** 首页搜索标题：明确品牌、多模态画布与漫剧分镜定位，避免与同名影视站混淆。 */
export const HOME_PAGE_TITLE = 'LoveTV - AI 图片与视频多模态创作画布 · 漫剧分镜工作台';

/** 百度搜索资源平台归属权验证标签值（公开 HTML 元数据，验证通过后需长期保留）。 */
export const DEFAULT_BAIDU_SITE_VERIFICATION = 'codeva-B4ea4JKdtW';

/** 首页与介绍页关键词，供仍参考 meta keywords 的搜索引擎（如百度）识别产品定位。 */
export const SITE_KEYWORDS =
  'LoveTV,LoveTV画布,漫剧画布,AI漫剧,AI分镜画布,AI生成图片,AI生成视频,多模态创作画布,短视频复刻,API模型画布,ManSuiAI,星鲸,Starwhale,大肥鱼,鲸鱼娘';

export const CONTACT_KEYWORDS =
  'LoveTV,关于LoveTV,漫剧画布,AI图片生成,AI视频生成,API模型接入,ManSuiAI API中转,星鲸,Starwhale,大肥鱼,鲸鱼娘';

/** 静态首响应与浏览器路由共用的品牌图片说明，保留用户使用的大肥鱼称呼。 */
export const SITE_IMAGE_ALT = 'LoveTV 大肥鱼（鲸鱼娘）· AI 图片与视频多模态创作画布';

/** 首页搜索摘要，只描述已经存在的画布与模型连接能力。 */
export const SITE_DESCRIPTION =
  'LoveTV 是连接 ManSuiAI 等 API 模型的多模态创作画布与 AI 漫剧分镜工作台，采用星鲸品牌图标，支持 AI 生成图片、AI 生成视频、文字与音频创作、参考资料、提示词 Skill、短视频复刻和素材版本管理。';

/** 介绍与支持页摘要；不将模型接入描述成本站提供无限或免费 API。 */
export const CONTACT_DESCRIPTION =
  '了解 LoveTV 漫剧创作画布、品牌图标星鲸与吉祥物大肥鱼（鲸鱼娘），探索 AI 图片生成、AI 视频生成、ManSuiAI 等 API 中转模型接入工作流，以及参考资料、提示词优化、素材版本管理与使用支持。';

/** 首页公开 FAQ 文案；页面展示、静态首屏与 FAQPage JSON-LD 共用同一定义。 */
export const HOME_FAQ_ITEMS = [
  {
    question: 'LoveTV 会自动调用 API 或开始生成吗？',
    answer:
      '不会。分析、提示词优化、图片生成和视频生成都由用户明确操作；浏览首页、切换预览或恢复会话不会触发生成。',
  },
  {
    question: '可以把哪些内容作为参考资料？',
    answer:
      '可以在画布中组织当前账户有权访问的文字、图片、音频和视频。资源仍受账户与项目权限约束，仅凭分享链接不会进入公共素材库。',
  },
  {
    question: 'AI 生成图片和 AI 生成视频如何使用？',
    answer:
      '登录后使用当前账户已授权的 API 与可用模型目录，在目标节点确认输入和参数后再提交。实际能力以实时目录与服务端校验为准。',
  },
  {
    question: '短视频复刻会因为更换人物或商品而重复分析吗？',
    answer:
      '不会自动重复分析。原视频分析与最终生成分别确认；更换已绑定的人物或商品时，只在本地重组提示词，是否再次生成由用户决定。',
  },
  {
    question: '提示词 Skill 和版本管理分别解决什么问题？',
    answer:
      '提示词 Skill 用于复用经过确认的创作指令；版本管理保留资源版本、运行输入与设置，方便回看已有结果并继续迭代。',
  },
] as const;

/** 分享入口仅提供通用说明；资源内容必须通过页面打开后按分享授权获取。 */
export const SHARE_DESCRIPTION =
  '通过 LoveTV 查看共享的创作资源。具体内容仅在打开分享页后按访问权限加载。';

/** 同时提供给静态页面和浏览器路由的元数据，不包含用户资源字段。 */
export type SitePageMetadata = {
  title: string;
  description: string;
  keywords?: string;
  indexable: boolean;
  canonical?: string;
  /** 通用卡片的固定地址；与收录 canonical 分离，不含查询串、令牌或资源标识。 */
  openGraphUrl?: string;
};

/**
 * 按公开路径选择标题与收录策略；其余路径一律禁止收录，不携带查询串或分享令牌。
 * @param pathname 路由路径，可包含末尾斜杠，调用方无需提供登录信息。
 * @returns 固定品牌文案与公开 canonical；分享页只提供通用 OG 地址，其余私有路径不提供地址。
 */
export function sitePageMetadata(pathname: string): SitePageMetadata {
  const path = pathname.replace(/\/+$/, '') || '/';
  if (path === '/')
    return {
      title: HOME_PAGE_TITLE,
      description: SITE_DESCRIPTION,
      keywords: SITE_KEYWORDS,
      indexable: true,
      canonical: `${SITE_ORIGIN}/`,
    };
  if (path === '/contact')
    return {
      title: '关于 LoveTV · AI 图片与视频创作、API 模型接入',
      description: CONTACT_DESCRIPTION,
      keywords: CONTACT_KEYWORDS,
      indexable: true,
      canonical: `${SITE_ORIGIN}/contact`,
    };
  const title =
    path === '/workspace'
      ? '工作台'
      : path === '/settings'
        ? '设置'
        : path === '/logs'
          ? '操作日志'
          : path === '/share'
            ? '共享资源'
            : path.startsWith('/projects/')
              ? '创作画布'
              : path.startsWith('/auth/')
                ? '账号登录'
                : path.startsWith('/admin') || ['/resources', '/runs'].includes(path)
                  ? '管理工作区'
                  : '页面未找到';
  return {
    title: `${title} · ${SITE_NAME}`,
    description: path === '/share' ? SHARE_DESCRIPTION : SITE_DESCRIPTION,
    indexable: false,
    openGraphUrl: path === '/share' ? `${SITE_ORIGIN}/share` : undefined,
  };
}

/**
 * 构造仅限公开页面的真实产品结构化数据，无虚构评分、价格或客户案例。
 * @param pathname 当前路径；私有或未知路径返回空列表。
 * @returns schema.org 的网站、创作软件或联系页面说明，不含用户或资源数据。
 */
export function siteStructuredData(pathname: string): Record<string, unknown>[] {
  const metadata = sitePageMetadata(pathname);
  if (!metadata.indexable) return [];
  const brandIcon = {
    '@type': 'ImageObject',
    url: `${SITE_ORIGIN}/brand/lovetv-icon-512.png`,
    contentUrl: `${SITE_ORIGIN}/brand/lovetv-icon-512.png`,
    name: STARWHALE_ICON_ALT,
    width: 512,
    height: 512,
  };
  if (metadata.canonical === `${SITE_ORIGIN}/contact`)
    return [
      {
        '@context': 'https://schema.org',
        '@type': 'ContactPage',
        name: metadata.title,
        description: metadata.description,
        url: metadata.canonical,
        image: brandIcon,
        isPartOf: { '@type': 'WebSite', name: SITE_NAME, url: `${SITE_ORIGIN}/` },
      },
    ];
  return [
    {
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: SITE_NAME,
      alternateName: ['LoveTV 画布', 'LoveTV 漫剧画布', 'LoveTV 多模态创作画布', '大肥鱼画布'],
      url: `${SITE_ORIGIN}/`,
      inLanguage: 'zh-CN',
      description: SITE_DESCRIPTION,
      image: brandIcon,
    },
    {
      '@context': 'https://schema.org',
      '@type': 'SoftwareApplication',
      name: SITE_NAME,
      alternateName: ['LoveTV 画布', '漫剧画布'],
      applicationCategory: 'MultimediaApplication',
      operatingSystem: 'Web browser',
      url: `${SITE_ORIGIN}/`,
      image: brandIcon,
      description: SITE_DESCRIPTION,
      featureList: [
        'API 模型连接',
        'AI 生成图片',
        'AI 生成视频',
        'AI 漫剧分镜画布',
        '文字与音频创作',
        '参考资料与提示词 Skill',
        '短视频复刻',
        '素材版本管理',
      ],
    },
    {
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      mainEntity: HOME_FAQ_ITEMS.map((item) => ({
        '@type': 'Question',
        name: item.question,
        acceptedAnswer: {
          '@type': 'Answer',
          text: item.answer,
        },
      })),
    },
  ];
}
