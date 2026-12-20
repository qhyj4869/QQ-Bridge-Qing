// 视频读取（三期）的离线回归。
//
// 背景（2026-12-17，用户需求「支持读取聊天中的视频」）：
//   QQ 视频段（seg.type='video'）以前只被渲染成文本 [视频]：模型既看不到画面，也没有任何
//   工具能取到它。现在桥接把视频下载下来，用本机 ffmpeg 抽帧拼成一张网格图（沿用动图抽帧
//   的那套思路），再以普通 image part 喂给模型；抽帧不可用时退化成封面图，并把原因写进提示。
//
// 本文件验证：容器探测、URL 后缀、抽帧计划、桥接侧的提取/抓取/降级/开关。
// 不访问网络；不需要 ffmpeg（ffmpeg 相关路径全部用桩或纯函数）。
import assert from 'node:assert/strict';
import { VIDEO_DEFAULTS, mimeFromVideoUrl, planVideoGrid, sniffVideo } from '../src/video-normalize.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

let failures = 0;
let skipped = 0;
async function test(name, run) {
  try { await run(); console.log('PASS', name); }
  catch (error) { failures += 1; console.error('FAIL', name, '\n  ', error?.message ?? error); }
}

// ── 夹具 ────────────────────────────────────────────────────────────────────
const MP4_HEADER = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42', 'ascii')]);
const MOV_HEADER = Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypqt  ', 'ascii')]);
const WEBM_HEADER = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('webm', 'ascii'), Buffer.alloc(8)]);
const MKV_HEADER = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(16)]);
const FLV_HEADER = Buffer.concat([Buffer.from('FLV', 'ascii'), Buffer.from([1, 5, 0, 0, 0, 9, 0, 0, 0, 0])]);
const AVI_HEADER = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.from([0, 0, 0, 0]), Buffer.from('AVI ', 'ascii'), Buffer.from([0, 0, 0, 0])]);
const MP3_BYTES = Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.alloc(32)]);
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const FAKE_GRID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

const gridOk = (note = '视频 640x360 10s，已抽 6 帧拼成 3x2 网格，行优先 左上→右下') =>
  async () => ({ ok: true, buffer: FAKE_GRID_JPEG, mimeType: 'image/jpeg', note });
const gridFail = (message = 'ffmpeg 不可用') => async () => ({ ok: false, error: message });

// ── 纯函数：容器 / 后缀 / 计划 ─────────────────────────────────────────────
await test('sniffVideo 认得 mp4/mov/webm/mkv/flv/avi，不把音频当视频', async () => {
  assert.deepEqual(sniffVideo(MP4_HEADER), { format: 'mp4', mimeType: 'video/mp4' });
  assert.deepEqual(sniffVideo(MOV_HEADER), { format: 'mov', mimeType: 'video/quicktime' });
  assert.deepEqual(sniffVideo(WEBM_HEADER), { format: 'webm', mimeType: 'video/webm' });
  assert.deepEqual(sniffVideo(MKV_HEADER), { format: 'mkv', mimeType: 'video/x-matroska' });
  assert.equal(sniffVideo(FLV_HEADER)?.format, 'flv');
  assert.equal(sniffVideo(AVI_HEADER)?.format, 'avi');
  assert.equal(sniffVideo(MP3_BYTES), null, 'mp3 不是视频');
  assert.equal(sniffVideo(Buffer.from('too short')), null);
  assert.equal(sniffVideo(null), null);
});

await test('mimeFromVideoUrl 按后缀推断，忽略 query/hash', async () => {
  assert.equal(mimeFromVideoUrl('https://cdn.example/v.mp4?token=1'), 'video/mp4');
  assert.equal(mimeFromVideoUrl('https://cdn.example/v.mov'), 'video/quicktime');
  assert.equal(mimeFromVideoUrl('https://cdn.example/v.webm'), 'video/webm');
  assert.equal(mimeFromVideoUrl('https://cdn.example/v.mkv'), 'video/x-matroska');
  assert.equal(mimeFromVideoUrl('https://cdn.example/v.flv'), 'video/x-flv');
  assert.equal(mimeFromVideoUrl('https://cdn.example/v.avi'), 'video/x-msvideo');
  assert.equal(mimeFromVideoUrl('https://cdn.example/v.bin'), 'video/mp4', '未知后缀退回 mp4');
  assert.equal(mimeFromVideoUrl(''), '');
});

