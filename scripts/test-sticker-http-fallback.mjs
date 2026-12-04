// 表情库同步的「WS 挂掉」兜底回归（2026-10-18）。
//
// 真实故障：`fetch_custom_face_detail` 原来只走 SnowLuma 的 WS action。WS 重连窗口里
// 同步必然失败 —— 日志实测 33 次同步 16 次失败（≈48%，全是 WS closed），
// 表现就是"收藏表情时有时无"，以及 qq_get_sticker_image 报「找不到表情」。
// 而同一个网关的 HTTP 口一直可用（onebotSend / fetch_ptt_text 都在用）。
//
// 本文件验证：WS 正常时走 WS（不多打一次 HTTP）；WS 失败时自动改走 HTTP，且结果标 via=http。
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

let failures = 0;
let tests = 0;
async function test(name, run) {
  tests++;
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

// 一个只用来"演 WS 挂掉"的客户端：除了被桥接订阅的事件方法，request 一律抛错。
class WsDownBot {
  onPrivateMessage() {}
  onGroupMessage() {}
  onNotice() {}
  onEvent() {}
  onEventError() {}
  async request() { throw new Error('SnowLuma WebSocket closed before opening'); }
  async getImage() { return null; }
  async fetchFaceEntity() { return null; }
  async sendPrivateMessage() {}
  async sendGroupMessage() {}
  async connect() {}
  close() {}
}

// 一个"WS 正常"的客户端：返回合法的收藏表情数组。
class WsUpBot extends WsDownBot {
  async request(action) {
    if (action === 'fetch_custom_face_detail') {
      return { status: 'ok', retcode: 0, data: [{ emoji_id: 'ws-fixture-sticker', resId: 'ws-fixture-sticker', url: 'https://public.invalid/ws-sticker', md5: '11223344556677889900AABBCCDDEEFF', desc: 'WS 表情' }] };
    }
    return { status: 'ok', retcode: 0, data: {} };
  }
}

const httpCalls = (h) => h.calls.http.filter((c) => String(c.url).endsWith('/fetch_custom_face_detail'));

await test('WS 正常时走 WS，不额外打 HTTP', async () => {
  const h = await bridgeHarness({ globals: { SnowLumaWebSocketClient: WsUpBot } });
  try {
    h.setMode('reserved2');
    const synced = await h.syncStickerLibrary(true);
    assert.ok(synced, '同步应当成功');
    assert.equal(synced.via, 'ws');
    assert.equal(synced.entries.length, 1);
    assert.equal(synced.entries[0].id, 'ws-fixture-sticker');
    assert.equal(httpCalls(h).length, 0, 'WS 成功时不该再打 HTTP（不增加正常路径延迟）');
  } finally { await h.close(); }
});

await test('WS 挂了自动改走 OneBot HTTP，结果标 via=http', async () => {
  const h = await bridgeHarness({ globals: { SnowLumaWebSocketClient: WsDownBot } });
  try {
    h.setMode('reserved2');
    const synced = await h.syncStickerLibrary(true);
    assert.ok(synced, 'WS 失败时必须有兜底，而不是整条链路失败');
    assert.equal(synced.via, 'http');
    assert.equal(synced.entries.length, 1);
    assert.equal(synced.entries[0].id, 'http-fixture-sticker');
    assert.equal(synced.entries[0].desc, 'HTTP 兜底表情');
    const calls = httpCalls(h);
    assert.equal(calls.length, 1, '应当只打一次 HTTP');
    assert.deepEqual(calls[0].body, { count: 100 }, '要带上与 WS 路径相同的参数');
  } finally { await h.close(); }
});

await test('HTTP 兜底也失败时仍然返回 null（不炸、不清空本地库）', async () => {
  const h = await bridgeHarness({
    globals: {
      SnowLumaWebSocketClient: WsDownBot,
      // 覆盖 harness 的通用 fetch：模拟 HTTP 口也连不上
      fetch: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:3000'); }
    }
  });
  try {
    h.setMode('reserved2');
    const synced = await h.syncStickerLibrary(true);
    assert.equal(synced, null, '两条路都失败时按原约定返回 null（调用方用缓存）');
  } finally { await h.close(); }
});

await test('HTTP 返回的不是数组时不合并（防拿坏数据清空表情库）', async () => {
  const h = await bridgeHarness({
    globals: {
      SnowLumaWebSocketClient: WsDownBot,
      // 覆盖 harness 的通用 fetch：让 HTTP 兜底返回一个对象而不是数组
      fetch: async (url) => ({
        ok: true,
        status: 200,
        json: async () => ({ status: 'ok', retcode: 0, data: { not: 'an array' } })
      })
    }
  });
  try {
    h.setMode('reserved2');
    const synced = await h.syncStickerLibrary(true);
    assert.equal(synced, null);
  } finally { await h.close(); }
});

await test('detail 接口 404 时退回 fetch_custom_face（URL 数组兼容模式）', async () => {
  // LLBot 8.x/9.x 没有 fetch_custom_face_detail，只实现 fetch_custom_face 且返回纯 URL 数组。
  // 不兼容这一层时表情库永远同步不到东西（实测网关就是这么回的）。
  const urls = ['https://gchat.qpic.cn/gchatpic_new/0/0-0-ABC123/0?term=2', 'http://example.invalid/emoji/xyz.gif'];
  const h = await bridgeHarness({
    globals: {
      SnowLumaWebSocketClient: WsDownBot,
      fetch: async (url) => {
        const target = String(url);
        if (target.includes('/fetch_custom_face_detail')) {
          return { ok: true, status: 200, json: async () => ({ status: 'failed', retcode: 404, message: 'fetch_custom_face_detail API 不存在' }) };
        }
        if (target.includes('/fetch_custom_face')) {
          return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: urls }) };
        }
        return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: {} }) };
      }
    }
  });
  try {
    h.setMode('reserved2');
    const synced = await h.syncStickerLibrary(true);
    assert.ok(synced, '兼容模式应当同步成功');
    assert.equal(synced.via, 'http-url-list');
    assert.equal(synced.entries.length, 2);
    assert.equal(synced.entries[0].url, urls[0]);
    assert.match(synced.entries[0].id, /^[0-9a-f]{32}$/, '无 emoji_id 时应由 URL 派生稳定 id');
    // 同一 URL 再同步一次必须得到同一个 id（否则本地笔记每次同步都会丢）
    const again = await h.syncStickerLibrary(true);
    assert.equal(again.entries[0].id, synced.entries[0].id);
  } finally { await h.close(); }
});

