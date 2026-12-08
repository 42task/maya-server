import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import test from 'node:test';
import sharp from 'sharp';
import { ApiError } from '../src/domain.ts';
import { AVATAR_BODY_LIMIT, createAvatarDecoder, normalizeAvatar, parseAvatarUpload } from '../src/avatar.ts';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const isError = (code: string, status: number) => (error: unknown) => error instanceof ApiError && error.code === code && error.status === status;
type Part = { name: string; data: string | Buffer; filename?: string; type?: string; extraHeaders?: string[] };
function form(parts: Part[], boundary = 'maya-avatar-test') {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const file = Buffer.isBuffer(part.data);
    chunks.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + part.name + '"' +
      (file ? '; filename="' + (part.filename ?? 'avatar.png') + '"' : '') + '\r\n' +
      (file ? 'Content-Type: ' + (part.type ?? 'image/png') + '\r\n' : '') +
      (part.extraHeaders?.length ? part.extraHeaders.join('\r\n') + '\r\n' : '') + '\r\n'));
    chunks.push(Buffer.from(part.data)); chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from('--' + boundary + '--\r\n'));
  return { type: 'multipart/form-data; boundary=' + boundary, body: Buffer.concat(chunks) };
}
const sample = async (format: 'png' | 'jpeg' | 'webp' = 'png', width = 64, height = 40) =>
  sharp({ create: { width, height, channels: 4, background: '#326947' } }).toFormat(format).toBuffer();

test('multipart accepts one avatar and optional UTF-8 nickname in either order and ignores the filename', async () => {
  const data = await sample('jpeg');
  for (const parts of [
    [{ name: 'avatar', data, filename: '../../private.env', type: 'application/octet-stream' }, { name: 'nickname', data: '码鸭 🦆' }],
    [{ name: 'nickname', data: '码鸭 🦆' }, { name: 'avatar', data, type: 'image/jpeg' }],
  ]) {
    const upload = form(parts);
    assert.deepEqual(await parseAvatarUpload(upload.type, upload.body), { data, nickname: '码鸭 🦆' });
  }
  const upload = form([{ name: 'avatar', data }]);
  assert.deepEqual(await parseAvatarUpload(upload.type, upload.body), { data });
});

test('multipart requires exactly one correctly named file and rejects extra or duplicate fields and files', async () => {
  const data = await sample();
  for (const parts of [
    [], [{ name: 'nickname', data: '鸭' }], [{ name: 'other', data }], [{ name: 'avatar', data: 'not a file' }],
    [{ name: 'avatar', data }, { name: 'avatar', data }],
    [{ name: 'avatar', data }, { name: 'avatarUrl', data: 'https://other.invalid/image.png' }],
    [{ name: 'avatar', data }, { name: 'nickname', data: '鸭' }, { name: 'nickname', data: '鸭二' }],
    [{ name: 'avatar', data }, { name: 'nickname', data: '鸭' }, { name: 'another', data: 'x' }],
  ]) {
    const upload = form(parts);
    await assert.rejects(parseAvatarUpload(upload.type, upload.body), isError('INVALID_AVATAR', 422));
  }
});

test('multipart rejects unsupported declared types and oversized nickname fields without trusting names', async () => {
  const data = await sample();
  for (const type of ['image/svg+xml', 'image/gif', 'text/plain']) {
    const upload = form([{ name: 'avatar', data, filename: 'avatar.jpg', type }]);
    await assert.rejects(parseAvatarUpload(upload.type, upload.body), isError('UNSUPPORTED_AVATAR_TYPE', 415));
  }
  const upload = form([{ name: 'avatar', data }, { name: 'nickname', data: 'a'.repeat(513) }]);
  await assert.rejects(parseAvatarUpload(upload.type, upload.body), isError('INVALID_NICKNAME', 422));
});

test('multipart permits exactly two MiB but rejects either file or total wire overflow', async () => {
  const allowed = form([{ name: 'avatar', data: Buffer.alloc(MAX_FILE_BYTES), type: 'application/octet-stream' }]);
  assert.equal((await parseAvatarUpload(allowed.type, allowed.body)).data.length, MAX_FILE_BYTES);
  const tooBig = form([{ name: 'avatar', data: Buffer.alloc(MAX_FILE_BYTES + 1), type: 'application/octet-stream' }]);
  await assert.rejects(parseAvatarUpload(tooBig.type, tooBig.body), isError('AVATAR_TOO_LARGE', 413));
  await assert.rejects(parseAvatarUpload(allowed.type, Buffer.alloc(AVATAR_BODY_LIMIT + 1)), isError('AVATAR_TOO_LARGE', 413));
});

