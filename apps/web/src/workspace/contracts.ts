import { AudioLines, FileText, Image as ImageIcon, Video } from 'lucide-react';

import type { MediaType, NodeMode } from '@multimodal-canvas/domain';

export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:3000';
/** 主页「API获取」广告地址；登录页和设置共用，不指向当前部署的 API_BASE_URL。 */
export const PUBLIC_API_CATALOG_URL = 'https://api.lolicon.beer';
export const ASSET_DRAG_TYPE = 'application/x-multimodal-asset';

export const mediaLabels: Record<MediaType, string> = {
  text: '文字',
  image: '图片',
  audio: '音频',
  video: '视频',
};

export const modeLabels: Record<NodeMode, string> = {
  source: '来源',
  generate: '生成',
};

export const mediaIcons: Record<MediaType, typeof FileText> = {
  text: FileText,
  image: ImageIcon,
  audio: AudioLines,
  video: Video,
};

export type AssetFilter = 'all' | MediaType;

export type ModelDefaults = Partial<Record<MediaType, string | ModelSelection>>;

export type AiSettings = {
  defaultModels: ModelDefaults;
  /** Provider 单次请求超时，单位毫秒。 */
  timeoutMs?: number;
};

export type ModelPricingTier = {
  label: string;
  price: string;
};

export type ModelPricingSummary = {
  billingMode: string;
  headline: string;
  compact: string;
  tiers?: ModelPricingTier[];
  note?: string;
};

/** New API 最近 1 小时模型运行指标快照。 */
export type ModelMetrics1h = {
  windowHours: number;
  requestCount: number;
  successRate: number;
  avgLatencyMs: number;
};

export type ModelEntry = {
  id: string;
  /** New API 的原始分组标识；同名模型按此字段区分。 */
  group?: string;
  name: string;
  /** 模型简介（来自 New API 模型目录 description）。 */
  description?: string;
  mediaTypes: MediaType[];
  /** Models directory provider identifier, for example GlobalStore Model Center. */
  provider?: string;
  credentialId?: string;
  credentialLabel?: string;
  /** 平台商品公开的脱敏连接身份与标签，仅用于选模展示。 */
  connection?: { id: string; label: string };
  /** 模型目录的参数建议，仅用于快捷选项，不限制用户输入。 */
  capabilities?: Record<string, unknown>;
  /** 旧目录的参数建议，作为能力字段缺失时的兼容来源。 */
  limitations?: Record<string, unknown>;
  availability?: 'available' | 'unavailable' | 'needs_review';
  /** 账号目录给出的调用资格，由查询边界转换为界面状态。 */
  available?: boolean;
  /** 不可用原因由服务端按权限、路由和合同给出。 */
  unavailableReason?: string;
  /** New API 管理员标记的优先推荐置顶状态。 */
  recommended?: boolean;
  /** New API 推荐置顶顺序（越小越靠前）。 */
  recommendedOrder?: number;
  /** New API 管理员标记的维护状态，展示为维护中且不可提交新请求。 */
  maintenance?: boolean;
  /** New API 最近 1 小时模型运行指标（请求数、成功率、平均耗时）。 */
  metrics1h?: ModelMetrics1h;
  /** New API 当前分组折后参考价摘要，供选模 Hover 展示。 */
  pricingSummary?: ModelPricingSummary;
};

export type ModelSelection = {
  modelAlias: string;
  credentialId?: string;
};

export type { CanvasBackground } from '../app-contract-utils';

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
