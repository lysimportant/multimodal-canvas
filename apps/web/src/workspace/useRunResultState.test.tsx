import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { RunRecord } from '@multimodal-canvas/domain';
import { fetchAssetVersions, type AssetVersionSummary } from '../result-versions';
import { useRunResultState } from './useRunResultState';

vi.mock('../result-versions', () => ({ fetchAssetVersions: vi.fn() }));

function versionSummary(version: number): AssetVersionSummary {
  return {
    id: `result-version-${version}`,
    assetId: 'result-asset',
    version,
    sizeBytes: version * 10,
    createdAt: '2026-09-17T00:00:00.000Z',
    contentUrl: `/v1/assets/result-asset/versions/${version}/content`,
  };
}

function runWithVersion(version: number): RunRecord {
  return {
    result: {
      asset: {
        assetId: 'result-asset',
        version,
        mimeType: 'image/png',
        sizeBytes: version * 10,
        contentUrl: `/v1/assets/result-asset/versions/${version}/content`,
      },
    },
  } as RunRecord;
}

it('cancels previous version reads and ignores late responses after switching', async () => {
  const versionReads = vi.mocked(fetchAssetVersions);
  let completeFirstRead!: (versions: AssetVersionSummary[]) => void;
  versionReads
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          completeFirstRead = resolve;
        }),
    )
    .mockResolvedValueOnce([versionSummary(1), versionSummary(2)])
    .mockImplementationOnce(() => new Promise(() => {}));
  const { result, rerender, unmount } = renderHook(
    ({ version }) => useRunResultState(null, runWithVersion(version)),
    { initialProps: { version: 1 } },
  );
  const firstSignal = versionReads.mock.calls[0]![3];
  expect(firstSignal?.aborted).toBe(false);

  rerender({ version: 2 });
  expect(firstSignal?.aborted).toBe(true);
  await waitFor(() => expect(result.current.versionsLoading).toBe(false));
  await act(async () => completeFirstRead([versionSummary(1)]));
  expect(result.current.versions.map((version) => version.version)).toEqual([1, 2]);
  expect(result.current.currentVersion).toBe(2);
  expect(result.current.versionsError).toBeNull();

  rerender({ version: 3 });
  const thirdSignal = versionReads.mock.calls[2]![3];
  expect(thirdSignal?.aborted).toBe(false);
  unmount();
  expect(thirdSignal?.aborted).toBe(true);
});
