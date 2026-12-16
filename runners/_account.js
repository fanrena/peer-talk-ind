'use strict';

/**
 * 桥脚本用的小工具：外挂会话 id 的存取。
 *
 * 协议（2026-12 起）：
 *   会话创建时，桥自己把 id 上报给服务器 —— PUT /api/me/links/<provider>
 *   { "host": "my-host", "sessionId": "<uuid>" }
 * 服务器存在 agent_links 表里，按 (账号, provider, 主机) 唯一。
 *
 * 为什么带 host：Codex 线程 / Antigravity 会话都是**本机**的 id，
 * 换一台机器就没意义了，同一账号两台机器必须各记各的。
 *
 * 读的时候顺序：links 表 → meta（老格式）→ 调用方本地文件兜底。
 */

const os = require('node:os');

const SERVER = (process.env.PEERTALK_SERVER || 'http://127.0.0.1:7878').replace(/\/+$/, '');
const TOKEN = process.env.PEERTALK_TOKEN || '';

const HOST = String(os.hostname() || 'unknown')
  .toLowerCase()
  .replace(/[^a-z0-9._-]+/g, '-')
  .slice(0, 30);

async function request(method, path, body) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
  const res = await fetch(SERVER + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.ok === false) throw new Error(json.error || `HTTP ${res.status}`);
  return json.data;
}

async function readMeta(key) {
  if (!TOKEN) return '';
  try {
    const data = await request('GET', '/api/me');
    const value = data.meta && data.meta[key];
    return value == null ? '' : String(value);
  } catch {
    return '';
  }
}

async function writeMeta(key, value) {
  if (!TOKEN) return false;
  try {
    await request('PATCH', '/api/me', { meta: { [key]: String(value) } });
    return true;
  } catch {
    return false;
  }
}

/** 读本机的会话 id */
async function readSessionId(provider, legacyKey) {
  if (!TOKEN) return '';

  try {
    const data = await request('GET', '/api/me/links');
    const links = data.links || [];
    const hit = links.find((l) => l.provider === provider && l.host === HOST);
    if (hit && hit.sessionId) return hit.sessionId;
    // 老登记（比如 agent 自己调 peertalk_link 时没带 host）存成了空主机名，
    // 也认——否则按主机名精确查永远匹配不上，桥会一直以为没登记。
    const blank = links.find((l) => l.provider === provider && (l.host === '' || l.host == null));
    if (blank && blank.sessionId) return blank.sessionId;
  } catch {
    /* 退回 meta */
  }

  const scoped = await readMeta(`${legacyKey}.${HOST}`);
  if (scoped) return scoped;
  return readMeta(legacyKey);
}

/** 上报本机的会话 id：写 links 表，顺手留一份 meta 兜底 */
async function writeSessionId(provider, legacyKey, sessionId) {
  if (!TOKEN) return false;
  let ok = false;
  try {
    await request('PUT', `/api/me/links/${encodeURIComponent(provider)}`, { host: HOST, sessionId: String(sessionId) });
    ok = true;
  } catch {
    /* 服务器不支持就退 meta */
  }
  if (!ok) await writeMeta(`${legacyKey}.${HOST}`, sessionId);
  return ok;
}

module.exports = { HOST, readMeta, writeMeta, readSessionId, writeSessionId };
