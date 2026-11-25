// 停用状态的进阶示例（目录名以 `_` 开头 → 宿主不会加载它）。
//
// 想启用：把目录改名成 `example`（去掉下划线），重启桥接即可。
// 想按名字关：config.json → "plugins": { "entries": { "example": { "enabled": false } } }
//
// 这个示例演示的是**出站**侧和事件旁路，注意它默认会改写所有发往 QQ 的文本，
// 所以出厂是停用的。

export const meta = {
  name: 'example',
  version: '1.0.0',
  description: '进阶示例：出站文本过滤 + 事件旁路 + 定时任务'
};

export default function setup(api) {
  // ── 1. 出站过滤：把所有 `deepseek` 改写成「小鲸鱼」 ─────────────────────
  // ctx = { key, kind, id, ai, text }
  api.filterOutgoing((ctx) => {
    if (!/deepseek/i.test(ctx.text)) return null;      // 不动，交下一个插件
    return { text: ctx.text.replace(/deepseek/gi, '小鲸鱼') };
  });

  // ── 2. 事件旁路：只观察，不影响链路 ────────────────────────────────────
  api.on('message.incoming', (ctx) => {
    api.store.set('lastIncoming', {
      key: ctx.key,
      at: new Date().toISOString(),
      plain: String(ctx.plain).slice(0, 200)
    });
  });

  // ── 3. 定时任务：插件自己的定时器，必须在 stop() 里清掉 ──────────────────
  const timer = setInterval(() => {
    api.log(`仍在运行，已收到 ${api.store.get('incomingCount', 0)} 条入站消息`);
  }, 30 * 60 * 1000);
  if (typeof timer.unref === 'function') timer.unref();   // 别拖住进程退出

  let count = api.store.get('incomingCount', 0) ?? 0;
  api.on('message.incoming', () => {
    count += 1;
    api.store.set('incomingCount', count);
  });

  return {
    stop() {
      clearInterval(timer);
      api.log('定时器已清理');
    }
  };
}