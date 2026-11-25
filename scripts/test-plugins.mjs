#!/usr/bin/env node
// 插件系统的离线回归：不连 DSH、不连 SnowLuma、不发 QQ 消息。
//
// 覆盖：
//   · 目录插件 / 单文件插件都能被发现并加载
//   · `_` 前缀目录被跳过（停用约定）
//   · 初始化抛错的插件被跳过，且不会留下半截注册
//   · 初始化超时的插件被跳过（主链路不会卡死）
//   · 入站过滤器：改写 text/plain、drop、handled、执行顺序
//   · 斜杠命令：匹配、别名、ownerOnly 拦截（群友不执行）
//   · 出站过滤器：改写、drop
//   · api.store 落盘到 <stateDir>/plugins/<name>.json 并可重读
//
// 用法：node scripts/test-plugins.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPluginHost } from '../src/plugin-host.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-plugins-'));
const PLUGIN_DIR = path.join(TMP, 'plugins-bridge');
const STATE_DIR = path.join(TMP, 'state');
fs.mkdirSync(PLUGIN_DIR, { recursive: true });
fs.mkdirSync(STATE_DIR, { recursive: true });

const logs = [];

function writePluginDir(name, files) {
  const dir = path.join(PLUGIN_DIR, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, file), content);
  }
}

// ── 1. 正常目录插件：过滤器 + 命令 + 存储 ────────────────────────────────
writePluginDir('alpha', {
  'plugin.json': JSON.stringify({ name: 'alpha', version: '1.2.3', description: '测试插件' }),
  'index.mjs': `
export const meta = { name: 'alpha', version: '1.2.3', description: '测试插件' };
export default function setup(api) {
  api.filterIncoming((ctx) => {
    if (ctx.plain === 'drop-me') return { drop: true, reason: '测试丢弃' };
    if (ctx.plain === 'handled-me') return { handled: true };
    if (ctx.plain.includes('猫')) return { plain: ctx.plain.replace(/猫/g, '🐱'), text: ctx.text.replace(/猫/g, '🐱') };
    return null;
  });
  api.filterOutgoing((ctx) => {
    if (ctx.text === 'out-drop') return { drop: true };
    if (ctx.text.includes('秘密')) return { text: ctx.text.replace(/秘密/g, '***') };
    return null;
  });
  api.command({
    name: 'hi',
    aliases: ['你好'],
    async handler(ctx, args) {
      api.store.set('lastArgs', args);
      await api.send(ctx.key, 'hi ' + args);
      return true;
    }
  });
  api.command({
    name: 'public',
    ownerOnly: false,
    async handler() { return true; }
  });
  api.command({
    name: 'oops',
    async handler() { throw new Error('命令炸了'); }
  });
  return { stop() { api.log('alpha stopped'); } };
}
`
});

// ── 2. 单文件插件 ───────────────────────────────────────────────────────
fs.writeFileSync(path.join(PLUGIN_DIR, 'beta.mjs'), `
export const meta = { name: 'beta', version: '0.0.1' };
export default function setup(api) {
  api.filterIncoming((ctx) => ({ text: ctx.text + ' [beta]', plain: ctx.plain + ' [beta]' }));
}
`);

// ── 3. 初始化抛错 ───────────────────────────────────────────────────────
writePluginDir('boom', {
  'index.mjs': `export default function setup() { throw new Error('故意炸'); }`
});

// ── 4. 初始化超时 ───────────────────────────────────────────────────────
writePluginDir('slow', {
  'index.mjs': `export default async function setup(api) { api.log('准备卡住'); await new Promise(() => {}); }`
});

// ── 5. `_` 前缀：应被跳过 ────────────────────────────────────────────────
writePluginDir('_disabled', {
  'index.mjs': `export default function setup() { throw new Error('不该被加载'); }`
});

// ── 6. 没有 setup 导出 ──────────────────────────────────────────────────
writePluginDir('empty', { 'index.mjs': `export const meta = { name: 'empty' };` });

const config = {
  ownerQQ: '10001',
  consolePort: 0,
  plugins: {
    enabled: true,
    dir: PLUGIN_DIR,           // 绝对路径，宿主原样使用
    entries: { slow: { timeoutMs: 120 } }
  }
};

const host = createPluginHost({
  root: TMP,
  stateDir: STATE_DIR,
  config,
  logger: (...args) => logs.push(args.join(' '))
});

const sent = [];
host.setSender(async (key, msg, opts) => { sent.push({ key, msg, opts }); });

await host.load();
let passed = 0;
const check = (label, fn) => { fn(); passed += 1; console.log(`  ✓ ${label}`); };

// ── 断言 ────────────────────────────────────────────────────────────────
const inv = host.list();
const byName = Object.fromEntries(inv.map((i) => [i.name, i]));

