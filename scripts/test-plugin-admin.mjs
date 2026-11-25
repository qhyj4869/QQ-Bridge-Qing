// 控制台的插件管理接口（POST /api/plugins）回归。
//
// 这一层最容易出的错不是"接口 500"，而是**半成功**：
//   · 写进 config.json 了，但没重新装载 → 面板显示运行中，行为却没变；
//   · 重新装载了，但没写盘 → 现在生效、下次重启又变回去；
//   · 只改开关时顺手把 options 清空 → 用户点一次"停用"就丢了整套配置；
//   · 非法值（timeoutMs="abc"、options 传数组）被写进 config.json → 面板自己成了故障源，
//     下次重启直接起不来插件。
// 所以这里断言的是「文件状态」与「运行时状态」两边同时正确。
//
// 覆盖：
//   P1  GET /api/plugins 暴露 defaults / options / timeoutMs / limits（控制台表单的来源）
//   P2  停用：写盘 + 从运行时摘掉（钩子没了、teardown 被调用）+ 配置里其它键不动
//   P3  停用状态下只改 options：仍然保持停用，不会顺手把插件重新装上
//   P4  启用并改 options：新配置真的传给了插件（插件自己把 api.config 写进 store）
//   P5  改超时：运行时与 config.json 同步
//   P6  非法超时（50 太小于下限）→ 400，且 config.json 不被污染、插件仍在跑
//   P7  options 传数组 → 400（必须是对象）
//   P8  插件名不存在 → 404；缺 name → 400；没有任何改动 → 400
//   P9  action=reload：重新装载一次（插件 setup 里自增的 boots 加一）
//   P10 带 agent token 的会话主体一律 403（面板操作只属于操作者）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const CONSOLE = { 'x-console-token': 'fixture-console-token' };
let failures = 0;

async function test(name, run) {
  try { await run(); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, '—', error?.stack ?? error); }
}

function call(port, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port, path: pathname, method, headers: { 'content-type': 'application/json', ...CONSOLE, ...headers } },
      (response) => {
        let data = '';
        response.on('data', (chunk) => { data += chunk; });
        response.on('end', () => {
          let json = null;
          try { json = JSON.parse(data); } catch {}
          resolve({ status: response.statusCode, body: data, json });
        });
      },
    );
    request.on('error', reject);
    request.setTimeout(15000, () => request.destroy(new Error('request hung')));
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function withServer(h, run) {
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  try { await run(server.address().port); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

const DEMO_SOURCE = `export const meta = {
  name: 'demo',
  version: '2.0.0',
  description: '测试用插件',
  options: { greeting: 'hi', times: 2, loud: false, extra: { a: 1 } }
};
export default function setup(api) {
  api.store.set('seenConfig', api.config);
  api.store.set('boots', (api.store.get('boots', 0) || 0) + 1);
  return {
    stop() { api.store.set('stopped', true); }
  };
}
`;

const FIXTURE = {
  'plugins-bridge/demo/index.mjs': DEMO_SOURCE,
  'plugins-bridge/demo/plugin.json': JSON.stringify({ name: 'demo', version: '2.0.0' }),
};

const readStore = (h) => {
  try { return JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'plugins', 'demo.json'), 'utf8')); }
  catch { return {}; }
};
const readConfig = (h) => JSON.parse(fs.readFileSync(path.join(h.temp, 'config.json'), 'utf8'));
const entryOf = (h) => (readConfig(h).plugins?.entries?.demo) ?? {};

// ── P1…P9 共用一台夹具桥接（状态是顺序累积的，正好用来验"改了之后还在不在"） ──
await test('P1 GET /api/plugins 暴露 defaults / options / timeoutMs / limits', async () => {
  const h = await bridgeHarness({ files: FIXTURE });
  try {
    await withServer(h, async (port) => {
      const res = await call(port, '/api/plugins');
      assert.equal(res.status, 200);
      assert.equal(res.json?.ok, true, '接口必须成功');
      const demo = (res.json.plugins || []).find((p) => p.name === 'demo');
      assert.ok(demo, '应当发现 demo 插件');
      assert.equal(demo.ok, true, 'demo 应当装载成功');
      assert.equal(demo.enabled, true, '默认是启用状态');
      assert.deepEqual(demo.defaults, { greeting: 'hi', times: 2, loud: false, extra: { a: 1 } }, 'defaults 必须来自 meta.options');
      assert.deepEqual(demo.options, demo.defaults, '没有保存过配置时 options 等于 defaults');
      assert.equal(demo.timeoutMs, res.json.defaultTimeoutMs, '未配置超时时跟上默认值');
      assert.equal(res.json.limits?.minTimeoutMs, 100, 'limits 要给控制台用');
      assert.equal(res.json.limits?.maxTimeoutMs, 600000, 'limits 要给控制台用');
    });
  } finally { await h.close(); }
});

