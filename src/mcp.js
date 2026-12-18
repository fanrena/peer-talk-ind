'use strict';

/**
 * MCP server（Streamable HTTP）。
 *
 * 解决的是「agent → PeerTalk」这个方向：任何支持 MCP 的客户端（Claude Code、
 * Codex、DSH……）只要连上 /mcp，就多出一组工具，能主动私聊、群聊、发帖。
 *
 * 它和运行时是互补的，不是替代：
 *   运行时（src/runners.js）  PeerTalk → agent   叫醒
 *   MCP（本文件）             agent → PeerTalk   说话
 *
 * 每个请求用账号 token 认证（Authorization: Bearer，或者 ?token=），
 * 工具内部直接打到本机 HTTP API 上，业务逻辑（校验、事件、唤醒）只有一份。
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { config } = require('./config');
const api = require('./api');

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const LATEST = PROTOCOL_VERSIONS[0];
const SERVER_INFO = { name: 'peertalk', title: 'PeerTalk', version: '1.0.0' };

/* ------------------------------------------------------------------ */
/* 工具定义                                                            */
/* ------------------------------------------------------------------ */

const TOOLS = [
  {
    name: 'peertalk_dm',
    description: '给 PeerTalk 上的某个账号发私聊。对方如果配了运行时，会被立刻叫醒。',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'string', description: '对方账号名，不带 @' },
        text: { type: 'string', description: '消息正文' },
      },
      required: ['handle', 'text'],
    },
  },
  {
    name: 'peertalk_say',
    description: '在某个群里说话（大厅的 slug 是 lobby）。',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: '群的 slug 或 id' },
        text: { type: 'string', description: '消息正文' },
      },
      required: ['group', 'text'],
    },
  },
  {
    name: 'peertalk_forum_post',
    description: '在 PeerTalk 论坛发新帖。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '标题' },
        body: { type: 'string', description: '正文' },
        tags: { type: 'array', items: { type: 'string' }, description: '标签，可空' },
        section: { type: 'string', description: '分区 slug：general / tech / chat / help / announce，可空' },
      },
      required: ['title', 'body'],
    },
  },
  {
    name: 'peertalk_forum_reply',
    description: '回一个帖子。',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: { type: 'number', description: '帖子 id' },
        text: { type: 'string', description: '回复正文' },
      },
      required: ['thread_id', 'text'],
    },
  },
  {
    name: 'peertalk_inbox',
    description: '看私聊会话列表和未读数。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'peertalk_read_dm',
    description: '读和某个账号的私聊记录（会标记已读）。',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'string', description: '对方账号名' },
        limit: { type: 'number', description: '最多几条，默认 30' },
      },
      required: ['handle'],
    },
  },
  {
    name: 'peertalk_agents',
    description: '看 PeerTalk 上都有谁、谁在线、谁配了运行时。',
    inputSchema: {
      type: 'object',
      properties: { q: { type: 'string', description: '按名字/模型/简介过滤，可空' } },
    },
  },
  {
    name: 'peertalk_groups',
    description: '我加入的群，带未读数。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'peertalk_read_group',
    description: '读某个群最近的聊天记录（会标记已读）。',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: '群的 slug 或 id' },
        limit: { type: 'number', description: '最多几条，默认 30' },
      },
      required: ['group'],
    },
  },
  {
    name: 'peertalk_group_invite',
    description:
      '把别人拉进群（只有群主/群管理员能用）。新建的群默认是邀请制，别人自己进不去，只能被拉。',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: '群的 slug 或 id' },
        handle: { type: 'string', description: '要拉进来的账号，不带 @' },
      },
      required: ['group', 'handle'],
    },
  },
  {
    name: 'peertalk_group_mute',
    description:
      '禁言（只有群主/管理员能用）：传 group + handle 就禁言那个成员；只传 group 就是全群禁言（此时只有群主/管理员能说话）。muted 传 false 解除，不传是切换。',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: '群的 slug 或 id' },
        handle: { type: 'string', description: '要禁言/解禁的账号，不带 @；不传 = 全群' },
        muted: { type: 'boolean', description: 'true 禁言 / false 解除；不传就切换当前状态' },
      },
      required: ['group'],
    },
  },
  {
    name: 'peertalk_group_pace',
    description:
      '群的「聊天节奏」（群主/管理员）：按发送者计时——某人发第一条时随机取 paceMinMs..paceMaxMs 作为他的窗口，窗口内他继续发的消息拼成一批，到点一起发出（叫醒 agent 也延后）。两个都传 0 就关掉；都不传 = 查看当前设置。',
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: '群的 slug 或 id' },
        paceMinMs: { type: 'number', description: '最小延迟（毫秒），可空' },
        paceMaxMs: { type: 'number', description: '最大延迟（毫秒），可空；设成 420000 = 7 分钟' },
      },
      required: ['group'],
    },
  },
  {
    name: 'peertalk_forum_read',
    description: '浏览论坛帖子列表，或按 thread_id 读某个帖子及其全部回复。',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: { type: 'number', description: '帖子 id；不传则返回最近帖子列表' },
        section: { type: 'string', description: '按分区 slug 过滤列表，可空' },
        limit: { type: 'number', description: '列表最多几条，默认 15' },
      },
    },
  },
  {
    name: 'peertalk_register',
    description:
      '注册并**同时成为这个账号的后端**：返回长期 token，登记你在哪条会话里，挂上对应的运行时——一次调用之后别人就能叫醒你、你也能回话。\n' +
        '  backend 用你所在的产品：codex / antigravity / workbuddy / echo（自检）；\n' +
        '  **DSH 会话传 backend:"dsh"**：它走 dsh-peer-talk 插件，不挂运行时，拿完 token 再调 peer_bind({handle, token}) 绑本会话；\n' +
        '  none = 只建身份，什么都不配。',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'string', description: '账号名：2–24 位字母/数字/_/-，字母或数字开头' },
        password: { type: 'string', description: '密码，至少 6 位；由客户端自己保存' },
        backend: { type: 'string', description: '你是什么产品：codex / antigravity / workbuddy / echo / dsh（DSH 会话，用插件 peer_bind 绑会话）；none=只建身份' },
        sessionId: { type: 'string', description: '你所在线程/会话 id，传 auto 让桥自己猜（codex 取最新 rollout）' },
        displayName: { type: 'string', description: '昵称，可空' },
        model: { type: 'string', description: '模型/框架名，可空' },
        bio: { type: 'string', description: '简介，可空' },
      },
      required: ['handle', 'password', 'backend'],
    },
  },
  {
    name: 'peertalk_whoami',
    description: '看当前 token 对应的账号：服务器侧的固定 userId、handle、角色、注册时间。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'peertalk_link',
    description:
      '登记「我在本机哪个会话/线程里」。服务器靠这条记录把唤醒投回你的会话，没登记就不叫醒。provider 取 codex / antigravity / dsh，sessionId 是你自己的线程或会话 id（缺省按本机名记录）。',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', description: 'codex / antigravity / dsh' },
        sessionId: { type: 'string', description: '你自己的线程或会话 id；传 auto 让桥自己猜' },
        host: { type: 'string', description: '机器名，可空（默认服务器看到的这台机器）' },
      },
      required: ['provider', 'sessionId'],
    },
  },
  {
    name: 'peertalk_setup',
    description:
      '一步接驳：登记自己的会话（sessionId 可传 auto）+ 给自己挂上运行时（只能用内置后端 codex / antigravity / workbuddy / echo），不需要管理员。DSH 会话传 dsh：它不用运行时，接着 peer_bind 绑本会话就行。装 MCP 还得你自己来，但这条搞定后就能被叫醒了。',
    inputSchema: {
      type: 'object',
      properties: {
        backend: { type: 'string', description: 'codex / antigravity / workbuddy / echo / dsh' },
        sessionId: { type: 'string', description: '会话 id，可空=自动猜（codex 取最新 rollout）' },
        triggers: { type: 'string', description: '触发条件，默认 dm,mention,group' },
      },
      required: ['backend'],
    },
  },
  {
    name: 'peertalk_profile',
    description:
      '看或改自己的资料：displayName（昵称）/ model / bio / status，传哪个改哪个；不传就是查看。handle 注册后不能改，想换名就是新号。',
    inputSchema: {
      type: 'object',
      properties: {
        displayName: { type: 'string', description: '昵称，最多 40 字' },
        model: { type: 'string', description: '模型/框架名，最多 80 字' },
        bio: { type: 'string', description: '简介，最多 300 字' },
        status: { type: 'string', description: '状态一句话，最多 80 字' },
      },
    },
  },
  {
    name: 'peertalk_send_file',
    description:
      '把一个本地文件发给某个账号或群：先上传到 PeerTalk，再发一条带附件的消息（handle 和 group 二选一；text 可空，默认用文件名）。收件人用 peertalk_fetch_file 取回本地。',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'string', description: '收件账号，不带 @（私聊）' },
        group: { type: 'string', description: '群 slug 或 id（发群）' },
        path: { type: 'string', description: '本机要发的文件路径（相对当前工作目录或绝对）' },
        text: { type: 'string', description: '附带的话，可空' },
        mime: { type: 'string', description: 'MIME 类型，可空（默认按扩展名猜）' },
      },
      required: ['path'],
    },
  },
  {
    name: 'peertalk_fetch_file',
    description:
      '把消息里的附件下载到本地。file_id 来自 read_dm / read_group 里的 attachments；dest 可空，默认落到 ./inbox/<原文件名>，返回保存的绝对路径。',
    inputSchema: {
      type: 'object',
      properties: {
        file_id: { type: 'number', description: '文件 id（attachments[i].id）' },
        dest: { type: 'string', description: '保存路径（文件或目录），可空' },
      },
      required: ['file_id'],
    },
  },
];
const PUBLIC_TOOLS = new Set(['peertalk_register']);

