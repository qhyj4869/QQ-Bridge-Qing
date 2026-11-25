#!/usr/bin/env node
// voice-chance 插件的离线回归：不连 DSH、不连 SnowLuma、不发 QQ、不真的请求 TTS。
//
// 覆盖：
//   · 语音库有音频时随机挑一条发出去，且**文字一条不发**（filterOutgoing 返回 drop）
//   · 同一会话的冷却（minGapMs）挡住连续命中
//   · 语音库为空时回落到 TTS：合成→发送→临时文件被删掉
//   · 发送失败时退回文字（宁可打字也不能把这句话弄丢）
//   · 过长文本、非 AI 消息、命中概率 0 都不动手
//   · 管理命令：/voice 状态、/voice p、/voice off|on、/voice test
//
// 用法：node scripts/test-voice-chance.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPluginHost } from '../src/plugin-host.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_PLUGIN = path.join(HERE, '..', 'plugins-bridge', 'voice-chance');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-voice-'));
const PLUGIN_DIR = path.join(TMP, 'plugins-bridge');
const STATE_DIR = path.join(TMP, 'state');
const AUDIO_DIR = path.join(TMP, 'audio');
const SIDE_DIR = path.join(TMP, 'audio-offline');
for (const d of [PLUGIN_DIR, STATE_DIR, AUDIO_DIR, SIDE_DIR]) fs.mkdirSync(d, { recursive: true });
fs.cpSync(SRC_PLUGIN, path.join(PLUGIN_DIR, 'voice-chance'), { recursive: true });
// 语音库里的两条「音频」：插件只看扩展名，真解码是桥接层 inspectAudio 的事
fs.writeFileSync(path.join(AUDIO_DIR, 'a.mp3'), Buffer.alloc(4096, 1));
fs.writeFileSync(path.join(AUDIO_DIR, 'b.mp3'), Buffer.alloc(4096, 2));

let passed = 0;
const check = (label, fn) => { fn(); passed += 1; console.log(`  ✓ ${label}`); };

// ── 桩：fetch（TTS）、语音通道、文本通道 ────────────────────────────────
const logs = [];
const voiceCalls = [];
const textSends = [];
let voiceError = null;
const fetchCalls = [];

globalThis.fetch = async (url) => {
  fetchCalls.push(String(url));
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'audio/mpeg' }),
    arrayBuffer: async () => new Uint8Array(2400).buffer
  };
};

const config = {
  plugins: {
    entries: {
      'voice-chance': {
        options: {
          probability: 1,        // 测试里概率拉满，靠冷却和文本长度控制分支
          minGapMs: 600000,
          maxPerHour: 0,
          source: 'auto',
          dir: 'audio',
          maxChars: 20,
          tts: { provider: 'baidu' }
        }
      }
    }
  }
};

const host = createPluginHost({
  root: TMP,
  stateDir: STATE_DIR,
  config,
  logger: (...args) => logs.push(args.join(' '))
});
host.setSender(async (key, msg, opts) => { textSends.push({ key, msg, opts }); });
host.setVoiceSender(async (key, file, opts) => {
  const existsAtSend = fs.existsSync(file);
  voiceCalls.push({ key, file, opts, existsAtSend });
  if (voiceError) throw voiceError;
  return { ok: true, messageId: '99', detail: 'mp3 1.0s' };
});
await host.load();

const base = { key: 'group:1', kind: 'group', id: '1', isOwner: true, media: [] };
const ai = (text, extra = {}) => host.gateOutgoing({ ...base, ai: true, text, ...extra });
const say = (text) => host.gateIncoming({ ...base, text, plain: text });

// ── 1. 语音库命中 ────────────────────────────────────────────────────────
{
  const g = await ai('今天吃什么好呢');
  check('语音库有音频时拦下文字（drop）', () => assert.equal(g.dropped, true));
  check('语音通道被调用一次、用的是语音库里的文件', () => {
    assert.equal(voiceCalls.length, 1);
    assert.ok(voiceCalls[0].file.startsWith(AUDIO_DIR), voiceCalls[0].file);
  });
  check('走语音库时不请求 TTS', () => assert.equal(fetchCalls.length, 0));
}

