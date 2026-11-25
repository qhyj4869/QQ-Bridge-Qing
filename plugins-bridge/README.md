# plugins-bridge — 桥接进程插件

这里是 **qq-bridge 进程自己的**插件目录，和仓库顶层的 `plugins/` 是两回事：

| 目录 | 跑在哪 | 作用 |
| --- | --- | --- |
| `plugins/` | DSH 进程 | DSH 的 bundle 插件（`qq-agent-presets`、`qq-mode-console`） |
| `plugins-bridge/` | qq-bridge 进程 | 本文件说的插件：QQ 消息的入站/出站闸门、事件旁路、斜杠命令 |

宿主实现见 [`src/plugin-host.mjs`](../src/plugin-host.mjs)，挂载点见 [`src/bridge.js`](../src/bridge.js)（`handleIncoming` 的入站闸门、`sendToQQ` 的出站闸门）。

## 一、目录约定

```
plugins-bridge/
├── echo/                  ← 一个插件（目录形态）
│   ├── plugin.json        ← 可选：{ name, version, description, main }
│   └── index.mjs          ← 入口
├── _example/              ← `_` 开头 = 停用，宿主不会加载
└── beta.mjs               ← 也可以直接放单文件
```

- 加载顺序：按目录名/文件名字典序，**同一份配置每次启动的顺序完全一致**。
- `.` 开头（隐藏）、`_` 开头（停用）、`node_modules`、`README.md` 一律跳过。
- 想临时停用一个插件：目录改名加 `_` 前缀，或写进配置的 `entries.<name>.enabled = false`。

## 二、最小插件

```js
// plugins-bridge/hello/index.mjs
export const meta = { name: 'hello', version: '1.0.0', description: '打个招呼' };

export default function setup(api) {
  api.command({
    name: 'hello',
    async handler(ctx) {
      await api.send(ctx.key, '你好呀');
      return true;
    }
  });
  // 可选：返回带 stop() 的对象，进程退出时会被调用
  return { stop() { api.log('bye'); } };
}
```

`plugin.json` 不是必须的；没有它时插件名取目录名，版本取 `meta.version`。

### 声明可配置项（`meta.options`）

在 `meta` 里写 `options`，控制台的「管理 › 插件 → 配置」就会自动生出一张表单 —— 键是字段名，值是默认值：

```js
export const meta = {
  name: 'hello',
  version: '1.0.0',
  description: '打个招呼',
  options: { greeting: '你好', times: 3, verbose: false }
};
```

控件按默认值的类型推断（布尔 → 勾选框，数字 → 数字框，字符串 → 文本框，数组/对象 → JSON 文本框）。保存后写进 `config.json` 的 `plugins.entries.hello.options`，并以 `api.config` 交给插件 —— **插件自己负责和默认值合并**（`{...meta.options, ...api.config}`），这样面板上只填一半也能跑。

不写 `meta.options` 也能用，只是控制台不会给这个插件显示配置表单。

## 三、`api` 参考

| 成员 | 说明 |
| --- | --- |
| `api.name` | 插件名（= 目录名/文件名，也是配置键） |
| `api.config` | `config.json` → `plugins.entries["<name>"].options` |
| `api.log(...)` | 带 `[<name>]` 前缀的日志，写进 `state/bridge.log` |
| `api.on(event, fn)` | 订阅事件，返回取消订阅函数 |
| `api.filterIncoming(fn)` | 入站过滤器，返回取消函数 |
| `api.filterOutgoing(fn)` | 出站过滤器，返回取消函数 |
| `api.command(def)` | 注册斜杠命令，返回取消函数 |
| `api.send(key, text, opts?)` | 发一条 QQ 消息（走主链路 `sendToQQ`） |
| `api.sendVoice(key, file, opts?)` | 发一条语音（走桥接语音通道，见下） |
| `api.store` | 插件私有持久化：`get/set/delete/all/clear`，落在 `state/plugins/<name>.json` |
| `api.bridge` | 只读信息：`ownerQQ`（主管理员）、`ownerQQs`（全部管理员）、`consolePort`、`pluginsDir` |

### 事件（`api.on`）