test('multipart enforces thirty-two actual header pairs and rejects malformed boundaries and duplicate headers', async () => {
  const data = await sample();
  const allowed = form([{ name: 'avatar', data, extraHeaders: Array.from({ length: 30 }, (_, index) => 'X-Header-' + index + ': v') }]);
  assert.deepEqual((await parseAvatarUpload(allowed.type, allowed.body)).data, data);
  const overflow = form([{ name: 'avatar', data, extraHeaders: Array.from({ length: 31 }, (_, index) => 'X-Header-' + index + ': v') }]);
  await assert.rejects(parseAvatarUpload(overflow.type, overflow.body), isError('INVALID_AVATAR', 422));
  const duplicated = form([{ name: 'avatar', data, extraHeaders: ['Content-Type: image/jpeg'] }]);
  await assert.rejects(parseAvatarUpload(duplicated.type, duplicated.body), isError('INVALID_AVATAR', 422));
  await assert.rejects(parseAvatarUpload(allowed.type, allowed.body.subarray(0, -8)), isError('INVALID_AVATAR', 422));
  await assert.rejects(parseAvatarUpload('multipart/form-data', allowed.body), isError('INVALID_AVATAR', 422));
  await assert.rejects(parseAvatarUpload(allowed.type + '; boundary=another', allowed.body), isError('INVALID_AVATAR', 422));
  await assert.rejects(parseAvatarUpload('application/json', Buffer.from('{}')), isError('UNSUPPORTED_AVATAR_TYPE', 415));
});

test('JPEG, PNG and WebP are decoded and re-encoded as bounded 256-square WebP without metadata', async () => {
  for (const format of ['jpeg', 'png', 'webp'] as const) {
    const result = await normalizeAvatar(await sample(format));
    const metadata = await sharp(result).metadata();
    assert.equal(metadata.format, 'webp'); assert.equal(metadata.width, 256); assert.equal(metadata.height, 256);
    assert.ok(result.length > 0 && result.length <= 256 * 1024);
    for (const key of ['exif', 'icc', 'iptc', 'xmp', 'orientation'] as const) assert.equal(metadata[key], undefined);
  }
});

test('EXIF orientation is applied and original camera/author metadata is discarded', async () => {
  const input = await sharp({ create: { width: 80, height: 40, channels: 3, background: '#c76431' } })
    .withMetadata({ orientation: 6 }).withExif({ IFD0: { Artist: 'test camera owner', ImageDescription: 'private metadata' } }).jpeg().toBuffer();
  const before = await sharp(input).metadata();
  assert.equal(before.orientation, 6); assert.ok(before.exif); assert.ok(before.icc);
  const result = await normalizeAvatar(input), after = await sharp(result).metadata();
  assert.equal(after.width, 256); assert.equal(after.height, 256);
  assert.equal(after.exif, undefined); assert.equal(after.icc, undefined); assert.equal(after.orientation, undefined);
  assert.equal(result.includes(Buffer.from('test camera owner')), false);
});

test('unsupported real formats cannot enter a decoder as a filename, MIME claim or external URL', async () => {
  const samples = [
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><image href="https://other.invalid/private.png"/></svg>'),
    Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
    await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).tiff().toBuffer(),
    await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).avif().toBuffer(),
  ];
  for (const data of samples) await assert.rejects(normalizeAvatar(data), isError('UNSUPPORTED_AVATAR_TYPE', 415));
  await assert.rejects(normalizeAvatar(Buffer.from('https://other.invalid/avatar.jpg')), isError('INVALID_AVATAR', 422));
});

test('corrupt/truncated images are rejected with sanitized codec errors', async () => {
  const png = await sample();
  for (const data of [Buffer.alloc(0), Buffer.from('not an image'), png.subarray(0, 24), Buffer.from([255, 216, 255, 0])]) {
    await assert.rejects(normalizeAvatar(data), error => {
      assert.ok(isError('INVALID_AVATAR', 422)(error));
      assert.equal((error as Error).message, '头像无效，请选择单帧 JPEG、PNG 或 WebP 图片');
      return true;
    });
  }
  await assert.rejects(normalizeAvatar(Buffer.alloc(MAX_FILE_BYTES + 1)), isError('AVATAR_TOO_LARGE', 413));
});

