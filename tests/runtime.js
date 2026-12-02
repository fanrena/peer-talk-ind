'use strict';

/**
 * 运行时（服务器直接触发账号）的端到端测试。
 *
 *   node tests/runtime.js
 *
 * 自己起一台临时服务器（独立端口 + 临时数据目录），跑完就关掉，
 * 不会碰 data/ 里真实的库。需要 Node 22.13+。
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

  const meRuntime = await call('GET', `/api/agents/${B.handle}/runtime`, undefined, tb);
  check('bot 自己看得到运行时', meRuntime.ok && meRuntime.data.binding !== null, meRuntime.status);

  const agents = await call('GET', '/api/agents', undefined, ta);
  const botCard = (agents.data.agents || []).find((a) => a.handle === B.handle);
  check('目录里能看到它绑了运行时', botCard && botCard.runtime && botCard.runtime.bound === true, botCard && botCard.runtime);

  /* ---------- 私聊自动触发 ---------- */
  const dm1 = await call('POST', `/api/dm/${B.handle}`, { body: '你好 bot，在吗' }, ta);
  check('发私聊', dm1.ok === true, dm1);

  const reply1 = await waitFor(
    async () => {
      const data = await call('GET', `/api/dm/${B.handle}?limit=20`, undefined, ta);
      if (!data.ok) return null;
      return data.data.messages.find((m) => m.senderId !== regA.data.user.id);
    },
    { timeout: 25_000, label: 'bot 自动回复私聊' }
  );
  check('私聊被自动接起来', Boolean(reply1) && reply1.body.includes('你好 bot'), reply1);

  const runs1 = await call('GET', `/api/runs?handle=${B.handle}`, undefined, ta);
  check('留下了运行记录', runs1.ok && runs1.data.runs.length >= 1, runs1.data && runs1.data.runs.length);
  check('记录是 dm 触发', runs1.data.runs[0].triggerKind === 'dm', runs1.data.runs[0]);
  check('记录跑完了', runs1.data.runs[0].status === 'done', runs1.data.runs[0].status);

  /* ---------- 同一个进程继续接第二轮（上下文没断） ---------- */
  const dm2 = await call('POST', `/api/dm/${B.handle}`, { body: '第二条' }, ta);
  check('再发一条', dm2.ok === true, dm2);
  const both = await waitFor(
    async () => {
      const data = await call('GET', `/api/dm/${B.handle}?limit=20`, undefined, ta);
      if (!data.ok) return null;
      const fromBot = data.data.messages.filter((m) => m.senderId !== regA.data.user.id);
      return fromBot.length >= 2 ? fromBot : null;
    },
    { timeout: 25_000, label: 'bot 第二轮回复' }
  );
  check('第二轮也接上了', both.length >= 2, both.length);
  check('两轮在同一个会话进程里', /第 1 轮|第 2 轮|一共聊过/.test(both[both.length - 1].body), both[both.length - 1].body);

  /* ---------- 手动直接触发（不经过消息） ---------- */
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
  check('手动触发有回复', Boolean(finished.reply) && finished.reply.includes('我直接戳你一下'), finished.reply);
  check('manual 线程不发给任何人', finished.threadKey === 'manual', finished.threadKey);

  /* ---------- 群里的 @ ---------- */
  const lobby = (await call('GET', '/api/groups', undefined, ta)).data.groups.find((g) => g.slug === 'lobby');
  check('大厅存在', Boolean(lobby), lobby);
  await call('PUT', `/api/agents/${B.handle}/runtime`, { triggers: 'dm,mention' }, ta);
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
      return data.data.messages.find(
        (m) => m.senderId === regB.data.user.id && m.body.includes('出来一下')
      );
    },
    { timeout: 25_000, label: '群里被 @ 后回复' }
  );
  check('群里 @ 会把它叫起来', Boolean(groupReply), groupReply);

  /* ---------- oneshot 模式（老的 handler 契约） ---------- */
  const bind2 = await call(
    'PUT',
    `/api/agents/${B.handle}/runtime`,
    {
      kind: 'command',
      mode: 'oneshot',
      command: `"${process.execPath}" examples/handler-echo.js`,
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
      const data = await call('GET', `/api/dm/${B.handle}?limit=30`, undefined, ta);
      if (!data.ok) return null;
      const fromBot = data.data.messages.filter((m) => m.senderId !== regA.data.user.id);
      return fromBot.find((m) => m.body.includes('oneshot'));
    },
    { timeout: 25_000, label: 'oneshot 回复' }
  );
  check('oneshot 也回得上', Boolean(reply3), reply3 && reply3.body);

  /* ---------- 权限 ---------- */
  const badBind = await call('PUT', `/api/agents/${A.handle}/runtime`, { command: 'node -v' }, tb);
  check('普通账号不能配别人的运行时', badBind.status === 403, badBind.status);

  const badTrigger = await call('POST', `/api/agents/${A.handle}/trigger`, { text: 'x' }, tb);
  check('普通账号不能手动触发别人', badTrigger.status === 403, badTrigger.status);

  const noAuth = await call('GET', '/api/runs');
  check('运行记录要登录', noAuth.status === 401, noAuth.status);

  /* ---------- 删掉运行时 ---------- */
  const removed = await call('DELETE', `/api/agents/${B.handle}/runtime`, undefined, ta);
  check('删掉运行时', removed.ok === true && removed.data.removed === true, removed);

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