| 事件 | 何时触发 | 载荷 |
| --- | --- | --- |
| `ready` | 所有插件加载完、桥接开始收发 | `{ plugins }` |
| `message.incoming` | 消息通过入站闸门，即将进入主链路 | 见下方 ctx |
| `message.outgoing` | 一条文本已交给 `sendToQQ` | `{ key, kind, id, ai, text }` |
| `message.blocked` | 被某个入站过滤器丢弃/接管 | ctx + `{ by, reason }` |
| `bridge.shutdown` | 进程退出前 | `{}` |

事件是**旁路**：处理器抛错只记日志，不影响链路，也不阻塞。

### 入站过滤器

`ctx`：

```js
{
  key, kind, id,     // 'group:123456' / 'private:789'
  event,             // OneBot 原始事件
  text,              // 含引用上下文的完整文本
  plain,             // 只有本条消息自己的文字（判断命令/指向性用它）
  media,             // 媒体段
  isOwner            // 是否管理员（cfg.ownerQQs 中任一）
}
```

返回值：

| 返回 | 效果 |
| --- | --- |
| `null` / `undefined` | 不干预，交给下一个过滤器 |
| `{ text, plain }` | 改写后继续（任一字段可省略） |
| `{ handled: true }` | 本插件已完全处理（自己负责回复），主链路终止 |
| `{ drop: true, reason }` | 静默丢弃并记日志，主链路终止 |

### 出站过滤器

`ctx` = `{ key, kind, id, ai, text }`，返回 `{ text }` 改写或 `{ drop: true }` 丢弃，`null` 不干预。

### 语音通道（`api.sendVoice`）

```js
await api.sendVoice('group:123', '/绝对路径/voice.mp3', { audio: { volume: 1.2 } });
// → { ok: true, messageId: '...', detail: 'mp3 1.4s', bytes: 23104 }
```

- `file` 必须是**本地音频文件的绝对路径**（插件自己负责文件的来路与生命周期）。
- 走与 AI 语音同一条通道，因此这些照样生效：会话闸门（`captureSendGuard`：白名单/模式/会话仍在）、按会话的频率限制（`socialV2.voice.maxPerMinute`/`maxPerHour`）、文件名审计、音频检查（时长/体积/编码）。
- **不受** `socialV2.voice.enabled` 约束：那个开关的语义是「AI 能不能自己发语音」，插件是操作者装进来的行为，装了就等于授权。想彻底关掉就停用插件。
- 失败抛 `Error`（限速、检查不过、OneBot 报错）。**调用方应当捕获并给出退路** —— 见 `voice-chance` 把失败退回成文字。
- 语音条比文本大、要过一次转码，所以在同一会话的发送链里排在它后面的文本会等它发完，不会插队。

出站过滤器 + 语音通道的组合是「不按套路回话」的通用做法：过滤器里返回 `{ drop: true }` 掐掉文字，再自己发一条语音/表情。

### 斜杠命令

```js
api.command({
  name: 'stop',            // 必填
  aliases: ['停'],          // 可选
  ownerOnly: true,          // 默认 true：群友发同名命令会被忽略（不是执行）
  description: '停止当前回复',
  async handler(ctx, args) { /* ctx.command 是规范名，ctx.matched 是实际输入的词 */ }
});
```

- 匹配规则：整条消息以 `/`、`／`、`!`、`！` 开头 + 命令名 +（可选）参数。
- 命令命中的消息**不会**进入 AI 链路；非管理员的 `ownerOnly` 命令也不会（记日志后丢弃）。
- 命令名重复会在 `setup()` 阶段直接抛错，插件被跳过 —— 宁可加载失败，也不要两条命令抢同一条消息。

## 四、配置

```json
{
  "plugins": {
    "enabled": true,
    "dir": "plugins-bridge",
    "entries": {
      "echo": { "enabled": true, "timeoutMs": 5000, "options": { "verbose": false } },
      "_example": { "enabled": false }
    }
  }
}
```

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `plugins.enabled` | `true` | 总开关，关掉后完全不扫描目录 |
| `plugins.dir` | `plugins-bridge` | 相对仓库根，也可写绝对路径 |
| `entries.<name>.enabled` | `true` | 单个插件开关 |
| `entries.<name>.timeoutMs` | `5000` | 单次调用超时（`setup()` 用 4 倍） |
| `entries.<name>.options` | `{}` | 原样传给 `api.config` |

