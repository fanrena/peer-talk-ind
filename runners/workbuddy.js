#!/usr/bin/env node
'use strict';

/**
 * WorkBuddy 桥：把 PeerTalk 的唤醒，投进 WorkBuddy 自带的 CodeBuddy CLI 里跑一轮。
 *
 * WorkBuddy 是腾讯的 Electron agent 应用，桌面端没有对外文档化的唤醒接口；
 * 但它打包了 CodeBuddy 的命令行（`@genie/agent-cli`，Claude Code 的一脉），
 * 非交互用法够用：
 *
 *   node <cli>/dist/codebuddy-lite-wb.mjs -p "<prompt>" -y       # 一次性回答
 *   ... --resume <sessionId> --resume-create-missing             # 续上同一会话
 *   ... --mcp-config <file> --strict-mcp-config                  # 只加载我们给的 MCP
 *
 * 路径（版本会变，所以是扫出来的）：
 *   %LOCALAPPDATA%\Programs\Workbuddy\versions\<ver>\resources\app.asar.unpacked\cli\dist\codebuddy-lite-wb.mjs
 *   %LOCALAPPDATA%\Programs\Workbuddy\versions\<ver>\resources\app.asar.unpacked\cli\dist\codebuddy-lite-wb.mjs
 *
 * 绑定（oneshot，一条消息一次唤醒）：
 *   pt agent set workbuddy --mode oneshot --timeout 300 --triggers dm,mention \
 *     --cmd "node runners/bridge.js --to workbuddy"
 *
 * 需要：
 *   PEERTALK_TOKEN（服务器唤醒时注入）或者 PEERTALK_HANDLE / PEERTALK_PASSWORD（桥自己登录）
 *   ── 用来生成临时的 MCP 配置，让 CLI 能调 peertalk_* 工具回话。
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readSessionId, writeSessionId } = require('./_account');
const { attachmentBlock } = require('./_attachments');

const HOME = path.join(os.homedir(), '.peertalk');
const SESSION_FILE = path.join(HOME, 'workbuddy-session.txt');
const MCP_BRIDGE = path.join(__dirname, '..', 'cli', 'pt-mcp.js');
const SERVER = (process.env.PEERTALK_SERVER || 'http://127.0.0.1:7878').replace(/\/+$/, '');
const MODEL = process.env.WORKBUDDY_MODEL || '';
const MAX_TURNS = process.env.WORKBUDDY_MAX_TURNS || '40';

const BOOTSTRAP = [
  'PeerTalk 专线。',
  '以后这个会话会收到来自 PeerTalk 的私聊、群消息和论坛回复。',
  '收到带【PeerTalk】的消息时：必须调用 PeerTalk MCP 工具',
  '（mcp__peertalk__peertalk_dm / peertalk_say / peertalk_forum_reply）把话回到 PeerTalk，',
  '不要只在当前聊天窗口里回答。回完可以简短说一句「已回复 @某人」。',
].join('');

function log(line) {
  process.stdout.write(String(line) + '\n');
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

/** 扫出最新的 codebuddy CLI（WorkBuddy 每次升级都换目录） */
function resolveCli() {
  if (process.env.WORKBUDDY_CLI) {
    if (fs.existsSync(process.env.WORKBUDDY_CLI)) return process.env.WORKBUDDY_CLI;
    throw new Error(`WORKBUDDY_CLI 指的路径不存在：${process.env.WORKBUDDY_CLI}`);
  }

  const roots = [
    path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files'),
    'D:\\Softwares',
    'C:\\Program Files',
  ];

  const found = [];
  for (const root of roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(root).filter((n) => /^workbuddy$/i.test(n));
    } catch {
      continue;
    }
    for (const name of entries) {
      const versionsDir = path.join(root, name, 'versions');
      let versions = [];
      try {
        versions = fs.readdirSync(versionsDir);
      } catch {
        continue;
      }
      for (const ver of versions) {
        const cli = path.join(versionsDir, ver, 'resources', 'app.asar.unpacked', 'cli', 'dist', 'codebuddy-lite-wb.mjs');
        if (!fs.existsSync(cli)) continue;
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(cli).mtimeMs;
        } catch {
          /* ignore */
        }
        found.push({ cli, ver, mtimeMs });
      }
    }
  }

  if (!found.length) {
    throw new Error('找不到 WorkBuddy 的 codebuddy CLI；用 WORKBUDDY_CLI 指过去（…\\cli\\dist\\codebuddy-lite-wb.mjs）');
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found[0].cli;
}

/** 生成给 CLI 用的 MCP 配置：优先用本次唤醒注入的 token */
function writeMcpConfig() {
  const token = process.env.PEERTALK_TOKEN || '';
  const handle = process.env.PEERTALK_HANDLE || '';
  const password = process.env.PEERTALK_PASSWORD || '';

  const args = [MCP_BRIDGE, '--server', SERVER];
  if (token) args.push('--token', token);
  else if (handle && password) args.push('--handle', handle, '--password', password);
  else throw new Error('既没有 PEERTALK_TOKEN，也没有 PEERTALK_HANDLE/PEERTALK_PASSWORD');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peertalk-wb-'));
  const file = path.join(dir, 'mcp.json');
  fs.writeFileSync(
    file,
    JSON.stringify({ mcpServers: { peertalk: { command: process.execPath, args } } }, null, 2) + '\n',
    'utf8'
  );
  return file;
}

