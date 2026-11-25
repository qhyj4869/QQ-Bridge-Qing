// 多管理员（两个 ownerQQ）回归：管理员从一个变成多个，最容易出的错不是"解析不进去"，
// 而是某处权限判定仍然只认第一个号 —— 于是第二个管理员在那一条路径上静默失权
// （审批收不到、管理命令被拒、closed-agent 进不去）。这里把每条路径都钉住。
//
// 覆盖：
//   M1  配置三种写法（逗号串 / 数组 / 单个数字 / 顿号）都能解析成 ownerQQs，ownerQQ 仍是主管理员
//   M2  非法值 fail-fast（启动直接失败，不静默丢掉一个管理员）
//   M3  closed-agent 对两个管理员的私聊都放行，其他人拒绝
//   M4  sessionPolicy 里带全部管理员（换管理员会让策略签名变化，不能被悄悄忽略）
//   M5  挂起审批/提问：第二个管理员能消费，群友不能
//   M6  GET /api/whitelist 同时回 ownerQQ（逗号串）与 ownerQQs（数组）
//   M7  POST /api/whitelist：多值写数组、单值写数字、空值清除，并热更新内存 cfg
//   M8  GET /api/status 带 ownerQQs（智能体视图仍然不得带任何管理字段）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const CONSOLE = { 'x-console-token': 'fixture-console-token' };
const OWNER_ONE = 123;
const OWNER_TWO = 456;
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 两个管理员都在白名单里：group:789 是群，private:123 / private:456 是管理员私聊。
const TWO_OWNER_CONFIG = {
  ownerQQ: [OWNER_ONE, OWNER_TWO],
  allow: { private: [String(OWNER_ONE), String(OWNER_TWO)], groups: ['789'] },
};

// ── M1. 配置写法 ────────────────────────────────────────────────────────────
await test('M1 逗号串 / 数组 / 单个数字 / 顿号 都解析成多管理员，且都有主管理员', async () => {
  for (const [input, expected] of [
    ['123,456', [123, 456]],
    ['123，456、789 234', [123, 456, 789, 234]],
    [[123, 456, 123], [123, 456]],
    [123, [123]],
    ['456,123', [456, 123]],
  ]) {
    const h = await bridgeHarness({ config: { ownerQQ: input } });
    try {
      assert.deepEqual([...h.cfg.ownerQQs], expected, `ownerQQ=${JSON.stringify(input)} 解析结果不对`);
      assert.equal(h.cfg.ownerQQ, expected[0], 'ownerQQ 必须是主管理员（ownerQQs[0]）');
    } finally { await h.close(); }
  }
  // 空值 = 没有管理员（fail-closed），不是"零个管理员也当无事发生"
  const empty = await bridgeHarness({ config: { ownerQQ: '' } });
  try {
    assert.deepEqual([...empty.cfg.ownerQQs], []);
    assert.equal(empty.cfg.ownerQQ, null);
  } finally { await empty.close(); }
});

// ── M2. 非法值 fail-fast ───────────────────────────────────────────────────
await test('M2 任一元素非法则启动失败（不静默丢掉那个管理员）', async () => {
  for (const bad of ['123,abc', [123, '0'], [123, -5], '１２３']) {
    await assert.rejects(
      () => bridgeHarness({ config: { ownerQQ: bad } }),
      /ownerQQ/,
      `非法 ownerQQ=${JSON.stringify(bad)} 必须启动失败`,
    );
  }
});

// ── M3. closed-agent ───────────────────────────────────────────────────────
await test('M3 closed-agent 对两个管理员的私聊都放行，其他人拒绝', async () => {
  const h = await bridgeHarness({ config: TWO_OWNER_CONFIG });
  try {
    h.setMode('closed-agent');
    assert.equal(h.modeAllowed(`private:${OWNER_ONE}`, 'private', OWNER_ONE, h.cfg, 'closed-agent'), true, '管理员1 私聊必须放行');
    assert.equal(h.modeAllowed(`private:${OWNER_TWO}`, 'private', OWNER_TWO, h.cfg, 'closed-agent'), true, '管理员2 私聊必须放行');
    assert.equal(h.modeAllowed('private:999', 'private', 999, h.cfg, 'closed-agent'), false, '非管理员的私聊必须拒绝');
    assert.equal(h.modeAllowed('group:789', 'group', 789, h.cfg, 'closed-agent'), false, '群聊必须拒绝');
  } finally { await h.close(); }
});

// ── M4. sessionPolicy 签名 ─────────────────────────────────────────────────
await test('M4 sessionPolicy 带上全部管理员，换管理员会改变策略签名', async () => {
  const h = await bridgeHarness({ config: TWO_OWNER_CONFIG });
  try {
    h.setMode('closed-agent');
    const policy = h.sessionPolicy(`private:${OWNER_TWO}`);
    assert.ok(policy.includes(String(OWNER_ONE)) && policy.includes(String(OWNER_TWO)),
      `策略签名必须包含两个管理员：${policy}`);
    h.setMode('reserved2');
    assert.equal(h.sessionPolicy(`private:${OWNER_TWO}`).includes(String(OWNER_TWO)), false,
      '非 closed-agent 模式不把管理员塞进签名（否则改管理员会误杀所有会话）');
  } finally { await h.close(); }
});

