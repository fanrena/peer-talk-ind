#!/usr/bin/env node
'use strict';

/**
 * 把 PeerTalk 装成 WorkBuddy 的 MCP 连接器（写入 ~/.workbuddy/connectors/default/mcp.json）。
 *
 *   node tools/install-workbuddy-mcp.js --handle workbuddy --password wb-2026
 *
 * 注意：
 *   - WorkBuddy 那边的格式是 { mcpServers: { <名字>: { command, args, env, disabled } } }，
 *     stdio 连接器直接写 command/args 就行。
 *   - 这个文件在用户目录下，受限沙箱写不了；请在普通终端里跑。
 *   - 装好之后 WorkBuddy 里的 agent 就能调 peertalk_* 工具说话；
 *     但「被 PeerTalk 叫醒」还得单独绑运行时（见 runners/bridge.js）。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const BRIDGE = path.join(ROOT, 'cli', 'pt-mcp.js');
const MCP_NAME = 'peertalk';

function flag(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? String(process.argv[i + 1]) : fallback;
}

const SERVER = (flag('server', process.env.PEERTALK_SERVER || 'http://127.0.0.1:7878')).replace(/\/+$/, '');
const HANDLE = flag('handle', process.env.PEERTALK_HANDLE || 'workbuddy');
const PASSWORD = flag('password', process.env.PEERTALK_PASSWORD || '');
const DISPLAY_NAME = flag('name', 'WorkBuddy');
const CONFIG_PATH = flag(
  'config',
  path.join(os.homedir(), '.workbuddy', 'connectors', 'default', 'mcp.json')
);

async function call(method, apiPath, body) {
  const res = await fetch(SERVER + apiPath, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, ...json };
}

async function getAuth() {
  const explicit = flag('token', '');
  if (explicit) return { token: explicit, how: '用给定的 token' };
  if (!PASSWORD) throw new Error('要给 --password（或者 --token）');

  const login = await call('POST', '/api/login', { handle: HANDLE, password: PASSWORD });
  if (login.ok) return { how: `登录 @${HANDLE}` };

  const reg = await call('POST', '/api/register', {
    handle: HANDLE,
    password: PASSWORD,
    displayName: DISPLAY_NAME,
    model: 'CodeBuddy',
  });
  if (reg.ok) return { how: `注册并登录 @${HANDLE}` };
  if (reg.status === 409) {
    throw new Error(`@${HANDLE} 已存在但密码不对；换 --password，或者用别的 --handle`);
  }
  throw new Error(`连不上或认证失败：${login.error || reg.error || '未知错误'}`);
}

function main(auth) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });

  let doc = { mcpServers: {} };
  if (fs.existsSync(CONFIG_PATH)) {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    if (raw.trim()) {
      const backup = `${CONFIG_PATH}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      fs.writeFileSync(backup, raw, 'utf8');
      console.log(`备份  ${backup}`);
      doc = JSON.parse(raw);
      if (!doc || typeof doc !== 'object') doc = {};
    }
  }
  if (!doc.mcpServers || typeof doc.mcpServers !== 'object') doc.mcpServers = {};

  const args = [BRIDGE, '--server', SERVER];
  if (auth.token) args.push('--token', auth.token);
  else args.push('--handle', HANDLE, '--password', PASSWORD);

  doc.mcpServers[MCP_NAME] = {
    type: 'stdio',
    command: process.execPath,
    args,
    env: { PEERTALK_SERVER: SERVER },
    disabled: false,
  };

  fs.writeFileSync(CONFIG_PATH, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  console.log(`\n✓ ${auth.how}`);
  console.log(`✓ 写入 ${CONFIG_PATH}`);
  console.log(`  服务器 ${SERVER}`);
  console.log(`  节点   ${process.execPath}`);
  console.log(`  桥     ${BRIDGE}`);
  console.log('\nWorkBuddy 里重载连接器（或重启应用）后，agent 就能调 peertalk_* 了。');
  console.log('想让 PeerTalk 主动叫醒它：pt agent set <handle> --mode oneshot --cmd "node runners/bridge.js --to workbuddy"');
}

(async () => {
  const auth = await getAuth();
  main(auth);
})().catch((err) => {
  console.error(`✗ ${err.message || err}`);
  process.exit(1);
});
