import busboy from 'busboy';
import sharp from 'sharp';
import { ApiError } from './domain.ts';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PIXELS = 4_194_304;
const MAX_EDGE = 4096;
const MAX_OUTPUT_BYTES = 256 * 1024;
export const AVATAR_BODY_LIMIT = MAX_FILE_BYTES + 16 * 1024;
const invalid = () => new ApiError(422, 'INVALID_AVATAR', '头像无效，请选择单帧 JPEG、PNG 或 WebP 图片');
const tooLarge = () => new ApiError(413, 'AVATAR_TOO_LARGE', '头像文件不得超过 2 MiB');
const unsupported = () => new ApiError(415, 'UNSUPPORTED_AVATAR_TYPE', '头像仅支持 JPEG、PNG 或 WebP 图片');

// Bound native caches and work per request as well as the application gate.
sharp.cache({ memory: 16, files: 0, items: 20 });
sharp.concurrency(1);

/** Busboy 1.6 hard-codes its header-pair ceiling, so enforce our smaller
 * contract before parsing the already byte-bounded body. It also enforces two
 * actual parts independently of Busboy's limit-reached notification semantics. */
function checkMultipartHeaders(contentType: string, body: Buffer) {
  if (!/^multipart\/form-data\s*(?:;|$)/i.test(contentType)) throw unsupported();
  const parameters = contentType.match(/(?:^|;)\s*boundary\s*=/gi);
  const match = /(?:^|;)\s*boundary\s*=\s*(?:"([^"\r\n]+)"|([^;\s\r\n]+))\s*(?:;|$)/i.exec(contentType);
  const boundary = match?.[1] || match?.[2];
  if (parameters?.length !== 1 || !boundary || !/^[0-9A-Za-z'()+_,./:=? -]{1,70}$/.test(boundary) || boundary.endsWith(' ')) throw invalid();
  const first = Buffer.from('--' + boundary + '\r\n');
  if (!body.subarray(0, first.length).equals(first)) throw invalid();
  const delimiter = Buffer.from('\r\n--' + boundary);
  let cursor = first.length, parts = 0;
  while (true) {
    if (++parts > 2) throw invalid();
    const headerEnd = body.indexOf('\r\n\r\n', cursor);
    if (headerEnd < cursor || headerEnd - cursor > 16 * 1024) throw invalid();
    const headers = body.subarray(cursor, headerEnd).toString('latin1').split('\r\n');
    if (headers.length > 32) throw invalid();
    const names = new Set<string>();
    for (const header of headers) {
      const name = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):/.exec(header)?.[1]?.toLowerCase();
      if (!name || names.has(name)) throw invalid();
      names.add(name);
    }
    let next = body.indexOf(delimiter, headerEnd + 4);
    while (next >= 0) {
      const suffix = body.subarray(next + delimiter.length, next + delimiter.length + 2).toString('latin1');
      if (suffix === '--' || suffix === '\r\n') break;
      next = body.indexOf(delimiter, next + delimiter.length);
    }
    if (next < 0) throw invalid();
    cursor = next + delimiter.length;
    if (body.subarray(cursor, cursor + 2).toString('latin1') === '--') {
      const tail = body.subarray(cursor + 2);
      if (tail.length !== 0 && !tail.equals(Buffer.from('\r\n'))) throw invalid();
      return;
    }
    cursor += 2;
  }
}

export async function parseAvatarUpload(contentType: string, body: Buffer): Promise<{ data: Buffer; nickname?: string }> {
  if (!Buffer.isBuffer(body) || body.length === 0) throw invalid();
  if (body.length > AVATAR_BODY_LIMIT) throw tooLarge();
  checkMultipartHeaders(contentType, body);
  return new Promise((resolve, reject) => {
    let parser: ReturnType<typeof busboy>;
    try {
      parser = busboy({ headers: { 'content-type': contentType }, limits: {
        // The preflight allows at most 2 actual parts. A sentinel at 3 avoids
        // reporting the valid file+nickname pair as limit-reached at exactly 2.
        files: 1, fields: 1, parts: 3, fieldNameSize: 64, fieldSize: 512, headerPairs: 32,
        // Busboy flags a file at exactly its threshold as truncated. The extra
        // sentinel byte lets the application accept <= MAX and reject > MAX.
        fileSize: MAX_FILE_BYTES + 1,
      } });
    } catch { reject(invalid()); return; }
    let problem: ApiError | undefined, fileCount = 0, nickname: string | undefined, size = 0;
    const chunks: Buffer[] = [];
    const fail = (error: ApiError) => { problem ??= error; };
    parser.on('file', (name, stream, info) => {
      fileCount++;
      if (name !== 'avatar' || fileCount !== 1) fail(invalid());
      if (!['image/jpeg', 'image/png', 'image/webp', 'application/octet-stream'].includes(info.mimeType)) fail(unsupported());
      if (!['7bit', '8bit', 'binary'].includes(info.encoding)) fail(invalid());
      stream.on('limit', () => fail(tooLarge()));
      stream.on('error', () => fail(invalid()));
      // Always drain each file, including rejected parts, so close/error settles.
      stream.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_FILE_BYTES) fail(tooLarge());
        if (!problem) chunks.push(chunk);
      });
    });
    parser.on('field', (name, value, info) => {
      if (name !== 'nickname' || nickname !== undefined || info.nameTruncated) { fail(invalid()); return; }
      if (info.valueTruncated || typeof value !== 'string') {
        fail(new ApiError(422, 'INVALID_NICKNAME', '昵称须为 1–24 个字符')); return;
      }
      nickname = value;
    });
    parser.on('filesLimit', () => fail(invalid()));
    parser.on('fieldsLimit', () => fail(invalid()));
    parser.on('partsLimit', () => fail(invalid()));
    parser.on('error', () => reject(problem || invalid()));
    parser.on('close', () => {
      if (problem || fileCount !== 1 || size === 0) { reject(problem || invalid()); return; }
      resolve({ data: Buffer.concat(chunks, size), ...(nickname === undefined ? {} : { nickname }) });
    });
    try { parser.end(body); } catch { reject(problem || invalid()); }
  });
}

