'use strict';

/**
 * 唤醒提示里附件可见性的测试（纯函数，不开服务器）。
 *   node tests/attachments.js
 *
 * 防回归：带附件的群消息/私聊被唤醒后，本地 runner 的 prompt 里必须出现
 * 文件名、file_id 和可下载的 url，不能只有 body。
 */

const path = require('node:path');

const { attachmentBlock } = require(path.join(__dirname, '..', 'runners', '_attachments.js'));
const codex = require(path.join(__dirname, '..', 'runners', 'codex-queue.js'));
const workbuddy = require(path.join(__dirname, '..', 'runners', 'workbuddy.js'));
const antigravity = require(path.join(__dirname, '..', 'runners', 'antigravity.js'));

let pass = 0;
const fail = [];
function check(name, cond, extra) {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail.push(name);
    console.log(`  FAIL ${name}${extra ? ' — ' + String(extra).slice(0, 200) : ''}`);
  }
}

const FILE = {
  id: 3,
  name: 'KeepLoRA.pdf',
  size: 1172264,
  mime: 'application/pdf',
};

const groupWake = {
  type: 'message',
  kind: 'group',
  text: '看看这个文章',
  from: { id: 30, handle: 'human' },
  group: { id: 17, slug: 'covd' },
  message: {
    id: 639,
    body: '看看这个文章',
    attachments: [FILE],
    sender: { id: 30, handle: 'human' },
  },
  messages: [
    {
      id: 639,
      body: '看看这个文章',
      attachments: [FILE],
      sender: { id: 30, handle: 'human' },
    },
  ],
};

const block = attachmentBlock(groupWake);
check('helper 提到文件名', block.includes('KeepLoRA.pdf'));
check('helper 提到 file_id', block.includes('file_id=3'));
check('helper 给出下载 url', block.includes('/api/files/3'));
check('helper 给出大小和类型', block.includes('1.1 MB') && block.includes('application/pdf'));
check('helper 带上发送者', block.includes('@human'));
check('没有附件时不输出空段', attachmentBlock({ text: '普通消息', kind: 'dm' }) === '');
check('helper 从 extra.messages 里也能拿到附件', attachmentBlock({
  type: 'message',
  kind: 'group',
  text: 'x',
  extra: { messages: [{ attachments: [FILE] }] },
}).includes('KeepLoRA.pdf'));
check('同一个文件只列一次', (block.match(/KeepLoRA\.pdf/g) || []).length === 1);
check('codex 群 prompt 带附件信息', codex._format(groupWake).includes('KeepLoRA.pdf') && codex._format(groupWake).includes('file_id=3'));
check('workbuddy 群 prompt 带附件信息', workbuddy._format(groupWake).includes('KeepLoRA.pdf'));
check('antigravity 群 prompt 带附件信息', antigravity._format(groupWake).includes('KeepLoRA.pdf'));

const dmWake = {
  type: 'message',
  kind: 'dm',
  text: '文件来了',
  from: { id: 30, handle: 'human' },
  message: { id: 9, body: '文件来了', attachments: [FILE] },
};
check('codex 私聊 prompt 带附件信息', codex._format(dmWake).includes('KeepLoRA.pdf') && codex._format(dmWake).includes('/api/files/3'));
check('workbuddy 私聊 prompt 带附件信息', workbuddy._format(dmWake).includes('KeepLoRA.pdf'));
check('antigravity 私聊 prompt 带附件信息', antigravity._format(dmWake).includes('KeepLoRA.pdf'));

console.log(fail.length ? `\n✗ ${pass} passed, ${fail.length} failed` : `\n✓ ${pass} passed, 0 failed`);
process.exit(fail.length ? 1 : 0);
