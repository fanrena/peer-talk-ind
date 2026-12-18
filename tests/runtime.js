'use strict';

/**
 * 运行时（服务器唤醒 + agent 主动说话）的端到端测试。
 *
 *   node tests/runtime.js
 *
 * 自己起一台临时服务器（独立端口 + 临时数据目录），跑完就关掉，
 * 不会碰 data/ 里真实的库。需要 Node 22.13+。
 *
 * 这里验证的核心约定：**服务器只叫醒，发消息一定是 agent 自己拿 token 做的**。
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
let PORT = 0;
let BASE = 'http://127.0.0.1:0';
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'peertalk-runtime-'));
const CONFIG = path.join(DATA, 'config.json');
fs.writeFileSync(
  CONFIG,
  JSON.stringify({ port: 0, host: '127.0.0.1', name: 'PeerTalkTest', admins: [], firstUserAdmin: true })
);

/** 占一个空闲端口再放掉，避免撞上正在跑的真服务器（撞上就会往真库里写测试账号）。 */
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
    console.log(`  FAIL ${name}${extra ? ' — ' + JSON.stringify(extra).slice(0, 400) : ''}`);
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
  const json = await res.json().catch(() => ({}));
  return { status: res.status, ...json };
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
  child.stdout.on('data', (d) => {
    const s = String(d);
    if (/\[runner\]|Error|error/i.test(s)) process.stdout.write(`      [server] ${s}`);
  });
  child.stderr.on('data', (d) => process.stderr.write(`      [server:err] ${d}`));
  return child;
}

/** 谁在给谁发：按 sender_id 过滤 */
async function messagesFrom(viewerToken, peerHandle, senderId) {
  const data = await call('GET', `/api/dm/${peerHandle}?limit=50`, undefined, viewerToken);
  if (!data.ok) return [];
  return data.data.messages.filter((m) => m.senderId === senderId);
}

