import { createContext } from 'react';
import type { Asset } from '@multimodal-canvas/domain';

/** 在画布节点内共享已知资源元数据（尺寸、来源、视频输入摘要等），不包含自动过期或销毁策略。 */
export const AssetRetentionContext = createContext<ReadonlyMap<string, Asset>>(new Map());