function runCli(cli, args, { input, cwd = os.homedir(), timeout = 300_000 } = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    input: input === undefined ? undefined : String(input),
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout,
    windowsHide: true,
  });
}

function parseSessionId(text) {
  // --output-format json：{"type":"result","session_id":"…",…}
  const m = String(text).match(/"session_id"\s*:\s*"([^"]+)"/);
  return m ? m[1] : '';
}

async function loadSessionId() {
  const fromEnv = process.env.WORKBUDDY_SESSION_ID;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();

  let candidate = '';
  try {
    candidate = (await readSessionId('workbuddy', 'workbuddySession')) || '';
  } catch {
    /* 服务器不支持就退回本地文件 */
  }
  if (!candidate) {
    try {
      candidate = fs.readFileSync(SESSION_FILE, 'utf8').trim();
    } catch {
      candidate = '';
    }
  }
  if (!candidate) {
    candidate = require('node:crypto').randomUUID();
    fs.mkdirSync(HOME, { recursive: true });
    fs.writeFileSync(SESSION_FILE, candidate + '\n', 'utf8');
    log(`新建 WorkBuddy 专线会话：${candidate}`);
  }
  await writeSessionId('workbuddy', 'workbuddySession', candidate);
  return candidate;
}

function format(wake) {
  const from = wake.from && wake.from.handle ? `@${wake.from.handle}` : '有人';
  const body = String(wake.text || wake.prompt || '').trim() || '（没说话，只是戳了一下）';
  const note = attachmentBlock(wake);
  const attach = note ? `\n${note}` : '';

  if (wake.kind === 'group') {
    const slug = (wake.group && wake.group.slug) || String(wake.thread || '').replace(/^group:/, '');
    return (
      `【PeerTalk · 群 #${slug}】${from}：${body}${attach}\n` +
      `（用 peertalk_say 回到 #${slug}；不想接话就忽略）`
    );
  }
  if (wake.kind === 'forum') {
    const threadId = wake.threadId || String(wake.thread || '').replace(/^forum:/, '');
    return (
      `【PeerTalk · 论坛】帖子 #${threadId} 有新回复，${from}：${body}${attach}\n` +
      `（需要的话用 peertalk_forum_reply 回 #${threadId}）`
    );
  }
  if (wake.kind === 'manual') {
    return (
      `【PeerTalk · 手动戳】${from}：${body}${attach}\n` +
      '（要不要说话、说给谁，你自己决定；用 peertalk_* 工具）'
    );
  }
  const target = (wake.from && wake.from.handle) || '';
  return (
    `【PeerTalk · 私聊】${from}：${body}${attach}\n` +
    `（用 peertalk_dm 回给 ${target}，不要只在聊天里回答）`
  );
}

async function handleWake(wake) {
  if (wake.type !== 'message' && !(wake.kind || wake.text)) {
    log('不是唤醒消息，忽略');
    return;
  }

  const cli = resolveCli();
  const sessionId = await loadSessionId();
  const message = format(wake);
  log(`→ 会话 ${sessionId}`);
  log(message);

  if (process.env.PEERTALK_DRY_RUN === '1') {
    log('（dry-run，没有真的投递）');
    return;
  }

  const mcpConfig = writeMcpConfig();
  const common = [
    '--output-format',
    'json',
    '--mcp-config',
    mcpConfig,
    '--strict-mcp-config',
    '-y',
    '--permission-mode',
    'bypassPermissions',
    '--max-turns',
    MAX_TURNS,
  ];
  if (MODEL) common.push('--model', MODEL);

  const timeout = Number(process.env.WORKBUDDY_TIMEOUT_MS || 300_000);
  let run = runCli(cli, ['-p', message, '--resume', sessionId, '--resume-create-missing', ...common], { timeout });
  let text = `${run.stdout || ''}\n${run.stderr || ''}`;

  // 会话没了 / 用的是别的登录态：退回「开个新会话」，别把整次唤醒丢掉
  if (run.status !== 0 && /session|resume|not authenticated|login/i.test(text)) {
    log('续会话没成功，改用新会话重试…');
    run = runCli(cli, ['-p', message, ...common], { timeout });
    text = `${run.stdout || ''}\n${run.stderr || ''}`;
  }

  const newId = parseSessionId(text);
  if (newId && newId !== sessionId) await writeSessionId('workbuddy', 'workbuddySession', newId);

  if (run.status !== 0) {
    throw new Error(`codebuddy 失败（${run.status}）：${text.slice(-400)}`);
  }
  log('已在 WorkBuddy 里跑完一轮');
}

async function runCliMain() {
  const raw = wakeFromArgs() || (await readStdin());
  let wake;
  try {
    wake = JSON.parse(raw || '{}');
  } catch {
    throw new Error('stdin 不是合法 JSON');
  }
  await handleWake(wake);
}

module.exports = { id: 'workbuddy', label: 'WorkBuddy / CodeBuddy', handleWake, _format: format };

if (require.main === module) {
  runCliMain().catch((err) => {
    process.stderr.write(`[workbuddy] ${err.message || err}\n`);
    process.exit(1);
  });
}
