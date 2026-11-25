# 插件系统（桥接进程侧）

> 状态：✅ 2026-11-25 新增。实现：`src/plugin-host.mjs`；挂载点：`src/bridge.js` 的 `handleIncoming` / `sendToQQ`；
> 插件目录：[`plugins-bridge/`](../../plugins-bridge/)。
>
> **别和 `plugins/` 搞混**：仓库顶层的 `plugins/` 是 **DSH 进程**的 bundle 插件（`qq-agent-presets`、
> `qq-mode-console`），需要装进 DSH 并重启 DSH；本文说的是 **qq-bridge 进程自己的**扩展，只重启桥接。

## 它能做什么

| 能力 | 挂载点 | 典型用法 |
| --- | --- | --- |
| 斜杠命令 | 入站闸门最前面 | `/echo`、`/stats`、`/签到` 等管理命令 |
| 入站过滤 | 权限判定之后、进入主链路之前 | 关键词改写、刷屏/广告丢弃、敏感内容拦截、自己接管整条消息 |
| 出站过滤 | 一条文本交给 `sendToQQ` 之后、分段发送之前 | 替换措辞、给链接加说明、屏蔽某类回复 |
| 事件旁路 | 五个事件 | 审计日志、统计、外部通知、定时任务 |
| 私有存储 | `state/plugins/<name>.json` | 计数器、订阅名单、缓存 |

它**不能**做的事（刻意的边界）：改主链路状态机、改 DSH 侧行为、绕过分段/限速/敏感词处理。
插件发消息必须走 `api.send()`，因此自动继承这些保护。

## 快速开始

1. 新建目录 `plugins-bridge/hello/`，写 `index.mjs`：

```js
export const meta = { name: 'hello', version: '1.0.0', description: '打招呼' };

export default function setup(api) {
  api.command({
    name: 'hello',
    async handler(ctx) {
      await api.send(ctx.key, `你好，${ctx.isOwner ? '管理员' : '群友'}`);
      return true;
    }
  });
}
```

2. 重启桥接（`restart.bat`），日志里会出现：

```
[plugin] 已加载 1/1 个插件（目录 plugins-bridge）
[plugin]   ✓ hello v1.0.0 — 打招呼
```

3. 管理员在 QQ 里发 `/hello`。默认 `ownerOnly: true`，群友发同名命令只会被忽略并记日志。

完整的 API 参考（事件、过滤器返回值、命令参数、`api.store`、超时与故障隔离）见
[`plugins-bridge/README.md`](../../plugins-bridge/README.md)。

## 配置

```json
{
  "plugins": {
    "enabled": true,
    "dir": "plugins-bridge",
    "entries": {
      "echo": { "enabled": true, "timeoutMs": 5000, "options": { "verbose": false } }
    }
  }
}
```

- `plugins.enabled=false` → 完全不扫描目录。
- `entries.<name>.enabled=false` → 跳过该插件（不改目录名）。
- `timeoutMs` → 单次调用超时，默认 5000ms；`setup()` 用 4 倍。
- `options` → 原样出现在插件的 `api.config` 里。

## 顺序与确定性

插件按目录名字典序加载；过滤器按注册顺序**串行**执行。同一份配置每次启动的行为完全一致 ——
这条是硬约束，否则「今天好好的、明天回复就乱了」没法归因。需要固定先后时，用目录名前缀（`10-xxx`、`20-yyy`）。

## 故障隔离

| 情况 | 表现 |
| --- | --- |
| 过滤器抛错 | 记日志，跳过该插件这次调用，链路继续 |
| 过滤器超时 | 同上，主链路不会被卡住 |
| `setup()` 抛错/超时 | 该插件被跳过，已注册的钩子全部撤回 |
| 命令重名 | `setup()` 抛错，后来的插件被跳过（不会两条命令抢一条消息） |

插件代码运行在桥接进程内，**拥有该进程的全部权限**（能读 `config.json`、能发 QQ 消息、能访问网络）。
只安装自己写的或信得过的插件。

## 控制台里的插件页

控制台左侧「管理 › 插件」显示**正在运行的桥接进程**里真实的加载结果：

- 每个插件的名称、版本、状态（运行中 / 已禁用 / 加载失败）、来源文件；
- 它挂了哪些钩子（入站闸门、出站闸门、事件名）；
- 它注册了哪些斜杠命令，以及命令的权限（仅主人 / 所有人）与说明。

对应接口是 `GET /api/plugins`（只读，仅控制台可用；带 `x-agent-token` 的会话级主体会被拒）。

这份清单是**进程启动时的快照**：改插件代码或配置之后要重启桥接才会变，控制台上的「重新读取」只是重取一次快照。

## 回归与排查

```bash
node scripts/test-plugins.mjs    # 离线回归（21 组断言，不连任何外部服务）
grep '\[plugin\]' state/bridge.log
```

`npm run test:audit` 已包含该脚本。

常见问题：

- **只有 `插件目录为空或不存在`**：`plugins.dir` 解析错了（相对仓库根），或目录被 `.gitignore` 漏掉。
- **插件没加载但也没报错**：目录名以 `_` 开头，或 `entries.<name>.enabled=false`。
- **命令没反应且没有日志**：命令名重复导致插件在 `setup()` 阶段被跳过 —— 看启动日志的 `✗` 行。
- **群友发命令没反应**：`ownerOnly` 默认为 `true`，这是预期行为；确实要给群友用就显式写 `ownerOnly: false`。
