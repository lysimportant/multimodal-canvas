import type { Plugin } from 'vite';
import {
  DEFAULT_BAIDU_SITE_VERIFICATION,
  HOME_FAQ_ITEMS,
  SITE_ORIGIN,
  SITE_NAME,
  SITE_IMAGE_ALT,
  STARWHALE_ASSETS_HREF,
  STARWHALE_CREATED_ON,
  STARWHALE_ICON_ALT,
  sitePageMetadata,
  siteStructuredData,
} from './src/seo/site-content';

/** 公开页面的静态入口，不将私有路由列入 sitemap。 */
const publicRoutes: ReadonlyArray<{
  path: string;
  changefreq: string;
  priority: string;
  lastmod?: string;
}> = [
  { path: '/', changefreq: 'weekly', priority: '1.0' },
  { path: '/contact', changefreq: 'monthly', priority: '0.8' },
  {
    path: STARWHALE_ASSETS_HREF,
    changefreq: 'yearly',
    priority: '0.5',
    lastmod: STARWHALE_CREATED_ON,
  },
];

export type SiteVerificationConfig = {
  googleSiteVerification?: string;
  baiduSiteVerification?: string;
};

/** 读取站长归属权验证标签值：支持构建环境变量覆盖，百度默认保留已验证标签。 */
function resolveSiteVerification(options?: SiteVerificationConfig): SiteVerificationConfig {
  const google = (
    options?.googleSiteVerification ??
    process.env.VITE_GOOGLE_SITE_VERIFICATION ??
    ''
  ).trim();
  const baidu = (
    options?.baiduSiteVerification ??
    process.env.VITE_BAIDU_SITE_VERIFICATION ??
    DEFAULT_BAIDU_SITE_VERIFICATION
  ).trim();
  return {
    ...(google ? { googleSiteVerification: google } : {}),
    ...(baidu ? { baiduSiteVerification: baidu } : {}),
  };
}

/** 生成带更新时间、更新频率与优先级的标准 sitemap.xml，仅包含公开入口。 */
export function renderSitemapXml(lastMod = new Date().toISOString().slice(0, 10)): string {
  const urls = publicRoutes
    .map(
      ({ path, changefreq, priority, lastmod }) =>
        `  <url>\n    <loc>${SITE_ORIGIN}${path}</loc>\n    <lastmod>${escapeHtml(lastmod ?? lastMod)}</lastmod>\n    <changefreq>${changefreq}</changefreq>\n    <priority>${priority}</priority>\n  </url>`,
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

/** 转义 HTML 属性和可见文本中的特殊字符。 */
function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!,
  );
}

/** 生成能在首次 HTML 响应中读取的元数据；schema 文本不能闭合 script 标签。 */
export function renderSiteHead(pathname: string, verification?: SiteVerificationConfig): string {
  const metadata = sitePageMetadata(pathname);
  const meta = (attribute: 'name' | 'property', key: string, content: string) =>
    `<meta ${attribute}="${key}" content="${escapeHtml(content)}" />`;
  const image = `${SITE_ORIGIN}/brand/lovetv-social.jpg`;
  const openGraphUrl = metadata.openGraphUrl ?? metadata.canonical;
  const siteVerification = metadata.indexable ? resolveSiteVerification(verification) : {};
  return [
    `<title>${escapeHtml(metadata.title)}</title>`,
    meta('name', 'description', metadata.description),
    ...(metadata.keywords ? [meta('name', 'keywords', metadata.keywords)] : []),
    ...(siteVerification.googleSiteVerification
      ? [meta('name', 'google-site-verification', siteVerification.googleSiteVerification)]
      : []),
    ...(siteVerification.baiduSiteVerification
      ? [meta('name', 'baidu-site-verification', siteVerification.baiduSiteVerification)]
      : []),
    meta(
      'name',
      'robots',
      metadata.indexable ? 'index, follow, max-image-preview:large' : 'noindex, nofollow',
    ),
    meta('property', 'og:site_name', SITE_NAME),
    meta('property', 'og:title', metadata.title),
    meta('property', 'og:description', metadata.description),
    meta('property', 'og:type', 'website'),
    meta('property', 'og:locale', 'zh_CN'),
    meta('property', 'og:image', image),
    meta('property', 'og:image:secure_url', image),
    meta('property', 'og:image:type', 'image/jpeg'),
    meta('property', 'og:image:width', '1200'),
    meta('property', 'og:image:height', '630'),
    meta('property', 'og:image:alt', SITE_IMAGE_ALT),
    meta('name', 'twitter:card', 'summary_large_image'),
    meta('name', 'twitter:title', metadata.title),
    meta('name', 'twitter:description', metadata.description),
    meta('name', 'twitter:image', image),
    meta('name', 'twitter:image:alt', SITE_IMAGE_ALT),
    ...(metadata.canonical ? [`<link rel="canonical" href="${metadata.canonical}" />`] : []),
    ...(openGraphUrl ? [meta('property', 'og:url', openGraphUrl)] : []),
    ...(metadata.indexable
      ? [
          `<script id="lovetv-structured-data" type="application/ld+json">${JSON.stringify(siteStructuredData(pathname)).replace(/</g, '\\u003c')}</script>`,
        ]
      : []),
  ].join('\n');
}

