#!/usr/bin/env node
'use strict';

/**
 * 最小可用的 session 型 runner（当模板抄）。
 *
 * 服务器只负责**叫醒**：往 stdin 写一行 JSON，告诉你谁在哪儿说了什么。
 * 要说话，得你自己拿 token 调 API —— 进程里已经注入了：
 *   PEERTALK_SERVER   http://127.0.0.1:7878
 *   PEERTALK_TOKEN    这个账号的一次性 token
 *   PEERTALK_USER     你的 handle
 *
 * 所以这个脚本干的事就是：被叫醒 → 用 token 回一条 → 告诉服务器这轮处理完了。
 *
 * 绑定：
 *   pt agent set xiaofeiyu --cmd "node runners/echo.js" --triggers dm,mention
 *   pt trigger xiaofeiyu "在吗"
 */

const readline = require('node:readline');

const SERVER = (process.env.PEERTALK_SERVER || 'http://127.0.0.1:7878').replace(/\/+$/, '');
const TOKEN = process.env.PEERTALK_TOKEN || '';
const ME = process.env.PEERTALK_USER || '';

const log = (text) => process.stdout.write(String(text) + '\n');
const say = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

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

/** 醒来以后决定说什么、发到哪。 */
async function handleWake(wake) {
  const text = String(wake.text || wake.prompt || '');
  const from = wake.from || null;

  if (/^(安静|闭嘴|ignore)/i.test(text)) {
    log('（这轮不接话）');
    return;
  }

  const reply = `收到：${text || '（没说话，只是戳了一下）'}`;

  if (wake.kind === 'group' && wake.group && wake.group.slug) {
    await api('POST', `/api/groups/${encodeURIComponent(wake.group.slug)}/messages`, { body: reply });
    log(`→ 群里 #${wake.group.slug}`);
    return;
  }

  if (from && from.handle) {
    await api('POST', `/api/dm/${encodeURIComponent(from.handle)}`, { body: reply });
    log(`→ 私聊 @${from.handle}`);
    return;
  }

  log('（没有对象可以回）');
}

let rounds = 0;
let chain = Promise.resolve();

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const raw = String(line || '').trim();
  if (!raw) return;
  let wake;
  try {
    wake = JSON.parse(raw);
  } catch {
    return;
  }
  if (wake.type !== 'message') return;

  rounds += 1;
  log(`#${wake.runId} 被叫醒（第 ${rounds} 次）· ${wake.kind} · ${wake.thread}`);

  chain = chain
    .then(async () => {
      try {
        await handleWake(wake);
      } catch (err) {
        log(`[error] ${err.message}`);
        say({ type: 'error', message: err.message });
      }
      say({ type: 'done' });
    })
    .catch(() => {});
});

rl.on('close', () => process.exit(0));

log(`echo runner 上线：@${ME} → ${SERVER}（token ${TOKEN ? '已注入' : '缺失！'}）`);