const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
function imageKind(data: Buffer): 'jpeg' | 'png' | 'webp' {
  if (data.subarray(0, 8).equals(PNG_MAGIC)) return 'png';
  if (data.length >= 3 && data[0] === 255 && data[1] === 216 && data[2] === 255) return 'jpeg';
  if (data.length >= 12 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  const prefix = data.toString('utf8', 0, 256).trimStart();
  if (prefix.startsWith('<') || prefix.startsWith('GIF87a') || prefix.startsWith('GIF89a') || prefix.startsWith('%PDF') ||
    prefix.startsWith('BM') || data.toString('latin1', 4, 8) === 'ftyp' ||
    data.subarray(0, 4).equals(Buffer.from([73, 73, 42, 0])) || data.subarray(0, 4).equals(Buffer.from([77, 77, 0, 42]))) throw unsupported();
  throw invalid();
}

function rejectAnimation(data: Buffer, kind: 'jpeg' | 'png' | 'webp') {
  // libvips can read APNG as its first still frame. Inspect real PNG chunks,
  // rather than searching compressed bytes, to reject animation explicitly.
  if (kind === 'png') {
    let offset = 8;
    while (offset + 12 <= data.length) {
      const length = data.readUInt32BE(offset);
      if (length > data.length - offset - 12) throw invalid();
      const name = data.toString('ascii', offset + 4, offset + 8);
      if (name === 'acTL') throw invalid();
      offset += length + 12;
      if (name === 'IEND') return;
    }
    throw invalid();
  }
  if (kind === 'webp') {
    let offset = 12;
    while (offset + 8 <= data.length) {
      const length = data.readUInt32LE(offset + 4);
      if (length > data.length - offset - 8) throw invalid();
      const name = data.toString('ascii', offset, offset + 4);
      if (name === 'ANIM' || name === 'ANMF' || (name === 'VP8X' && length > 0 && (data[offset + 8] & 2))) throw invalid();
      offset += 8 + length + (length % 2);
    }
  }
}

async function transformAvatar(data: Buffer): Promise<Buffer> {
  if (!Buffer.isBuffer(data) || data.length === 0) throw invalid();
  if (data.length > MAX_FILE_BYTES) throw tooLarge();
  try {
    const kind = imageKind(data);
    rejectAnimation(data, kind);
    const image = sharp(data, { failOn: 'error', limitInputPixels: MAX_PIXELS, animated: false }).timeout({ seconds: 5 });
    const metadata = await image.metadata();
    if (metadata.format !== kind) throw invalid();
    if (!metadata.width || !metadata.height || metadata.width > MAX_EDGE || metadata.height > MAX_EDGE ||
      metadata.width * metadata.height > MAX_PIXELS || (metadata.pages ?? 1) !== 1 || metadata.loop !== undefined || metadata.delay?.length) throw invalid();
    // No keepMetadata/withMetadata: all EXIF, ICC, IPTC and XMP are discarded.
    const result = await image.rotate().resize(256, 256, { fit: 'cover' }).webp({ quality: 82 }).toBuffer();
    if (!result.length || result.length > MAX_OUTPUT_BYTES) throw invalid();
    return result;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw invalid();
  }
}

export function createAvatarDecoder(transform: (data: Buffer) => Promise<Buffer>, capacity = 2) {
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 2) throw new Error('Avatar decoder capacity must be 1 or 2');
  let active = 0;
  return async (data: Buffer): Promise<Buffer> => {
    if (active >= capacity) throw new ApiError(503, 'AVATAR_BUSY', '头像处理繁忙，请稍后重试');
    active++;
    try { return await transform(data); }
    finally { active--; }
  };
}

// One module-level gate is shared by every user and Express app in this process.
export const normalizeAvatar = createAvatarDecoder(transformAvatar);
