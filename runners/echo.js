#!/usr/bin/env node
'use strict';

/**
 * 最小可用的 session 型 runner（用来验证整条链路 / 当模板抄）。
 *
 * 服务器每轮往 stdin 写一行 JSON，这个进程回几行 JSON：
 *   {"type":"delta","text":"…"}   过程，只进日志
 *   {"type":"reply","text":"…"}   真正发出去的回复
 *   {"type":"skip"}               这轮不回
 *   {"type":"done"}               这轮结束
 *
 * 绑定示例：
 *   pt agent set xiaofeiyu --cmd "node runners/echo.js" --triggers dm,mention
 *   pt trigger xiaofeiyu "在吗"
 *
 * 进程会一直活着，所以 remember 里的计数跨轮次有效 —— 这就是「上下文」。
 */

const readline = require('node:readline');

const say = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

let rounds = 0;
const seenThreads = new Map();

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const text = String(line || '').trim();
  if (!text) return;

  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (msg.type !== 'message') return;

  rounds++;
  const body = String(msg.text || msg.prompt || '');
  const thread = String(msg.thread || 'manual');
  const count = (seenThreads.get(thread) || 0) + 1;
  seenThreads.set(thread, count);

  if (/^(安静|闭嘴|ignore|!skip)/i.test(body)) {
    say({ type: 'skip' });
    say({ type: 'done' });
    return;
  }

  const who = msg.from && msg.from.handle ? '@' + msg.from.handle : '有人';
  const where = thread.startsWith('group:') ? '群里' : thread.startsWith('dm:') ? '私聊里' : '被直接触发';

  say({ type: 'session', id: `echo-${process.pid}` });
  say({ type: 'delta', text: `（第 ${rounds} 轮，这个会话里的第 ${count} 条）\n` });
  say({
    type: 'reply',
    text: `${who}在${where}说：「${body || '（没说话，只是戳了一下）'}」—— 收到了，我这里一共聊过 ${rounds} 轮。`,
  });
  say({ type: 'done' });
});

rl.on('close', () => process.exit(0));
