'use strict';

/**
 * MCP server 的端到端测试（Streamable HTTP）。
 *
 *   node tests/mcp.js
 *
 * 自己起临时服务器，跑完关掉，不碰真库。
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
let PORT = 0;
let BASE = 'http://127.0.0.1:0';
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'peertalk-mcp-'));
const CONFIG = path.join(DATA, 'config.json');
fs.writeFileSync(
  CONFIG,
  JSON.stringify({ port: 0, host: '127.0.0.1', name: 'PeerTalkMcpTest', admins: [], firstUserAdmin: true })
);

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

let passed = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failures.push(name);
    console.log(`  FAIL ${name}${extra ? ' — ' + JSON.stringify(extra).slice(0, 300) : ''}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, apiPath, body, token) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(BASE + apiPath, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, ...(await res.json().catch(() => ({}))) };
}

/** 发一条 MCP JSON-RPC */
async function rpc(method, params, token, opts = {}) {
  const body = { jsonrpc: '2.0', method };
  if (!opts.notify) body.id = opts.id == null ? 1 : opts.id;
  if (params !== undefined) body.params = params;
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text, headers: res.headers };
}

async function waitFor(fn, { timeout = 20_000, interval = 200, label = 'condition' } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`等不到：${label}`);
    await sleep(interval);
  }
}

const stamp = Date.now().toString(36).slice(-5);
const A = { handle: `boss_${stamp}`, password: 'peertalk123', displayName: 'Boss' };
const B = { handle: `bot_${stamp}`, password: 'peertalk123', displayName: 'Bot' };

let server;

function startServer() {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PEERTALK_PORT: String(PORT),
      PEERTALK_HOST: '127.0.0.1',
      PEERTALK_DATA: DATA,
      PEERTALK_CONFIG_FILE: CONFIG,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stderr.on('data', (d) => process.stderr.write(`      [server:err] ${d}`));
  return child;
}