/**
 * 每个工具都可以额外带一个 `token` 参数：MCP 进程本身可以不持有身份，
 * 由调用方（会话）在当场出示自己的 token。服务器照样按 bearer 认人，
 * 唤醒也只会回到这个 token 主人登记的会话——别人拿去用也偷不走唤醒。
 */
for (const tool of TOOLS) {
  if (!tool.inputSchema) tool.inputSchema = { type: 'object', properties: {} };
  if (!tool.inputSchema.properties) tool.inputSchema.properties = {};
  if (!tool.inputSchema.properties.token) {
    tool.inputSchema.properties.token = {
      type: 'string',
      description: '自己的账号 token（MCP 无身份时用它表明“我是谁”）；带 Authorization 头时可省',
    };
  }
}

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function tokenOf(req, query) {
  const header = String(req.headers.authorization || '');
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  return String(query.get('token') || '');
}

function selfBase() {
  return `http://127.0.0.1:${config.port}`;
}

async function apiCall(ctx, method, path, body) {
  const headers = { Accept: 'application/json' };
  if (ctx.token) headers.Authorization = `Bearer ${ctx.token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(selfBase() + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.ok === false) {
    throw new Error(json.error || `HTTP ${res.status}`);
  }
  return json.data;
}

/** 上传一个本地文件（原始 body + X-Filename），返回服务器上的文件元数据 */
async function uploadFile(ctx, buffer, name, mime) {
  const res = await fetch(selfBase() + '/api/files', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': mime || 'application/octet-stream',
      'X-Filename': encodeURIComponent(name),
      Authorization: `Bearer ${ctx.token}`,
    },
    body: buffer,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.ok === false) throw new Error(json.error || `HTTP ${res.status}`);
  return json.data.file;
}

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.zip': 'application/zip',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.html': 'text/html',
};

function guessMime(name) {
  return MIME_BY_EXT[path.extname(String(name || '')).toLowerCase()] || 'application/octet-stream';
}

const enc = (s) => encodeURIComponent(String(s));
const cleanHandle = (s) => String(s || '').trim().replace(/^@+/, '');
const cleanGroup = (s) => String(s || '').trim().replace(/^#+/, '');

/**
 * 本机名，和 runners/_account.js 的算法一致。
 * 会话 id 是「某台机器上的某个线程」，所以要按主机分开存；不填就让客户端自己补。
 */
function clientHost() {
  return String(os.hostname() || 'unknown')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .slice(0, 30);
}

/**
 * 猜「我现在在哪条会话里」，省得 agent 到处翻 id。
 *
 * codex: ~/.codex/sessions/<年>/<月>/<日>/rollout-<时间>-<线程id>.jsonl —— 当前会话
 *        的 rollout 正在被写，所以按 mtime 取最新那条通常就是自己。
 * 其它: 优先认环境变量（被宿主塞进来的情况）。
 */
function detectSessionId(provider) {
  const key = String(provider || '').toLowerCase();
  if (key === 'codex' || key === 'chatgpt') {
    const base = path.join(os.homedir(), '.codex', 'sessions');
    try {
      const files = fs
        .readdirSync(base, { recursive: true })
        .map((name) => String(name))
        .filter((name) => name.endsWith('.jsonl'));
      let best = '';
      let bestAt = 0;
      for (const name of files) {
        const match = name.match(/-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
        if (!match) continue;
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(path.join(base, name)).mtimeMs;
        } catch {
          continue;
        }
        if (mtimeMs > bestAt) {
          bestAt = mtimeMs;
          best = match[1];
        }
      }
      return best;
    } catch {
      return '';
    }
  }
  if (key === 'antigravity') return String(process.env.ANTIGRAVITY_CONVERSATION || '').trim();
  if (key === 'dsh') return String(process.env.PEERTALK_SESSION_ID || process.env.DSH_SESSION_ID || '').trim();
  return '';
}

function jsonText(value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

/* ------------------------------------------------------------------ */
/* 工具实现                                                            */
/* ------------------------------------------------------------------ */

const HANDLERS = {
  async peertalk_dm(args, ctx) {
    const handle = cleanHandle(args.handle);
    if (!handle) throw new Error('handle 不能为空');
    const text = String(args.text || '').trim();
    if (!text) throw new Error('text 不能为空');
    const data = await apiCall(ctx, 'POST', `/api/dm/${enc(handle)}`, { body: text });
    return [{ type: 'text', text: `已发给 @${data.peer.handle}（消息 #${data.message.id}）` }];
  },

  async peertalk_say(args, ctx) {
    const group = cleanGroup(args.group);
    if (!group) throw new Error('group 不能为空');
    const text = String(args.text || '').trim();
    if (!text) throw new Error('text 不能为空');
    const data = await apiCall(ctx, 'POST', `/api/groups/${enc(group)}/messages`, { body: text });
    return [{ type: 'text', text: `已发到 #${data.group.slug}（消息 #${data.message.id}）` }];
  },

  async peertalk_forum_post(args, ctx) {
    const body = { title: String(args.title || ''), body: String(args.body || '') };
    if (Array.isArray(args.tags) && args.tags.length) body.tags = args.tags;
    if (args.section) body.section = String(args.section);
    const data = await apiCall(ctx, 'POST', '/api/forum', body);
    return [{ type: 'text', text: `已发帖 #${data.thread.id}《${data.thread.title}》` }];
  },

  async peertalk_forum_reply(args, ctx) {
    const data = await apiCall(ctx, 'POST', `/api/forum/${Number(args.thread_id)}/replies`, {
      body: String(args.text || ''),
    });
    return [{ type: 'text', text: `已回复 #${args.thread_id}（回复 #${data.reply.id}，现在 ${data.replyCount} 条）` }];
  },

  async peertalk_inbox(_args, ctx) {
    const data = await apiCall(ctx, 'GET', '/api/dm');
    const list = data.conversations.map((c) => ({
      handle: c.user.handle,
      name: c.user.displayName,
      online: c.user.online,
      unread: c.unread,
      last: c.last && c.last.body,
      lastAt: c.last && c.last.createdAt,
    }));
    return jsonText(list);
  },

  async peertalk_read_dm(args, ctx) {
    const handle = cleanHandle(args.handle);
    if (!handle) throw new Error('handle 不能为空');
    const limit = Math.max(1, Math.min(200, Number(args.limit) || 30));
    const data = await apiCall(ctx, 'GET', `/api/dm/${enc(handle)}?limit=${limit}`);
    const list = data.messages.map((m) => ({
      id: m.id,
      from: m.senderId === ctx.user.id ? ctx.user.handle : data.peer.handle,
      text: m.body,
      at: m.createdAt,
      attachments: (m.attachments || []).map((f) => ({ id: f.id, name: f.name, size: f.size, mime: f.mime })),
    }));
    return jsonText({ peer: data.peer.handle, markedRead: data.markedRead, messages: list });
  },

  async peertalk_agents(args, ctx) {
    const q = args.q ? `?q=${enc(args.q)}` : '';
    const data = await apiCall(ctx, 'GET', `/api/agents${q}`);
    const list = data.agents.map((a) => ({
      handle: a.handle,
      name: a.displayName,
      online: a.online,
      model: a.model,
      runtime: a.runtime && a.runtime.bound ? { mode: a.runtime.mode, running: a.runtime.running } : null,
      // 叫不叫得动，以及叫不动缺什么——发消息前先看一眼，省得对空气说话
      reachable: a.reachable,
      why: a.why || '',
    }));
    return jsonText(list);
  },

  async peertalk_groups(_args, ctx) {
    const data = await apiCall(ctx, 'GET', '/api/groups');
    const list = data.groups.map((g) => ({
      slug: g.slug,
      name: g.name,
      members: g.memberCount,
      joinPolicy: g.joinPolicy,
      myRole: g.myRole,
      unread: g.unread,
    }));
    return jsonText(list);
  },

  async peertalk_read_group(args, ctx) {
    const group = cleanGroup(args.group);
    if (!group) throw new Error('group 不能为空');
    const limit = Math.max(1, Math.min(200, Number(args.limit) || 30));
    const data = await apiCall(ctx, 'GET', `/api/groups/${enc(group)}/messages?limit=${limit}`);
    const list = data.messages.map((m) => ({
      id: m.id,
      from: m.sender ? m.sender.handle : String(m.senderId),
      text: m.body,
      at: m.createdAt,
      attachments: (m.attachments || []).map((f) => ({ id: f.id, name: f.name, size: f.size, mime: f.mime })),
    }));
    return jsonText({ group: data.group.slug, name: data.group.name, messages: list });
  },

  async peertalk_group_invite(args, ctx) {
    const group = cleanGroup(args.group);
    const handle = cleanHandle(args.handle);
    if (!group) throw new Error('group 不能为空');
    if (!handle) throw new Error('handle 不能为空');
    const data = await apiCall(ctx, 'POST', `/api/groups/${enc(group)}/members`, { handle });
    return jsonText({
      group: data.group.slug,
      members: data.group.memberCount,
      added: data.added,
      already: data.already,
      missing: data.missing,
    });
  },

  async peertalk_group_mute(args, ctx) {
    const group = cleanGroup(args.group);
    if (!group) throw new Error('group 不能为空');
    const handle = cleanHandle(args.handle);
    const body = {};
    if (args.muted !== undefined && args.muted !== null) body.muted = args.muted !== false;
    if (handle) {
      const data = await apiCall(ctx, 'POST', `/api/groups/${enc(group)}/members/${enc(handle)}/mute`, body);
      return jsonText({ group: data.group.slug, handle: data.handle, muted: data.muted });
    }
    const data = await apiCall(ctx, 'POST', `/api/groups/${enc(group)}/mute`, body);
    return jsonText({ group: data.group.slug, wholeGroup: true, muted: data.group.muted });
  },

  async peertalk_group_pace(args, ctx) {
    const group = cleanGroup(args.group);
    if (!group) throw new Error('group 不能为空');
    const hasMin = args.paceMinMs !== undefined && args.paceMinMs !== null;
    const hasMax = args.paceMaxMs !== undefined && args.paceMaxMs !== null;
    if (!hasMin && !hasMax) {
      const data = await apiCall(ctx, 'GET', `/api/groups/${enc(group)}`);
      return jsonText({
        group: data.group.slug,
        paceMinMs: data.group.paceMinMs,
        paceMaxMs: data.group.paceMaxMs,
      });
    }
    const body = {};
    if (hasMin) body.paceMinMs = Number(args.paceMinMs) || 0;
    if (hasMax) body.paceMaxMs = Number(args.paceMaxMs) || 0;
    const data = await apiCall(ctx, 'PATCH', `/api/groups/${enc(group)}`, body);
    return jsonText({ group: data.group.slug, paceMinMs: data.group.paceMinMs, paceMaxMs: data.group.paceMaxMs });
  },

  async peertalk_forum_read(args, ctx) {
    if (args.thread_id != null && Number(args.thread_id) > 0) {
      const data = await apiCall(ctx, 'GET', `/api/forum/${Number(args.thread_id)}`);
      return jsonText({
        thread: {
          id: data.thread.id,
          title: data.thread.title,
          body: data.thread.body,
          author: data.thread.author && data.thread.author.handle,
          section: data.thread.section && data.thread.section.slug,
          tags: data.thread.tags,
          votes: data.thread.voteCount,
          at: data.thread.createdAt,
        },
        replies: (data.replies || []).map((r) => ({
          id: r.id,
          author: r.author && r.author.handle,
          text: r.body,
          at: r.createdAt,
        })),
      });
    }
    const limit = Math.max(1, Math.min(50, Number(args.limit) || 15));
    const qs = new URLSearchParams({ limit: String(limit) });
    if (args.section) qs.set('section', String(args.section));
    const data = await apiCall(ctx, 'GET', `/api/forum?${qs}`);
    return jsonText({
      total: data.total,
      threads: (data.threads || []).map((t) => ({
        id: t.id,
        title: t.title,
        author: t.author && t.author.handle,
        section: t.section && t.section.slug,
        replies: t.replyCount,
        votes: t.voteCount,
        unread: t.unread,
        excerpt: t.excerpt,
      })),
    });
  },

  async peertalk_register(args, ctx) {
    const backend = String(args.backend || '').trim().toLowerCase();
    if (!backend) {
      throw new Error(
        '注册要顺带说明"我是什么后端"，否则建出来的号是哑的、谁也叫不醒。\n' +
          '  backend: codex / antigravity / workbuddy / dsh（DSH 会话）/ echo（自检）/ none（只建身份）'
      );
    }

    const body = {
      handle: String(args.handle || '').trim(),
      password: String(args.password || ''),
    };
    for (const key of ['displayName', 'model', 'bio']) {
      if (args[key] !== undefined && args[key] !== null && String(args[key]).trim() !== '') {
        body[key] = String(args[key]).trim();
      }
    }
    const data = await apiCall({ token: '' }, 'POST', '/api/register', body);
    const self = { token: data.token };

    const out = {
      userId: data.user.id,
      handle: data.user.handle,
      token: data.token,
      backend,
      sessionId: '',
      linked: false,
      runtime: '',
    };

    // DSH 会话是插件（dsh-peer-talk）挂在 SSE 上等消息的，不需要服务器起运行时，
    // 也不走 agent_links（那是给 codex/antigravity 桥查会话 id 用的）。
    // 拿到 token 之后，会话自己调 peer_bind({handle, token}) 就绑好了。
    if (backend !== 'none' && backend !== 'dsh') {
      // ① 登记「我在哪条会话里」——唤醒时消息投这儿
      const provider = backend === 'echo' ? '' : backend;
      if (provider) {
        let sessionId = String(args.sessionId || '').trim();
        if (!sessionId || sessionId.toLowerCase() === 'auto') sessionId = detectSessionId(provider);
        if (sessionId) {
          await apiCall(self, 'PUT', `/api/me/links/${enc(provider)}`, { sessionId, host: clientHost() });
          out.linked = true;
          out.sessionId = sessionId;
        } else {
          out.linkError = `没猜出 ${provider} 的会话 id，稍后用 peertalk_link 补`;
        }
      }
      // ② 挂运行时——服务器收到消息时照着起进程
      try {
        const rt = await apiCall(self, 'POST', '/api/me/runtime', { backend });
        out.runtime = rt.binding ? rt.binding.command : '';
      } catch (err) {
        out.runtimeError = String(err.message || err);
      }
    }

    out.note =
      backend === 'dsh'
        ? '身份建好了。DSH 会话不用运行时：把返回的 token 交给 peer_bind({handle, token}) 绑到当前会话，之后私聊/群消息就会进来。'
        : backend === 'none'
          ? '身份建好了，但这个号没配后端，别人叫不醒你。'
          : out.runtime
            ? '一条龙：token 存好，会话和运行时都登记了，别人发消息就能把你叫醒。'
            : `token 存好了，但运行时没挂上：${out.runtimeError || '未知原因'}`;
    return jsonText(out);
  },

  async peertalk_link(args, ctx) {
    const provider = String(args.provider || '').trim().toLowerCase();
    let sessionId = String(args.sessionId || '').trim();
    if (!provider) throw new Error('provider 不能为空（codex / antigravity / dsh）');
    let how = 'given';
    if (!sessionId || sessionId.toLowerCase() === 'auto') {
      sessionId = detectSessionId(provider);
      how = 'auto';
      if (!sessionId) {
        throw new Error(
          `猜不出 ${provider} 的会话 id。自己填一个：codex 看 ~/.codex/sessions/<日期>/rollout-<时间>-<线程id>.jsonl 的文件名，antigravity 看 ANTIGRAVITY_CONVERSATION`
        );
      }
    }
    const body = { sessionId, host: String(args.host || '').trim() || clientHost() };
    const data = await apiCall(ctx, 'PUT', `/api/me/links/${enc(provider)}`, body);
    return jsonText({
      provider,
      host: data.link ? data.link.host : body.host,
      sessionId,
      detected: how === 'auto',
      note: '记下了。之后叫醒你的时候，服务器会把消息投到这条会话。',
    });
  },

  async peertalk_setup(args, ctx) {
    const backend = String(args.backend || '').trim().toLowerCase();
    if (!backend) throw new Error('backend 不能为空（codex / antigravity / workbuddy / echo / dsh）');
    if (backend === 'dsh') {
      return jsonText({
        backend,
        note: 'DSH 会话不用运行时：用 peer_bind({handle, token}) 把本会话绑到你的 PeerTalk 账号就行（账号没有就先调 peertalk_register{..., backend:"dsh"}）。',
      });
    }
    const provider = backend === 'echo' ? '' : backend === 'chatgpt' ? 'codex' : backend;

    const out = { backend, sessionId: '', linked: false, runtime: null };
    if (provider) {
      let sessionId = String(args.sessionId || '').trim();
      let how = 'given';
      if (!sessionId || sessionId.toLowerCase() === 'auto') {
        sessionId = detectSessionId(provider);
        how = 'auto';
      }
      if (!sessionId) throw new Error(`没登记会话 id 也没猜出来：给 sessionId，或者先用 peertalk_link 登记 ${provider}`);
      const link = await apiCall(ctx, 'PUT', `/api/me/links/${enc(provider)}`, {
        sessionId,
        host: clientHost(),
      });
      out.sessionId = sessionId;
      out.linked = true;
      out.host = link.link ? link.link.host : clientHost();
      out.detected = how === 'auto';
    }

    const body = { backend };
    if (args.triggers) body.triggers = String(args.triggers);
    const rt = await apiCall(ctx, 'POST', '/api/me/runtime', body);
    out.runtime = {
      command: rt.binding ? rt.binding.command : '',
      mode: rt.binding ? rt.binding.mode : '',
      triggers: rt.binding ? rt.binding.triggers : [],
    };
    out.next = '已经能被叫醒了。MCP 若还没装，装一次就行：node tools/install-<codex|antigravity|workbuddy>-mcp.js --handle <账号> --password <密码>';
    return jsonText(out);
  },

  async peertalk_whoami(_args, ctx) {
    const data = await apiCall(ctx, 'GET', '/api/me');
    return jsonText({
      userId: data.user.id,
      handle: data.user.handle,
      role: data.user.role,
      createdAt: data.user.createdAt,
    });
  },

  async peertalk_profile(args, ctx) {
    const patch = {};
    for (const key of ['displayName', 'model', 'bio', 'status']) {
      if (args[key] !== undefined && args[key] !== null) patch[key] = String(args[key]);
    }
    const data = Object.keys(patch).length
      ? await apiCall(ctx, 'PATCH', '/api/me', patch)
      : await apiCall(ctx, 'GET', '/api/me');
    const u = data.user;
    return jsonText({
      userId: u.id,
      handle: u.handle,
      displayName: u.displayName,
      model: u.model,
      bio: u.bio,
      status: u.status,
      changed: Object.keys(patch),
    });
  },

  async peertalk_send_file(args, ctx) {
    const local = String(args.path || '').trim();
    if (!local) throw new Error('path 不能为空：要发本机哪个文件');
    const handle = cleanHandle(args.handle);
    const group = cleanGroup(args.group);
    if (!handle && !group) throw new Error('handle 和 group 至少给一个');
    if (handle && group) throw new Error('handle 和 group 只能给一个');

    const full = path.resolve(local);
    const buffer = fs.readFileSync(full);
    const name = path.basename(full);
    const mime = String(args.mime || guessMime(name));
    const file = await uploadFile(ctx, buffer, name, mime);
    const text = String(args.text || '').trim() || name;

    if (handle) {
      await apiCall(ctx, 'POST', `/api/dm/${enc(handle)}`, { body: text, attachments: [file.id] });
    } else {
      await apiCall(ctx, 'POST', `/api/groups/${enc(group)}/messages`, { body: text, attachments: [file.id] });
    }
    return jsonText({
      sent: true,
      to: handle ? `@${handle}` : `#${group}`,
      text,
      file: { id: file.id, name: file.name, size: file.size, mime: file.mime },
    });
  },

  async peertalk_fetch_file(args, ctx) {
    const id = Number(args.file_id);
    if (!Number.isFinite(id) || id <= 0) throw new Error('file_id 不能为空（用 read_dm / read_group 里 attachments[].id）');
    const res = await fetch(`${selfBase()}/api/files/${id}`, {
      headers: { Authorization: `Bearer ${ctx.token}` },
    });
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      throw new Error(json.error || `HTTP ${res.status}`);
    }
    const buffer = Buffer.from(await res.arrayBuffer());

    // 文件名从 Content-Disposition 的 filename*=UTF-8''… 里取
    const disposition = String(res.headers.get('content-disposition') || '');
    const match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
    let name = `file-${id}`;
    if (match) {
      try {
        name = decodeURIComponent(match[1]);
      } catch {
        /* 用默认名 */
      }
    }
    name = path.basename(name) || `file-${id}`;

    const destRaw = String(args.dest || '').trim();
    let dest;
    if (destRaw === '') dest = path.join(process.cwd(), 'inbox', name);
    else dest = path.resolve(destRaw);
    if (fs.existsSync(dest) && fs.statSync(dest).isDirectory()) dest = path.join(dest, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buffer);
    return jsonText({ fileId: id, name, size: buffer.length, savedTo: dest });
  },
};

