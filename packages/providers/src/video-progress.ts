export type VideoProgress = {
  stage: 'submitted' | 'queued' | 'running' | 'completed';
  percent?: number;
};

/** 只读取本次回执中的有效数值。New API 用大于 0、小于 1 的数字表示比例。 */
export function parseVideoProgress(value: unknown, fractional = false): number | undefined {
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*%?$/.test(text)) return undefined;
    value = Number(text.replace(/%$/, ''));
  } else if (fractional && typeof value === 'number' && value > 0 && value < 1) {
    value *= 100;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    return undefined;
  }
  return Math.round(value);
}

/** 阶段由上游状态决定，进度数字不能作为完成或开始运行的证据。 */
export function videoProgressSnapshot(status: string | undefined, percent?: number): VideoProgress {
  let stage: VideoProgress['stage'] = 'submitted';
  if (status === 'queued') stage = 'queued';
  else if (status && ['in_progress', 'running', 'processing'].includes(status)) stage = 'running';
  else if (status && ['completed', 'succeeded', 'done'].includes(status)) stage = 'completed';
  return { stage, ...(percent !== undefined ? { percent } : {}) };
}
