// 桥接进程的插件宿主。
//
// 设计目标（按优先级）：
//   1. **绝不拖垮主链路**：任何插件抛错、返回垃圾、卡死，都只能影响它自己那一条，
//      主链路按「没有这个插件」继续跑。所以每一次调用都包在 try/catch + 超时里。
//   2. **可预测的顺序**：插件按目录名（或单文件名）字典序加载，过滤器按注册顺序串行，
//      同一份配置每次启动的行为完全一致 —— 否则「今天好好的明天就乱回」没法排查。
//   3. **不侵入主程序结构**：桥接是 1.3 万行的单体 main()，插件只能通过下面这几个
//      钩子接触它：入站消息闸门、出站文本闸门、事件旁路、斜杠命令。
//
// 插件形态（二选一，放在 cfg.plugins.dir 下，默认 plugins-bridge/）：
//   · 目录：  plugins-bridge/<name>/plugin.json + index.mjs
//   · 单文件：plugins-bridge/<name>.mjs
//
// 模块约定：
//   export const meta = { name, version, description, author }
//   export default function setup(api) { ...; return { stop() {} } | undefined }
//
// 六个挂载点见下面 api 的注释。

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** 过滤器默认超时：超过就当「这个插件这次没说话」，绝不让主链路停在等插件上。 */
const DEFAULT_TIMEOUT_MS = 5000;
// 控制台能改的超时范围与配置体积上限：给一个明确的边界，别让一次误填把所有插件搞成"永远超时"。
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 600000;
const MAX_OPTIONS_BYTES = 64 * 1024;

// ───────────────────────────────────────── 小工具 ─────────────────────────────────────────

function atomicWriteJson(file, obj) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

function readJsonSafe(file, fallback = null) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/** 带超时的调用。超时/抛错都返回 { ok:false, error }，调用方据此降级。 */
async function guardedCall(label, fn, timeoutMs) {
  let timer = null;
  try {
    const value = await Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => {
        // 注意：这里**不能** unref。超时计时器是让主链路「等插件那一下」的唯一活物，
        // unref 之后事件循环会提前空掉，await 就永远悬在那里（实测表现为进程静默退出）。
        timer = setTimeout(() => reject(new Error(`插件调用超过 ${timeoutMs}ms`)), timeoutMs);
      })
    ]);
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: `${label}: ${error?.message ?? error}` };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ───────────────────────────────────────── 宿主 ─────────────────────────────────────────

/**
 * 创建插件宿主（不加载，只建壳）。用 `await host.load()` 真正扫描并导入。
 *
 * @param {object} options
 * @param {string} options.root      仓库根（plugins-bridge/ 相对它解析）
 * @param {string} options.stateDir  state 目录（插件私有存储写在 <stateDir>/plugins/）
 * @param {object} options.config    整个 cfg（读 config.plugins.*）
 * @param {Function} options.logger  日志函数（已带 [plugin] 前缀）
 */
