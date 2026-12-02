import { useContext, useMemo } from 'react';
import type { Asset } from '@multimodal-canvas/domain';
import { ReferenceResourceDialog } from '../ReferenceResourceDialog';
import type { ProjectResourceSearch } from '../project-resource-search';
import { ImageComparisonCatalogContext } from './image-comparison-context';
import { getImageThumbnailSource, resolveOriginalImageAsset } from './image-thumbnail-cache';

export type ImageComparisonPickerProps = {
  currentAsset: Asset;
  onSelect: (asset: Asset) => void;
  onClose: () => void;
};

/** 从同项目目录选择已知版本的图片；不上传、创建节点或触发生成。 */
export function ImageComparisonPicker({
  currentAsset,
  onSelect,
  onClose,
}: ImageComparisonPickerProps) {
  const catalog = useContext(ImageComparisonCatalogContext);
  const source = catalog?.onSearchProjectResources;
  const assets = useMemo(() => catalog?.assets.map(frozenComparisonAsset) ?? [], [catalog?.assets]);
  const onSearchProjectResources = useMemo<ProjectResourceSearch | undefined>(
    () =>
      source &&
      (async (options) => {
        const result = await source(options);
        return { ...result, assets: result.assets.map(frozenComparisonAsset) };
      }),
    [source],
  );
  const scopeKey = JSON.stringify([catalog?.scopeKey ?? null, currentAsset.id]);

  return (
    <ReferenceResourceDialog
      key={scopeKey}
      nodeId={scopeKey}
      title="选择对比图片"
      mediaType="image"
      assets={assets}
      disabledAssetIds={[currentAsset.id]}
      hideUpload
      onSearchProjectResources={onSearchProjectResources}
      uploadRevision={0}
      uploading={false}
      uploadError={null}
      onSelect={(asset) => {
        if (asset.mediaType !== 'image' || asset.id === currentAsset.id) return;
        const fixed = frozenComparisonAsset(asset);
        if (!fixed.latestVersion) return;
        onSelect(fixed);
      }}
      onClose={onClose}
    />
  );
}

/** 已版本化的应用内地址优先；外部地址沿用现有安全策略，不自行重写。 */
function frozenComparisonAsset(asset: Asset): Asset {
  if (asset.mediaType !== 'image') return asset;
  const candidate = asset.latestVersion ?? asset.metadata?.version;
  const version =
    typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate > 0
      ? candidate
      : undefined;
  const prepared = version === undefined ? asset : { ...asset, latestVersion: version };
  const source = getImageThumbnailSource(prepared);
  const match = source?.immutable
    ? /\/versions\/([1-9]\d*)\/derivatives\/thumbnail(?:$|[?#])/.exec(source.url)
    : null;
  const frozenVersion = match ? Number(match[1]) : version;
  if (frozenVersion === undefined || !Number.isSafeInteger(frozenVersion) || frozenVersion < 1)
    return asset;
  return resolveOriginalImageAsset({
    ...asset,
    latestVersion: frozenVersion,
    metadata: { ...asset.metadata, version: frozenVersion },
  });
}

export default ImageComparisonPicker;
