// 本地表情缓存回归（2026-12-04）。
//
// 真实故障：部署用的网关是 LLBot 8.3.2，它**没有** add_custom_face / modify_custom_face
// / fetch_custom_face_detail（OB11 侧全部 404「API 不存在」），只有 fetch_custom_face
// 返回纯 URL 数组；而那个 QQ 账号的收藏表情是空的。
// 结果就是：表情体系即便配置全开，qq_collect_sticker 永远报错、表情库永远为 0 条、一张也发不出去。
//
// 本文件验证兜底链路：add_custom_face 不可用时把图片落到 state/sticker-cache/，
// 条目带 localFile，发送与看图都优先读本地文件（不再依赖 QQ CDN 是否还活着）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import { sanitizeLocalStickerFile, normalizeStickerEntry } from '../src/sticker-lib.js';

let failures = 0;
let tests = 0;
async function test(name, run) {
  tests++;
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

// harness 的 FakeBot.getImage 返回这张 1×1 PNG。
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=', 'base64');
// get_image 只接受「安全缓存文件名」形态的 file。
const SAFE_FILE = '0123456789abcdef0123456789abcdef.png';

await test('localFile 白名单：只收 32 位 hex + 图片扩展名', async () => {
  assert.equal(sanitizeLocalStickerFile('0123456789abcdef0123456789abcdef.png'), '0123456789abcdef0123456789abcdef.png');
  assert.equal(sanitizeLocalStickerFile('0123456789ABCDEF0123456789ABCDEF.GIF'), '0123456789abcdef0123456789abcdef.gif');
  // 路径穿越与非常规名字一律清空（否则库文件被篡改就能读任意本地文件）
  for (const bad of ['../secret.png', '/etc/passwd', 'a/../../b.png', '0123456789abcdef0123456789abcdef.png/../x', 'zzz.png', '0123456789abcdef0123456789abcdef.svg', '0123456789abcdef0123456789abcdef']) {
    assert.equal(sanitizeLocalStickerFile(bad), '', `应当拒绝 ${bad}`);
  }
  const entry = normalizeStickerEntry({ id: 'x', url: '', localFile: '../evil.png' });
  assert.equal(entry.localFile, '');
});

await test('add_custom_face 不可用时收藏落到本地缓存并立即可用', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: true, collect: { enabled: true } } } } });
  try {
    h.setMode('reserved2');
    const key = 'group:456';
    // 网关明确不支持：抛「API 不存在」
    h.bot.request = async (action) => { throw new Error(`${action} API 不存在`); };
    // 群友发来一张表情（kind=image + 安全缓存文件名 ⇒ 走 bot.getImage 取字节）
    h.appendSocialV2Message(key, { userId: 789, nickname: '阿豪' }, '[图片]', '[图片]', false, false, 'm-1', [
      { kind: 'image', file: SAFE_FILE, url: '' }
    ], 789);

    const result = await h.collectStickerV2(key, 'm-1', '笑死');
    assert.ok(result?.emojiId, '收藏应当成功（本地兜底）');
    assert.equal(result.local, true);
    assert.equal(result.remark, '笑死');
    assert.ok(result.entry?.localFile, '条目必须带 localFile');
    assert.equal(result.entry.url, '', '本地兜底条目没有 URL');

    const cachePath = path.join(h.stickerCacheDir(), result.entry.localFile);
    assert.ok(fs.existsSync(cachePath), '缓存文件应当落盘');
    assert.deepEqual(fs.readFileSync(cachePath), PNG, '缓存内容应与原图一致');

    // 立刻能从本地缓存读回（qq_get_sticker_image 路径）
    const bytes = await h.readStickerImage(result.entry);
    assert.deepEqual(bytes, PNG);

    // 立刻能发出去：发给网关的是同一张图的 base64，且没有去下载任何 URL
    const before = h.calls.http.length;
    const sent = await h.sendStickerV2(key, result.emojiId);
    assert.equal(sent.entry.id, result.emojiId);
    const stickerCall = h.calls.http.slice(before).find((c) => String(c.url).endsWith('/send_group_msg'));
    assert.ok(stickerCall, '应当发往 send_group_msg');
    const imageSeg = (stickerCall.body.message || []).find((s) => s.type === 'image');
    assert.ok(imageSeg, '消息里必须带 image 段');
    assert.equal(imageSeg.data.file, `base64://${PNG.toString('base64')}`);
  } finally { await h.close(); }
});

await test('网关支持 add_custom_face 时仍然走 QQ 收藏（不写本地文件）', async () => {
  const h = await bridgeHarness({ config: { socialV2: { sticker: { enabled: true, collect: { enabled: true } } } } });
  try {
    h.setMode('reserved2');
    const key = 'group:456';
    // 网关正常：add_custom_face 返回 emoji_id，且同步接口能查到它
    h.bot.request = async (action) => {
      if (action === 'add_custom_face') return { status: 'ok', retcode: 0, data: { emoji_id: 'qq-1' } };
      if (action === 'modify_custom_face') return { status: 'ok', retcode: 0, data: {} };
      if (action === 'fetch_custom_face_detail') return { status: 'ok', retcode: 0, data: [{ emoji_id: 'qq-1', resId: 'qq-1', url: 'https://public.invalid/qq-1', desc: '笑死' }] };
      return { status: 'ok', retcode: 0, data: {} };
    };
    h.appendSocialV2Message(key, { userId: 789, nickname: '阿豪' }, '[图片]', '[图片]', false, false, 'm-2', [
      { kind: 'image', file: SAFE_FILE, url: '' }
    ], 789);

    const result = await h.collectStickerV2(key, 'm-2', '笑死');
    assert.equal(result.emojiId, 'qq-1');
    assert.equal(result.local, undefined, 'QQ 侧成功时不应标 local');
    assert.equal(result.entry?.url, 'https://public.invalid/qq-1');
    assert.equal(result.entry?.localFile, '', 'QQ 侧成功时不写本地缓存');
  } finally { await h.close(); }
});

await test('没有图源的表情条目仍然给出明确的报错（不静默失败）', async () => {
  const h = await bridgeHarness();
  try {
    h.setMode('reserved2');
    h.setStickerEntries([{ id: 'empty-1', url: '', localFile: '', desc: '空条目', source: 'manual' }]);
    await assert.rejects(() => h.sendStickerV2('group:456', 'empty-1'), /没有可发送的图片地址/);
  } finally { await h.close(); }
});

console.log(`\n${failures ? 'FAILED' : 'ALL PASS'}  tests=${tests} failures=${failures}`);
if (failures) process.exit(1);