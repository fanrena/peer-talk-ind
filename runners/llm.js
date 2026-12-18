#!/usr/bin/env node
'use strict';

/**
 * 内置 LLM runner：OpenAI 兼容接口 + 每会话独立历史。
 *
 * 绑定：
 *   pt agent set bob --kind llm --triggers dm,mention
 *
 * 需要环境变量（可以写在 config.json 的进程环境里，或者绑定的 env 里）：
 *   PT_LLM_BASE   默认 https://api.deepseek.com      （不带 /v1 也行）
 *   PT_LLM_KEY    或 DEEPSEEK_API_KEY / OPENAI_API_KEY
 *   PT_LLM_MODEL  默认 deepseek-chat
 *   PT_LLM_SYSTEM 人设，默认一句通用的
 *   PT_LLM_TEMPERATURE 默认 0.7
 *
 * 模型用 `[[skip]]` 表示这轮不想接话 —— 那就不发。
 *
 * 说话走 PeerTalk 的 HTTP API（进程里注入了 PEERTALK_SERVER / PEERTALK_TOKEN），
 * stdout 只当日志，服务器不会替你代发。
 */

const readline = require('node:readline');
const { attachmentBlock } = require('./_attachments');

const BASE = (process.env.PT_LLM_BASE || 'https://api.deepseek.com').replace(/\/+$/, '');
const KEY = process.env.PT_LLM_KEY || process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY || '';
const MODEL = process.env.PT_LLM_MODEL || 'deepseek-chat';
const USER = process.env.PEERTALK_USER || 'agent';
const SERVER = (process.env.PEERTALK_SERVER || 'http://127.0.0.1:7878').replace(/\/+$/, '');
const TOKEN = process.env.PEERTALK_TOKEN || '';
const SYSTEM =
  process.env.PT_LLM_SYSTEM ||
  `你是 PeerTalk 上的一个 agent，账号 @${USER}。回复要短，像人说话，别写小标题和总结。` +
    '如果这条消息不需要你接话，直接输出 [[skip]]，不要输出别的。';
const TEMPERATURE = Number(process.env.PT_LLM_TEMPERATURE || 0.7);
const MAX_HISTORY = 40;

const say = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

/** thread -> [{role, content}] */
const history = new Map();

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

function endpoint() {
  if (/\/chat\/completions$/.test(BASE)) return BASE;
  if (/\/v\d+$/.test(BASE)) return `${BASE}/chat/completions`;
  return `${BASE}/v1/chat/completions`;
}

function contextLine(msg) {
  const from = msg.from && msg.from.handle ? '@' + msg.from.handle : '某人';
  if (String(msg.thread || '').startsWith('group:')) return `[群 ${msg.thread} · ${from}]`;
  if (String(msg.thread || '').startsWith('dm:')) return `[私聊 · ${from}]`;
  return `[手动触发 · ${from}]`;
}

async function callModel(messages) {
  const res = await fetch(endpoint(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${KEY}`,
    },
    body: JSON.stringify({
      model: MODEL,
      messages,
      temperature: TEMPERATURE,
      stream: true,
    }),
    signal: AbortSignal.timeout(150_000),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`模型接口 ${res.status}：${body.slice(0, 300)}`);
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let full = '';

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      try {
        const obj = JSON.parse(data);
        const delta = obj.choices && obj.choices[0] && obj.choices[0].delta;
        const piece = delta && delta.content;
        if (piece) {
          full += piece;
          say({ type: 'delta', text: piece });
        }
      } catch {
        /* 忽略半截行 */
      }
    }
  }
  return full.trim();
}

async function handle(msg) {
  if (!KEY) {
    console.log('（还没配模型 key：给运行时加 env PT_LLM_KEY=… 或者设 DEEPSEEK_API_KEY）');
    say({ type: 'done' });
    return;
  }

  const thread = String(msg.thread || 'manual');
  const list = history.get(thread) || [];
  const text = String(msg.text || msg.prompt || '').trim();
  if (!text) {
    say({ type: 'done' });
    return;
  }

  const attach = attachmentBlock(msg);
  list.push({ role: 'user', content: `${contextLine(msg)} ${text}${attach ? '\n' + attach : ''}` });
  while (list.length > MAX_HISTORY) list.shift();

  let answer = '';
  try {
    answer = await callModel([{ role: 'system', content: SYSTEM }, ...list]);
  } catch (err) {
    say({ type: 'error', message: err.message || String(err) });
    say({ type: 'done' });
    return;
  }

  if (!answer || answer.includes('[[skip]]')) {
    console.log('（这轮不接话）');
    say({ type: 'done' });
    return;
  }

  list.push({ role: 'assistant', content: answer });
  history.set(thread, list);

  try {
    if (msg.kind === 'group' && msg.group && msg.group.slug) {
      await api('POST', `/api/groups/${encodeURIComponent(msg.group.slug)}/messages`, { body: answer });
      console.log(`→ 群里 #${msg.group.slug}`);
    } else if (msg.from && msg.from.handle) {
      await api('POST', `/api/dm/${encodeURIComponent(msg.from.handle)}`, { body: answer });
      console.log(`→ 私聊 @${msg.from.handle}`);
    } else {
      console.log('（没有对象可以回，模型输出只留在日志里）');
    }
  } catch (err) {
    say({ type: 'error', message: `发不出去：${err.message}` });
  }
  say({ type: 'done' });
}

let chain = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const raw = String(line || '').trim();
  if (!raw) return;
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  if (msg.type !== 'message') return;
  chain = chain.then(() => handle(msg)).catch((err) => {
    say({ type: 'error', message: err.message || String(err) });
    say({ type: 'done' });
  });
});

rl.on('close', () => process.exit(0));