await test('planVideoGrid：10s 视频抽 6 帧拼 3x2，帧率随采样跨度计算', async () => {
  const plan = planVideoGrid({ durationMs: 10_000 }, { maxFrames: 6 });
  assert.equal(plan.cols, 3);
  assert.equal(plan.rows, 2);
  assert.equal(plan.sampleFrames, 6);
  assert.equal(plan.estimated, false);
  assert.equal(plan.truncated, false);
  assert.ok(Math.abs(plan.fps - 0.6) < 1e-9, `fps=${plan.fps}`);
  assert.equal(plan.scannedMs, 10_000);
});

await test('planVideoGrid：短视频、时长未知、超长视频的退化', async () => {
  const short = planVideoGrid({ durationMs: 500 }, { maxFrames: 6 });
  // 0.5s 每 200ms 一帧就够：3 帧，而不是硬凑 6 张一样的图。
  assert.equal(short.sampleFrames, 3);
  assert.equal(short.cols, 3);
  assert.equal(short.rows, 1);

  const unknown = planVideoGrid(null, { maxFrames: 6 });
  assert.equal(unknown.estimated, true, '时长未知要按估算处理');
  assert.equal(unknown.scannedMs, 10_000);

  const long = planVideoGrid({ durationMs: 600_000 }, { maxFrames: 6, maxScanSeconds: 300 });
  assert.equal(long.truncated, true);
  assert.equal(long.scannedMs, 300_000);
  assert.ok(long.fps < 0.03, `超长视频 fps 应很小（${long.fps}）`);
});

await test('VIDEO_DEFAULTS 是安全默认：开着但保守', async () => {
  assert.equal(VIDEO_DEFAULTS.enabled, true);
  assert.ok(VIDEO_DEFAULTS.maxFrames >= 2 && VIDEO_DEFAULTS.maxFrames <= 12);
  assert.ok(VIDEO_DEFAULTS.maxBytes >= 1 * 1024 * 1024);
  assert.ok(VIDEO_DEFAULTS.maxModelBytes <= 4 * 1024 * 1024);
});

// ── 桥接：分段提取 / 文本渲染 ───────────────────────────────────────────────
await test('extractMediaFromSegments：video 段规范化为 kind=video（字段全字符串）', async () => {
  const h = await bridgeHarness();
  try {
    const [entry] = h.extractMediaFromSegments([{
      type: 'video',
      data: { file: 'v.mp4', url: 'https://cdn.example/v.mp4', thumb: 'https://cdn.example/v.jpg', seconds: 12, width: 1080, height: 1920, file_size: 12345 }
    }]);
    assert.equal(entry.kind, 'video');
    assert.equal(entry.file, 'v.mp4');
    assert.equal(entry.url, 'https://cdn.example/v.mp4');
    assert.equal(entry.thumb, 'https://cdn.example/v.jpg');
    assert.equal(entry.seconds, '12');
    assert.equal(entry.width, '1080');
    assert.equal(entry.height, '1920');
    assert.equal(entry.fileSize, '12345');
  } finally { await h.close(); }
});

await test('segmentsToText：video 段渲染成 [视频]', async () => {
  const h = await bridgeHarness();
  try {
    assert.equal(await h.segmentsToText([{ type: 'video', data: {} }]), '[视频]');
  } finally { await h.close(); }
});

await test('mediaHintFor：有视频时标题变成【图片/表情/视频】并提示网格图', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2'); // 一代（内置视觉）不提示工具，reserved2 才提示去看
    const hint = h.mediaHintFor('group:456', 'ref-1', [{ kind: 'video', url: 'https://cdn.example/v.mp4' }]);
    assert.ok(hint.includes('【图片/表情/视频】'), hint);
    assert.ok(hint.includes('视频会抽帧拼成网格图'), hint);
    assert.ok(hint.includes('qq_get_message_images'), hint);
    const noVideo = h.mediaHintFor('group:456', 'ref-1', [{ kind: 'image', file: 'a.png' }]);
    assert.ok(noVideo.includes('【图片/表情】'), noVideo);
  } finally { await h.close(); }
});

