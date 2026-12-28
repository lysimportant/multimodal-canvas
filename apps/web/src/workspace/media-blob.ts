/** 将大文件分批交给浏览器的 Blob 存储，避免在 JS 堆里一直保存完整视频及其副本。 */
export class MediaBlob {
  private readonly parts: Blob[] = [];
  private readonly pending: Uint8Array<ArrayBuffer>[] = [];
  private pendingSize = 0;

  append(value: Uint8Array): void {
    this.pending.push(value.slice());
    this.pendingSize += value.byteLength;
    if (this.pendingSize >= 2 * 1024 * 1024) this.flush();
  }

  finish(type: string): Blob {
    this.flush();
    return new Blob(this.parts, { type });
  }

  private flush(): void {
    if (this.pendingSize === 0) return;
    this.parts.push(new Blob(this.pending));
    this.pending.length = 0;
    this.pendingSize = 0;
  }
}
