// 语音插件：让机器人「有时候开口」，而不是永远打字。
//
// 工作方式：AI 发出的每一条文字回复，都有 probability 的概率被拦下来换成一条语音；
// 命中时**文字整条不发**（只发语音）。语音来源 source：
//   auto（默认）  语音库 dir 里有音频就随机挑一条，没有就现场 TTS 合成；
//   library       只用语音库，库里没有就放弃这一条（照常发文字）；
//   tts           永远现场合成。
//
// 安全边界照旧：走 api.sendVoice → 桥接的语音通道，会话闸门（captureSendGuard）、
// 白名单、按会话频率限速（voiceBudget*）、文件名审计（assertOutboundAuditOk）、
// 音频检查（inspectAudio）一个都不少 —— 插件不是绕过这些的后门。
//
// 管理命令（默认仅管理员）：
//   /voice               看当前状态与统计
//   /voice on | off      开关
//   /voice p 0.25        改命中概率（0~1）
//   /voice test 你好呀    立刻合成并发一条，用来验证链路是否通

import fs from 'node:fs';
import path from 'node:path';

/** 与 src/voice-core.js 的 AUDIO_EXTS 保持一致（插件自包含，不 import 宿主内部模块）。 */
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.flac', '.m4a', '.ogg', '.opus', '.aac', '.amr', '.silk']);
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const DEFAULTS = {
  enabled: true,
  probability: 0.12,        // 每条 AI 回复被换成语音的概率
  minGapMs: 600000,         // 同一会话两次语音之间至少隔 10 分钟，免得连着好几条都是语音
  maxPerHour: 6,            // 本插件自己再压一道：每会话每小时最多几条语音
  source: 'auto',           // auto | library | tts
  dir: 'audio',             // 语音库目录（相对仓库根），与 socialV2.voice.dir 同一个目录
  minChars: 2,              // 太短（"嗯"）不值得开口
  maxChars: 80,             // 太长就照常发文字：整段 TTS 又慢又机械
  onlyAi: true,             // 只处理 AI 的回复；命令回执、插件通知都放行
  keys: [],                 // 限定会话（"group:123"），空数组表示所有会话
  volume: 1,                // 交给 ffmpeg 的音量（1 = 原样，不产生临时文件）
  normalize: false,         // ffmpeg loudnorm
  tts: {
    provider: 'baidu',      // baidu（百度翻译发音）| google
    speed: 5,               // 百度 spd：1~15
    timeoutMs: 15000
  }
};

// 默认值声明同时是控制台表单的字段来源（键 → 默认值）。插件运行时仍以
// config.plugins.entries["voice-chance"].options 为准，按下面的 DEFAULTS 深合并。
export const meta = {
  name: 'voice-chance',
  version: '1.0.0',
  description: '按概率把 AI 的文字回复换成语音：语音库有音频就随机挑，没有就 TTS 合成',
  options: DEFAULTS
};