// ── 桥接：上限 / 开关 / 校验 ────────────────────────────────────────────────
await test('MAX_VIDEO_BYTES：默认 32MiB，可配置并夹在 1–64MiB', async () => {
  const h = await bridgeHarness();
  try { assert.equal(h.MAX_VIDEO_BYTES, 32 * 1024 * 1024); } finally { await h.close(); }

  const small = await bridgeHarness({ config: { socialV2: { media: { video: { maxBytes: 1000 } } } } });
  try { assert.equal(small.MAX_VIDEO_BYTES, 1024 * 1024, '低于下限要夹到 1MiB'); } finally { await small.close(); }

  const huge = await bridgeHarness({ config: { socialV2: { media: { video: { maxBytes: 999 * 1024 * 1024 } } } } });
  try { assert.equal(huge.MAX_VIDEO_BYTES, 64 * 1024 * 1024, '高于上限要夹到 64MiB'); } finally { await huge.close(); }
});

await test('acceptVideoBuffer：认容器、拒垃圾、拒超限', async () => {
  const h = await bridgeHarness({ config: { socialV2: { media: { video: { maxBytes: 1024 * 1024 } } } } });
  try {
    const accepted = h.acceptVideoBuffer(MP4_HEADER);
    assert.equal(accepted?.mimeType, 'video/mp4');
    assert.equal(h.acceptVideoBuffer(Buffer.from('definitely not a video')), null);
    const oversized = Buffer.alloc(1024 * 1024 + 1);
    MP4_HEADER.copy(oversized, 0);
    assert.equal(h.acceptVideoBuffer(oversized), null, '超过 maxBytes 应拒绝');
  } finally { await h.close(); }
});

await test('videoMediaLimits：video.enabled=false 或 media.normalize=false 都会关闭抽帧', async () => {
  const on = await bridgeHarness();
  try { assert.equal(on.videoMediaLimits.enabled, true); } finally { await on.close(); }

  const off = await bridgeHarness({ config: { socialV2: { media: { video: { enabled: false } } } } });
  try { assert.equal(off.videoMediaLimits.enabled, false); } finally { await off.close(); }

  const noNormalize = await bridgeHarness({ config: { socialV2: { media: { normalize: false } } } });
  try { assert.equal(noNormalize.videoMediaLimits.enabled, false); } finally { await noNormalize.close(); }
});

// ── 桥接：抓取 ──────────────────────────────────────────────────────────────
await test('fetchOneBotVideo：URL 直接抓取，认出 MP4 容器', async () => {
  const seen = [];
  const h = await bridgeHarness({
    globals: {
      safeFetchBuffer: async (url) => { seen.push(url); return { buffer: MP4_HEADER }; }
    }
  });
  try {
    const got = await h.fetchOneBotVideo({ kind: 'video', url: 'https://cdn.example/v.mp4' });
    assert.ok(got?.buffer, '应拿到字节');
    assert.equal(got.mimeType, 'video/mp4');
    assert.deepEqual(seen, ['https://cdn.example/v.mp4']);
  } finally { await h.close(); }
});

await test('fetchOneBotVideo：抓到非视频字节时返回可读的 error', async () => {
  const h = await bridgeHarness({
    globals: { safeFetchBuffer: async () => ({ buffer: Buffer.from('junk payload') }) }
  });
  try {
    const got = await h.fetchOneBotVideo({ kind: 'video', url: 'https://cdn.example/v.mp4' });
    assert.equal(got.buffer, undefined);
    assert.ok(got.error, '失败必须带原因');
  } finally { await h.close(); }
});