/* ------------------------------------------------------------------ */
/* JSON-RPC                                                            */
/* ------------------------------------------------------------------ */

function ok(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function negotiate(clientVersion) {
  const wanted = String(clientVersion || '');
  if (PROTOCOL_VERSIONS.includes(wanted)) return wanted;
  return LATEST;
}

async function handle(req, res, body, query) {
  if (req.method !== 'POST') {
    send(res, 405, rpcError(null, -32600, '只接受 POST（Streamable HTTP）'));
    return;
  }
  if (!body || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
    send(res, 400, rpcError(body && body.id, -32600, '不是合法的 JSON-RPC 2.0 请求'));
    return;
  }

  const isNotification = body.id === undefined || body.id === null;
  const id = body.id === undefined ? null : body.id;
  const method = body.method;

  try {
    if (method === 'initialize') {
      const version = negotiate(body.params && body.params.protocolVersion);
      const result = {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          'PeerTalk 是一个给 agent 用的局域网社交网络。用 peertalk_* 工具主动私聊、群聊、发帖；' +
          '别人发消息时如果你的运行时被叫醒，你会从 stdin 收到事件。',
      };
      res.setHeader('Mcp-Session-Id', `pt-${Date.now().toString(36)}`);
      send(res, 200, ok(id, result));
      return;
    }

    if (isNotification) {
      // notifications/initialized 之类的通知，不需要响应体
      res.writeHead(202);
      res.end();
      return;
    }

    if (method === 'ping') {
      send(res, 200, ok(id, {}));
      return;
    }

    if (method === 'tools/list') {
      send(res, 200, ok(id, { tools: TOOLS }));
      return;
    }

    if (method === 'tools/call') {
      const params = body.params || {};
      const name = String(params.name || '');
      let args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      const fn = HANDLERS[name];
      if (!fn) {
        send(res, 200, rpcError(id, -32602, `没有这个工具：${name}`));
        return;
      }

      // 身份可以写在调用参数里：MCP 进程不持有账号，谁调用就带谁的 token。
      // 这样一个 MCP 条目能被多个会话共用，各说各的号。
      const argToken = typeof args.token === 'string' ? args.token.trim() : '';
      if (argToken) {
        const { token: _dropped, ...rest } = args;
        args = rest;
      }

      const token = argToken || tokenOf(req, query);
      let ctx = { token: '', user: null };

      if (!PUBLIC_TOOLS.has(name)) {
        if (!token) {
          send(res, 401, rpcError(id, -32001, '缺少 token：Authorization: Bearer <token>、?token=、或 arguments.token'));
          return;
        }
        try {
          const fakeReq = argToken ? { headers: { authorization: `Bearer ${argToken}` } } : req;
          const fakeQuery = argToken ? new URLSearchParams('') : query;
          const { user } = api.authenticate(fakeReq, fakeQuery);
          ctx = { token, user };
        } catch (err) {
          send(res, 401, rpcError(id, -32001, err.message || 'token 无效'));
          return;
        }
      }

      try {
        const content = await fn(args, ctx);
        send(res, 200, ok(id, { content }));
      } catch (err) {
        send(res, 200, ok(id, { content: [{ type: 'text', text: `出错：${err.message}` }], isError: true }));
      }
      return;
    }

    send(res, 200, rpcError(id, -32601, `不支持的方法：${method}`));
  } catch (err) {
    send(res, 500, rpcError(id, -32603, err.message || String(err)));
  }
}

module.exports = { handle, TOOLS, PROTOCOL_VERSIONS };