await test('P2 停用：写盘 + 运行时摘掉 + 不动其它配置键', async () => {
  const h = await bridgeHarness({ files: FIXTURE, config: { plugins: { entries: { demo: { options: { greeting: 'hello' } } } } } });
  try {
    await withServer(h, async (port) => {
      const res = await call(port, '/api/plugins', { method: 'POST', body: { name: 'demo', enabled: false } });
      assert.equal(res.status, 200, res.body);
      assert.equal(res.json?.ok, true);
      assert.equal(res.json.plugin?.ok, false, '停用后不该还在运行');
      assert.equal(res.json.plugin?.enabled, false, '停用状态要回显');
      // 磁盘
      const entry = entryOf(h);
      assert.equal(entry.enabled, false, 'config.json 必须记下停用');
      assert.deepEqual(entry.options, { greeting: 'hello' }, '停用不能顺手清掉 options');
      // 运行时
      assert.deepEqual({ ...h.cfg.plugins.entries.demo.options }, { greeting: 'hello' }, '内存 cfg 也要同步');
      assert.equal(readStore(h).stopped, true, 'teardown 必须被调用（钩子要摘干净）');
      const list = await call(port, '/api/plugins');
      const demo = (list.json.plugins || []).find((p) => p.name === 'demo');
      assert.equal(demo.ok, false);
      assert.equal(demo.enabled, false);
      assert.equal(demo.filters.outgoing, 0, '停用后不该留下钩子计数');
    });
  } finally { await h.close(); }
});

await test('P3 停用状态下只改 options：保持停用，不会顺手装回来', async () => {
  const h = await bridgeHarness({ files: FIXTURE });
  try {
    await withServer(h, async (port) => {
      await call(port, '/api/plugins', { method: 'POST', body: { name: 'demo', enabled: false } });
      const bootsBefore = readStore(h).boots;
      const res = await call(port, '/api/plugins', { method: 'POST', body: { name: 'demo', options: { greeting: 'yo' } } });
      assert.equal(res.status, 200, res.body);
      assert.equal(res.json.plugin?.ok, false, '仍然是停用');
      assert.equal(entryOf(h).enabled, false, 'enabled 不该被抹掉');
      assert.deepEqual(entryOf(h).options, { greeting: 'yo' }, 'options 应当更新');
      assert.equal(readStore(h).boots, bootsBefore, '停用状态不该重新 setup');
    });
  } finally { await h.close(); }
});

await test('P4 启用并改 options：新配置真的进了插件（api.config）', async () => {
  const h = await bridgeHarness({ files: FIXTURE });
  try {
    await withServer(h, async (port) => {
      const first = readStore(h).boots;
      const res = await call(port, '/api/plugins', { method: 'POST', body: { name: 'demo', enabled: true, options: { greeting: 'yo' } } });
      assert.equal(res.status, 200, res.body);
      assert.equal(res.json.plugin?.ok, true, '应当重新跑起来');
      const store = readStore(h);
      assert.deepEqual(store.seenConfig, { greeting: 'yo' }, '插件拿到的 api.config 必须是新值');
      assert.equal(store.boots, first + 1, 'setup 应当再跑一次');
      assert.deepEqual(res.json.plugin?.options, { greeting: 'yo', times: 2, loud: false, extra: { a: 1 } }, '面板回显的是「默认值 + 已配置项」合并结果');
      assert.equal(res.json.plugin?.defaults?.times, 2, 'defaults 仍然可用（表单要显示默认值）');
    });
  } finally { await h.close(); }
});

await test('P5 改超时：运行时与 config.json 同步', async () => {
  const h = await bridgeHarness({ files: FIXTURE });
  try {
    await withServer(h, async (port) => {
      const res = await call(port, '/api/plugins', { method: 'POST', body: { name: 'demo', timeoutMs: 1234 } });
      assert.equal(res.status, 200, res.body);
      assert.equal(res.json.plugin?.timeoutMs, 1234, '运行时超时要变');
      assert.equal(entryOf(h).timeoutMs, 1234, 'config.json 要记下');
    });
  } finally { await h.close(); }
});