test('pixel and edge limits are independent and an image at the pixel ceiling remains valid', async () => {
  const wide = await sample('png', 4097, 1);
  const pixels = await sample('png', 2049, 2048);
  for (const input of [wide, pixels]) await assert.rejects(normalizeAvatar(input), isError('INVALID_AVATAR', 422));
  assert.equal((await sharp(await normalizeAvatar(await sample('png', 2048, 2048))).metadata()).width, 256);
  assert.equal((await sharp(await normalizeAvatar(await sample('png', 4096, 1))).metadata()).height, 256);
});

function pngChunk(name: string, data: Buffer) {
  const payload = Buffer.concat([Buffer.from(name), data]);
  let crc = 0xffffffff;
  for (const byte of payload) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  const length = Buffer.alloc(4), checksum = Buffer.alloc(4);
  length.writeUInt32BE(data.length); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, payload, checksum]);
}
function animatedPng() {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6;
  const actl = Buffer.alloc(8); actl.writeUInt32BE(2);
  const control = (sequence: number) => {
    const buffer = Buffer.alloc(26); buffer.writeUInt32BE(sequence); buffer.writeUInt32BE(1, 4); buffer.writeUInt32BE(1, 8);
    buffer.writeUInt16BE(1, 20); buffer.writeUInt16BE(10, 22); return buffer;
  };
  const sequence = Buffer.alloc(4); sequence.writeUInt32BE(2);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', ihdr), pngChunk('acTL', actl),
    pngChunk('fcTL', control(0)), pngChunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0, 255]))),
    pngChunk('fcTL', control(1)), pngChunk('fdAT', Buffer.concat([sequence, deflateSync(Buffer.from([0, 0, 0, 255, 255]))])), pngChunk('IEND', Buffer.alloc(0))]);
}

test('animated WebP and APNG are rejected instead of silently publishing their first frame', async () => {
  const animatedWebp = await sharp(Buffer.from([255, 0, 0, 255, 0, 0, 255, 255]),
    { raw: { width: 1, height: 2, channels: 4, pageHeight: 1 } }).webp({ loop: 0, delay: [100, 100] }).toBuffer();
  assert.equal((await sharp(animatedWebp, { animated: true }).metadata()).pages, 2);
  const apng = animatedPng();
  assert.equal((await sharp(apng).metadata()).format, 'png');
  for (const input of [animatedWebp, apng]) await assert.rejects(normalizeAvatar(input), isError('INVALID_AVATAR', 422));
});

test('the real module-level decoder gate rejects the third in-flight image and recovers after completion', async () => {
  const input = await sample();
  const first = normalizeAvatar(input), second = normalizeAvatar(input);
  await assert.rejects(normalizeAvatar(input), isError('AVATAR_BUSY', 503));
  await Promise.all([first, second]);
  assert.ok((await normalizeAvatar(input)).length > 0);
});

test('decoder errors release their slot and a full gate never queues more work', async () => {
  const pending: Array<{ resolve: (value: Buffer) => void; reject: (error: Error) => void }> = [];
  const decode = createAvatarDecoder(() => new Promise<Buffer>((resolve, reject) => pending.push({ resolve, reject })));
  const first = decode(Buffer.from('first')), second = decode(Buffer.from('second'));
  await assert.rejects(decode(Buffer.from('third')), isError('AVATAR_BUSY', 503));
  assert.equal(pending.length, 2);
  pending[0].reject(new Error('simulated codec failure'));
  await assert.rejects(first, /simulated codec failure/);
  const fourth = decode(Buffer.from('fourth'));
  assert.equal(pending.length, 3);
  pending[1].resolve(Buffer.from('second')); pending[2].resolve(Buffer.from('fourth'));
  assert.deepEqual(await Promise.all([second, fourth]), [Buffer.from('second'), Buffer.from('fourth')]);
  assert.throws(() => createAvatarDecoder(async data => data, 3));
  assert.equal(sharp.concurrency(), 1);
  assert.equal(sharp.cache().memory.max, 16); assert.equal(sharp.cache().files.max, 0); assert.equal(sharp.cache().items.max, 20);
});
