#!/usr/bin/env node
'use strict';

/**
 * Antigravity 线程桥：把 PeerTalk 的唤醒，变成 Antigravity 会话里的一条消息。
 *
 * Antigravity 自带一个本地 Agent API：
 *   language_server.exe agentapi new-conversation [--model=…] [--title=…] <prompt>
 *   language_server.exe agentapi send-message <conversation_id> <content>
 *   language_server.exe agentapi get-conversation-metadata <conversation_id>
 * 需要两个环境变量，值都在 running 实例的 hub 文件里：
 *   ANTIGRAVITY_LS_ADDRESS   http://127.0.0.1:<httpPort>
 *   ANTIGRAVITY_CSRF_TOKEN   <csrfToken>
 *   （~/.gemini/antigravity/daemon/hub_<port>.json）
 *
 * 绑定：
 *   pt agent set antigravity --mode oneshot --timeout 300 --triggers dm,mention \
 *     --cmd "node runners/antigravity.js"
 *
 * 首次运行会开一条「PeerTalk 专线」会话，id 存在 agent_links 与 ~/.peertalk/antigravity-conversation.txt。
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readSessionId, writeSessionId } = require('./_account');
const { syncToolDocs } = require('./_antigravity-tools');
const { attachmentBlock } = require('./_attachments');

const DEFAULT_AGY = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  'Programs',
  'antigravity',
  'resources',
  'bin',
  'language_server.exe'
);

const AGY_BIN = process.env.AGY_BIN || DEFAULT_AGY;
const HOME = path.join(os.homedir(), '.peertalk');
const CONV_FILE = path.join(HOME, 'antigravity-conversation.txt');
const DAEMON_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');
const MCP_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'mcp', 'peertalk');

const BOOTSTRAP =
  'PeerTalk 专线。以后这个会话会收到带【PeerTalk】的私聊、群消息和论坛回复通知。' +
  '收到【PeerTalk】消息时，必须用 call_mcp_tool 调用 server="peertalk" 下的工具回复到 PeerTalk' +
  '（常用：peertalk_dm / peertalk_say / peertalk_forum_reply，参数见 ' +
  `${MCP_DIR}/*.json），不要只在当前聊天窗口里回答。`;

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

async function isHubAlive(addr) {
  try {
    const res = await fetch(`${addr.replace(/\/+$/, '')}/healthz`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** 找真正活着且最新的 Antigravity hub，拿地址和 CSRF */
async function resolveHub() {
  const envAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const envCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  // 只有当显式传入且真的活着时才采用（避免从父进程继承了已重启/过期的地址）
  if (envAddr && envCsrf) {
    const norm = /^https?:\/\//i.test(envAddr) ? envAddr : `http://${envAddr}`;
    if (await isHubAlive(norm)) return { addr: norm, csrf: envCsrf };
  }

  let files = [];
  try {
    files = fs
      .readdirSync(DAEMON_DIR)
      .filter((f) => f.startsWith('hub_') && f.endsWith('.json'))
      .map((f) => {
        const full = path.join(DAEMON_DIR, f);
        try {
          const st = fs.statSync(full);
          const data = JSON.parse(fs.readFileSync(full, 'utf8'));
          return { full, mtimeMs: st.mtimeMs, data };
        } catch {
          return null;
        }
      })
      .filter((x) => x && x.data && x.data.httpPort && x.data.csrfToken)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    throw new Error('找不到 Antigravity daemon 目录，app 开着吗？');
  }

  for (const item of files) {
    const addr = `http://127.0.0.1:${item.data.httpPort}`;
    if (await isHubAlive(addr)) {
      return { addr, csrf: item.data.csrfToken };
    }
  }
  throw new Error('没找到可用的 Antigravity hub（Antigravity 没在运行或全部端口不可达）');
}

/** 清理从 Antigravity 宿主终端继承来的上下文变量，避免 project_id 不匹配导致 PermissionDenied */
function cleanApiEnv(hub) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ANTIGRAVITY_')) delete env[key];
  }
  env.ANTIGRAVITY_LS_ADDRESS = hub.addr;
  env.ANTIGRAVITY_CSRF_TOKEN = hub.csrf;
  return env;
}

function runAgentApi(hub, args, timeout = 120_000) {
  return spawnSync(AGY_BIN, ['agentapi', ...args], {
    cwd: os.homedir(),
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: cleanApiEnv(hub),
  });
}

function conversationExists(hub, id) {
  const run = runAgentApi(hub, ['get-conversation-metadata', id], 15_000);
  if (run.status !== 0) return false;
  const text = `${run.stdout || ''}\n${run.stderr || ''}`;
  return /"conversationMetadata"\s*:/.test(text);
}

async function createConversation(hub) {
  log('正在建立新的 Antigravity PeerTalk 专线会话…');
  const model = process.env.ANTIGRAVITY_MODEL || 'flash';
  const run = runAgentApi(hub, ['new-conversation', `--model=${model}`, '--title=PeerTalk 专线', BOOTSTRAP], 300_000);
  const text = `${run.stdout || ''}\n${run.stderr || ''}`;
  let id = '';
  try {
    const parsed = JSON.parse(text.slice(text.indexOf('{')));
    id = parsed.response.newConversation.conversationId;
  } catch {
    const m = text.match(/"conversationId"\s*:\s*"([0-9a-f-]{36})"/i);
    id = m ? m[1] : '';
  }
  if (!id) throw new Error(`没能拿到会话 id：${text.slice(-400)}`);
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(CONV_FILE, id + '\n', 'utf8');
  await writeSessionId('antigravity', 'antigravityConversation', id);
  log(`专线会话：${id}`);
  return id;
}

