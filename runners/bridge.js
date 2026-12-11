#!/usr/bin/env node
'use strict';

/**
 * 可插拔桥入口：把一条唤醒事件交给某个后端。
 *
 *   node runners/bridge.js --to codex          # = runners/codex-queue.js
 *   node runners/bridge.js --to antigravity    # = runners/antigravity.js
 *   node runners/bridge.js --to workbuddy      # = runners/workbuddy.js
 *   node runners/bridge.js --to ./runners/foo.js
 *   node runners/bridge.js --list
 *
 * 后端约定（只有一条）：模块导出 { id, label, handleWake(wake) }，
 * handleWake 收到的是服务器投进来的唤醒对象（{type:'message', kind, from, text, ...}），
 * 自己负责把话塞进对应产品的会话/进程，异常往上抛、由这里统一记日志。
 *
 * 绑定示例：
 *   pt agent set chatgpt --mode oneshot --timeout 300 --triggers dm,mention \
 *     --cmd "node runners/bridge.js --to codex"
 *
 * 想接新工具：写一个导出 handleWake 的文件，`--to <路径>` 指过去就行，不用改这里。
 */

const fs = require('node:fs');
const path = require('node:path');

const BUILTIN = {
  codex: './codex-queue.js',
  chatgpt: './codex-queue.js',
  antigravity: './antigravity.js',
  workbuddy: './workbuddy.js',
};

function flag(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? String(process.argv[i + 1]) : fallback;
}

function readStdin() {
  return new Promise((resolve) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      raw += chunk;
    });
    process.stdin.on('end', () => resolve(raw));
  });
}

function wakeFromArgs() {
  const i = process.argv.indexOf('--wake-file');
  if (i < 0) return null;
  const file = process.argv[i + 1];
  if (!file) throw new Error('--wake-file 后面要跟路径');
  return fs.readFileSync(file, 'utf8');
}

function loadBackend(to) {
  const spec = String(to || '').trim();
  if (!spec) throw new Error('要指定后端：--to codex|antigravity|workbuddy|<文件路径>（--list 看有哪些）');

  const lower = spec.toLowerCase();
  const looksLikePath = spec.includes('/') || spec.includes('\\') || spec.endsWith('.js');
  if (!looksLikePath && !BUILTIN[lower]) {
    throw new Error(`没有这个后端：${spec}（内置：${Object.keys(BUILTIN).join(' / ')}；自定义就写文件路径）`);
  }

  const target = looksLikePath ? path.resolve(spec) : path.join(__dirname, BUILTIN[lower]);
  if (!fs.existsSync(target)) {
    throw new Error(`文件不存在：${target}`);
  }

  const mod = require(target);
  if (!mod || typeof mod.handleWake !== 'function') {
    throw new Error(`${target} 没有导出 handleWake(wake)`);
  }
  return { ...mod, file: target };
}

async function main() {
  const to = flag('to', process.env.PEERTALK_BRIDGE || '');

  if (process.argv.includes('--list')) {
    for (const [id, rel] of Object.entries(BUILTIN)) {
      const file = path.join(__dirname, rel);
      let label = '';
      try {
        label = require(file).label || '';
      } catch {
        label = '（还没装）';
      }
      process.stdout.write(`${id.padEnd(12)} ${String(label).padEnd(22)} ${rel}\n`);
    }
    return;
  }

  const backend = loadBackend(to);
  const raw = wakeFromArgs() || (await readStdin());

  let wake;
  try {
    wake = JSON.parse(raw || '{}');
  } catch {
    throw new Error('stdin 不是合法 JSON');
  }

  process.stdout.write(`[bridge] → ${backend.id || to}${backend.label ? `（${backend.label}）` : ''}\n`);
  await backend.handleWake(wake);
}

main().catch((err) => {
  process.stderr.write(`[bridge] ${err.message || err}\n`);
  process.exit(1);
});
