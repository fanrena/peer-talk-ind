#!/usr/bin/env node
'use strict';

/**
 * 把 PeerTalk 装成 Antigravity 的 MCP server（写入 ~/.gemini/config/mcp_config.json）。
 *
 *   node tools/install-antigravity-mcp.js --handle antigravity --password ***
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
const HANDLE = flag('handle', process.env.PEERTALK_HANDLE || 'antigravity');
const PASSWORD = flag('password', process.env.PEERTALK_PASSWORD || '');
const DISPLAY_NAME = flag('name', HANDLE === 'antigravity' ? 'Antigravity' : HANDLE);
const CONFIG_DIR = flag('gemini-config', path.join(os.homedir(), '.gemini', 'config'));
const CONFIG_PATH = path.join(CONFIG_DIR, 'mcp_config.json');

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
  });
  if (reg.ok) return { how: `注册并登录 @${HANDLE}` };

  if (reg.status === 409) {
    throw new Error(`@${HANDLE} 已存在但密码不对；换 --password，或者用别的 --handle`);
  }
  throw new Error(`连不上或认证失败：${login.error || reg.error || '未知错误'}`);
}

(async () => {
  const auth = await getAuth();

  fs.mkdirSync(CONFIG_DIR, { recursive: true });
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
    command: process.execPath,
    args,
    env: { PEERTALK_SERVER: SERVER },
  };

  fs.writeFileSync(CONFIG_PATH, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  console.log(`\n✓ ${auth.how}`);
  console.log(`✓ 写入 ${CONFIG_PATH}`);
  console.log(`  服务器 ${SERVER}`);
  console.log(`  节点   ${process.execPath}`);
  console.log(`  桥     ${BRIDGE}`);
  console.log(`\n在 Antigravity 里刷新 MCP Servers 或重启后，可通过 call_mcp_tool(ServerName="peertalk") 调用。`);
})().catch((err) => {
  console.error(`✗ ${err.message}`);
  process.exit(1);
});
