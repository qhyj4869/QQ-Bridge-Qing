export const meta = {
  name: 'admin-group-invite',
  version: '1.0.1',
  description: '自动同意 qq-bridge 管理员发出的群聊邀请',
  options: {
    enabled: true,
    groups: []
  }
};

/** 自动批准 qq-bridge 配置的管理员账号发出的机器人入群邀请。 */
export default function setup(api) {
  const options = { ...meta.options, ...(api.config ?? {}) };
  const admins = new Set((api.bridge?.ownerQQs ?? []).map((id) => String(id).trim()).filter(Boolean));
  const groups = new Set((Array.isArray(options.groups) ? options.groups : [])
    .map((id) => String(id).trim()).filter(Boolean));

  if (options.enabled === false) return;
  if (!admins.size) {
    api.log('未配置 qq-bridge 管理员 ownerQQ/ownerQQs，插件不会自动同意任何邀请');
    return;
  }

  let unsubscribeRequest = null;
  const unsubscribeReady = api.on('ready', () => {
    if (!api.bot?.onRequest) {
      api.log('OneBot 客户端不可用，无法监听入群邀请');
      return;
    }
    unsubscribeRequest = api.bot.onRequest('group', async (event) => {
      const subtype = String(event?.sub_type ?? '').toLowerCase();
      // 只接受邀请机器人入群（OneBot group/invite），不处理用户申请入群（group/add）。
      if (subtype !== 'invite' || !event?.flag || event?.user_id == null || event?.group_id == null) return;
      const inviterId = String(event.user_id);
      const groupId = String(event.group_id);
      if (!admins.has(inviterId)) return;
      if (groups.size && !groups.has(groupId)) return;

      try {
        await api.bot.setGroupAddRequest(String(event.flag), {
          type: 'invite',
          subType: 'invite',
          approve: true
        });
        api.log(`已同意 qq-bridge 管理员 ${inviterId} 发出的群聊邀请（群 ${groupId}）`);
      } catch (error) {
        api.log(`处理群 ${groupId} 邀请失败：${error?.message ?? error}`);
      }
    });
  });
  return { stop() { unsubscribeReady(); unsubscribeRequest?.(); } };
}
