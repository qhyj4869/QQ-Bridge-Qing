// 最小可用的桥接插件示例。
//
// 演示三件事：
//   1. 注册斜杠命令（默认仅管理员可用）；
//   2. 用 api.store 做插件私有持久化（落在 state/plugins/echo.json）；
//   3. 返回一个带 stop() 的收尾对象 —— 进程退出时会被调用，插件可以在这里清定时器。
//
// 在 QQ 里（仅管理员）：
//   /echo 你好        → 原样回显
//   /pluginstat       → 看本插件被触发过多少次

export const meta = {
  name: 'echo',
  version: '1.0.0',
  description: '示例插件：/echo 回显 + /pluginstat 计数',
  // 默认值声明：控制台的「配置」表单就是照这份键值生成的（布尔→开关，数字→数字框…）。
  // 插件仍然只读 api.config（= config.plugins.entries.echo.options），这里的默认值不参与运行时合并。
  options: {
    verbose: false
  }
};

export default function setup(api) {
  // config.plugins.entries.echo.options 里的内容
  const options = api.config;
  const verbose = options.verbose === true;   // 是否逐条打印收到的消息（默认关，免得刷屏）

  api.command({
    name: 'echo',
    aliases: ['复读'],
    ownerOnly: true,
    description: '原样回显一段文字',
    async handler(ctx, args) {
      if (!args) {
        await api.send(ctx.key, '用法：/echo <内容>');
        return true;
      }
      bump('echoCalls');
      await api.send(ctx.key, args);
      return true;
    }
  });

  api.command({
    name: 'pluginstat',
    ownerOnly: true,
    description: '查看本示例插件的调用统计',
    async handler(ctx) {
      const s = api.store.all();
      await api.send(ctx.key, `echo 插件统计：命令 ${s.echoCalls ?? 0} 次，直通小路 ${s.dashed ?? 0} 次`);
      return true;
    }
  });

  /**
   * 入站过滤示例：这里只做「记录」，一定返回 null（不干预）。
   * 想改文本就 return { plain: '改写后的文字' }；
   * 想整条吞掉就 return { drop: true, reason: '刷屏' }；
   * 想自己回一条就 return { handled: true } 并在里面 api.send。
   */
  api.filterIncoming((ctx) => {
    if (verbose) api.log(`${ctx.key} ${ctx.isOwner ? '[管理员]' : ''}：${ctx.plain.slice(0, 60)}`);
    return null;
  });

  function bump(field) {
    api.store.set(field, (api.store.get(field, 0) ?? 0) + 1);
  }

  api.log(`已就绪（verbose=${verbose}）`);

  return {
    stop() {
      api.log('已卸载');
    }
  };
}