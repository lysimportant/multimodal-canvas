import { createContext } from 'react';
import type { Asset } from '@multimodal-canvas/domain';
import type { ProjectResourceSearch } from '../project-resource-search';

/** 当前项目及认证范围的图片目录，只读查询由上层绑定。 */
export type ImageComparisonCatalog = {
  scopeKey: string;
  assets: readonly Asset[];
  onSearchProjectResources?: ProjectResourceSearch;
};

export const ImageComparisonCatalogContext = createContext<ImageComparisonCatalog | null>(null);
