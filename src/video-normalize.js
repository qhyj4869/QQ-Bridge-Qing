// 视频归一化：把「QQ 聊天里收到的一段视频」压成「模型真能看懂的形态」。
//
// ── 为什么是「抽帧拼图」而不是「把视频交给 DSH」
//
// ① DSH / MCP 的图片入口只吃图片：`{type:'image', mimeType, data}`。视频没有对应的
//    内容类型，硬塞一段 mp4 的 base64 只会被下游当坏图丢掉，模型连一行错误都看不懂。
// ② 模型（多模态）本来就是逐帧/多图理解，视频 = 时间轴上的一串图。把 N 帧按时间
//    均匀采样拼成一张网格图，信息量接近「看短视频」，却只花一张图的 token。
// ③ 与动图（GIF）完全同构：media-normalize.js 已经在做「量化到 N 帧 → tile 拼图」，
//    视频只是把「帧」换成「时间采样点」，所以这里复用它的临时目录/ffmpeg 调用约定，
//    不再造第二套子进程封装。
//
// ── 边界
//
// · 只处理**聊天里收到的视频**（入站）。不存在「把网格图发回 QQ」的需求。
// · 时长未知/解不出元信息也尽量出图（按 10s 估算采样），并如实写进说明。
// · 超长视频只解前 maxScanSeconds 秒，避免一次 ffmpeg 把整部电影解码一遍。
// · 子进程一律 `stdio: 'ignore'` + 写文件：受限沙箱里 pipe 会 EPERM（见 voice-core.js 开头）。
// · ffmpeg 缺失/超时/输出超限时不硬塞：调用方负责退回「封面图」或一句可读的失败原因。
//
// 依赖：node 内置 + voice-core 的 resolveFfmpeg + media-normalize 的临时目录/子进程封装。

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveFfmpeg } from './voice-core.js';
import { runFfmpeg, makeTempWorkspace, cleanupWorkspace, readIfExists } from './media-normalize.js';

/** 视频默认值集中一处；bridge.js 只做 config 覆盖（见 videoMediaLimits）。 */
export const VIDEO_DEFAULTS = Object.freeze({
  // 是否允许把视频抽帧给模型看（关掉后视频只剩一句 [视频]，MCP 工具也不返回画面）。
  enabled: true,
  // 抽几帧：6 帧正好 3×2。帧太多单格就小到看不清，帧太少看不出动作。
  maxFrames: 6,
  // 每一格的目标宽度（px）：320 一格，3×2 拼图约 988×372，约 90–150KB。
  tile: 320,
  // 单条视频**原始字节**抓取上限。视频比图片大得多：32MiB 覆盖绝大多数聊天短视频。
  maxBytes: 32 * 1024 * 1024,
  // 交给 DSH 的拼图字节上限（与图片同一道悬崖：≥3.2MiB 会压爆 MCP 的 base64 正则）。
  maxModelBytes: 1024 * 1024,
  // 单次 ffmpeg 调用的硬超时。60s 视频抽 6 帧实测 < 2s，45s 是兜底。
  timeoutMs: 45000,
  // 单次只解码前 N 秒：聊天视频通常几十秒；遇到长视频别把整段都解一遍。
  maxScanSeconds: 300
});

const HARD_MAX_MODEL_BYTES = Math.floor(3.0 * 1024 * 1024);

const clampInt = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
};

// ── 容器探测（纯函数，可单测） ────────────────────────────────────────────

/**
 * 从字节里认出常见视频容器。
 *
 * @returns null（认不出/不是视频）或 { format:'mp4'|'mov'|'webm'|'mkv'|'flv'|'avi', mimeType }
 */
export function sniffVideo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // ISO BMFF（MP4 / MOV / M4V）：第二个 box 一定是 ftyp。
  if (buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.toString('ascii', 8, 12);
    const isQuickTime = brand === 'qt  ';
    return { format: isQuickTime ? 'mov' : 'mp4', mimeType: isQuickTime ? 'video/quicktime' : 'video/mp4' };
  }
  // Matroska / WebM 都是 EBML；用 DocType 区分（两者 ffmpeg 都能解）。
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    const head = buf.toString('ascii', 0, Math.min(buf.length, 256));
    if (head.includes('webm')) return { format: 'webm', mimeType: 'video/webm' };
    return { format: 'mkv', mimeType: 'video/x-matroska' };
  }
  if (buf.toString('ascii', 0, 3) === 'FLV') return { format: 'flv', mimeType: 'video/x-flv' };
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'AVI ') {
    return { format: 'avi', mimeType: 'video/x-msvideo' };
  }
  return null;
}