// ── 2. 冷却 ─────────────────────────────────────────────────────────────
{
  const g = await ai('再说一句');
  check('同一会话冷却期内不再命中（文字照发）', () => {
    assert.equal(g.dropped, false);
    assert.equal(voiceCalls.length, 1);
  });
}

// ── 3. 语音库为空 → TTS ────────────────────────────────────────────────
{
  // 把语音库临时搬走，逼它走合成分支
  fs.renameSync(path.join(AUDIO_DIR, 'a.mp3'), path.join(SIDE_DIR, 'a.mp3'));
  fs.renameSync(path.join(AUDIO_DIR, 'b.mp3'), path.join(SIDE_DIR, 'b.mp3'));
  const g = await ai('我在这里呀', { key: 'group:2', id: '2' });
  check('语音库为空时回落到 TTS 并拦下文字', () => assert.equal(g.dropped, true));
  check('TTS 被请求一次（百度发音接口）', () => {
    assert.equal(fetchCalls.length, 1);
    assert.ok(fetchCalls[0].includes('fanyi.baidu.com/gettts'), fetchCalls[0]);
  });
  check('合成出的临时音频在发送时存在、发送后删除', () => {
    const call = voiceCalls[1];
    assert.equal(call.existsAtSend, true);
    assert.equal(fs.existsSync(call.file), false);
  });
  // 搬回语音库
  fs.renameSync(path.join(SIDE_DIR, 'a.mp3'), path.join(AUDIO_DIR, 'a.mp3'));
  fs.renameSync(path.join(SIDE_DIR, 'b.mp3'), path.join(AUDIO_DIR, 'b.mp3'));
}

// ── 4. 发送失败 → 退回文字 ─────────────────────────────────────────────
{
  voiceError = new Error('OneBot send_group_msg 失败: 语音被风控');
  const g = await ai('这条发不出去吧', { key: 'group:3', id: '3' });
  check('语音发送失败时不吞消息（退回文字）', () => assert.equal(g.dropped, false));
  check('失败被记进日志与统计', () => {
    assert.ok(logs.some((l) => l.includes('语音失败，改发文字')), logs.join('\n'));
  });
  voiceError = null;
}

// ── 5. 不该动手的情形 ───────────────────────────────────────────────────
{
  const before = voiceCalls.length;
  const long = '这是一段很长很长的回复，长到不应该被念出来，因为整段 TTS 又慢又机械，聊天里听起来很怪。';
  const r1 = await ai(long, { key: 'group:4', id: '4' });
  const r2 = await ai('命令回执不该变成语音', { key: 'group:5', id: '5', ai: false });
  check('过长文本照常发文字', () => assert.equal(r1.dropped, false));
  check('非 AI 消息（ai=false）不动手', () => assert.equal(r2.dropped, false));
  check('这两种情况都没碰语音通道', () => assert.equal(voiceCalls.length, before));
}

// ── 6. 管理命令 ─────────────────────────────────────────────────────────
{
  const g = await say('/voice');
  check('/voice 命中命令且回复了状态', () => {
    assert.equal(g.blocked, true);
    assert.equal(g.command, 'voice');
    assert.ok(textSends.at(-1).msg.includes('语音插件'), textSends.at(-1).msg);
  });

  await say('/voice p 0.5');
  check('/voice p 改概率并回执', () => assert.ok(textSends.at(-1).msg.includes('命中概率已设为 50%')));
  await say('/voice p 1');   // 调回满概率，避免后面的断言靠运气

  await say('/voice off');
  const muted = await ai('关掉之后还能命中吗', { key: 'group:6', id: '6' });
  check('/voice off 之后不再拦消息', () => assert.equal(muted.dropped, false));

  await say('/voice on');
  const before = voiceCalls.length;
  await say('/voice test 你好呀');
  check('/voice test 立刻发一条语音', () => {
    assert.equal(voiceCalls.length, before + 1);
    assert.equal(voiceCalls.at(-1).key, 'group:1');
  });
}

// ── 7. 卸载 ─────────────────────────────────────────────────────────────
await host.close();
{
  const g = await ai('卸载之后还能命中吗', { key: 'group:7', id: '7' });
  check('close() 之后出站闸门直通', () => assert.equal(g.dropped, false));
  check('卸载时调用了插件的 stop()', () => assert.ok(logs.some((l) => l.includes('voice-chance') && l.includes('已卸载'))));
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n全部通过：${passed} 项断言组`);