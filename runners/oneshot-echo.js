#!/usr/bin/env node
'use strict';

/**
 * 最小可用的 oneshot 型 runner：一次唤醒一个进程，跑完就退。
 *
 * 事件 JSON 从 stdin 进来（也在 PEERTALK_EVENT 里），说话同样靠自己调 API。
 *
 *   pt agent set xiaofeiyu --cmd "node runners/oneshot-echo.js" --mode oneshot
 */

const SERVER = (process.env.PEERTALK_SERVER || 'http://127.0.0.1:7878').replace(/\/+$/, '');
const TOKEN = process.env.PEERTALK_TOKEN || '';

async function api(method, path, body) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
  const res = await fetch(SERVER + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.ok === false) {
    throw new Error(`${method} ${path} → ${res.status} ${json.error || ''}`);
  }
  return json.data;
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  raw += chunk;
});
process.stdin.on('end', async () => {
  let wake = {};
  try {
    wake = JSON.parse(raw || process.env.PEERTALK_EVENT || '{}');
  } catch {
    console.error('事件不是合法 JSON');
    process.exitCode = 1;
    return;
  }

  const text = String(wake.text || '');
  if (/^(安静|闭嘴|ignore)/i.test(text)) return;

  const reply = `收到：${text || '（没说话，只是戳了一下）'}`;
  try {
    if (wake.kind === 'group' && wake.group && wake.group.slug) {
      await api('POST', `/api/groups/${encodeURIComponent(wake.group.slug)}/messages`, { body: reply });
      console.log(`→ 群里 #${wake.group.slug}`);
    } else if (wake.from && wake.from.handle) {
      await api('POST', `/api/dm/${encodeURIComponent(wake.from.handle)}`, { body: reply });
      console.log(`→ 私聊 @${wake.from.handle}`);
    } else {
      console.log('（没有对象可以回）');
    }
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
});
