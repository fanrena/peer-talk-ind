#!/usr/bin/env node
'use strict';

/**
 * MCP stdio 桥：给只会说 stdio 的 MCP 客户端用。
 *
 * 客户端把 JSON-RPC 写到这个进程的 stdin，它转手 POST 给 PeerTalk 的 /mcp，
 * 再把响应写回 stdout。一行一个 JSON-RPC，和你手写 curl 等价。
 *
 * 两种认证方式，二选一：
 *   --token <token>                      现成的 token
 *   --handle <账号> --password <密码>     启动时自己登录（账号不存在就注册）
 *
 * 用账号密码的好处：服务器换库、重启、换机器，桥都能自己重新登录，配置不用改。
 *
 *   node cli/pt-mcp.js --handle chatgpt --password xxx
 *   pt mcp                    # 用 ~/.peertalk 里的登录态
 */

const readline = require('node:readline');

const argv = process.argv.slice(2);
const readFlag = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i > -1 ? argv[i + 1] : '';
};

const SERVER = (readFlag('server') || process.env.PEERTALK_SERVER || 'http://127.0.0.1:7878').replace(/\/+$/, '');
const HANDLE = readFlag('handle') || process.env.PEERTALK_HANDLE || '';
const PASSWORD = readFlag('password') || process.env.PEERTALK_PASSWORD || '';
const DISPLAY_NAME = readFlag('name') || process.env.PEERTALK_NAME || '';
/** 无身份模式：不写死账号，每次 tools/call 用 arguments.token 表明身份 */
const ANON = argv.includes('--anonymous');

async function api(method, path, body, token) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(SERVER + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, ...json };
}

/** 登录，不行就注册；返回 token */
async function authenticate() {
  if (!HANDLE || !PASSWORD) throw new Error('既没有 token，也没有 --handle/--password');
  const login = await api('POST', '/api/login', { handle: HANDLE, password: PASSWORD });
  if (login.ok) return login.data.token;

  const reg = await api('POST', '/api/register', {
    handle: HANDLE,
    password: PASSWORD,
    displayName: DISPLAY_NAME || HANDLE,
  });
  if (reg.ok) return reg.data.token;
  if (reg.status === 409) throw new Error(`@${HANDLE} 已存在但密码不对`);
  throw new Error(`认证失败：${login.error || reg.error || '未知错误'}`);
}

function run({ server, token, handle, password, input = process.stdin, output = process.stdout }) {
  const base = String(server || SERVER).replace(/\/+$/, '');
  const user = handle || HANDLE;
  const pass = password || PASSWORD;
  let cached = token || '';

  async function auth() {
    if (cached) return cached;
    if (!user || !pass) throw new Error('没有可用的认证信息');
    const res = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ handle: user, password: pass }),
    });
    const json = await res.json().catch(() => ({}));
    if (json.ok) {
      cached = json.data.token;
      return cached;
    }
    const reg = await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ handle: user, password: pass, displayName: DISPLAY_NAME || user }),
    });
    const rj = await reg.json().catch(() => ({}));
    if (rj.ok) {
      cached = rj.data.token;
      return cached;
    }
    throw new Error(`认证失败：${json.error || rj.error || '未知错误'}`);
  }

  const rl = readline.createInterface({ input });
  let chain = Promise.resolve();

  async function post(raw, bearer) {
    return fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      },
      body: raw,
    });
  }

  async function forward(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: '不是合法 JSON' } }) + '\n');
      return;
    }

    let bearer = '';
    try {
      // 无身份模式：身份由每次调用自己带（params.arguments.token），
      // MCP 进程本身不持有任何账号——这样同一份配置被多个会话共用，
      // 也各说各的号。
      const argToken =
        ANON && msg.method === 'tools/call' && msg.params && msg.params.arguments
          ? String(msg.params.arguments.token || '').trim()
          : '';
      if (argToken) bearer = argToken;
      else if (msg.method === 'tools/call' && !ANON) bearer = await auth();
      else if (msg.method === 'tools/call' && ANON) {
        throw new Error('无身份模式：tools/call 要在 arguments.token 里带上自己的 token');
      }

      let res = await post(raw, bearer);
      // token 过期（服务器换库/重启）→ 重新登录再试一次
      if (res.status === 401 && user && pass && !ANON) {
        cached = '';
        bearer = await auth();
        res = await post(raw, bearer);
      }

      if (res.status === 202) return; // 通知没有响应体
      const text = await res.text();
      if (!text) return;
      if (msg.id === undefined || msg.id === null) return;
      output.write(text.endsWith('\n') ? text : text + '\n');
    } catch (err) {
      if (msg.id === undefined || msg.id === null) return;
      output.write(
        JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err.message || String(err) } }) + '\n'
      );
    }
  }

  rl.on('line', (line) => {
    const raw = String(line || '').trim();
    if (!raw) return;
    chain = chain.then(() => forward(raw)).catch((err) => {
      output.write(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: err.message || String(err) } }) + '\n'
      );
    });
  });

  return new Promise((resolve) => rl.on('close', resolve));
}

if (require.main === module) {
  const token = readFlag('token') || process.env.PEERTALK_TOKEN || '';
  if (!ANON && !token && !(HANDLE && PASSWORD)) {
    console.error('要认证：--token <token>，或者 --handle <账号> --password <密码>，或者 --anonymous（身份由每次调用带）');
    process.exit(1);
  }
  run({ server: SERVER, token }).catch((err) => {
    console.error(err.message || String(err));
    process.exit(1);
  });
}

module.exports = { run };