/**
 * 在应用加载前或禁用脚本时提供真实产品说明；React 接管 root 后替换为交互页面，不隐藏 SEO 文本。
 * @param pathname 仅支持已声明的公开路径或通用分享入口，禁止引用用户内容。
 * @returns 正常可见的语义化简介和站内入口。
 */
export function renderStaticIntroduction(pathname: string): string {
  if (pathname === '/share')
    return `<section class="lovetv-static-intro" aria-label="LoveTV 共享资源">
    <img src="/brand/lovetv-icon-192.png" width="64" height="64" alt="${STARWHALE_ICON_ALT}" />
    <h1>共享资源 · LoveTV</h1>
    <p>${escapeHtml(sitePageMetadata(pathname).description)}</p>
    <p>打开后可查看链接对应的共享内容；链接预览不会公开具体资源。</p>
    <a href="/">了解 LoveTV</a>
  </section>`;
  const contact = pathname === '/contact';
  const faqHtml = contact
    ? ''
    : `\n    <dl aria-label="LoveTV 常见问题">${HOME_FAQ_ITEMS.map((item) => `<dt>${escapeHtml(item.question)}</dt><dd>${escapeHtml(item.answer)}</dd>`).join('')}</dl>`;
  return `<section class="lovetv-static-intro" aria-label="${contact ? '关于 LoveTV' : 'LoveTV 产品介绍'}">
    <img src="/brand/lovetv-icon-192.png" width="64" height="64" alt="${STARWHALE_ICON_ALT}" />
    <h1>${contact ? '关于 LoveTV：连接 ManSuiAI 等 API 的多模态漫剧创作画布' : 'LoveTV：AI 生成图片、AI 生成视频与漫剧分镜画布'}</h1>
    <p>${escapeHtml(sitePageMetadata(pathname).description)}</p>
    <p>在同一张画布上组织文字、图片、音频与视频节点，把参考资料、提示词和模型连接成可追踪的创作流程。保留每次生成的素材版本、参数与结果，支持整条短视频分析和人物资源替换。</p>
    <p>模型可用能力与费用由实际 API 服务和账号授权决定，生成由用户主动发起。</p>
    <nav aria-label="LoveTV 公开入口"><a href="/">首页</a> · <a href="/contact">了解 LoveTV 与使用支持</a> · <a href="/workspace">进入工作台</a> · <a href="https://api.lolicon.beer" rel="noopener">ManSuiAI AI 模型聚合与 API 中转平台</a></nav>${faqHtml}
    ${
      contact
        ? `<p>星鲸（Starwhale）是 LoveTV 与 ManSuiAI 共用的品牌图标，创作于 <time datetime="${STARWHALE_CREATED_ON}">${STARWHALE_CREATED_ON}</time>。<a href="${STARWHALE_ASSETS_HREF}">查看星鲸品牌资源</a></p>
    <p>产品咨询与问题反馈：<a href="mailto:lysimportant@Outlook.com">lysimportant@Outlook.com</a></p>`
        : ''
    }
  </section>`;
}

/** 替换明确的模板槽，槽缺失时中止构建而不是静默生成错误 SEO 产物。 */
function replaceSlot(html: string, name: string, content: string): string {
  const pattern = new RegExp(`<!--lovetv-${name}:start-->[\\s\\S]*?<!--lovetv-${name}:end-->`);
  if (!pattern.test(html)) throw new Error(`LoveTV HTML 缺少 ${name} 模板槽`);
  return html.replace(
    pattern,
    () => `<!--lovetv-${name}:start-->\n${content}\n<!--lovetv-${name}:end-->`,
  );
}

/** 将同一应用外壳转换成各入口的静态 HTML，不创建第二套页面路由。 */
export function renderSiteDocument(html: string, pathname: string): string {
  return replaceSlot(
    replaceSlot(html, 'meta', renderSiteHead(pathname)),
    'intro',
    renderStaticIntroduction(pathname),
  );
}

/**
 * 生成公开页及通用分享页的首响应元数据、sitemap 与 robots；分享页另由 Caddy 响应头禁止收录。
 * @returns Vite 插件，无网络请求、账号读取或数据迁移；缺少 HTML 入口时明确构建失败。
 */
export function loveTvSeo(): Plugin {
  return {
    name: 'lovetv-public-seo',
    enforce: 'post',
    transformIndexHtml: {
      order: 'post',
      handler: (html, context) => {
        const pathname = context.originalUrl?.split('?')[0].replace(/\/+$/, '') || '/';
        return renderSiteDocument(
          html,
          pathname === '/contact' || pathname === '/share' ? pathname : '/',
        );
      },
    },
    generateBundle(_, bundle) {
      const index = bundle['index.html'];
      if (!index || index.type !== 'asset') throw new Error('LoveTV SEO 构建缺少 index.html 产物');
      this.emitFile({
        type: 'asset',
        fileName: 'contact/index.html',
        source: renderSiteDocument(String(index.source), '/contact'),
      });
      this.emitFile({
        type: 'asset',
        fileName: 'share/index.html',
        source: renderSiteDocument(String(index.source), '/share'),
      });
      this.emitFile({
        type: 'asset',
        fileName: 'sitemap.xml',
        source: renderSitemapXml(),
      });
      this.emitFile({
        type: 'asset',
        fileName: 'robots.txt',
        source: `User-agent: *\nAllow: /\nDisallow: /v1/\nDisallow: /health\nDisallow: /documentation\n\nSitemap: ${SITE_ORIGIN}/sitemap.xml\n`,
      });
    },
  };
}