export default function setup(api) {
  const cfg = normalizeConfig(api.config);
  const root = path.dirname(api.bridge.pluginsDir);          // 仓库根
  const libDir = path.resolve(root, String(cfg.dir));
  const tmpDir = path.join(root, 'state', 'plugins', 'voice-chance', 'tmp');

  try { fs.mkdirSync(tmpDir, { recursive: true }); } catch { /* 目录不存在也不致命，合成时会再试 */ }
  sweepTemp();

  const busy = new Set();                                    // 正在合成的会话，防止并发两条

  // ── 语音库 ────────────────────────────────────────────────────────────
  function listLibrary() {
    const out = [];
    const walk = (dir, depth) => {
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (e.name.startsWith('.')) continue;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) { if (depth > 0) walk(abs, depth - 1); continue; }
        if (AUDIO_EXTS.has(path.extname(e.name).toLowerCase())) out.push(abs);
      }
    };
    walk(libDir, 2);
    return out;
  }

  // ── TTS ───────────────────────────────────────────────────────────────
  async function synthesize(text) {
    const lang = /[\u4e00-\u9fff]/.test(text) ? 'zh' : 'en';
    const provider = cfg.tts.provider === 'google' ? 'google' : 'baidu';
    const url = provider === 'baidu'
      ? `https://fanyi.baidu.com/gettts?lan=${lang}&text=${encodeURIComponent(text)}&spd=${Number(cfg.tts.speed) || 5}&source=web`
      : `https://translate.google.com/translate_tts?ie=UTF-8&tl=${lang === 'zh' ? 'zh-CN' : 'en'}&client=tw-ob&q=${encodeURIComponent(text)}`;
    const res = await fetch(url, {
      headers: { 'user-agent': UA, accept: 'audio/mpeg,audio/*;q=0.9,*/*;q=0.8' },
      signal: AbortSignal.timeout(Number(cfg.tts.timeoutMs) || 15000)
    });
    if (!res.ok) throw new Error(`TTS 合成失败：HTTP ${res.status}`);
    const type = String(res.headers.get('content-type') ?? '');
    const buf = Buffer.from(await res.arrayBuffer());
    if (!/audio|octet-stream/i.test(type)) throw new Error(`TTS 返回了非音频内容（${type || '未知类型'}）`);
    if (buf.length < 1200) throw new Error(`TTS 音频太小（${buf.length}B），多半是被限流`);

    const file = path.join(tmpDir, `tts-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp3`);
    await fs.promises.writeFile(file, buf);
    return file;
  }

  /** 合成用的文字：去掉读出来只有噪声的东西，太长就放弃。 */
  function speakableText(raw) {
    let s = String(raw ?? '');
    s = s.replace(/\[CQ:[^\]]*\]/g, ' ');                         // CQ 码
    s = s.replace(/```[\s\S]*?```/g, ' ');                        // 代码块
    s = s.replace(/https?:\/\/\S+/g, ' ');                        // 链接
    s = s.replace(/[*_`#>|~\[\]()]/g, ' ');                       // 轻量 markdown 记号
    s = s.replace(/[\p{Extended_Pictographic}\u{fe0f}\u{200d}]/gu, '');
    s = s.replace(/\s+/g, ' ').trim();
    if (!s || !/[\p{L}\p{N}]/u.test(s)) return '';
    if (s.length > cfg.maxChars) return '';
    return s;
  }

  // ── 核心：把一条文字换成语音 ──────────────────────────────────────────
  async function speak(key, text) {
    let file = null;
    let how = '';
    if (cfg.source === 'library' || cfg.source === 'auto') {
      const files = listLibrary();
      if (files.length) {
        file = files[Math.floor(Math.random() * files.length)];
        how = 'library';
      }
    }
    if (!file) {
      if (cfg.source === 'library') throw new Error(`语音库里没有可用的音频（${libDir}）`);
      const spoken = speakableText(text);
      if (!spoken) throw new Error('这段文字不适合朗读');
      file = await synthesize(spoken);
      how = 'tts';
    }
    try {
      const sent = await api.sendVoice(key, file, { audio: { volume: cfg.volume, normalize: cfg.normalize } });
      return { how, sent, file };
    } finally {
      // 合成出来的是临时文件：发完（或失败）就删，别把 state 撑大
      if (how === 'tts') fs.promises.unlink(file).catch(() => {});
    }
  }

  // ── 节流记账（存插件私有 store，重启后仍生效）────────────────────────
  const lastAt = () => api.store.get('lastAt', {}) ?? {};
  const recent = () => (api.store.get('recent', {}) ?? {});

  function tooSoon(key) {
    const now = Date.now();
    if (now - (Number(lastAt()[key]) || 0) < cfg.minGapMs) return true;
    if (cfg.maxPerHour > 0) {
      const list = (recent()[key] ?? []).filter((t) => now - t < 3600000);
      if (list.length >= cfg.maxPerHour) return true;
    }
    return false;
  }

  function markSpoken(key) {
    const now = Date.now();
    const la = { ...lastAt(), [key]: now };
    api.store.set('lastAt', la);
    const rc = { ...recent(), [key]: [...(recent()[key] ?? []).filter((t) => now - t < 3600000), now] };
    api.store.set('recent', rc);
  }

  function bump(field, by = 1) {
    api.store.set(field, (api.store.get(field, 0) ?? 0) + by);
  }

  // ── 出站闸门：这才是一切发生的地方 ────────────────────────────────────
  api.filterOutgoing(async (ctx) => {
    if (api.store.get('muted', false) === true || cfg.enabled === false) return null;
    if (cfg.onlyAi && ctx.ai !== true) return null;
    if (ctx.kind !== 'group' && ctx.kind !== 'private') return null;
    if (cfg.keys.length && !cfg.keys.includes(ctx.key)) return null;

    const text = String(ctx.text ?? '');
    if (text.length < cfg.minChars) return null;
    if (text.length > cfg.maxChars) { bump('skippedLong'); return null; }
    // 概率优先取 store 里的运行时值（/voice p 改的就是它），没改过就用配置默认
    const storedP = Number(api.store.get('probability', cfg.probability));
    const probability = Number.isFinite(storedP) ? storedP : cfg.probability;
    if (Math.random() >= probability) { bump('skippedChance'); return null; }
    if (busy.has(ctx.key)) return null;
    if (tooSoon(ctx.key)) { bump('skippedGap'); return null; }

    busy.add(ctx.key);
    bump('attempts');
    try {
      const out = await speak(ctx.key, text);
      markSpoken(ctx.key);
      bump(out.how === 'tts' ? 'spokenTts' : 'spokenLibrary');
      bump('spoken');
      api.log(`${ctx.key} 文字换成语音（${out.how}，${out.sent?.detail ?? ''}）`);
      return { drop: true };
    } catch (error) {
      bump('failed');
      // 失败就退回文字：宁可打字，也不能把这句话弄丢
      api.log(`⚠️ ${ctx.key} 语音失败，改发文字：${error?.message ?? error}`);
      return null;
    } finally {
      busy.delete(ctx.key);
    }
  });

  // ── 管理命令 ──────────────────────────────────────────────────────────
  function statusText() {
    const muted = api.store.get('muted', false) === true;
    const p = api.store.get('probability', cfg.probability);
    const lib = listLibrary().length;
    const src = cfg.source === 'auto'
      ? (lib ? `auto（语音库 ${lib} 条优先，缺了用 TTS）` : `auto（语音库为空，走 ${cfg.tts.provider} TTS）`)
      : cfg.source;
    return [
      `语音插件：${muted || cfg.enabled === false ? '已关闭' : '运行中'}`,
      `命中概率 ${(Number(p) * 100).toFixed(0)}%（/voice p 0.25 可改）`,
      `同一会话间隔 ≥ ${Math.round(cfg.minGapMs / 60000)} 分钟，每小时 ≤ ${cfg.maxPerHour} 条`,
      `来源：${src}`,
      `语音库目录：${libDir}`,
      `统计：尝试 ${api.store.get('attempts', 0)} / 发出 ${api.store.get('spoken', 0)}（库 ${api.store.get('spokenLibrary', 0)}、TTS ${api.store.get('spokenTts', 0)}）/ 失败 ${api.store.get('failed', 0)}`
    ].join('\n');
  }

  api.command({
    name: 'voice',
    aliases: ['语音'],
    ownerOnly: true,
    description: '语音插件：状态 / on|off / p <概率> / test <文字>',
    async handler(ctx, args) {
      const [sub, ...rest] = String(args ?? '').trim().split(/\s+/);
      const arg = rest.join(' ').trim();
      if (!sub) { await api.send(ctx.key, statusText()); return true; }

      if (sub === 'on' || sub === 'off') {
        api.store.set('muted', sub === 'off');
        await api.send(ctx.key, `语音插件已${sub === 'off' ? '关闭' : '开启'}`);
        return true;
      }
      if (sub === 'p' || sub === 'prob') {
        const v = Number(arg);
        if (!Number.isFinite(v) || v < 0 || v > 1) { await api.send(ctx.key, '用法：/voice p 0.25（0~1）'); return true; }
        api.store.set('probability', v);
        await api.send(ctx.key, `命中概率已设为 ${(v * 100).toFixed(0)}%`);
        return true;
      }
      if (sub === 'test') {
        const text = arg || '喂喂，能听见吗？我是小鲸鱼。';
        await api.send(ctx.key, `正在合成并发送：${text}`);
        const out = await speak(ctx.key, text);
        api.log(`${ctx.key} 手动测试语音（${out.how}）`);
        return true;
      }
      await api.send(ctx.key, '用法：/voice | /voice on|off | /voice p 0.25 | /voice test <文字>');
      return true;
    }
  });

  api.log(`已就绪（概率 ${(cfg.probability * 100).toFixed(0)}%，来源 ${cfg.source}，语音库 ${libDir}）`);

  return {
    stop() {
      api.log('已卸载');
    }
  };

  // ── 收尾：清掉上次进程留下的临时音频 ─────────────────────────────────
  function sweepTemp() {
    let ents = [];
    try { ents = fs.readdirSync(tmpDir, { withFileTypes: true }); } catch { return; }
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const e of ents) {
      if (!e.isFile()) continue;
      const abs = path.join(tmpDir, e.name);
      try {
        if (fs.statSync(abs).mtimeMs < cutoff) fs.unlinkSync(abs);
      } catch { /* 删不掉就算了，别影响启动 */ }
    }
  }
}

/** 把配置片段补齐成完整配置（options 里只写想改的字段）。 */
function normalizeConfig(options) {
  const raw = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const tts = { ...DEFAULTS.tts, ...(raw.tts && typeof raw.tts === 'object' ? raw.tts : {}) };
  const cfg = { ...DEFAULTS, ...raw, tts };
  cfg.probability = clamp01(Number(cfg.probability));
  cfg.minGapMs = Math.max(0, Number(cfg.minGapMs) || 0);
  cfg.maxPerHour = Math.max(0, Number(cfg.maxPerHour) || 0);
  cfg.minChars = Math.max(0, Number(cfg.minChars) || 0);
  cfg.maxChars = Math.max(1, Number(cfg.maxChars) || 80);
  cfg.source = ['auto', 'library', 'tts'].includes(cfg.source) ? cfg.source : 'auto';
  cfg.keys = Array.isArray(cfg.keys) ? cfg.keys.map(String) : [];
  return cfg;
}

function clamp01(n) {
  if (!Number.isFinite(n)) return DEFAULTS.probability;
  return Math.min(1, Math.max(0, n));
}