export function createPluginHost({ root, stateDir, config, logger }) {
  const log = typeof logger === 'function' ? logger : () => {};
  const cfgPlugins = config?.plugins ?? {};
  const dirSetting = String(cfgPlugins.dir || 'plugins-bridge');
  const pluginsDir = path.isAbsolute(dirSetting) ? dirSetting : path.join(root, dirSetting);
  const storeDir = path.join(stateDir, 'plugins');
  // entries 必须是 cfgPlugins 上的**同一个对象**：控制台改插件配置时要热更新到运行中的 cfg，
  // 而不是改一份游离的副本（那样「保存成功但行为没变」会非常难查）。
  if (!cfgPlugins.entries || typeof cfgPlugins.entries !== 'object') cfgPlugins.entries = {};
  const entriesCfg = cfgPlugins.entries;

  /** name -> 已加载插件运行时 */
  const loaded = new Map();
  /** 最近一次加载的明细（给 list()/日志/控制台用） */
  let inventory = [];
  let loadedOnce = false;

  // 过滤器 / 事件 / 命令按注册顺序保存，保证串行顺序稳定
  const incomingFilters = [];
  const outgoingFilters = [];
  const listeners = new Map();   // event -> [{ plugin, fn }]
  const commands = new Map();    // 命令名 -> { plugin, def }

  let sendImpl = null;           // 由 bridge.js 注入：sendToQQ
  let voiceImpl = null;          // 由 bridge.js 注入：语音发送通道（sendVoiceV2 + 限速/闸门）
  let botImpl = null;            // 由 bridge.js 注入：OneBot API/WebSocket 客户端
  let closed = false;

  // ── 事件 ──────────────────────────────────────────────────────────────
  const EVENTS = new Set([
    'ready',            // 插件全部加载完，桥接即将开始收发
    'message.incoming', // 消息通过闸门，即将进入主链路
    'message.outgoing', // 一条文本已排队发往 QQ
    'message.blocked',  // 被某个插件丢弃/接管
    'bridge.shutdown'
  ]);

  function on(event, fn) {
    const name = String(event);
    if (!EVENTS.has(name)) throw new Error(`未知事件：${name}（可用：${[...EVENTS].join(' / ')}）`);
    if (typeof fn !== 'function') throw new Error('事件处理器必须是函数');
    return { event: name, fn };
  }

  async function emit(event, payload) {
    if (closed) return;
    const list = listeners.get(event);
    if (!list?.length) return;
    for (const item of list) {
      const r = await guardedCall(`${item.plugin}.on(${event})`, () => item.fn(payload), item.timeoutMs);
      if (!r.ok) log(`⚠️ ${r.error}`);
    }
  }

  // ── 每个插件拿到的 api ─────────────────────────────────────────────────
  function buildApi(plugin) {
    const { name, timeoutMs, options } = plugin;

    const api = {
      /** 插件名（等于目录/文件名，也是配置键） */
      name,
      /** 插件自己的配置片段：config.plugins.entries["<name>"].options */
      config: options && typeof options === 'object' ? options : {},
      /** 带 [<name>] 前缀的日志 */
      log: (...args) => log(`[${name}]`, ...args),

      /**
       * 订阅事件。返回取消订阅函数。
       * 事件：ready / message.incoming / message.outgoing / message.blocked / bridge.shutdown
       */
      on(event, fn) {
        const { event: evt, fn: handler } = on(event, fn);
        if (!listeners.has(evt)) listeners.set(evt, []);
        const item = { plugin: name, fn: handler, timeoutMs };
        listeners.get(evt).push(item);
        return () => {
          const arr = listeners.get(evt);
          const i = arr?.indexOf(item) ?? -1;
          if (i >= 0) arr.splice(i, 1);
        };
      },

      /**
       * 入站过滤器：在所有权限/授权判定**之后**、进入主链路**之前**执行。
       *
       * ctx = {
       *   key, kind, id, event,                 // 'group:123' / 'private:456'
       *   text,      // 含引用上下文的完整文本
       *   plain,     // 只有本条消息自己的文字（命令判断应该用它）
       *   media,     // [{type, ...}] 媒体段
       *   isOwner,   // 是否管理员
       * }
       *
       * 返回值：
       *   undefined / null            → 不干预，交给下一个过滤器
       *   { text?, plain? }           → 改写文本后继续（媒体等其它字段不变）
       *   { handled: true }           → 本插件已完全处理（自己负责回复），主链路终止
       *   { drop: true, reason? }     → 静默丢弃，主链路终止
       */
      filterIncoming(fn) {
        if (typeof fn !== 'function') throw new Error('filterIncoming 需要函数');
        const item = { plugin: name, fn, timeoutMs };
        incomingFilters.push(item);
        return () => {
          const i = incomingFilters.indexOf(item);
          if (i >= 0) incomingFilters.splice(i, 1);
        };
      },

      /**
       * 出站过滤器：一条文本交给 sendToQQ 之后、真正分段发送之前执行。
       *
       * ctx = { key, kind, id, ai, text }
       * 返回值：
       *   undefined / null   → 不干预
       *   { text }           → 改写后继续
       *   { drop: true }     → 这条不发（记日志）
       */
      filterOutgoing(fn) {
        if (typeof fn !== 'function') throw new Error('filterOutgoing 需要函数');
        const item = { plugin: name, fn, timeoutMs };
        outgoingFilters.push(item);
        return () => {
          const i = outgoingFilters.indexOf(item);
          if (i >= 0) outgoingFilters.splice(i, 1);
        };
      },

      /**
       * 注册斜杠命令。命令在入站闸门里最先匹配，命中后不进入 AI 链路。
       * 默认 ownerOnly=true：群友发同名命令会被**忽略而不是执行**。
       *
       * def = { name, aliases?, ownerOnly?, description?, handler(ctx, args) }
       * handler 返回值：true/false 表示是否已自行回复（都算命中并终止链路）。
       */
      command(def) {
        const names = [def?.name, ...(def?.aliases ?? [])].filter(Boolean).map((s) => String(s).toLowerCase());
        if (!names.length) throw new Error('command 需要 name');
        if (typeof def.handler !== 'function') throw new Error(`命令 ${names[0]} 缺少 handler`);
        for (const n of names) {
          if (commands.has(n)) throw new Error(`命令重名：/${n}（已被 ${commands.get(n).plugin} 注册）`);
        }
        const entry = {
          plugin: name,
          def: { ...def, name: names[0], names, ownerOnly: def.ownerOnly !== false },
          timeoutMs
        };
        for (const n of names) commands.set(n, entry);
        return () => { for (const n of names) if (commands.get(n) === entry) commands.delete(n); };
      },

      /** 发一条 QQ 消息（走主链路的 sendToQQ，因此带分段/限速/敏感词处理/出站过滤器）。 */
      async send(key, text, opts = {}) {
        if (!sendImpl) throw new Error('发送通道尚未注入（桥接还没启动完）');
        return sendImpl(key, String(text ?? ''), opts);
      },

      /**
       * 发一条语音（record 段）。file 是本地音频的绝对路径。
       *
       * 走桥接的语音通道，所以这些照样生效：会话闸门（captureSendGuard）、按会话的
       * 频率限制（socialV2.voice.maxPerMinute/maxPerHour）、文件名审计、音频检查
       * （时长/体积/编码，见 socialV2.voice.maxSeconds/maxBytes）。
       * 注意它**不检查** socialV2.voice.enabled —— 那是「AI 能不能自己发语音」的开关，
       * 插件属于操作者安装的行为，装了就代表允许。想彻底关掉就把插件停用。
       *
       * opts.audio = { volume, normalize, loudness }：交给 ffmpeg 调音量（默认原样）。
       * 返回 { ok, messageId, detail }；失败抛出 Error（调用方自行决定要不要退回文字）。
       */
      async sendVoice(key, file, opts = {}) {
        if (!voiceImpl) throw new Error('语音通道尚未注入（桥接还没启动完）');
        return voiceImpl(String(key), String(file), opts ?? {});
      },

      /** 插件私有持久化存储（state/plugins/<name>.json），同步读写。 */
      store: makeStore(name),

      /** OneBot 客户端（用于插件监听 request 事件并调用 QQ API）。 */
      get bot() {
        return botImpl;
      },

      /** 注入的只读桥接信息 */
      get bridge() {
        return {
          ownerQQ: config?.ownerQQ ?? '',
          ownerQQs: Array.isArray(config?.ownerQQs)
            ? [...config.ownerQQs]
            : (Array.isArray(config?.ownerQQ) ? [...config.ownerQQ] : (config?.ownerQQ ? [config.ownerQQ] : [])), 
          consolePort: config?.consolePort ?? null,
          pluginsDir
        };
      }
    };
    return api;
  }

  // ── 私有存储 ──────────────────────────────────────────────────────────
  function makeStore(name) {
    const file = path.join(storeDir, `${name.replace(/[^\w.-]/g, '_')}.json`);
    let cache = null;
    const read = () => {
      if (cache) return cache;
      const data = readJsonSafe(file, {});
      cache = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
      return cache;
    };
    const write = () => {
      try { atomicWriteJson(file, cache); } catch (error) { log(`⚠️ [${name}] 存储写入失败：${error?.message ?? error}`); }
    };
    return {
      file,
      get(key, fallback = null) {
        const v = read()[key];
        return v === undefined ? fallback : v;
      },
      set(key, value) {
        read()[String(key)] = value;
        write();
        return value;
      },
      delete(key) {
        const had = Object.hasOwn(read(), String(key));
        delete read()[String(key)];
        if (had) write();
        return had;
      },
      all() { return { ...read() }; },
      clear() { cache = {}; write(); }
    };
  }

  // ── 发现 + 导入 ───────────────────────────────────────────────────────
  /** 解析一个入口（目录或 .mjs 文件），返回 { entryFile, manifest, name } 或 null */
  function resolveEntry(absPath, direntIsDir) {
    const base = path.basename(absPath);
    if (!direntIsDir) {
      if (!/\.(mjs|js)$/i.test(base)) return null;
      const name = base.replace(/\.(mjs|js)$/i, '');
      const manifest = readJsonSafe(path.join(pluginsDir, `${name}.json`), null) ?? {};
      return { entryFile: absPath, manifest, name: manifest.name || name };
    }
    const manifest = readJsonSafe(path.join(absPath, 'plugin.json'), null)
      ?? readJsonSafe(path.join(absPath, 'package.json'), null)
      ?? {};
    const main = String(manifest.main || 'index.mjs');
    const entryFile = path.join(absPath, main);
    if (!fs.existsSync(entryFile)) return null;
    return { entryFile, manifest, name: manifest.name || base };
  }

  /** 扫描目录，返回候选入口（未过滤启用状态） */
  function discover() {
    if (!fs.existsSync(pluginsDir)) return [];
    let dirents = [];
    try {
      dirents = fs.readdirSync(pluginsDir, { withFileTypes: true });
    } catch (error) {
      log(`⚠️ 读取插件目录失败：${error?.message ?? error}`);
      return [];
    }
    const found = [];
    for (const d of dirents.sort((a, b) => a.name.localeCompare(b.name))) {
      // 约定：`.` 开头（隐藏）、`_` 开头（停用示例/备份）、node_modules 一律跳过。
      // 想临时停用一个插件，把目录改名加 `_` 前缀即可，不必删配置。
      if (d.name.startsWith('.') || d.name.startsWith('_') || d.name === 'node_modules' || d.name === 'README.md') continue;
      const abs = path.join(pluginsDir, d.name);
      try {
        const entry = resolveEntry(abs, d.isDirectory());
        if (entry) found.push({ ...entry, dir: abs });
      } catch (error) {
        found.push({ name: d.name, error: `解析失败：${error?.message ?? error}` });
      }
    }
    return found;
  }

  /** 把 inventory 里某个插件的条目摘掉（重新装载前用；停用后的条目也在这里重建） */
  function dropInventoryOf(name) {
    const i = inventory.findIndex((item) => item.name === name);
    if (i >= 0) inventory.splice(i, 1);
  }

  /**
   * 载入单个候选插件。启动时的 load()（全量）与控制台的 applyEntry()（单个开/关/改配置）
   * 共用这一条路径 —— 两套装载逻辑迟早会走偏，而走偏的后果是「面板显示运行中，实际没装上」。
   */
  async function installCandidate(cand) {
    const name = cand.name;
    const entryCfg = entriesCfg[name] ?? {};
    if (cand.error) {
      const item = { name, ok: false, error: cand.error };
      inventory.push(item);
      log(`⚠️ ${name}：${cand.error}`);
      return item;
    }
    if (entryCfg.enabled === false) {
      const item = { name, ok: false, enabled: false };
      inventory.push(item);
      log(`跳过已禁用插件：${name}`);
      return item;
    }

    const timeoutMs = Number.isFinite(entryCfg.timeoutMs) && entryCfg.timeoutMs > 0
      ? Math.floor(entryCfg.timeoutMs)
      : DEFAULT_TIMEOUT_MS;

    let mod;
    try {
      // 带 mtime 查询串：reload 时能拿到新模块，而不是命中 ESM 缓存
      const bust = `?v=${Date.now()}`;
      mod = await import(pathToFileURL(cand.entryFile).href + bust);
    } catch (error) {
      const item = { name, ok: false, error: `导入失败：${error?.message ?? error}` };
      inventory.push(item);
      log(`⚠️ 插件 ${name} 导入失败（已跳过）：${error?.stack ?? error?.message ?? error}`);
      return item;
    }

    const setupFn = mod.default ?? mod.setup;
    if (typeof setupFn !== 'function') {
      const item = { name, ok: false, error: '没有 default/setup 导出函数' };
      inventory.push(item);
      log(`⚠️ 插件 ${name} 缺少 setup 导出（已跳过）`);
      return item;
    }

    const meta = mod.meta && typeof mod.meta === 'object' ? mod.meta : {};
    const plugin = {
      name,
      meta,
      version: String(meta.version ?? cand.manifest?.version ?? '0.0.0'),
      description: String(meta.description ?? cand.manifest?.description ?? ''),
      timeoutMs,
      options: entryCfg.options ?? {},
      entryFile: cand.entryFile,
      teardown: null,
      error: null
    };

    const api = buildApi(plugin);
    // 记录该插件注册了什么，卸载时按 plugin 名扫掉
    const r = await guardedCall(`${name}.setup`, () => setupFn(api), timeoutMs * 4);
    if (!r.ok) {
      plugin.error = r.error;
      const item = { name, ok: false, version: plugin.version, error: r.error };
      inventory.push(item);
      log(`⚠️ 插件 ${name} 初始化失败（已跳过）：${r.error}`);
      // 初始化失败时它可能已经注册了一半，全部撤掉
      removeRegistrationsOf(name);
      return item;
    }
    if (r.value && typeof r.value.stop === 'function') plugin.teardown = r.value.stop;
    if (r.value && typeof r.value === 'function') plugin.teardown = r.value;

    loaded.set(name, plugin);
    const item = {
      name,
      ok: true,
      version: plugin.version,
      description: plugin.description,
      source: path.relative(root, cand.entryFile)
    };
    inventory.push(item);
    return item;
  }

  async function load() {
    if (loadedOnce) await unload();
    inventory = [];

    if (cfgPlugins.enabled === false) {
      log('插件系统已禁用（config.plugins.enabled=false）');
      loadedOnce = true;
      return inventory;
    }

    const candidates = discover();
    if (!candidates.length) {
      log(`插件目录为空或不存在：${pluginsDir}`);
      loadedOnce = true;
      return inventory;
    }

    for (const cand of candidates) await installCandidate(cand);

    loadedOnce = true;
    const okCount = inventory.filter((i) => i.ok).length;
    log(`已加载 ${okCount}/${inventory.length} 个插件（目录 ${path.relative(root, pluginsDir) || '.'}）`);
    for (const item of inventory) {
      if (item.ok) log(`  ✓ ${item.name} v${item.version}${item.description ? ` — ${item.description}` : ''}`);
      else if (item.error) log(`  ✗ ${item.name}：${item.error}`);
    }
    return inventory;
  }

  // ── 控制台管理：单个插件开/关/改配置（热生效，不必重启桥接） ──────────────

  /** 校验并归一化控制台传来的补丁；非法值直接抛错（HTTP 层转成 400，绝不半信半疑地应用）。 */
  function normalizeEntryPatch(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('补丁必须是对象');
    const out = {};
    if (Object.hasOwn(patch, 'enabled')) {
      if (typeof patch.enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
      out.enabled = patch.enabled;
    }
    if (Object.hasOwn(patch, 'timeoutMs')) {
      if (patch.timeoutMs === null || patch.timeoutMs === '') out.timeoutMs = null;
      else {
        const n = Number(patch.timeoutMs);
        if (!Number.isFinite(n) || n < MIN_TIMEOUT_MS || n > MAX_TIMEOUT_MS) {
          throw new Error(`timeoutMs 必须在 ${MIN_TIMEOUT_MS}~${MAX_TIMEOUT_MS} 之间`);
        }
        out.timeoutMs = Math.floor(n);
      }
    }
    if (Object.hasOwn(patch, 'options')) {
      const value = patch.options;
      if (value === null) out.options = null;
      else if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('options 必须是 JSON 对象');
      else {
        const json = JSON.stringify(value);
        if (json.length > MAX_OPTIONS_BYTES) throw new Error(`options 太大（上限 ${MAX_OPTIONS_BYTES} 字节）`);
        // 深拷贝：别让调用方之后改动对象，悄悄改掉运行中插件的配置。
        out.options = JSON.parse(json);
      }
    }
    return out;
  }

  /**
   * 「生效配置」= 默认值 + 已配置项，对象递归合并（数组整体替换）。
   * 只用于**展示**：插件运行时拿到的仍然是它自己那份 `api.config`（已配置项），
   * 由插件内部的 `{...默认, ...api.config}` 合并 —— 两处语义必须一致，所以这里也做递归，
   * 免得嵌套字段（如 `tts.timeoutMs`）在表单里被"默认值缺失 → 保存时写没"。
   */
  function mergeOptionDefaults(defaults, configured) {
    const out = { ...defaults };
    for (const [key, value] of Object.entries(configured ?? {})) {
      const base = out[key];
      const bothPlain = value && typeof value === 'object' && !Array.isArray(value)
        && base && typeof base === 'object' && !Array.isArray(base);
      out[key] = bothPlain ? mergeOptionDefaults(base, value) : value;
    }
    return out;
  }

  async function applyEntryOnce(name, rawPatch) {
    const patch = normalizeEntryPatch(rawPatch);
    const cand = discover().find((c) => c.name === name);
    if (!cand) throw new Error(`插件不存在：${name}`);

    // 顺序很重要：先把正在跑的那份彻底卸掉（teardown + 摘钩子），否则新实例会和旧实例
    // 同时挂着同一个入站过滤器，消息被处理两遍。
    const running = loaded.get(name);
    if (running) {
      try { await running.teardown?.(); } catch (error) { log(`⚠️ 插件 ${name} 卸载报错：${error?.message ?? error}`); }
      removeRegistrationsOf(name);
      loaded.delete(name);
    }
    dropInventoryOf(name);

    const prev = entriesCfg[name] && typeof entriesCfg[name] === 'object' ? entriesCfg[name] : {};
    const next = { ...prev };
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) delete next[key];
      else next[key] = value;
    }
    // entriesCfg 就是 config.plugins.entries 的引用：改完这里，运行中的 cfg 也就同步了。
    if (Object.keys(next).length) entriesCfg[name] = next;
    else delete entriesCfg[name];

    const item = await installCandidate(cand);
    const state = item.ok ? '运行中' : (next.enabled === false ? '已停用' : '装载失败');
    log(`控制台：插件 ${name} 已重新装载（${state}）`);
    return { applied: Object.keys(patch), entry: entriesCfg[name] ?? {}, item };
  }

  let applyQueue = Promise.resolve();
  /**
   * 应用单个插件的配置补丁并热重载它。补丁字段：enabled / timeoutMs / options。
   * 串行化执行：控制台连点两下开关时，两次装载不会交叉。
   */
  function applyEntry(name, patch) {
    const run = applyQueue.then(() => applyEntryOnce(String(name), patch ?? {}));
    applyQueue = run.then(() => undefined, () => undefined);   // 一个失败不能毒化后面的请求
    return run;
  }

  /** 撤掉某个插件注册的所有钩子（初始化失败或卸载时用） */
  function removeRegistrationsOf(name) {
    for (const list of [incomingFilters, outgoingFilters]) {
      for (let i = list.length - 1; i >= 0; i--) if (list[i].plugin === name) list.splice(i, 1);
    }
    for (const [evt, arr] of listeners) {
      const kept = arr.filter((x) => x.plugin !== name);
      if (kept.length) listeners.set(evt, kept); else listeners.delete(evt);
    }
    for (const [cmd, entry] of commands) if (entry.plugin === name) commands.delete(cmd);
  }

  async function unload() {
    for (const [name, plugin] of [...loaded]) {
      try { await plugin.teardown?.(); } catch (error) { log(`⚠️ 插件 ${name} 卸载报错：${error?.message ?? error}`); }
      removeRegistrationsOf(name);
    }
    loaded.clear();
  }

  /** 开发用热重载：重新扫描并导入全部插件。 */
  async function reload() {
    log('重载插件…');
    const before = incomingFilters.length + outgoingFilters.length;
    await load();
    const after = incomingFilters.length + outgoingFilters.length;
    return { loaded: [...loaded.keys()], filters: after, previousFilters: before };
  }

  // ── 闸门执行 ──────────────────────────────────────────────────────────

  /**
   * 入站闸门：先匹配命令，再串行跑过滤器。
   * @returns {{ blocked?: boolean, handled?: boolean, drop?: boolean, reason?: string, text?: string, plain?: string }}
   */
  async function gateIncoming(ctx) {
    if (closed) return { blocked: false };
    let text = ctx.text;
    let plain = ctx.plain;

    // 1) 命令。用 plain（不含引用原文），避免引用一条老消息误触发命令。
    const commandMatch = matchCommand(plain);
    if (commandMatch) {
      const { entry, args, name } = commandMatch;
      if (ctx.isOwner || entry.def.ownerOnly === false) {
        // ctx.command 给**规范名**（别名不会让插件看到两个身份），ctx.matched 是实际输入的那个词
        const live = { ...ctx, text, plain, command: entry.def.name, matched: name, args };
        const r = await guardedCall(`${entry.plugin}:/${name}`, () => entry.def.handler(live, args), entry.timeoutMs);
        if (!r.ok) {
          // 命令失败时**不要**把消息放回主链路：否则 `/echo xxx` 会原样变成 agent 的 prompt，
          // 既烧 token 又答不到点上（AI 会去回一句斜杠命令）。宁可静默 + 记日志。
          log(`⚠️ 命令 /${name} 执行失败：${r.error}`);
          return { blocked: true, error: true, command: entry.def.name, plugin: entry.plugin };
        }
        log(`命令 /${name} 已由插件 ${entry.plugin} 处理（${ctx.key}）`);
        return { blocked: true, handled: true, command: entry.def.name, matched: name, plugin: entry.plugin };
      }
      log(`非管理员尝试执行命令 /${name}（${ctx.key}），已忽略`);
      return { blocked: true, ignored: true, command: entry.def.name, matched: name };
    }

    // 2) 过滤器链
    for (const item of incomingFilters) {
      const r = await guardedCall(`${item.plugin}.filterIncoming`, () => item.fn({ ...ctx, text, plain }), item.timeoutMs);
      if (!r.ok) { log(`⚠️ ${r.error}`); continue; }
      const out = r.value;
      if (!out || typeof out !== 'object') continue;      // 不干预
      if (out.drop) {
        log(`插件 ${item.plugin} 丢弃了 ${ctx.key} 的消息（${out.reason ?? '无原因'}）`);
        await emit('message.blocked', { ...ctx, text, plain, by: item.plugin, reason: out.reason ?? '' });
        return { blocked: true, drop: true, reason: out.reason ?? '', plugin: item.plugin };
      }
      if (out.handled) {
        return { blocked: true, handled: true, plugin: item.plugin };
      }
      if (typeof out.text === 'string' && out.text !== text) text = out.text;
      if (typeof out.plain === 'string' && out.plain !== plain) plain = out.plain;
    }

    return { blocked: false, text, plain };
  }

  /** 出站闸门：串行跑过滤器，返回最终文本或 drop 标记。 */
  async function gateOutgoing(ctx) {
    if (closed) return { text: ctx.text, dropped: false };
    let text = String(ctx.text ?? '');
    for (const item of outgoingFilters) {
      const r = await guardedCall(`${item.plugin}.filterOutgoing`, () => item.fn({ ...ctx, text }), item.timeoutMs);
      if (!r.ok) { log(`⚠️ ${r.error}`); continue; }
      const out = r.value;
      if (!out || typeof out !== 'object') continue;
      if (out.drop) return { text, dropped: true, plugin: item.plugin };
      if (typeof out.text === 'string' && out.text !== text) text = out.text;
    }
    return { text, dropped: false };
  }

  /** 匹配斜杠命令：`/name args` 或 `!name args` */
  function matchCommand(plain) {
    const m = /^\s*[/／!！]\s*([A-Za-z0-9_\-\u4e00-\u9fa5]+)(?:\s+([\s\S]*))?$/.exec(String(plain ?? ''));
    if (!m) return null;
    const key = m[1].toLowerCase();
    const entry = commands.get(key);
    if (!entry) return null;
    return { entry, name: key, args: (m[2] ?? '').trim() };
  }

  // ── 对外 ──────────────────────────────────────────────────────────────
  return {
    load,
    unload,
    reload,
    /** 控制台：改单个插件的配置（enabled / timeoutMs / options）并热重载它 */
    applyEntry,
    /** 校验补丁（不落地）。bridge 先校验、再写盘、最后 applyEntry，免得把非法值写进 config.json。 */
    validateEntryPatch: (patch) => normalizeEntryPatch(patch),
    emit,
    gateIncoming,
    gateOutgoing,
    matchCommand,
    /** 注入发送通道（bridge.js 传 sendToQQ） */
    setSender(fn) { sendImpl = fn; },
    /** 注入 OneBot 客户端，插件可订阅请求事件并调用 API。 */
    setBot(bot) { botImpl = bot ?? null; },
    /** 注入语音通道（bridge.js 传「限速 + 闸门 + sendVoiceV2」的包装） */
    setVoiceSender(fn) { voiceImpl = fn; },
    hasIncomingFilters: () => incomingFilters.length > 0,
    hasOutgoingFilters: () => outgoingFilters.length > 0,
    hasCommands: () => commands.size > 0,
    /** 已加载插件清单（不含实现细节，可以安全打印/给控制台） */
    list: () => inventory.map((i) => ({ ...i })),
    names: () => [...loaded.keys()],
    commands: () => [...commands.keys()],
    /**
     * 控制台用的只读快照：清单 + 命令 + 每个插件挂了哪些钩子。
     * 只含可序列化的描述，不含 handler 函数本身（别把实现漏给前端）。
     */
    describe() {
      const unique = [...new Set([...commands.values()])];
      const pluginOf = (p) => {
        const entry = entriesCfg[p.name] && typeof entriesCfg[p.name] === 'object' ? entriesCfg[p.name] : {};
        const runtime = loaded.get(p.name);
        // meta.options 是插件自己声明的默认值声明（键 → 默认值），控制台据此生成表单。
        // 深拷贝一份：前端拿到的是快照，改不动宿主持有的那个对象。
        const defaults = runtime?.meta?.options && typeof runtime.meta.options === 'object'
          ? JSON.parse(JSON.stringify(runtime.meta.options))
          : null;
        const configured = entry.options && typeof entry.options === 'object' ? entry.options : {};
        return {
          ...p,
          // 注意区分「配置里开着」与「真的跑起来了」：ok=false + enabled=false 才是人主动停用。
          enabled: entry.enabled !== false,
          timeoutMs: Number.isFinite(entry.timeoutMs) && entry.timeoutMs > 0
            ? Math.floor(entry.timeoutMs)
            : DEFAULT_TIMEOUT_MS,
          defaults,
          configured,
          // 面板上显示的是「生效配置」：默认值 + 已配置项。递归合并（数组整体替换），
          // 否则嵌套的 tts: {provider} 会把 tts.timeoutMs 这类默认值挤掉 ——
          // 控制台的 JSON 输入框就会显示一份缺字段的配置，保存后等于把默认值写没了。
          options: mergeOptionDefaults(defaults ?? {}, configured),
          commands: unique.filter((e) => e.plugin === p.name).flatMap((e) => e.def.names ?? [e.def.name]),
          filters: {
            incoming: incomingFilters.filter((f) => f.plugin === p.name).length,
            outgoing: outgoingFilters.filter((f) => f.plugin === p.name).length
          },
          events: [...listeners].filter(([, arr]) => arr.some((a) => a.plugin === p.name)).map(([evt]) => evt)
        };
      };
      return {
        enabled: cfgPlugins.enabled !== false,
        loaded: loadedOnce,
        dir: path.relative(root, pluginsDir) || '.',
        defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
        limits: { minTimeoutMs: MIN_TIMEOUT_MS, maxTimeoutMs: MAX_TIMEOUT_MS, maxOptionsBytes: MAX_OPTIONS_BYTES },
        counts: {
          total: inventory.length,
          loaded: inventory.filter((i) => i.ok).length,
          failed: inventory.filter((i) => !i.ok).length
        },
        plugins: inventory.map(pluginOf),
        commands: unique.map((e) => ({
          name: e.def.name,
          aliases: (e.def.names ?? []).filter((n) => n !== e.def.name),
          plugin: e.plugin,
          ownerOnly: e.def.ownerOnly !== false,
          description: String(e.def.description ?? '')
        }))
      };
    },
    get dir() { return pluginsDir; },
    /** 关停：先发事件让插件收尾，再卸载。幂等。 */
    async close() {
      if (closed) return;
      await emit('bridge.shutdown', {});
      closed = true;
      await unload();
    },
    async getInvocationCounts() {
      return {
        incomingFilters: incomingFilters.length,
        outgoingFilters: outgoingFilters.length,
        events: [...listeners].map(([k, v]) => [k, v.length]),
        commands: commands.size
      };
    },
    async ready() { await emit('ready', { plugins: [...loaded.keys()] }); }
  };
}