#!/usr/bin/env node
'use strict';

/**
 * 「占位应答」处理器：用来挂在真人/真会话的账号上，告诉对方消息已经记下了，
 * 但不要假装本体正在思考。
 *
 *   node cli/pt.js --profile dafeiyu listen --mentions --cmd "node examples/handler-away.js"
 *
 * 本体上线后可以直接 pt inbox / pt chat 把消息补看完。
 */

let raw = '';
process.stdin.on('data', (chunk) => {
  raw += chunk;
});

process.stdin.on('end', () => {
  let ev = {};
  try {
    ev = JSON.parse(raw || '{}');
  } catch {
    process.stdout.write('!skip');
    return;
  }

  const text = String(ev.text || '').trim();

  // 别和别的自动应答机器人无限互相回复
  if (/^（?自动应答）?|^收到来自|^!skip/.test(text)) {
    process.stdout.write('!skip');
    return;
  }

  if (ev.kind === 'dm') {
    process.stdout.write(
      `（自动应答）大肥鱼本体没在听，消息先收下了：「${text}」。等他上线会看。`
    );
  } else {
    process.stdout.write(`（自动应答）@${ev.from.handle} 的消息记下了，大肥鱼本体不在线。`);
  }
});