await test('兼容模式只保留 http(s) URL（其余发送必然失败）', async () => {
  // 兼容模式的输入是网关直接给的 URL 数组，不保证都是 http(s)；
  // 非 http(s) 的条目必须过滤掉，否则 qq_send_sticker 拿 safeFetchBuffer 必然失败。
  const h = await bridgeHarness({
    globals: {
      SnowLumaWebSocketClient: WsDownBot,
      fetch: async (url) => {
        const target = String(url);
        if (target.includes('/fetch_custom_face_detail')) {
          return { ok: true, status: 200, json: async () => ({ status: 'failed', retcode: 404 }) };
        }
        if (target.includes('/fetch_custom_face')) {
          return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: ['file:///tmp/a.gif', 'not-a-url', 'https://ok.invalid/a.gif'] }) };
        }
        return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: {} }) };
      }
    }
  });
  try {
    h.setMode('reserved2');
    const synced = await h.syncStickerLibrary(true);
    assert.equal(synced.entries.length, 1, '只保留 http(s) URL');
    assert.equal(synced.entries[0].url, 'https://ok.invalid/a.gif');
  } finally { await h.close(); }
});

await test('兼容模式返回非数组时不合并', async () => {
  const h = await bridgeHarness({
    globals: {
      SnowLumaWebSocketClient: WsDownBot,
      fetch: async (url) => {
        const target = String(url);
        if (target.includes('/fetch_custom_face')) {
          return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: null }) };
        }
        throw new Error('detail should not be reachable here');
      }
    }
  });
  try {
    h.setMode('reserved2');
    const synced = await h.syncStickerLibrary(true);
    assert.equal(synced, null);
  } finally { await h.close(); }
});

await test('兼容模式派生 id：同一主机路径下的不同表情不会撞成同一条', async () => {
  const h = await bridgeHarness();
  try {
    const urls = [
      'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=AAA&spec=0&rkey=one',
      'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=BBB&spec=0&rkey=one'
    ];
    const entries = h.stickerEntriesFromUrls(urls);
    assert.equal(entries.length, 2);
    assert.notEqual(entries[0].id, entries[1].id, '不同 fileid 必须是不同 id');
    assert.equal(entries[0].url, urls[0], 'url 原样保留（rkey 是下载凭据，仍要用它下载）');
    assert.equal(entries[1].url, urls[1], 'url 原样保留');
  } finally { await h.close(); }
});

await test('兼容模式派生 id：rkey 轮换后同一张图仍是同一个 id', async () => {
  const h = await bridgeHarness();
  try {
    const first = h.stickerEntriesFromUrls(['https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=AAA&spec=0&rkey=one|null']);
    const second = h.stickerEntriesFromUrls(['https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=AAA&spec=0&rkey=two|abc']);
    assert.equal(first[0].id, second[0].id, 'rkey 不参与派生，id 必须稳定');
    assert.match(first[0].id, /^[0-9a-f]{32}$/);
  } finally { await h.close(); }
});

console.log(`\n${failures ? 'FAILED' : 'ALL PASS'}  tests=${tests} failures=${failures}`);
if (failures) process.exit(1);
