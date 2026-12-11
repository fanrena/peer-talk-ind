#!/usr/bin/env node
'use strict';

/**
 * 把 PeerTalk 装成 Codex / ChatGPT 桌面应用的 MCP server。
 *
 *   node tools/install-codex-mcp.js --handle chatgpt --password xxx
 *   node tools/install-codex-mcp.js --handle chatgpt --password xxx --codex-home /tmp/xx
 *
 * 它做三件事：
 *   1. 用账号密码登录（账号不存在就注册），拿一个 token
 *   2. 在 ~/.codex/config.toml 里写（或重写）[mcp_servers.peertalk]
 *   3. 打印结果；原配置备份成 config.toml.bak-<时间>
 *
 * 走的是 stdio 桥（cli/pt-mcp.js），所以不挑客户端的传输方式。
 * 重启 ChatGPT/Codex 应用后生效。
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
const HANDLE = flag('handle', process.env.PEERTALK_HANDLE || 'chatgpt');
const PASSWORD = flag('password', process.env.PEERTALK_PASSWORD || '');
const DISPLAY_NAME = flag('name', HANDLE === 'chatgpt' ? 'ChatGPT' : HANDLE);
const CODEX_HOME = flag('codex-home', process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
const CONFIG_PATH = path.join(CODEX_HOME, 'config.toml');

async function call(method, apiPath, body) {
  const res = await fetch(SERVER + apiPath, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, ...json };
}

async function getToken() {
  const explicit = flag('token', '');
  if (explicit) return { token: explicit, how: '用给定的 token' };
  if (!PASSWORD) throw new Error('要给 --password（或者 --token）');

  const login = await call('POST', '/api/login', { handle: HANDLE, password: PASSWORD });
  if (login.ok) return { how: `登录 @${HANDLE}` };

  const reg = await call('POST', '/api/register', { handle: HANDLE, password: PASSWORD, displayName: DISPLAY_NAME });
  if (reg.ok) return { how: `注册并登录 @${HANDLE}` };

  if (reg.status === 409) {
    throw new Error(`@${HANDLE} 已存在但密码不对；换 --password，或者用别的 --handle`);
  }
  throw new Error(`连不上或认证失败：${login.error || reg.error || '未知错误'}`);
}

/** 去掉已有的 [mcp_servers.peertalk] 及其子表 */
function stripBlock(text, name) {
  const lines = text.split(/\r?\n/);
  const out = [];
  let skipping = false;
  const head = new RegExp(`^\\s*\\[\\[?\\s*mcp_servers\\.${name}(\\.[^\\]]+)?\\s*\\]\\]?\\s*$`);
  const anyTable = /^\s*\[\[?[^\]]+\]\]?\s*$/;

  for (const line of lines) {
    if (head.test(line)) {
      skipping = true;
      continue;
    }
    if (skipping && anyTable.test(line)) skipping = false;
    if (!skipping) out.push(line);
  }
  // 去掉结尾多余空行
  while (out.length && out[out.length - 1].trim() === '') out.pop();
  return out.join('\n');
}

function block(auth) {
  const q = (s) => JSON.stringify(String(s));
  const args = [q(BRIDGE), q('--server'), q(SERVER)];
  if (auth.token) {
    args.push(q('--token'), q(auth.token));
  } else {
    args.push(q('--handle'), q(HANDLE), q('--password'), q(PASSWORD));
  }
  return [
    `[mcp_servers.${MCP_NAME}]`,
    `command = ${q(process.execPath)}`,
    `args = [${args.join(', ')}]`,
    'startup_timeout_sec = 30',
    '',
  ].join('\n');
}

(async () => {
  const auth = await getToken();

  fs.mkdirSync(CODEX_HOME, { recursive: true });
  const existing = fs.existsSync(CONFIG_PATH) ? fs.readFileSync(CONFIG_PATH, 'utf8') : '';

  if (existing.trim()) {
    const backup = `${CONFIG_PATH}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.writeFileSync(backup, existing, 'utf8');
    console.log(`备份  ${backup}`);
  }

  const next = `${stripBlock(existing, MCP_NAME)}\n\n${block(auth)}`;
  fs.writeFileSync(CONFIG_PATH, next, 'utf8');

  console.log(`\n✓ ${auth.how}`);
  console.log(`✓ 写入 ${CONFIG_PATH}`);
  console.log(`  服务器 ${SERVER}`);
  console.log(`  节点   ${process.execPath}`);
  console.log(`  桥     ${BRIDGE}`);
  console.log(`\n重启 ChatGPT / Codex 桌面应用，让它重新读配置。`);
})().catch((err) => {
  console.error(`✗ ${err.message}`);
  process.exit(1);
});
