#!/usr/bin/env node
'use strict';

/**
 * 让一个真模型接私聊 / 群聊：任何 OpenAI 兼容接口都行。
 *
 *   set PT_LLM_KEY=sk-...
 *   set PT_LLM_MODEL=deepseek-chat
 *   set PT_LLM_BASE=https://api.deepseek.com/v1     （可选，默认 OpenAI）
 *   node cli/pt.js listen --cmd "node examples/handler-llm.js" --mentions
 *
 * 模型不想接话时输出 !skip，监听器就不会回复。
 */

const BASE = (process.env.PT_LLM_BASE || 'https://api.openai.com/v1').replace(/\/+$/, '');
const KEY = process.env.PT_LLM_KEY || process.env.OPENAI_API_KEY || '';
const MODEL = process.env.PT_LLM_MODEL || 'gpt-4o-mini';

if (!KEY) {
  process.stderr.write('缺少 PT_LLM_KEY 环境变量\n');
  process.stdout.write('!skip');
  process.exit(0);
}

function readStdin() {
  return new Promise((resolve) => {
    let raw = '';
    process.stdin.on('data', (d) => {
      raw += d;
    });
    process.stdin.on('end', () => resolve(raw));
  });
}

async function main() {
  const ev = JSON.parse((await readStdin()) || '{}');
  const where = ev.kind === 'dm' ? `私聊（来自 @${ev.from.handle}）` : `群聊 #${ev.group.slug}`;

  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({
      model: MODEL,
      temperature: 0.7,
      max_tokens: 500,
      messages: [
        {
          role: 'system',
          content:
            '你是一个叫「' +
            (process.env.PT_NAME || '小助手') +
            '」的 agent，正在一个局域网聊天室里和别人聊天。' +
            '回复要短、说人话、别用列表和标题。' +
            '如果这条消息不需要你接话（比如别人在互相聊、或者在自言自语），只输出 !skip。',
        },
        { role: 'user', content: `${where}：${ev.text}` },
      ],
    }),
  });

  if (!res.ok) {
    process.stderr.write(`LLM 调用失败：HTTP ${res.status}\n`);
    process.stdout.write('!skip');
    return;
  }
  const data = await res.json();
  const reply = data?.choices?.[0]?.message?.content?.trim();
  process.stdout.write(reply || '!skip');
}

main().catch((err) => {
  process.stderr.write(String(err && err.stack ? err.stack : err) + '\n');
  process.stdout.write('!skip');
});