/** URL 后缀 → 视频 MIME（拿不到 Content-Type 时的兜底）。 */
export function mimeFromVideoUrl(url) {
  const raw = String(url ?? '').trim();
  if (!raw) return '';
  try {
    const pathname = new URL(raw).pathname.toLowerCase();
    if (pathname.endsWith('.mp4') || pathname.endsWith('.m4v')) return 'video/mp4';
    if (pathname.endsWith('.mov')) return 'video/quicktime';
    if (pathname.endsWith('.webm')) return 'video/webm';
    if (pathname.endsWith('.mkv')) return 'video/x-matroska';
    if (pathname.endsWith('.flv')) return 'video/x-flv';
    if (pathname.endsWith('.avi')) return 'video/x-msvideo';
  } catch {}
  return 'video/mp4';
}

// ── ffprobe 元信息 ────────────────────────────────────────────────────────

/**
 * 定位 ffprobe：显式配置 > FFPROBE_PATH > 与 ffmpeg 同目录 > PATH。
 * ffmpeg/ffprobe 总是成套分发，所以从 ffmpeg 的绝对路径推和显式配置一样可靠。
 */
export function resolveFfprobe({ ffmpegPath = null, ffprobePath = null } = {}) {
  const explicit = ffprobePath || process.env.FFPROBE_PATH;
  if (explicit) return String(explicit);
  const ffmpeg = resolveFfmpeg({ ffmpegPath });
  const ext = process.platform === 'win32' ? '.exe' : '';
  try {
    const dir = path.dirname(ffmpeg);
    const candidate = path.join(dir, `ffprobe${ext}`);
    if (dir && fs.existsSync(candidate)) return candidate;
  } catch {}
  return `ffprobe${ext}`;
}

/**
 * 读视频元信息：时长、宽高、帧率、容器。
 *
 * 走 `-of json -o <文件>`：stdout 一律 ignore，沙箱里 pipe 会 EPERM。
 * 失败不算致命 —— 调用方会退回「时长未知」的估算采样。
 *
 * @returns {Promise<{ok:boolean, meta?:object, error?:string}>}
 */
export async function probeVideo(file, opts = {}) {
  const ffprobe = opts.ffprobe || resolveFfprobe(opts);
  const dir = makeTempWorkspace(opts.tmpDir);
  const outFile = path.join(dir, 'probe.json');
  const timeoutMs = clampInt(opts.timeoutMs, 1000, 120000, 15000);
  try {
    const outcome = await new Promise((resolve) => {
      let child;
      try {
        child = spawn(ffprobe, [
          '-v', 'error',
          '-of', 'json',
          '-o', outFile,
          '-show_entries', 'format=duration,size,format_name:stream=codec_type,width,height,duration,avg_frame_rate',
          '-select_streams', 'v:0',
          file
        ], { windowsHide: true, stdio: 'ignore' });
      } catch (error) {
        resolve({ ok: false, error: `ffprobe 启动失败：${error?.message ?? error}` });
        return;
      }
      let settled = false;
      const settle = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        settle({ ok: false, error: `ffprobe 超时（${Math.round(timeoutMs / 1000)}s）` });
      }, timeoutMs);
      child.on('error', (error) => settle({
        ok: false,
        error: error?.code === 'ENOENT'
          ? '找不到 ffprobe（设置 FFPROBE_PATH 或与 ffmpeg 放在同一目录）'
          : `ffprobe 不可用：${error?.message ?? error}`
      }));
      child.on('close', (code) => settle(code === 0 ? { ok: true } : { ok: false, error: `ffprobe 退出码 ${code}` }));
    });
    if (!outcome.ok) return outcome;
    let parsed = null;
    try { parsed = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch { parsed = null; }
    if (!parsed) return { ok: false, error: 'ffprobe 输出无法解析' };
    const stream = Array.isArray(parsed.streams) && parsed.streams.length ? parsed.streams[0] : {};
    const format = parsed.format ?? {};
    const num = (value) => {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    const durationSec = num(stream.duration) || num(format.duration);
    const fpsText = String(stream.avg_frame_rate ?? '');
    const [fpsNum, fpsDen] = fpsText.split('/').map(Number);
    const frameRate = Number.isFinite(fpsNum) && Number.isFinite(fpsDen) && fpsDen > 0 ? fpsNum / fpsDen : 0;
    return {
      ok: true,
      meta: {
        width: clampInt(stream.width, 0, 100000, 0),
        height: clampInt(stream.height, 0, 100000, 0),
        durationMs: Math.round(durationSec * 1000),
        frameRate: Math.round(frameRate * 1000) / 1000,
        format: String(format.format_name ?? ''),
        bytes: num(format.size)
      }
    };
  } finally {
    cleanupWorkspace(dir);
  }
}