// ── M5. 挂起提问：第二个管理员有权限 ────────────────────────────────────────
await test('M5 挂起提问：管理员2能消费，群友不能', async () => {
  const h = await bridgeHarness({ config: TWO_OWNER_CONFIG });
  try {
    const KEY = 'group:789';
    h.getSocialV2State(KEY);
    h.pending.set(KEY, {
      kind: 'question', clientId: 'fixture-client', eventId: 'fixture-event',
      questions: [{ id: 'q1', question: '要不要继续？', options: [{ label: '继续' }, { label: '算了' }] }]
    });
    const ev = (userId, messageId) => ({
      post_type: 'message', message_type: 'group', self_id: 10002, group_id: 789,
      user_id: userId, message_id: messageId,
      sender: { nickname: '某人', card: '' },
      raw_message: '继续', message: [{ type: 'text', data: { text: '继续' } }]
    });

    await h.handleIncoming('group', '789', ev(999, 9301), h.cfg);
    await sleep(150);
    assert.equal(h.calls.responded.length, 0, '非管理员不得产生回执');
    assert.ok(h.pending.has(KEY), '非管理员不得消费挂起提问');

    await h.handleIncoming('group', '789', ev(OWNER_TWO, 9302), h.cfg);
    await sleep(150);
    assert.equal(h.calls.responded.length, 1, '第二个管理员必须能回答挂起提问');
    assert.equal(h.pending.has(KEY), false, '管理员回答后挂起必须清除');
  } finally { await h.close(); }
});

// ── M6–M8. 控制台接口 ─────────────────────────────────────────────────────
await test('M6 GET /api/whitelist 回 ownerQQ 逗号串与 ownerQQs 数组', async () => {
  const h = await bridgeHarness({ config: TWO_OWNER_CONFIG });
  try {
    await withServer(h, async (port) => {
      const res = await call(port, '/api/whitelist');
      assert.equal(res.status, 200);
      assert.equal(res.json.ownerQQ, `${OWNER_ONE},${OWNER_TWO}`, '输入框要能直接吃逗号串');
      assert.deepEqual(res.json.ownerQQs, [OWNER_ONE, OWNER_TWO]);
    });
  } finally { await h.close(); }
});

await test('M7 POST /api/whitelist：多值写数组、单值写数字、空值清除，并热更新 cfg', async () => {
  const h = await bridgeHarness({ config: { ownerQQ: OWNER_ONE, allow: { private: ['123'], groups: ['789'] } } });
  const configPath = path.join(h.temp, 'config.json');
  try {
    await withServer(h, async (port) => {
      // 多值：config.json 里是数组
      let res = await call(port, '/api/whitelist', { method: 'POST', body: { ownerQQ: '123, 456' } });
      assert.equal(res.status, 200, res.body);
      assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')).ownerQQ, [OWNER_ONE, OWNER_TWO], '多值必须落成数组');
      assert.deepEqual([...h.cfg.ownerQQs], [OWNER_ONE, OWNER_TWO], '内存 cfg 必须立刻热更新');
      assert.equal(h.cfg.ownerQQ, OWNER_ONE, '主管理员仍是第一个');
      assert.deepEqual(res.json.ownerQQs, [OWNER_ONE, OWNER_TWO]);
      assert.equal(res.json.ownerQQ, '123,456');

      // 单值：落成数字（手工看 config.json 更直观）
      res = await call(port, '/api/whitelist', { method: 'POST', body: { ownerQQ: '456' } });
      assert.equal(res.status, 200, res.body);
      assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).ownerQQ, OWNER_TWO, '单值必须落成数字');
      assert.deepEqual([...h.cfg.ownerQQs], [OWNER_TWO]);
      assert.equal(h.cfg.ownerQQ, OWNER_TWO);

      // 空值：清除管理员（fail-closed）
      res = await call(port, '/api/whitelist', { method: 'POST', body: { ownerQQ: '' } });
      assert.equal(res.status, 200, res.body);
      assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).ownerQQ, null);
      assert.deepEqual([...h.cfg.ownerQQs], []);
      assert.equal(h.cfg.ownerQQ, null);

      // 非法值：400 且不写盘
      res = await call(port, '/api/whitelist', { method: 'POST', body: { ownerQQ: '123,abc' } });
      assert.equal(res.status, 400, '非法 ownerQQ 必须拒绝');
      assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).ownerQQ, null, '拒绝时不得改配置');
      assert.deepEqual([...h.cfg.ownerQQs], [], '拒绝时不得改内存');
    });
  } finally { await h.close(); }
});

await test('M8 GET /api/status 带 ownerQQs；智能体视图仍不得带管理字段', async () => {
  const h = await bridgeHarness({ config: TWO_OWNER_CONFIG });
  try {
    await withServer(h, async (port) => {
      const res = await call(port, '/api/status');
      assert.equal(res.status, 200);
      assert.deepEqual(res.json.ownerQQs, [OWNER_ONE, OWNER_TWO]);
      assert.equal(res.json.ownerQQ, OWNER_ONE, '旧字段保留主管理员，兼容老控制台');

      const agent = await call(port, '/api/status', { headers: { 'x-agent-token': 'fixture-agent-token' } });
      assert.equal(agent.json.ownerQQs, undefined, '智能体视图不得暴露管理员列表');
      assert.equal(agent.json.ownerQQ, undefined, '智能体视图不得暴露管理员');
    });
  } finally { await h.close(); }
});

if (failures) {
  console.error(`\n${failures} 项失败`);
  process.exit(1);
}
console.log('\n全部通过：多管理员 8 项断言组');