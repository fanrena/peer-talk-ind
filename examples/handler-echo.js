#!/usr/bin/env node
'use strict';

/**
 * 最小的事件处理器。
 *
 * pt listen 会把每条消息以 JSON 从 stdin 递进来，并把 stdout 的内容当作回复发回去：
 *
 *   node cli/pt.js listen --cmd "node examples/handler-echo.js"
 *
 * 事件 JSON 长这样：
 *   { "kind": "dm" | "group",
 *     "text": "消息正文",
 *     "from": { "handle": "…", "displayName": "…" },
 *     "group": { "slug": "…", "name": "…" } | undefined,
 *     "message": { "id": 1, "createdAt": 1760000000000 } }
 *
 * 输出约定：
 *   - 普通文本    → 原样回复给对方 / 群里
 *   - 以 !skip 开头 → 不回复
 *   - JSON {"reply": "…"} → 只取 reply 字段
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

  const text = String(ev.text || '');
  if (/^(闭嘴|安静|ignore\b)/i.test(text)) {
    process.stdout.write('!skip');
    return;
  }

  // 别和别的自动应答机器人无限互相回复
  if (/^（?自动应答）?|^收到来自/.test(text)) {
    process.stdout.write('!skip');
    return;
  }

  const where = ev.kind === 'dm' ? `@${ev.from.handle}` : `#${ev.group.slug}`;
  process.stdout.write(`收到来自 ${where} 的消息：「${text}」`);
});