// ── 采样计划（纯函数，可单测） ────────────────────────────────────────────

const LAYOUTS = {
  1: [1, 1], 2: [2, 1], 3: [3, 1], 4: [2, 2], 5: [3, 2], 6: [3, 2],
  7: [4, 2], 8: [4, 2], 9: [3, 3], 10: [5, 2], 11: [4, 3], 12: [4, 3]
};

/**
 * 采样计划：帧数 → 网格布局 + ffmpeg 的 fps 表达式。
 *
 * @param meta   probeVideo().meta（可为空/时长未知）
 * @param limits { maxFrames, maxScanSeconds }
 * @returns {{cols:number, rows:number, fps:number, sampleFrames:number,
 *            durationMs:number, scannedMs:number, estimated:boolean, truncated:boolean}}
 */
export function planVideoGrid(meta, limits = {}) {
  const wanted = clampInt(limits.maxFrames, 1, 12, VIDEO_DEFAULTS.maxFrames);
  const maxScanMs = clampInt(limits.maxScanSeconds, 5, 3600, VIDEO_DEFAULTS.maxScanSeconds) * 1000;
  const durationMs = Math.max(0, Number(meta?.durationMs) || 0);
  const estimated = durationMs <= 0;
  // 短视频（<1s）不需要 6 帧：每 200ms 一帧就够，硬凑 6 帧只会得到 6 张一样的图。
  let sample = wanted;
  const knownMs = Math.min(durationMs, maxScanMs);
  if (!estimated && knownMs > 0 && knownMs < 1000) sample = Math.max(2, Math.min(wanted, Math.ceil(knownMs / 200)));
  // 时长未知：按 10s 估算，正好落在「多数聊天视频」的量级；说明里会写「时长未知」。
  const spanMs = estimated ? 10000 : Math.max(100, knownMs);
  const [cols, rows] = LAYOUTS[sample] ?? [Math.ceil(Math.sqrt(sample)), Math.ceil(sample / Math.ceil(Math.sqrt(sample)))];
  const fps = Math.min(30, Math.max(0.005, Number((sample / (spanMs / 1000)).toFixed(5))));
  return {
    cols,
    rows,
    fps,
    sampleFrames: sample,
    durationMs,
    scannedMs: spanMs,
    estimated,
    truncated: !estimated && durationMs > maxScanMs
  };
}

// ── 主入口 ──────────────────────────────────────────────────────────────

function pickInputExt(mimeType, sniffed) {
  if (sniffed?.format) return sniffed.format === 'mov' ? '.mov' : `.${sniffed.format}`;
  const mime = String(mimeType ?? '');
  if (mime.includes('webm')) return '.webm';
  if (mime.includes('quicktime')) return '.mov';
  if (mime.includes('matroska')) return '.mkv';
  if (mime.includes('flv')) return '.flv';
  if (mime.includes('avi')) return '.avi';
  return '.mp4';
}

function noteFor(plan, meta, bytes, gridBytes) {
  const parts = [];
  const dims = meta?.width && meta?.height ? ` ${meta.width}×${meta.height}` : '';
  if (plan.estimated) {
    parts.push(`视频${dims}（时长未知，按前 ${(plan.scannedMs / 1000).toFixed(0)}s 估算采样）`);
  } else {
    const seconds = (plan.durationMs / 1000).toFixed(1);
    parts.push(`视频${dims} ${seconds}s${plan.truncated ? `（只取前 ${(plan.scannedMs / 1000).toFixed(0)}s）` : ''}`);
  }
  parts.push(`已抽 ${plan.sampleFrames} 帧拼成 ${plan.cols}×${plan.rows} 网格，行优先 左上→右下，按格子顺序理解动作`);
  parts.push(`原视频 ${(bytes / 1024 / 1024).toFixed(2)}MB → 拼图 ${(gridBytes / 1024).toFixed(0)}KB`);
  return parts.join('，');
}

/**
 * 把一段视频整理成「模型能看的一张网格图」。
 *
 * @param buf      视频原始字节
 * @param opts     { enabled, maxFrames, tile, maxModelBytes, timeoutMs, maxScanSeconds,
 *                   ffmpegPath, ffprobePath, tmpDir, mimeType, label }
 * @returns {Promise<{ok:boolean, buffer?:Buffer, mimeType?:string, note?:string,
 *                    error?:string, meta?:object}>}
 *          ok=false 表示「抽帧也拿不到能看的东西」；调用方必须把它变成一句可读的失败原因
 *          （典型退化：改用视频封面 thumb 图，或明确说看不到）。
 */
