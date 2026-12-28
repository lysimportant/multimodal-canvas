import { crc32 } from 'node:zlib';

type ImageDimensions = { width: number; height: number };

const MAX_IMAGE_HEADER_BYTES = 256 * 1024;
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const PNG_END = Buffer.from('0000000049454e44ae426082', 'hex');
const PNG_BIT_DEPTHS: Record<number, readonly number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

export function readImageMetadata(content: Buffer, mimeType: string) {
  const mime = mimeType.split(';', 1)[0].trim().toLowerCase();
  let dimensions: ImageDimensions | undefined;
  let codec: string;
  switch (mime) {
    case 'image/png':
      dimensions = readPngDimensions(content);
      codec = 'png';
      break;
    case 'image/jpeg':
    case 'image/jpg':
      dimensions = readJpegDimensions(content);
      codec = 'mjpeg';
      break;
    case 'image/webp':
      dimensions = readWebpDimensions(content);
      codec = 'webp';
      break;
    default:
      return undefined;
  }
  if (dimensions) return { ...dimensions, codec, probeSizeBytes: content.byteLength };
}

function readPngDimensions(content: Buffer): ImageDimensions | undefined {
  const end = content.length - PNG_END.length;
  if (end < 33 || !content.subarray(0, 8).equals(PNG_SIGNATURE)) return;
  if (!content.subarray(end).equals(PNG_END)) return;
  if (content.readUInt32BE(8) !== 13 || content.toString('latin1', 12, 16) !== 'IHDR') return;
  if (crc32(content.subarray(12, 29)) !== content.readUInt32BE(29)) return;

  const width = content.readUInt32BE(16);
  const height = content.readUInt32BE(20);
  if (!width || !height || width > 0x7fffffff || height > 0x7fffffff) return;
  if (!PNG_BIT_DEPTHS[content[25]]?.includes(content[24])) return;
  if (content[26] !== 0 || content[27] !== 0 || content[28] > 1) return;

  const headerEnd = Math.min(end, MAX_IMAGE_HEADER_BYTES);
  for (let offset = 33; offset + 8 <= headerEnd;) {
    const length = content.readUInt32BE(offset);
    const kind = content.toString('latin1', offset + 4, offset + 8);
    const next = offset + 12 + length;
    if (length > 0x7fffffff || next > end || kind === 'acTL') return;
    if (kind === 'IDAT' && length > 0) return { width, height };
    offset = next;
  }
}

function readJpegDimensions(content: Buffer): ImageDimensions | undefined {
  const end = content.length - 2;
  if (end < 2 || content.readUInt16BE(0) !== 0xffd8 || content.readUInt16BE(end) !== 0xffd9) return;

  const headerEnd = Math.min(end, MAX_IMAGE_HEADER_BYTES);
  let dimensions: ImageDimensions | undefined;
  let componentCount = 0;
  let offset = 2;
  while (offset < headerEnd) {
    if (content[offset++] !== 0xff) return;
    while (offset < headerEnd && content[offset] === 0xff) offset++;
    if (offset + 3 > headerEnd) return;

    const marker = content[offset++];
    if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd9)) return;
    const length = content.readUInt16BE(offset);
    const next = offset + length;
    if (length < 2 || next > headerEnd) return;

    if (marker === 0xda) {
      if (!dimensions || length < 6 || next >= end) return;
      const components = content[offset + 2];
      if (components > 0 && components <= componentCount && length === 6 + 2 * components) {
        return dimensions;
      }
      return;
    }
    // SOF0, SOF1 and SOF2 cover common sequential and progressive JPEGs.
    if (marker >= 0xc0 && marker <= 0xc2) {
      if (dimensions || length < 11) return;
      const precision = content[offset + 2];
      const height = content.readUInt16BE(offset + 3);
      const width = content.readUInt16BE(offset + 5);
      componentCount = content[offset + 7];
      if (!width || !height || componentCount < 1 || componentCount > 4) return;
      if (length !== 8 + 3 * componentCount) return;
      if (precision !== 8 && !(marker !== 0xc0 && precision === 12)) return;
      for (let component = offset + 8; component < next; component += 3) {
        const sampling = content[component + 1];
        const horizontal = sampling >> 4;
        const vertical = sampling & 0x0f;
        if (!horizontal || horizontal > 4 || !vertical || vertical > 4) return;
        if (content[component + 2] > 3) return;
      }
      dimensions = { width, height };
    }
    offset = next;
  }
}

function readWebpDimensions(content: Buffer): ImageDimensions | undefined {
  if (content.length < 20 || content.toString('latin1', 0, 4) !== 'RIFF') return;
  if (content.readUInt32LE(4) !== content.length - 8) return;
  if (content.toString('latin1', 8, 12) !== 'WEBP') return;

  const headerEnd = Math.min(content.length, MAX_IMAGE_HEADER_BYTES);
  let canvas: ImageDimensions | undefined;
  for (let chunk = 12; chunk + 8 <= headerEnd;) {
    const kind = content.toString('latin1', chunk, chunk + 4);
    const size = content.readUInt32LE(chunk + 4);
    const start = chunk + 8;
    const end = start + size;
    const next = end + (size % 2);
    if (next > content.length || (size % 2 !== 0 && content[end] !== 0)) return;

    if (kind === 'VP8 ' || kind === 'VP8L') {
      if (!canvas && next !== content.length) return;
      const dimensions = readWebpFrameDimensions(content, start, size, kind);
      if (!dimensions) return;
      if (canvas && (dimensions.width !== canvas.width || dimensions.height !== canvas.height)) {
        return;
      }
      return dimensions;
    }
    if (kind === 'VP8X') {
      if (chunk !== 12 || size !== 10) return;
      // Leave animation and its timing metadata to ffprobe.
      if ((content.readUInt32LE(start) & 0xffffffc3) !== 0) return;
      const width = 1 + content.readUIntLE(start + 4, 3);
      const height = 1 + content.readUIntLE(start + 7, 3);
      if (width * height > 0xffffffff) return;
      canvas = { width, height };
    } else if (!canvas || kind === 'ANIM' || kind === 'ANMF') {
      return;
    }
    chunk = next;
  }
}

function readWebpFrameDimensions(
  content: Buffer,
  start: number,
  size: number,
  kind: 'VP8 ' | 'VP8L',
): ImageDimensions | undefined {
  if (kind === 'VP8L') {
    if (size <= 5 || content[start] !== 0x2f) return;
    const fields = content.readUInt32LE(start + 1);
    if (fields >>> 29) return;
    return { width: 1 + (fields & 0x3fff), height: 1 + ((fields >>> 14) & 0x3fff) };
  }
  if (size <= 10 || content.readUIntBE(start + 3, 3) !== 0x9d012a) return;
  const frame = content.readUIntLE(start, 3);
  if ((frame & 1) !== 0 || frame >>> 5 > size - 10) return;
  const width = content.readUInt16LE(start + 6);
  const height = content.readUInt16LE(start + 8);
  if (!width || !height || width > 0x3fff || height > 0x3fff) return;
  return { width, height };
}