// ── 桥接：喂模型（抽帧成功 / 退封面 / 关闭） ───────────────────────────────
await test('resolveMediaList：视频抽帧成功时贴 [视频1] + 网格图', async () => {
  const h = await bridgeHarness({
    globals: {
      safeFetchBuffer: async () => ({ buffer: MP4_HEADER }),
      normalizeVideoForModel: gridOk()
    }
  });
  try {
    const parts = await h.resolveMediaList([{ kind: 'video', url: 'https://cdn.example/v.mp4' }]);
    const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
    assert.ok(text.includes('[视频1]'), text);
    assert.ok(text.includes('已抽 6 帧拼成 3x2 网格'), text);
    const image = parts.find((p) => p.type === 'image');
    assert.ok(image, '应当产出一个 image part');
    assert.equal(image.mediaType, 'image/jpeg');
    assert.equal(image.name, 'qq-video-1.jpg');
  } finally { await h.close(); }
});

await test('resolveMediaList：抽帧失败退封面图，并写明原因', async () => {
  const h = await bridgeHarness({
    globals: {
      safeFetchBuffer: async (url) => ({ buffer: String(url).includes('cover') ? PNG_1X1 : MP4_HEADER }),
      normalizeVideoForModel: gridFail('ffmpeg 退出码 1'),
      normalizeImageForModel: async (buf) => ({ ok: true, buffer: buf, mimeType: 'image/png', note: '' })
    }
  });
  try {
    const parts = await h.resolveMediaList([{
      kind: 'video',
      url: 'https://cdn.example/v.mp4',
      thumb: 'https://cdn.example/cover.jpg'
    }]);
    const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
    assert.ok(text.includes('视频抽帧失败：ffmpeg 退出码 1'), text);
    assert.ok(text.includes('只提供封面图'), text);
    const image = parts.find((p) => p.type === 'image');
    assert.ok(image);
    assert.equal(image.name, 'qq-video-cover-1.jpg');
  } finally { await h.close(); }
});

await test('resolveMediaList：抽帧关闭时连下载都不做', async () => {
  const seen = [];
  const h = await bridgeHarness({
    config: { socialV2: { media: { video: { enabled: false } } } },
    globals: { safeFetchBuffer: async (url) => { seen.push(url); return { buffer: MP4_HEADER }; } }
  });
  try {
    const parts = await h.resolveMediaList([{ kind: 'video', url: 'https://cdn.example/v.mp4' }]);
    assert.equal(parts.length, 1);
    assert.equal(parts[0].type, 'text');
    assert.equal(parts[0].text, '[视频1（抽帧已关闭，未下载）]');
    assert.deepEqual(seen, [], '关闭时不应发起下载');
  } finally { await h.close(); }
});

await test('fetchMediaData（MCP 端点）：视频返回 data + 网格说明', async () => {
  const h = await bridgeHarness({
    globals: {
      safeFetchBuffer: async () => ({ buffer: MP4_HEADER }),
      normalizeVideoForModel: gridOk()
    }
  });
  try {
    const out = await h.fetchMediaData([{ kind: 'video', url: 'https://cdn.example/v.mp4', seconds: 10, width: 640, height: 360 }]);
    assert.equal(out.length, 1);
    const item = out[0];
    assert.equal(item.kind, 'video');
    assert.equal(item.mimeType, 'image/jpeg');
    assert.ok(item.data, '应带 base64 数据');
    assert.ok(item.text.includes('已抽 6 帧'), item.text);
    assert.equal(item.seconds, '10');
  } finally { await h.close(); }
});

await test('fetchMediaData：关闭抽帧时只给元数据，不下载', async () => {
  const h = await bridgeHarness({ config: { socialV2: { media: { video: { enabled: false } } } } });
  try {
    const out = await h.fetchMediaData([{ kind: 'video', url: 'https://cdn.example/v.mp4' }]);
    assert.equal(out[0].kind, 'video');
    assert.equal(out[0].data, undefined);
    assert.ok(out[0].text.includes('视频抽帧已关闭'), out[0].text);
  } finally { await h.close(); }
});

console.log(`\n${failures ? 'FAILED' : 'ALL PASS'}  failures=${failures} skipped=${skipped}`);
if (failures) process.exit(1);