console.log('加载结果：');
for (const item of inv) console.log(`  ${item.ok ? '✓' : '✗'} ${item.name}${item.error ? `（${item.error}）` : ''}`);

check('alpha（目录插件）加载成功且版本来自 meta', () => {
  assert.equal(byName.alpha.ok, true);
  assert.equal(byName.alpha.version, '1.2.3');
});
check('beta（单文件插件）加载成功', () => assert.equal(byName.beta.ok, true));
check('初始化抛错的 boom 被跳过', () => {
  assert.equal(byName.boom.ok, false);
  assert.match(byName.boom.error, /故意炸/);
});
check('初始化超时的 slow 被跳过', () => {
  assert.equal(byName.slow.ok, false);
  assert.match(byName.slow.error, /插件调用超过 \d+ms/);
});
check('_ 前缀目录被跳过', () => assert.equal(byName._disabled, undefined));
check('缺少 setup 的 empty 被跳过', () => assert.equal(byName.empty.ok, false));

// 入站闸门
const base = { key: 'group:1', kind: 'group', id: '1', event: {}, media: [], isOwner: true };

{
  const g = await host.gateIncoming({ ...base, text: '猫', plain: '猫' });
  check('普通消息：过滤器按注册顺序串行改写（🐱 + [beta]）', () => {
    assert.equal(g.blocked, false);
    assert.equal(g.plain, '🐱 [beta]');
    assert.equal(g.text, '🐱 [beta]');
  });
}

{
  const g = await host.gateIncoming({ ...base, text: 'drop-me', plain: 'drop-me' });
  check('drop 生效并终止链路', () => {
    assert.equal(g.blocked, true);
    assert.equal(g.drop, true);
    assert.equal(g.reason, '测试丢弃');
  });
}

{
  const g = await host.gateIncoming({ ...base, text: 'handled-me', plain: 'handled-me' });
  check('handled 生效', () => {
    assert.equal(g.blocked, true);
    assert.equal(g.handled, true);
  });
}

// 命令
{
  sent.length = 0;
  const g = await host.gateIncoming({ ...base, text: '/hi 世界', plain: '/hi 世界' });
  check('管理员命令 /hi 被执行并回消息', () => {
    assert.equal(g.handled, true);
    assert.equal(g.command, 'hi');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].msg, 'hi 世界');
  });
  check('命令参数与 store 落盘', () => {
    const file = path.join(STATE_DIR, 'plugins', 'alpha.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(data.lastArgs, '世界');
  });
}
{
  sent.length = 0;
  const g = await host.gateIncoming({ ...base, text: '/你好 别名', plain: '/你好 别名' });
  check('命令别名可用', () => {
    assert.equal(g.command, 'hi');
    assert.equal(sent[0].msg, 'hi 别名');
  });
}
{
  sent.length = 0;
  const g = await host.gateIncoming({ ...base, isOwner: false, text: '/hi 越权', plain: '/hi 越权' });
  check('非管理员触发 ownerOnly 命令：忽略且不执行', () => {
    assert.equal(g.blocked, true);
    assert.equal(g.ignored, true);
    assert.equal(sent.length, 0);
  });
}
{
  const g = await host.gateIncoming({ ...base, isOwner: false, text: '/public', plain: '/public' });
  check('ownerOnly:false 的命令群友可用', () => {
    assert.equal(g.command, 'public');
  });
}
{
  const g = await host.gateIncoming({ ...base, text: '普通消息里提到 /hi 但不在开头', plain: '普通消息里提到 /hi' });
  check('命令只在整条消息开头匹配', () => assert.equal(g.blocked, false));
}
{
  const g = await host.gateIncoming({ ...base, text: '/oops', plain: '/oops' });
  check('命令执行抛错：拦截并记日志，不把斜杠文本漏给 AI', () => {
    assert.equal(g.blocked, true);
    assert.equal(g.error, true);
  });
}

// 出站闸门
{
  const g = await host.gateOutgoing({ key: 'group:1', kind: 'group', id: '1', ai: true, text: '这里有个秘密' });
  check('出站过滤改写文本', () => assert.equal(g.text, '这里有个***'));
  const d = await host.gateOutgoing({ key: 'group:1', kind: 'group', id: '1', ai: true, text: 'out-drop' });
  check('出站过滤可丢弃', () => {
    assert.equal(d.dropped, true);
    assert.equal(d.plugin, 'alpha');
  });
}

// 事件
{
  await host.emit('message.incoming', {});
  check('无监听者的事件不会抛错', () => assert.ok(true));
}

// 卸载
await host.close();
{
  const g = await host.gateOutgoing({ key: 'group:1', kind: 'group', id: '1', text: '秘密' });
  check('close() 之后出站闸门直通', () => assert.equal(g.text, '秘密'));
}

check('卸载时调用了插件的 stop()', () => assert.ok(logs.some((l) => l.includes('alpha stopped'))));

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n全部通过：${passed} 项断言组`);