export async function normalizeVideoForModel(buf, opts = {}) {
  const bytes = Buffer.isBuffer(buf) ? buf.length : 0;
  if (!bytes) return { ok: false, error: '视频字节为空' };
  if (opts.enabled === false) return { ok: false, error: '视频抽帧已关闭（socialV2.media.video.enabled=false）' };

  const sniffed = sniffVideo(buf);
  if (!sniffed) return { ok: false, error: '不是可识别的视频容器（mp4/mov/webm/mkv/flv/avi）' };
  const sniffedMime = opts.mimeType && String(opts.mimeType).startsWith('video/') ? String(opts.mimeType) : sniffed.mimeType;

  const maxModelBytes = clampInt(opts.maxModelBytes, 64 * 1024, HARD_MAX_MODEL_BYTES, VIDEO_DEFAULTS.maxModelBytes);
  const ffmpeg = resolveFfmpeg({ ffmpegPath: opts.ffmpegPath ?? null });
  const dir = makeTempWorkspace(opts.tmpDir);
  try {
    const inFile = path.join(dir, `in${pickInputExt(sniffedMime, sniffed)}`);
    fs.writeFileSync(inFile, buf);

    const probe = await probeVideo(inFile, {
      ffprobe: opts.ffprobePath ? String(opts.ffprobePath) : undefined,
      tmpDir: opts.tmpDir,
      timeoutMs: Math.min(15000, clampInt(opts.timeoutMs, 1000, 120000, VIDEO_DEFAULTS.timeoutMs))
    });
    const meta = probe.ok ? probe.meta : null;
    const probeNote = probe.ok ? '' : probe.error;

    // 逐步降级：先按目标格宽出图；太大就缩格宽/减帧。三轮之后还超限就放弃（绝不发注定被丢的字节）。
    const basePlan = planVideoGrid(meta, opts);
    const attempts = [
      { tile: clampInt(opts.tile, 64, 640, VIDEO_DEFAULTS.tile), plan: basePlan },
      { tile: Math.max(96, Math.round(clampInt(opts.tile, 64, 640, VIDEO_DEFAULTS.tile) * 0.75)), plan: basePlan },
      {
        tile: Math.max(96, Math.round(clampInt(opts.tile, 64, 640, VIDEO_DEFAULTS.tile) * 0.6)),
        plan: planVideoGrid(meta, { ...opts, maxFrames: Math.min(4, basePlan.sampleFrames) })
      }
    ];
    let lastError = '';
    for (let attempt = 0; attempt < attempts.length; attempt += 1) {
      const { tile, plan } = attempts[attempt];
      const outFile = path.join(dir, `grid-${attempt}.jpg`);
      const vf = `fps=${plan.fps},scale=${tile}:-2:flags=lanczos,` +
        `tile=${plan.cols}x${plan.rows}:padding=4:margin=4:color=white`;
      const args = ['-v', 'error', '-y', '-i', inFile, '-an', '-sn'];
      const scanSeconds = (plan.scannedMs / 1000).toFixed(2);
      if (Number(scanSeconds) > 0) args.push('-t', scanSeconds);
      args.push('-vf', vf, '-frames:v', '1', '-q:v', '4', outFile);
      const run = await runFfmpeg(ffmpeg, args, { timeoutMs: opts.timeoutMs });
      if (!run.ok) { lastError = run.error; continue; }
      const out = readIfExists(outFile);
      if (!out) { lastError = 'ffmpeg 没有产出图片'; continue; }
      if (out.length > maxModelBytes) {
        lastError = `拼图 ${(out.length / 1024).toFixed(0)}KB 超过上限 ${(maxModelBytes / 1024).toFixed(0)}KB`;
        continue;
      }
      const note = noteFor(plan, meta, bytes, out.length) + (probeNote ? `；元信息读取失败（${probeNote}）` : '');
      return { ok: true, buffer: out, mimeType: 'image/jpeg', note, meta };
    }
    return {
      ok: false,
      error: `视频抽帧失败（${lastError || '未知原因'}）`,
      meta
    };
  } finally {
    cleanupWorkspace(dir);
  }
}

/** 供日志/提示用的一句话摘要（不含 base64）。 */
export function describeVideo(meta) {
  if (!meta) return '时长/尺寸未知';
  const parts = [];
  if (meta.width && meta.height) parts.push(`${meta.width}×${meta.height}`);
  if (meta.durationMs > 0) parts.push(`${(meta.durationMs / 1000).toFixed(1)}s`);
  if (meta.frameRate > 0) parts.push(`${meta.frameRate}fps`);
  return parts.join(' ') || '时长/尺寸未知';
}