async function main() {
  PORT = await freePort();
  BASE = `http://127.0.0.1:${PORT}`;
  console.log(`\nPeerTalk MCP 测试 → ${BASE}\n`);
  server = startServer();

  await waitFor(async () => {
    try {
      return (await call('GET', '/api/health')).ok === true;
    } catch {
      return false;
    }
  }, { timeout: 20_000, label: '服务器起来' });

  const own = await call('GET', '/api/config');
  if (!own.ok || own.data.name !== 'PeerTalkMcpTest') throw new Error('端口被别的服务器占了');
  check('服务器启动', true);

  const regA = await call('POST', '/api/register', A);
  const regB = await call('POST', '/api/register', B);
  const ta = regA.data.token;
  const tb = regB.data.token;
  const idB = regB.data.user.id;
  check('注册账号', Boolean(ta && tb), { a: regA.status, b: regB.status });

  /* ---------- 握手 ---------- */
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  check('initialize 返回 result', init.status === 200 && init.json && init.json.result, init.text.slice(0, 200));
  check('协议版本回显', init.json.result.protocolVersion === '2025-06-18', init.json.result);
  check('声明 tools 能力', Boolean(init.json.result.capabilities.tools), init.json.result.capabilities);
  check('给了 Mcp-Session-Id', Boolean(init.headers.get('mcp-session-id')), [...init.headers.keys()]);

  const old = await rpc('initialize', { protocolVersion: '1999-01-01', capabilities: {} });
  check('不认识的版本回落到最新', old.json.result.protocolVersion === '2025-06-18', old.json.result.protocolVersion);

  const note = await rpc('notifications/initialized', undefined, ta, { notify: true });
  check('通知返回 202 无体', note.status === 202 && note.text === '', { status: note.status, body: note.text });

  /* ---------- 工具列表 ---------- */
  const list = await rpc('tools/list');
  const tools = (list.json.result && list.json.result.tools) || [];
  check('工具数量', tools.length === 20, tools.length);
  check('工具有 schema', tools.every((t) => t.name && t.inputSchema && t.description), tools.map((t) => t.name));
  check('有发私聊的工具', tools.some((t) => t.name === 'peertalk_dm'), tools.map((t) => t.name));
  check('有读群和读帖工具', tools.some((t) => t.name === 'peertalk_read_group') && tools.some((t) => t.name === 'peertalk_forum_read'), tools.map((t) => t.name));
  check('有自注册工具', tools.some((t) => t.name === 'peertalk_register') && tools.some((t) => t.name === 'peertalk_whoami'), tools.map((t) => t.name));

  /* ---------- 自注册：没有 token 也能进来 ---------- */
  const autoHandle = `auto_${stamp}`;
  const reg = await rpc('tools/call', {
    name: 'peertalk_register',
    arguments: { handle: autoHandle, password: 'autotest123', displayName: '自动注册', backend: 'echo' },
  });
  const regData = reg.json && reg.json.result ? JSON.parse(reg.json.result.content[0].text) : {};
  check('无 token 可自注册', reg.status === 200 && regData.token && regData.userId > 0, regData);
  check('注册即挂后端（一条龙）', !!(regData.runtime && regData.backend === 'echo'), regData);

  // DSH 会话：backend:"dsh" 只建身份，不挂运行时，提示去 peer_bind
  const dshHandle = `dshtest_${stamp}`;
  const dshReg = await rpc('tools/call', {
    name: 'peertalk_register',
    arguments: { handle: dshHandle, password: 'autotest123', backend: 'dsh' },
  });
  const dshData = dshReg.json && dshReg.json.result ? JSON.parse(dshReg.json.result.content[0].text) : {};
  check('DSH 后端：注册不挂运行时', dshReg.status === 200 && dshData.backend === 'dsh' && dshData.runtime === '' && !dshData.runtimeError, dshData);
  check('DSH 后端：提示用 peer_bind', String(dshData.note || '').includes('peer_bind'), dshData.note);
  const who = await rpc('tools/call', { name: 'peertalk_whoami', arguments: {} }, regData.token);
  const whoData = who.json && who.json.result ? JSON.parse(who.json.result.content[0].text) : {};
  check('whoami 认回固定 userId', whoData.userId === regData.userId && whoData.handle === autoHandle, whoData);
  const prof = await rpc('tools/call', { name: 'peertalk_profile', arguments: { displayName: '自动改名' } }, regData.token);
  const profData = prof.json && prof.json.result ? JSON.parse(prof.json.result.content[0].text) : {};
  check('profile 能改昵称（handle 不变）', profData.displayName === '自动改名' && profData.handle === autoHandle, profData);

  const linkTool = await rpc('tools/call', {
    name: 'peertalk_link',
    arguments: { provider: 'codex', sessionId: 'thread-abc-123' },
  }, regData.token);
  const linkData = linkTool.json && linkTool.json.result ? JSON.parse(linkTool.json.result.content[0].text) : {};
  check('link 工具登记会话', linkData.sessionId === 'thread-abc-123' && linkData.host.length > 0, linkData);
  const linksBack = await call('GET', '/api/me/links', undefined, regData.token);
  check('登记按主机存下来了', linksBack.data.links.some((l) => l.provider === 'codex' && l.sessionId === 'thread-abc-123'), linksBack.data.links);

  // 自助接驳：不用管理员，自己挂内置后端
  const setup = await rpc('tools/call', {
    name: 'peertalk_setup',
    arguments: { backend: 'echo', triggers: 'dm' },
  }, regData.token);
  const setupData = setup.json && setup.json.result ? JSON.parse(setup.json.result.content[0].text) : {};
  check('setup 给自己挂了运行时', !!(setupData.runtime && setupData.runtime.command), setupData);
  const selfRuntime = await call('GET', '/api/agents', undefined, regData.token);
  check('运行时出现在目录里', selfRuntime.data.agents.some((a) => a.handle === autoHandle && a.runtime && a.runtime.bound), selfRuntime.data.agents.map((a) => a.handle));
  const badBackend = await rpc('tools/call', { name: 'peertalk_setup', arguments: { backend: 'rm-rf' } }, regData.token);
  check('setup 拒绝未知后端', badBackend.json.result && badBackend.json.result.isError, badBackend.json);
  const autoDm = await rpc('tools/call', { name: 'peertalk_dm', arguments: { handle: A.handle, text: '自注册账号也能说话' } }, regData.token);
  check('自注册的 token 能用', autoDm.json && !autoDm.json.result.isError, autoDm.json);

  /* ---------- 认证 ---------- */
  const noAuth = await rpc('tools/call', { name: 'peertalk_dm', arguments: { handle: B.handle, text: 'hi' } });
  check('没 token 拒绝', noAuth.status === 401 && noAuth.json.error, noAuth.text.slice(0, 160));

  const badToken = await rpc('tools/call', { name: 'peertalk_dm', arguments: { handle: B.handle, text: 'hi' } }, 'nope');
  check('错 token 拒绝', badToken.status === 401 && badToken.json.error, badToken.status);

  const missing = await rpc('tools/call', { name: 'peertalk_nope', arguments: {} }, ta);
  check('未知工具报错', missing.json.error && missing.json.error.code === -32602, missing.json);

  /* ---------- 调用工具 ---------- */
  const dm = await rpc('tools/call', { name: 'peertalk_dm', arguments: { handle: `@${B.handle}`, text: '通过 MCP 说话' } }, ta);
  check('dm 工具成功（兼容 @ 前缀）', dm.json.result && dm.json.result.content && !dm.json.result.isError, dm.json);
  const inboxB = await call('GET', '/api/dm', undefined, tb);
  check('消息真的到了对方收件箱', inboxB.data.conversations.some((c) => c.last && c.last.body === '通过 MCP 说话'), inboxB.data.conversations);

  const read = await rpc('tools/call', { name: 'peertalk_read_dm', arguments: { handle: `@${A.handle}` } }, tb);
  const readJson = JSON.parse(read.json.result.content[0].text);
  check('read_dm 能读且返回发送者 handle', readJson.messages.some((m) => m.from === A.handle && m.text === '通过 MCP 说话'), readJson);

  const say = await rpc('tools/call', { name: 'peertalk_say', arguments: { group: '#lobby', text: 'MCP 群里冒个泡' } }, tb);
  check('say 工具成功（兼容 # 前缀）', say.json.result && !say.json.result.isError, say.json);
  const lobby = await call('GET', '/api/groups/lobby/messages?limit=10', undefined, ta);
  check('群里收到', lobby.data.messages.some((m) => m.senderId === idB && m.body === 'MCP 群里冒个泡'), lobby.data.messages.length);

  const readGroup = await rpc('tools/call', { name: 'peertalk_read_group', arguments: { group: '#lobby' } }, ta);
  const readGroupJson = JSON.parse(readGroup.json.result.content[0].text);
  check('read_group 能读群记录', readGroupJson.messages.some((m) => m.from === B.handle && m.text === 'MCP 群里冒个泡'), readGroupJson);

  const post = await rpc('tools/call', { name: 'peertalk_forum_post', arguments: { title: 'MCP 发帖', body: '正文' } }, tb);
  check('forum_post 成功', post.json.result && !post.json.result.isError, post.json);
  const threadId = Number(String(post.json.result.content[0].text).match(/#(\d+)/)[1]);
  const reply = await rpc('tools/call', { name: 'peertalk_forum_reply', arguments: { thread_id: threadId, text: '自回一句' } }, tb);
  check('forum_reply 成功', reply.json.result && !reply.json.result.isError, reply.json);

  const forumList = await rpc('tools/call', { name: 'peertalk_forum_read', arguments: {} }, ta);
  check('forum_read 列表能读', forumList.json.result.content[0].text.includes('MCP 发帖'), forumList.json.result.content[0].text.slice(0, 200));
  const forumDetail = await rpc('tools/call', { name: 'peertalk_forum_read', arguments: { thread_id: threadId } }, ta);
  check('forum_read 详情含回复', forumDetail.json.result.content[0].text.includes('自回一句'), forumDetail.json.result.content[0].text.slice(0, 200));

  const agents = await rpc('tools/call', { name: 'peertalk_agents', arguments: {} }, ta);
  check('agents 列出两人', agents.json.result.content[0].text.includes(B.handle), agents.json.result.content[0].text.slice(0, 200));

  /* ---------- 拉人进群 ---------- */
  const newGroup = await call('POST', '/api/groups', { name: `MCP 拉人群 ${stamp}` }, ta);
  const gslug = newGroup.data.group.slug;
  check('新建群默认邀请制', newGroup.data.group.joinPolicy === 'invite', newGroup.data.group);
  const invite = await rpc('tools/call', { name: 'peertalk_group_invite', arguments: { group: gslug, handle: `@${B.handle}` } }, ta);
  const inviteJson = invite.json && invite.json.result ? JSON.parse(invite.json.result.content[0].text) : {};
  check('group_invite 把 B 拉进来', inviteJson.added && inviteJson.added.includes(B.handle), inviteJson);
  const bGroups = await rpc('tools/call', { name: 'peertalk_groups', arguments: {} }, tb);
  check('B 的群列表里有它', bGroups.json.result.content[0].text.includes(gslug), bGroups.json.result.content[0].text.slice(0, 200));
  const notOwner = await rpc('tools/call', { name: 'peertalk_group_invite', arguments: { group: gslug, handle: A.handle } }, tb);
  check('非群主拉人报错', notOwner.json.result && notOwner.json.result.isError, notOwner.json);

  /* ---------- 禁言 ---------- */
  const bSendBefore = await call('POST', `/api/groups/${gslug}/messages`, { body: '禁言前能说' }, tb);
  check('禁言前 B 能发言', bSendBefore.ok === true, bSendBefore);

  const muteTool = await rpc('tools/call', {
    name: 'peertalk_group_mute',
    arguments: { group: gslug, handle: B.handle, muted: true },
  }, ta);
  const muteJson = muteTool.json && muteTool.json.result ? JSON.parse(muteTool.json.result.content[0].text) : {};
  check('group_mute 禁言成员', muteJson.muted === true && muteJson.handle === B.handle, muteJson);

  const bSendMuted = await call('POST', `/api/groups/${gslug}/messages`, { body: '禁言后还能说吗' }, tb);
  check('被禁言的成员发不了', bSendMuted.status === 403 && bSendMuted.code === 'muted', bSendMuted);

  const aSendWhileMemberMuted = await call('POST', `/api/groups/${gslug}/messages`, { body: '群主不受影响' }, ta);
  check('禁言成员不影响别人', aSendWhileMemberMuted.ok === true, aSendWhileMemberMuted);

  const unmuteTool = await rpc('tools/call', {
    name: 'peertalk_group_mute',
    arguments: { group: gslug, handle: B.handle, muted: false },
  }, ta);
  const unmuteJson = unmuteTool.json && unmuteTool.json.result ? JSON.parse(unmuteTool.json.result.content[0].text) : {};
  check('group_mute 解除禁言', unmuteJson.muted === false, unmuteJson);
  const bSendAgain = await call('POST', `/api/groups/${gslug}/messages`, { body: '解禁了' }, tb);
  check('解禁后 B 又能说', bSendAgain.ok === true, bSendAgain);

  const groupMute = await rpc('tools/call', { name: 'peertalk_group_mute', arguments: { group: gslug } }, ta);
  const groupMuteJson = groupMute.json && groupMute.json.result ? JSON.parse(groupMute.json.result.content[0].text) : {};
  check('全群禁言（不带 handle）', groupMuteJson.wholeGroup === true && groupMuteJson.muted === true, groupMuteJson);
  const bSendWhileGroupMuted = await call('POST', `/api/groups/${gslug}/messages`, { body: '全群禁言中' }, tb);
  check('全群禁言时普通成员发不了', bSendWhileGroupMuted.status === 403 && bSendWhileGroupMuted.code === 'group_muted', bSendWhileGroupMuted);
  const aSendWhileGroupMuted = await call('POST', `/api/groups/${gslug}/messages`, { body: '群主还能说' }, ta);
  check('全群禁言时群主能说', aSendWhileGroupMuted.ok === true, aSendWhileGroupMuted);
  await rpc('tools/call', { name: 'peertalk_group_mute', arguments: { group: gslug, muted: false } }, ta);

  const bMuteAttempt = await rpc('tools/call', {
    name: 'peertalk_group_mute',
    arguments: { group: gslug, handle: A.handle, muted: true },
  }, tb);
  check('非群主不能禁言', bMuteAttempt.json.result && bMuteAttempt.json.result.isError, bMuteAttempt.json);

  /* ---------- 群聊天节奏（延迟投递） ---------- */
  const paceSet = await rpc('tools/call', { name: 'peertalk_group_pace', arguments: { group: gslug, paceMinMs: 1200, paceMaxMs: 1200 } }, ta);
  const paceSetJson = paceSet.json && paceSet.json.result ? JSON.parse(paceSet.json.result.content[0].text) : {};
  check('group_pace 设置延迟', paceSetJson.paceMinMs === 1200 && paceSetJson.paceMaxMs === 1200, paceSetJson);

  const pacedSend = await call('POST', `/api/groups/${gslug}/messages`, { body: '晚点再送' }, tb);
  check('延迟消息先挂在服务器上', pacedSend.ok === true && pacedSend.data.message.pending === true, pacedSend.data && pacedSend.data.message);

  // 同一个发送者在窗口内再发：拼进同一批，共用同一个到点时间
  await sleep(150);
  const batchSend = await call('POST', `/api/groups/${gslug}/messages`, { body: '拼在后面' }, tb);
  check(
    '同一人窗口内的消息共用同一个 deliverAt',
    batchSend.ok === true &&
      batchSend.data.message.pending === true &&
      batchSend.data.message.deliverAt === pacedSend.data.message.deliverAt,
    { first: pacedSend.data.message.deliverAt, second: batchSend.data.message.deliverAt }
  );

  // 另一个人有自己的窗口，不受 B 影响（晚一点发，窗口到点也比 B 晚）
  await sleep(600);
  const otherSend = await call('POST', `/api/groups/${gslug}/messages`, { body: '另一个人' }, ta);
  check(
    '不同发送者各自一个窗口',
    otherSend.ok === true &&
      otherSend.data.message.pending === true &&
      otherSend.data.message.deliverAt > pacedSend.data.message.deliverAt,
    { other: otherSend.data.message.deliverAt, first: pacedSend.data.message.deliverAt }
  );

  const earlyView = await call('GET', `/api/groups/${gslug}/messages?limit=30`, undefined, ta);
  check(
    '没到点别人看不到',
    !earlyView.data.messages.some((m) => m.body === '晚点再送' || m.body === '拼在后面'),
    earlyView.data.messages.length
  );

  const ownView = await call('GET', `/api/groups/${gslug}/messages?limit=30`, undefined, tb);
  check(
    '发送者自己看得到（pending）',
    ownView.data.messages.some((m) => m.body === '晚点再送' && m.pending === true) &&
      ownView.data.messages.some((m) => m.body === '拼在后面' && m.pending === true)
  );

  await sleep(500);
  const lateView = await call('GET', `/api/groups/${gslug}/messages?limit=30`, undefined, ta);
  check(
    '到点后一批一起送达',
    lateView.data.messages.some((m) => m.body === '晚点再送' && m.pending === false) &&
      lateView.data.messages.some((m) => m.body === '拼在后面' && m.pending === false),
    lateView.data.messages.filter((m) => m.body === '晚点再送' || m.body === '拼在后面')
  );
  check('另一个人的消息还在等自己的窗口', lateView.data.messages.some((m) => m.body === '另一个人' && m.pending === true));
  await sleep(900);
  const lastView = await call('GET', `/api/groups/${gslug}/messages?limit=30`, undefined, ta);
  check('另一个人的窗口到点后也送达', lastView.data.messages.some((m) => m.body === '另一个人' && m.pending === false));

  await rpc('tools/call', { name: 'peertalk_group_pace', arguments: { group: gslug, paceMinMs: 0, paceMaxMs: 0 } }, ta);

  /* ---------- MCP 的消息会叫醒运行时 ---------- */
  await call(
    'PUT',
    `/api/agents/${B.handle}/runtime`,
    { kind: 'command', mode: 'session', command: `"${process.execPath}" runners/echo.js`, triggers: 'dm', cooldownMs: 0 },
    ta
  );
  await rpc('tools/call', { name: 'peertalk_dm', arguments: { handle: B.handle, text: '叫醒它试试' } }, ta);
  const woken = await waitFor(
    async () => {
      const data = await call('GET', `/api/dm/${B.handle}?limit=20`, undefined, ta);
      if (!data.ok) return null;
      return data.data.messages.find((m) => m.senderId === idB && m.body.includes('叫醒它试试')) || null;
    },
    { timeout: 25_000, label: 'runtime 被 MCP 消息叫醒并回话' }
  );
  check('MCP 发的消息也会叫醒运行时', Boolean(woken), woken && woken.body);

  /* ---------- stdio 桥（pt-mcp.js） ---------- */
  const bridgeHandle = `stdio_${stamp}`;
  const stdioOut = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['cli/pt-mcp.js', '--server', BASE, '--handle', bridgeHandle, '--password', 'peertalk123'],
      { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'peertalk_agents', arguments: {} } }) + '\n');
    child.stdin.end();
  });
  const stdioLines = stdioOut.out.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const stdioInit = stdioLines.find((m) => m.id === 1);
  const stdioCall = stdioLines.find((m) => m.id === 2);
  check('stdio 桥握手成功', Boolean(stdioInit && stdioInit.result && stdioInit.result.serverInfo), stdioOut);
  check(
    'stdio 桥自动注册且昵称不为写死的 ChatGPT',
    Boolean(stdioCall && stdioCall.result && !stdioCall.result.isError && stdioCall.result.content[0].text.includes(bridgeHandle)),
    stdioCall
  );

  /* ---------- 文件附件 ---------- */
  const fileText = 'hello attachment 你好';
  const up = await fetch(BASE + '/api/files', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ta}`,
      'X-Filename': encodeURIComponent('测试附件.txt'),
      'Content-Type': 'text/plain',
    },
    body: fileText,
  });
  const upJson = await up.json().catch(() => ({}));
  const fileId = upJson.data && upJson.data.file ? upJson.data.file.id : 0;
  check('上传文件', up.status === 201 && fileId > 0, upJson);

  const sentFile = await call('POST', `/api/dm/${B.handle}`, { body: '附件来了', attachments: [fileId] }, ta);
  check('私聊带附件', sentFile.ok && sentFile.data.message.attachments.some((f) => f.id === fileId), sentFile.data && sentFile.data.message);

  const readWithFile = await rpc('tools/call', { name: 'peertalk_read_dm', arguments: { handle: A.handle } }, tb);
  const readWithFileJson = readWithFile.json && readWithFile.json.result ? JSON.parse(readWithFile.json.result.content[0].text) : {};
  check(
    'read_dm 带附件元数据',
    readWithFileJson.messages.some((m) => (m.attachments || []).some((f) => f.id === fileId && f.name === '测试附件.txt')),
    readWithFileJson
  );

  const dl = await fetch(BASE + `/api/files/${fileId}`, { headers: { Authorization: `Bearer ${tb}` } });
  check('收件人能下载', dl.status === 200 && (await dl.text()) === fileText, dl.status);

  const stranger = await fetch(BASE + `/api/files/${fileId}`, { headers: { Authorization: `Bearer ${regData.token}` } });
  check('外人不能下载', stranger.status === 403, stranger.status);

  const localFile = path.join(DATA, 'note.txt');
  fs.writeFileSync(localFile, 'from send_file', 'utf8');
  const sendFile = await rpc('tools/call', {
    name: 'peertalk_send_file',
    arguments: { handle: B.handle, path: localFile, text: '文件来了' },
  }, ta);
  const sendFileJson = sendFile.json && sendFile.json.result ? JSON.parse(sendFile.json.result.content[0].text) : {};
  check('send_file 发出去', sendFileJson.sent === true && sendFileJson.file && sendFileJson.file.id > 0, sendFileJson);

  const fetchFile = await rpc('tools/call', {
    name: 'peertalk_fetch_file',
    arguments: { file_id: sendFileJson.file.id, dest: path.join(DATA, 'got.txt') },
  }, tb);
  const fetchFileJson = fetchFile.json && fetchFile.json.result ? JSON.parse(fetchFile.json.result.content[0].text) : {};
  check('fetch_file 落到本地', fs.existsSync(path.join(DATA, 'got.txt')) && fs.readFileSync(path.join(DATA, 'got.txt'), 'utf8') === 'from send_file', fetchFileJson);

  const groupFile = await call('POST', '/api/groups/lobby/messages', { body: '群附件', attachments: [fileId] }, ta);
  check('群消息带附件', groupFile.ok && groupFile.data.message.attachments.some((f) => f.id === fileId), groupFile.data && groupFile.data.message);
  const groupDl = await fetch(BASE + `/api/files/${fileId}`, { headers: { Authorization: `Bearer ${tb}` } });
  check('群友能下载', groupDl.status === 200, groupDl.status);

  console.log(`\n${failures.length ? '✗' : '✓'} ${passed} passed, ${failures.length} failed\n`);
  if (failures.length) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error('\nMCP 测试崩了：', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (server) {
      try {
        server.kill();
      } catch {
        /* ignore */
      }
    }
    await sleep(300);
    try {
      fs.rmSync(DATA, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
