import { useState } from 'react';
import { formatAssetFileSize } from './asset-file-size';

/** 节点和弹窗共用。未知总长度显示实际接收量，不猜测百分比。 */
export function useDownloadProgress() {
  const [label, setLabel] = useState<string>();
  return {
    label,
    start(signal: AbortSignal) {
      setLabel(undefined);
      let last = 0;
      return (received: number, total?: number) => {
        const now = Date.now();
        if (signal.aborted || (received && received !== total && now - last < 120)) return;
        last = received ? now : 0;
        if (!received && !total) {
          setLabel(undefined);
          return;
        }
        const value = total
          ? Math.min(100, Math.floor((received / total) * 100)) + '%'
          : formatAssetFileSize(received);
        setLabel('下载中 ' + value);
      };
    },
  };
}