await test('P6 非法超时 → 400，且不污染 config.json、插件仍在跑', async () => {
  const h = await bridgeHarness({ files: FIXTURE });
  try {
    await withServer(h, async (port) => {
      await call(port, '/api/plugins', { method: 'POST', body: { name: 'demo', timeoutMs: 1234 } });
      for (const bad of [50, 999999, 'abc', -1]) {
        const res = await call(port, '/api/plugins', { method: 'POST', body: { name: 'demo', timeoutMs: bad } });
        assert.equal(res.status, 400, `timeoutMs=${bad} 应当被拒：${res.body}`);
        assert.equal(res.json?.ok, false);
        assert.equal(entryOf(h).timeoutMs, 1234, `非法值 ${bad} 不能写进 config.json`);
      }
      const list = await call(port, '/api/plugins');
      const demo = (list.json.plugins || []).find((p) => p.name === 'demo');
      assert.equal(demo.ok, true, '被拒的请求不该把插件搞挂');
      assert.equal(demo.timeoutMs, 1234, '超时仍是上一个合法值');
    });
  } finally { await h.close(); }
});

await test('P7 options 传数组 / 字符串 → 400', async () => {
  const h = await bridgeHarness({ files: FIXTURE });
  try {
    await withServer(h, async (port) => {
      for (const bad of [[1, 2], 'nope', 5]) {
        const res = await call(port, '/api/plugins', { method: 'POST', body: { name: 'demo', options: bad } });
        assert.equal(res.status, 400, `options=${JSON.stringify(bad)} 应当被拒：${res.body}`);
      }
      assert.equal(entryOf(h).options, undefined, '非法 options 不该落盘');
    });
  } finally { await h.close(); }
});

await test('P8 插件名不存在 404 / 缺 name 400 / 无改动 400', async () => {
  const h = await bridgeHarness({ files: FIXTURE });
  try {
    await withServer(h, async (port) => {
      const unknown = await call(port, '/api/plugins', { method: 'POST', body: { name: 'nope', enabled: false } });
      assert.equal(unknown.status, 404, unknown.body);
      const missing = await call(port, '/api/plugins', { method: 'POST', body: { enabled: false } });
      assert.equal(missing.status, 400, missing.body);
      const empty = await call(port, '/api/plugins', { method: 'POST', body: { name: 'demo' } });
      assert.equal(empty.status, 400, empty.body);
      assert.equal(readConfig(h).plugins?.entries?.nope, undefined, '不存在的插件不该被凭空写进配置');
    });
  } finally { await h.close(); }
});

await test('P9 action=reload：只重新装载，不写盘', async () => {
  const h = await bridgeHarness({ files: FIXTURE });
  try {
    await withServer(h, async (port) => {
      const configBefore = fs.readFileSync(path.join(h.temp, 'config.json'), 'utf8');
      const bootsBefore = readStore(h).boots;
      const res = await call(port, '/api/plugins', { method: 'POST', body: { name: 'demo', action: 'reload' } });
      assert.equal(res.status, 200, res.body);
      assert.equal(res.json.action, 'reload');
      assert.equal(res.json.plugin?.ok, true);
      assert.equal(readStore(h).boots, bootsBefore + 1, 'setup 应当再跑一次');
      assert.equal(fs.readFileSync(path.join(h.temp, 'config.json'), 'utf8'), configBefore, '只重载不该改 config.json');
    });
  } finally { await h.close(); }
});

// ── P10 会话主体（agent token）一律拒绝 ─────────────────────────────────────
await test('P10 带 agent token 的请求 403', async () => {
  const h = await bridgeHarness({ files: FIXTURE });
  try {
    await withServer(h, async (port) => {
      const res = await call(port, '/api/plugins', { method: 'POST', headers: { 'x-agent-token': 'not-a-live-token' }, body: { name: 'demo', enabled: false } });
      assert.equal(res.status, 403, res.body);
      assert.equal(entryOf(h).enabled, undefined, '被拒的请求不能改配置');
    });
  } finally { await h.close(); }
});

if (failures) {
  console.error(`\n失败 ${failures} 组`);
  process.exit(1);
}
console.log('\n全部通过：10 组断言');