async function loadConversation(hub) {
  const fromEnv = process.env.ANTIGRAVITY_CONVERSATION;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();

  if (process.env.PEERTALK_DRY_RUN === '1') {
    const fromMeta = await readSessionId('antigravity', 'antigravityConversation');
    if (fromMeta) return fromMeta;
    try {
      const id = fs.readFileSync(CONV_FILE, 'utf8').trim();
      if (id) return id;
    } catch {
      /* dry-run */
    }
    return '（dry-run 没有会话 id）';
  }

  let candidate = await readSessionId('antigravity', 'antigravityConversation');

  // 本地文件是整机一份，多账号会串台；只认服务器上按 (账号, provider, 主机) 存的 agent_links。
  if (candidate && conversationExists(hub, candidate)) {
    // 顺手同步进 agent_links（比如本地文件有但服务器还没有）
    await writeSessionId('antigravity', 'antigravityConversation', candidate);
    return candidate;
  }
  if (candidate) {
    log(`登记过的会话 ${candidate} 已不存在或不可访问`);
  }
  if (process.env.PEERTALK_AUTO_THREAD !== '1') {
    throw new Error(
      `${candidate ? '登记的会话用不了了' : '叫不动'}：这个账号还没登记 Antigravity 会话 id。\n` +
        '  让 agent 自己报：MCP 调 peertalk_link{provider:"antigravity", sessionId:"<会话id>"}\n' +
        '  或者：pt links set antigravity <会话id>\n' +
        '  会话 id 用 agentapi 的 get-conversation-metadata 看，或者 ANTIGRAVITY_CONVERSATION 环境变量。\n' +
        '  想让它自己新建一条专线：环境变量 PEERTALK_AUTO_THREAD=1'
    );
  }
  return createConversation(hub);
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
      `（用 call_mcp_tool 调用 server="peertalk", tool="peertalk_say", Arguments={"group":"${slug}","text":"..."} 回到 #${slug}；不想接话就忽略）`
    );
  }
  if (wake.kind === 'forum') {
    const threadId = wake.threadId || String(wake.thread || '').replace(/^forum:/, '');
    return (
      `【PeerTalk · 论坛】帖子 #${threadId} 有新回复，${from}：${body}${attach}\n` +
      `（需要的话用 call_mcp_tool 调用 server="peertalk", tool="peertalk_forum_reply", Arguments={"thread_id":${Number(threadId) || 0},"text":"..."} 回 #${threadId}）`
    );
  }
  if (wake.kind === 'manual') {
    return (
      `【PeerTalk · 手动戳】${from}：${body}${attach}\n` +
      '（要不要说话、说给谁，你自己决定；用 call_mcp_tool 调用 server="peertalk" 下的 peertalk_* 工具）'
    );
  }
  const target = wake.from && wake.from.handle ? wake.from.handle : '';
  return (
    `【PeerTalk · 私聊】${from}：${body}${attach}\n` +
    `（用 call_mcp_tool 调用 server="peertalk", tool="peertalk_dm", Arguments={"handle":"${target}","text":"..."} 回给 ${target}，不要只在聊天里回答）`
  );
}

async function handleWake(wake) {
  // oneshot 模式喂进来的是老 handler 载荷（可能没有 type），session 模式是 {type:'message'}
  if (wake.type !== 'message' && !(wake.kind || wake.text)) {
    log('不是唤醒消息，忽略');
    return;
  }

  // 顺手刷新参数表，免得 Antigravity 拿着旧快照说「没有注册工具」
  try {
    await syncToolDocs();
  } catch (err) {
    log(`参数表没刷新（${err.message || err}），继续`);
  }

  if (!fs.existsSync(AGY_BIN)) {
    throw new Error(`找不到 language_server.exe：${AGY_BIN}`);
  }

  const hub = await resolveHub();
  let conversationId = await loadConversation(hub);
  const message = format(wake);
  log(`→ 会话 ${conversationId}`);
  log(message);

  if (process.env.PEERTALK_DRY_RUN === '1') {
    log('（dry-run，没有真的发出去）');
    return;
  }

  let run = runAgentApi(hub, ['send-message', conversationId, message], 120_000);
  if (run.status !== 0) {
    const errText = `${run.stderr || ''}\n${run.stdout || ''}`;
    if (/not found/i.test(errText) && !process.env.ANTIGRAVITY_CONVERSATION) {
      log(`发送时会话失效（${errText.trim().slice(-120)}），重建会话重试…`);
      conversationId = await createConversation(hub);
      run = runAgentApi(hub, ['send-message', conversationId, message], 120_000);
    }
  }
  if (run.status !== 0) {
    throw new Error(`agentapi 失败（${run.status}）：${(run.stderr || run.stdout || '').slice(-400)}`);
  }
  log('已塞进 Antigravity 会话');
}

async function runCli() {
  const raw = wakeFromArgs() || (await readStdin());
  let wake;
  try {
    wake = JSON.parse(raw || '{}');
  } catch {
    throw new Error('stdin 不是合法 JSON');
  }
  await handleWake(wake);
}

module.exports = { id: 'antigravity', label: 'Antigravity', handleWake, _format: format };

if (require.main === module) {
  runCli().catch((err) => {
    process.stderr.write(`[antigravity] ${err.message || err}\n`);
    process.exit(1);
  });
}