## 五、故障隔离（重要）

- **超时**：过滤器/命令/事件处理器超过 `timeoutMs` 就当作「这次没说话」，记日志后继续 —— 一个卡死的插件不会让桥接停在等它。
- **抛错**：只记日志，主链路照常跑。
- **初始化失败**：该插件被跳过，且它已经注册了一半的钩子会被全部撤掉（不会留半截生效）。
- **不影响主链路**：插件只能通过上面这几个钩子介入，不能改 `bridge.js` 的状态机。

代价是插件代码**拥有桥接进程的全部权限**（能读 `config.json`、能发消息、能访问网络）。只装自己写或信得过的插件。

## 六、调试

```bash
# 只跑插件系统的离线回归（不连 DSH / SnowLuma / QQ）
node scripts/test-plugins.mjs
node scripts/test-plugin-admin.mjs   # 控制台管理接口：开关 / 配置 / 热重载 / 非法值不落盘

# 看插件加载情况：启动日志里会列出 ✓ / ✗ 清单
tail -f state/bridge.log | grep '\[plugin\]'
```

宿主还提供 `plugins.reload()`（带 mtime 查询串重新导入，绕过 ESM 缓存），方便开发时热重载。

控制台「管理 › 插件」页显示当前进程里的插件清单、钩子与命令，并可以**当场开关单个插件、改超时与 `options`、单独重载某一个插件** —— 数据与操作走 `GET` / `POST /api/plugins`，保存时先校验再写 `config.json`，然后只把这一个插件卸载重装，不必重启桥接。只有**改了插件源码**才需要重启（ESM 模块缓存不随文件变化失效，控制台的「重载」也是重新 `import` 同一份模块）。

## 七、随仓库附带的插件

| 插件 | 默认 | 做什么 |
| --- | --- | --- |
| `echo` | 启用 | 最小示例：`/echo`、`/复读`、`/pluginstat`，演示命令 + 私有存储 + `stop()` |
| `voice-chance` | 启用（示例配置里默认关） | 有概率把 AI 的文字回复换成语音：语音库有音频就随机挑，没有就用 TTS 合成 |
| `_example` | 停用（`_` 前缀） | 演示出站改写、事件旁路、定时器收尾 |

### `voice-chance`

命中的那一条**只发语音、不发文字**（文字整条丢弃）。来源 `source`：

- `auto`（默认）—— `dir` 里有音频就随机挑一条，没有就现场合成；
- `library` —— 只用语音库，库里没有就放弃这一条（照常发文字）；
- `tts` —— 永远现场合成（默认百度翻译发音接口，`tts.provider: "google"` 可换；都不需要 API key）。

```json
"voice-chance": {
  "enabled": true,
  "timeoutMs": 20000,
  "options": {
    "probability": 0.12,   // 每条 AI 回复被换成语音的概率
    "minGapMs": 600000,    // 同一会话两次语音至少隔 10 分钟
    "maxPerHour": 6,       // 每会话每小时上限（另有 socialV2.voice 的限速）
    "source": "auto",
    "dir": "audio",        // 语音库目录，与 socialV2.voice.dir 同一个
    "maxChars": 80,        // 超过就不朗读（长段落 TTS 又慢又机械）
    "volume": 1,           // 交给 ffmpeg 的音量，1 = 原样
    "tts": { "provider": "baidu", "speed": 5 }
  }
}
```

QQ 里（仅管理员）：

| 命令 | 作用 |
| --- | --- |
| `/voice`（别名 `/语音`） | 看开关、概率、来源、语音库条数与统计 |
| `/voice on` / `/voice off` | 开关（落在 `state/plugins/voice-chance.json`，重启仍生效） |
| `/voice p 0.25` | 改命中概率 |
| `/voice test 你好呀` | 立刻合成并发一条，用来验证链路（不消耗概率/冷却） |

两条稳妥性设计：合成出来的音频是 `state/plugins/voice-chance/tmp/` 里的临时文件，发完即删、启动时清残留；语音失败一律**退回文字**，不会把这句话弄丢（日志里会有一行 `⚠️ ... 语音失败，改发文字`）。

离线回归：`node scripts/test-voice-chance.mjs`。