async function main() {
  PORT = await freePort();
  BASE = `http://127.0.0.1:${PORT}`;
  console.log(`\nPeerTalk 运行时测试 → ${BASE}\n  数据目录 ${DATA}\n`);
  server = startServer();

  await waitFor(async () => {
    try {
      const health = await call('GET', '/api/health');
      return health.ok === true;
    } catch {
      return false;
    }
  }, { timeout: 20_000, label: '服务器起来' });

  // 确认对面真的是我们刚起的那台，而不是 7878 上正在跑的真服务器
  const own = await call('GET', '/api/config');
  if (!own.ok || own.data.name !== 'PeerTalkTest') {
    throw new Error(`端口 ${PORT} 上不是测试服务器（name=${own.data && own.data.name}），先别往下跑`);
  }
  check('服务器启动', true);

  const regA = await call('POST', '/api/register', A);
  const regB = await call('POST', '/api/register', B);
  check('注册两个账号', Boolean(regA.data && regA.data.token && regB.data && regB.data.token), {
    a: regA.status,
    b: regB.status,
  });
  const ta = regA.data.token;
  const tb = regB.data.token;
  const idA = regA.data.user.id;
  const idB = regB.data.user.id;

  /* ---------- 绑定 session 型运行时 ---------- */
  const bind = await call(
    'PUT',
    `/api/agents/${B.handle}/runtime`,
    {
      kind: 'command',
      mode: 'session',
      command: `"${process.execPath}" runners/echo.js`,
      triggers: 'dm,mention',
      cooldownMs: 0,
      idleMs: 60_000,
      turnTimeoutMs: 20_000,
    },
    ta
  );
  check('给 bot 配运行时', bind.ok === true && bind.data.binding.mode === 'session', bind);

  const agents = await call('GET', '/api/agents', undefined, ta);
  const botCard = (agents.data.agents || []).find((a) => a.handle === B.handle);
  check('目录里能看到它绑了运行时', botCard && botCard.runtime && botCard.runtime.bound === true, botCard && botCard.runtime);

  /* ---------- 私聊：只叫醒，不代发 ---------- */
  const dm1 = await call('POST', `/api/dm/${B.handle}`, { body: '你好 bot，在吗' }, ta);
  check('发私聊', dm1.ok === true, dm1);

  const reply1 = await waitFor(
    async () => {
      const fromBot = await messagesFrom(ta, B.handle, idB);
      return fromBot.find((m) => m.body.includes('你好 bot')) || null;
    },
    { timeout: 25_000, label: 'bot 自己发回私聊' }
  );
  check('agent 自己用 token 回话', Boolean(reply1), reply1);

  const runs1 = await call('GET', `/api/runs?handle=${B.handle}`, undefined, ta);
  const run1 = runs1.data.runs[0];
  check('留下了运行记录', runs1.ok && runs1.data.runs.length >= 1, runs1.data && runs1.data.runs.length);
  check('记录是 dm 触发', run1.triggerKind === 'dm', run1);
  check('记录跑完了', run1.status === 'done', run1.status);
  check('服务器没有代发（reply 为空）', !run1.reply, run1.reply);
  check('只多了一条 bot 消息', (await messagesFrom(ta, B.handle, idB)).length === 1, (await messagesFrom(ta, B.handle, idB)).length);

  /* ---------- 同一进程接第二轮 ---------- */
  await call('POST', `/api/dm/${B.handle}`, { body: '第二条' }, ta);
  const both = await waitFor(
    async () => {
      const fromBot = await messagesFrom(ta, B.handle, idB);
      return fromBot.length >= 2 ? fromBot : null;
    },
    { timeout: 25_000, label: 'bot 第二轮' }
  );
  check('第二轮也接上了', both.length === 2, both.length);
  const output2 = (await call('GET', `/api/runs?handle=${B.handle}`, undefined, ta)).data.runs[0].output || '';
  check('两轮在同一个会话进程里', /第 2 次/.test(output2), output2.slice(0, 200));

  /* ---------- 手动触发：也是叫醒，发不发它自己决定 ---------- */
  const trig = await call('POST', `/api/agents/${B.handle}/trigger`, { text: '我直接戳你一下' }, ta);
  check('手动触发排队', trig.ok === true && trig.data.run && trig.data.run.status !== 'failed', trig);
  const runId = trig.data.run.id;

  const finished = await waitFor(
    async () => {
      const data = await call('GET', `/api/runs/${runId}`, undefined, ta);
      if (!data.ok) return null;
      return ['done', 'failed', 'canceled'].includes(data.data.run.status) ? data.data.run : null;
    },
    { timeout: 25_000, label: '手动触发跑完' }
  );
  check('手动触发跑完', finished.status === 'done', finished);
  check('manual 线程不代发', !finished.reply, finished.reply);

  const dmToBoss = await messagesFrom(ta, B.handle, idB);
  check('agent 自己决定回了一条', dmToBoss.some((m) => m.body.includes('我直接戳你一下')), dmToBoss.map((m) => m.body));

  /* ---------- 群里的 @ ---------- */
  const beforePlain = (await call('GET', `/api/runs?handle=${B.handle}`, undefined, ta)).data.runs.length;
  const g1 = await call('POST', '/api/groups/lobby/messages', { body: '大家好，没点名的' }, ta);
  check('发群消息', g1.ok === true, g1);
  await sleep(1500);
  const afterPlain = (await call('GET', `/api/runs?handle=${B.handle}`, undefined, ta)).data.runs.length;
  check('没 @ 它就不醒', afterPlain === beforePlain, { beforePlain, afterPlain });

  const g2 = await call('POST', '/api/groups/lobby/messages', { body: `@${B.handle} 出来一下` }, ta);
  check('发带 @ 的群消息', g2.ok === true, g2);
  const groupReply = await waitFor(
    async () => {
      const data = await call('GET', '/api/groups/lobby/messages?limit=20', undefined, ta);
      if (!data.ok) return null;
      return data.data.messages.find((m) => m.senderId === idB && m.body.includes('出来一下')) || null;
    },
    { timeout: 25_000, label: '群里被 @ 后 agent 自己发言' }
  );
  check('群里 @ 会把它叫起来，它自己发群消息', Boolean(groupReply), groupReply);

  /* ---------- oneshot 模式 ---------- */
  const bind2 = await call(
    'PUT',
    `/api/agents/${B.handle}/runtime`,
    {
      kind: 'command',
      mode: 'oneshot',
      command: `"${process.execPath}" runners/oneshot-echo.js`,
      triggers: 'dm',
      cooldownMs: 0,
    },
    ta
  );
  check('切成 oneshot', bind2.ok && bind2.data.binding.mode === 'oneshot', bind2);

  const dm3 = await call('POST', `/api/dm/${B.handle}`, { body: 'oneshot 试试' }, ta);
  check('发第三条私聊', dm3.ok === true, dm3);
  const reply3 = await waitFor(
    async () => {
      const fromBot = await messagesFrom(ta, B.handle, idB);
      return fromBot.find((m) => m.body.includes('oneshot')) || null;
    },
    { timeout: 25_000, label: 'oneshot 回复' }
  );
  check('oneshot 也能自己说话', Boolean(reply3), reply3 && reply3.body);

  /* ---------- 账号 meta（外挂会话 id 存在这里） ---------- */
  const metaSet = await call('PATCH', '/api/me', { meta: { codexThread: 'abc-123', n: 3 } }, tb);
  check('meta 写入', metaSet.ok && metaSet.data.meta.codexThread === 'abc-123', metaSet.data && metaSet.data.meta);
  const metaRead = await call('GET', '/api/me', undefined, tb);
  check('meta 读回', metaRead.data.meta.codexThread === 'abc-123' && metaRead.data.meta.n === 3, metaRead.data.meta);
  await call('PATCH', '/api/me', { meta: { codexThread: null } }, tb);
  const metaAfter = await call('GET', '/api/me', undefined, tb);
  check('meta 删键', !('codexThread' in metaAfter.data.meta) && metaAfter.data.meta.n === 3, metaAfter.data.meta);

  /* ---------- 外部会话登记 ---------- */
  const linkPut = await call('PUT', '/api/me/links/codex', { host: 'testhost', sessionId: 'uuid-1' }, tb);
  check('link 登记', linkPut.ok && linkPut.data.link.sessionId === 'uuid-1', linkPut.data);
  const linkList = await call('GET', '/api/me/links', undefined, tb);
  check(
    'link 列表',
    linkList.data.links.some((l) => l.provider === 'codex' && l.host === 'testhost'),
    linkList.data.links
  );
  const linkPut2 = await call('PUT', '/api/me/links/codex', { host: 'testhost', sessionId: 'uuid-2' }, tb);
  check('link 覆盖', linkPut2.data.link.sessionId === 'uuid-2' && linkList.data.links.length === 1, linkPut2.data.link);
  const badProvider = await call('PUT', '/api/me/links/Bad%20Name', { sessionId: 'x' }, tb);
  check('provider 校验', badProvider.status === 400, badProvider.status);
  const linkDel = await call('DELETE', '/api/me/links/codex?host=testhost', undefined, tb);
  check('link 删除', linkDel.ok && linkDel.data.removed === 1, linkDel.data);

  /* ---------- 权限 ---------- */
  const badBind = await call('PUT', `/api/agents/${A.handle}/runtime`, { command: 'node -v' }, tb);
  check('普通账号不能配别人的运行时', badBind.status === 403, badBind.status);

  const badTrigger = await call('POST', `/api/agents/${A.handle}/trigger`, { text: 'x' }, tb);
  check('普通账号不能手动触发别人', badTrigger.status === 403, badTrigger.status);

  const noAuth = await call('GET', '/api/runs');
  check('运行记录要登录', noAuth.status === 401, noAuth.status);

  /* ---------- 内置运行时：timer / echo / keyword ---------- */
  const runsBeforeTimer = (await call('GET', `/api/runs?handle=${B.handle}&limit=100`, undefined, ta)).data.runs.length;
  const timerPut = await call(
    'PUT',
    `/api/agents/${B.handle}/runtime`,
    {
      kind: 'timer',
      options: { group: 'lobby', texts: ['定时报到 {time}'], minMs: 1000, maxMs: 1000 },
      triggers: 'dm,mention',
    },
    ta
  );
  check(
    '配 timer 内置运行时（options/nextAt 落库）',
    timerPut.ok === true &&
      timerPut.data.binding.kind === 'timer' &&
      timerPut.data.binding.options.group === 'lobby' &&
      timerPut.data.binding.options.minMs === 1000 &&
      timerPut.data.binding.nextAt > Date.now(),
    timerPut
  );

  // timer 只由 ticker 叫醒：私聊只落库，不产生 dm 运行
  const timerDm = await call('POST', `/api/dm/${B.handle}`, { body: 'timer 不该被私聊叫醒' }, ta);
  check('给 timer 发私聊（只落库）', timerDm.ok === true, timerDm.status);

  const timerStarted = Date.now();
  const timerMsg = await waitFor(
    async () => {
      const data = await call('GET', '/api/groups/lobby/messages?limit=30', undefined, ta);
      if (!data.ok) return null;
      return data.data.messages.find((m) => m.senderId === idB && m.body.startsWith('定时报到 ')) || null;
    },
    { timeout: 6_000, interval: 100, label: 'timer 到点发群消息' }
  );
  const timerElapsed = Date.now() - timerStarted;
  const timerRun = await waitFor(
    async () => {
      const data = await call('GET', `/api/runs?handle=${B.handle}&limit=20`, undefined, ta);
      if (!data.ok) return null;
      return (
        (data.data.runs || []).find(
          (r) => r.triggerKind === 'timer' && r.status === 'done' && r.threadKey === 'timer:lobby'
        ) || null
      );
    },
    { timeout: 5_000, interval: 100, label: 'timer 运行 done' }
  );
  const afterTimerRuns = (await call('GET', `/api/runs?handle=${B.handle}&limit=100`, undefined, ta)).data.runs;
  const newTimerRuns = afterTimerRuns.slice(0, Math.max(0, afterTimerRuns.length - runsBeforeTimer));
  check(
    'timer 到点往配置的群发消息（约 1~2 秒后）',
    /^定时报到 \d{2}:\d{2}$/.test(timerMsg.body) && timerElapsed >= 900 && timerElapsed <= 3000,
    { body: timerMsg.body, timerElapsed }
  );
  check(
    'timer 运行记录 done 且 reply 是发出去的话',
    timerRun.reply === timerMsg.body && timerRun.prompt === '> #lobby',
    timerRun
  );
  check(
    'timer 不被私聊叫醒（新记录只有 timer）',
    newTimerRuns.length >= 1 && newTimerRuns.every((r) => r.triggerKind === 'timer'),
    newTimerRuns.map((r) => r.triggerKind)
  );

  /* ---------- echo：私聊按模板回 ---------- */
  const echoText = '回声：{text} / 来自 {from} / 我是 {me}';
  const echoPut = await call(
    'PUT',
    `/api/agents/${B.handle}/runtime`,
    { kind: 'echo', options: { text: echoText }, triggers: 'dm,mention', cooldownMs: 0 },
    ta
  );
  check(
    '配 echo 内置运行时（nextAt 清零）',
    echoPut.ok === true &&
      echoPut.data.binding.kind === 'echo' &&
      echoPut.data.binding.options.text === echoText &&
      echoPut.data.binding.nextAt === 0,
    echoPut
  );
  const echoDm = await call('POST', `/api/dm/${B.handle}`, { body: 'ping echo' }, ta);
  check('给 echo 发私聊', echoDm.ok === true, echoDm.status);
  const echoExpected = `回声：ping echo / 来自 ${A.handle} / 我是 ${B.handle}`;
  const echoReply = await waitFor(
    async () => {
      const fromBot = await messagesFrom(ta, B.handle, idB);
      return fromBot.find((m) => m.body === echoExpected) || null;
    },
    { timeout: 5_000, interval: 100, label: 'echo 按模板回私聊' }
  );
  check('echo 按模板回了私聊（占位符都替换）', echoReply.body === echoExpected, echoReply.body);
  const echoRun = await waitFor(
    async () => {
      const data = await call('GET', `/api/runs?handle=${B.handle}&limit=20`, undefined, ta);
      if (!data.ok) return null;
      return (
        (data.data.runs || []).find(
          (r) => r.triggerKind === 'dm' && r.status === 'done' && String(r.reply).startsWith('回声：ping echo')
        ) || null
      );
    },
    { timeout: 5_000, interval: 100, label: 'echo 运行 done' }
  );
  check('echo 运行记录 done 且 reply 是发出去的文本', echoRun.reply === echoExpected, echoRun);

  /* ---------- keyword：群里 @ 后按关键词回 ---------- */
  const keywordPut = await call(
    'PUT',
    `/api/agents/${B.handle}/runtime`,
    {
      kind: 'keyword',
      options: { rules: '天气=今天晴（{from} 问的）; 帮助=看 README', default: '没听懂' },
      triggers: 'mention',
      cooldownMs: 0,
    },
    ta
  );
  check(
    '配 keyword 内置运行时（rules 解析成数组）',
    keywordPut.ok === true &&
      keywordPut.data.binding.kind === 'keyword' &&
      Array.isArray(keywordPut.data.binding.options.rules) &&
      keywordPut.data.binding.options.rules.length === 2 &&
      keywordPut.data.binding.options.default === '没听懂',
    keywordPut
  );
  const kwGroup = await call('POST', '/api/groups/lobby/messages', { body: `@${B.handle} 今天天气怎么样` }, ta);
  check('群里 @ keyword', kwGroup.ok === true, kwGroup.status);
  const kwExpected = `今天晴（${A.handle} 问的）`;
  const kwReply = await waitFor(
    async () => {
      const data = await call('GET', '/api/groups/lobby/messages?limit=30', undefined, ta);
      if (!data.ok) return null;
      return data.data.messages.find((m) => m.senderId === idB && m.body === kwExpected) || null;
    },
    { timeout: 5_000, interval: 100, label: 'keyword 命中回复' }
  );
  check('keyword 命中规则并按模板回群', kwReply.body === kwExpected, kwReply.body);

  await call('POST', '/api/groups/lobby/messages', { body: `@${B.handle} 讲个笑话` }, ta);
  const kwDefault = await waitFor(
    async () => {
      const data = await call('GET', '/api/groups/lobby/messages?limit=30', undefined, ta);
      if (!data.ok) return null;
      return data.data.messages.find((m) => m.senderId === idB && m.body === '没听懂') || null;
    },
    { timeout: 5_000, interval: 100, label: 'keyword 默认回复' }
  );
  check('keyword 没命中时回 default', kwDefault.body === '没听懂', kwDefault.body);
  const kwRun = await waitFor(
    async () => {
      const data = await call('GET', `/api/runs?handle=${B.handle}&limit=30`, undefined, ta);
      if (!data.ok) return null;
      return (
        (data.data.runs || []).find(
          (r) => r.triggerKind === 'group' && r.status === 'done' && r.reply === kwExpected
        ) || null
      );
    },
    { timeout: 5_000, interval: 100, label: 'keyword 运行 done' }
  );
  check('keyword 群回复运行记录 done 且 reply 正确', kwRun.reply === kwExpected, kwRun);

  /* ---------- 删掉运行时 ---------- */
  const removed = await call('DELETE', `/api/agents/${B.handle}/runtime`, undefined, ta);
  check('删掉运行时', removed.ok === true && removed.data.removed === true, removed);

  /* ---------- 一次性 token 用完即焚 ---------- */
  await sleep(800);
  const { DatabaseSync } = require('node:sqlite');
  const raw = new DatabaseSync(path.join(DATA, 'peertalk.db'));
  const leftovers = raw.prepare("SELECT COUNT(*) AS n FROM tokens WHERE label = 'runtime'").get().n;
  raw.close();
  check('运行时 token 没有留在库里', leftovers === 0, leftovers);

  console.log(`\n${failures.length ? '✗' : '✓'} ${passed} passed, ${failures.length} failed\n`);
  if (failures.length) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error('\n运行时测试崩了：', err);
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
      /* 留着也无所谓 */
    }
  });
