#!/usr/bin/env node
'use strict';

/**
 * Codex / ChatGPT 线程桥：把 PeerTalk 的唤醒，投递进 ChatGPT 桌面应用的指定线程并触发回复。
 *
 * 为什么不能只靠 `codex queue`：
 *   Windows 版 ChatGPT 桌面应用私下用 stdio 拉起 `codex app-server`，只有 UI 当前正在打开
 *   某个线程时才会订阅该线程的队列（`observeQueuedMessages`）。一旦切到别的线程或缩进托盘，
 *   `codex queue` 写进 `queue_1.sqlite` 的消息就会一直滞留不被消费。
 *
 * 所以这里的策略是：
 *   1. 优先用 `codex exec resume --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox <id> -`
 *      直接在该线程跑一轮 —— 模型能调 `mcp__peertalk__*` 工具把话发回 PeerTalk，同时把完整对话
 *      写回同一份 rollout 文件和 SQLite，ChatGPT 桌面应用打开该线程就能看到记录。
 *   2. 如果该线程此刻正被 ChatGPT 桌面应用打开并持有写入锁（`already has an active writer`），
 *      短暂重试一次；仍被持有则回退到 `codex queue --thread <id> --message …`，由打开中的桌面端消费。
 *
 * 绑定（oneshot，一条消息一次唤醒）：
 *   pt agent set chatgpt --mode oneshot --timeout 300 --triggers dm,mention,group \
 *     --cmd "node runners/codex-queue.js"
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { readSessionId, writeSessionId } = require('./_account');
const { attachmentBlock } = require('./_attachments');

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const HOME = path.join(os.homedir(), '.peertalk');
const THREAD_FILE = path.join(HOME, 'codex-thread.txt');

const BOOTSTRAP = [
  'PeerTalk 专线。',
  '以后这个线程会收到来自 PeerTalk 的私聊、群消息和论坛回复。',
  '收到带【PeerTalk】的消息时：必须调用 PeerTalk MCP 工具（mcp__peertalk__peertalk_dm / peertalk_say / peertalk_forum_reply）回复到 PeerTalk，',
  '不要只在当前聊天窗口里回答。回完可以简短说一句「已回复 @某人」。',
].join('');

function log(line) {
  process.stdout.write(String(line) + '\n');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

/** 调试用：node runners/codex-queue.js --wake-file wake.json */
function wakeFromArgs() {
  const i = process.argv.indexOf('--wake-file');
  if (i < 0) return null;
  const file = process.argv[i + 1];
  if (!file) throw new Error('--wake-file 后面要跟路径');
  return fs.readFileSync(file, 'utf8');
}

/**
 * 自动查找当前的 codex.exe。
 *
 * WindowsApps 这个目录普通用户**列举不了**（拒绝访问），所以别指望 readdir 扫版本号；
 * 但 ChatGPT 桌面应用会把当前安装路径写进 ~/.codex/config.toml（mcp_servers 那段），
 * 从那儿把包名抠出来再拼 codex.exe，版本升级也不会失效。
 */
function resolveCodexBin() {
  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) {
    return process.env.CODEX_BIN;
  }

  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const winApps = path.join(programFiles, 'WindowsApps');
  const tryExe = (exe) => (exe && fs.existsSync(exe) ? exe : '');

  // 1) 从 codex 自己的配置里找安装包名
  try {
    const config = fs.readFileSync(path.join(CODEX_HOME, 'config.toml'), 'utf8');
    const pkgs = [...config.matchAll(/OpenAI\.Codex_[0-9.]+_[a-z0-9]+__[a-z0-9]+/gi)].map((m) => m[0]);
    for (const pkg of new Set(pkgs)) {
      const exe = tryExe(path.join(winApps, pkg, 'app', 'resources', 'codex.exe'));
      if (exe) return exe;
    }
  } catch {
    /* 没配置或读不到，继续往下试 */
  }

  // 2) 能列举就列举（管理员/开发环境有时候可以）
  try {
    const candidates = fs
      .readdirSync(winApps)
      .filter((name) => /^OpenAI\.Codex_/i.test(name))
      .map((name) => path.join(winApps, name, 'app', 'resources', 'codex.exe'))
      .filter((exe) => fs.existsSync(exe))
      .map((exe) => ({ exe, mtimeMs: fs.statSync(exe).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (candidates.length) return candidates[0].exe;
  } catch {
    /* 无权枚举 WindowsApps 或非 Windows */
  }

  // 3) PATH 上有没有
  try {
    const where = spawnSync('where', ['codex'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const first = String(where.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
    const exe = tryExe(first);
    if (exe) return exe;
  } catch {
    /* ignore */
  }

  return 'codex';
}

function resolveThreadCwd(threadId) {
  const stateDb = path.join(CODEX_HOME, 'state_5.sqlite');
  if (threadId && fs.existsSync(stateDb)) {
    let db;
    try {
      db = new DatabaseSync(stateDb, { readOnly: true });
      const row = db.prepare('SELECT cwd FROM threads WHERE id = ?').get(threadId);
      if (row && row.cwd) {
        const clean = String(row.cwd).replace(/^\\\\\?\\/, '');
        if (fs.existsSync(clean)) return clean;
      }
    } catch {
      /* 读不到就退回 home */
    } finally {
      try {
        if (db) db.close();
      } catch {
        /* ignore */
      }
    }
  }
  return os.homedir();
}

function runCodex(bin, args, { input, cwd = os.homedir(), timeout = 240_000 } = {}) {
  return spawnSync(bin, args, {
    cwd,
    input: input === undefined ? undefined : String(input),
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout,
    windowsHide: true,
  });
}

function threadExistsInState(threadId) {
  const stateDb = path.join(CODEX_HOME, 'state_5.sqlite');
  if (!threadId || !fs.existsSync(stateDb)) return true; // 没法查就先相信它
  let db;
  try {
    db = new DatabaseSync(stateDb, { readOnly: true });
    const row = db.prepare('SELECT id, archived FROM threads WHERE id = ?').get(threadId);
    return Boolean(row && !row.archived);
  } catch {
    return true;
  } finally {
    try {
      if (db) db.close();
    } catch {
      /* ignore */
    }
  }
}

async function createThread(bin) {
  log('正在建立新的 Codex PeerTalk 专线线程…');
  const run = runCodex(
    bin,
    ['exec', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-'],
    { input: BOOTSTRAP, cwd: os.homedir(), timeout: 300_000 }
  );
  const text = `${run.stdout || ''}\n${run.stderr || ''}`;
  const match = text.match(/session id:\s*([0-9a-f-]{36})/i);
  if (!match) {
    throw new Error(`没能从 codex exec 输出里拿到 session id：${text.slice(-500)}`);
  }
  const id = match[1];
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(THREAD_FILE, id + '\n', 'utf8');
  await writeSessionId('codex', 'codexThread', id);
  log(`专线线程：${id}`);
  return id;
}

/** 这个账号还没登记线程时的说法：把「怎么登记」直接写进报错里。 */
function missingThreadError(why) {
  return new Error(
    `${why}：这个账号还没登记 Codex 线程 id。\n` +
      '  让 agent 自己报：MCP 调 peertalk_link{provider:"codex", sessionId:"<线程id>"}\n' +
      '  或者：pt links set codex <线程id>\n' +
      '  线程 id 在 ChatGPT 桌面里打开会话就能看到；也可以从 ~/.codex/sessions/<日期>/rollout-<时间>-<id>.jsonl 的文件名里取。\n' +
      '  想让它自己新建一条专线（不进桌面列表）：环境变量 PEERTALK_AUTO_THREAD=1'
  );
}

async function loadThreadId(bin) {
  const fromEnv = process.env.CODEX_THREAD_ID;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();

  const allowNew = process.env.PEERTALK_AUTO_THREAD === '1';

  if (process.env.PEERTALK_DRY_RUN === '1') {
    const fromMeta = await readSessionId('codex', 'codexThread');
    if (fromMeta) return fromMeta;
    try {
      const id = fs.readFileSync(THREAD_FILE, 'utf8').trim();
      if (id) return id;
    } catch {
      /* dry-run */
    }
    return '（dry-run 没有线程 id）';
  }

  let candidate = await readSessionId('codex', 'codexThread');

  // 以前会把 id 落在 ~/.peertalk/codex-thread.txt，但那是**整台机器一份**，
  // 同一台机器上多个账号会互相串台（A 号的文件被 B 号捡去用）。现在只认服务器上的
  // agent_links（按账号+主机分开），本地文件彻底不用了。
  if (candidate && threadExistsInState(candidate)) {
    await writeSessionId('codex', 'codexThread', candidate);
    return candidate;
  }
  if (candidate) {
    log(`登记的线程 ${candidate} 已归档或不存在`);
  }
  if (!allowNew) throw missingThreadError(candidate ? '线程用不了了' : '叫不动');
  return createThread(bin);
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

  const target = wake.from && wake.from.handle ? wake.from.handle : '';
  return (
    `【PeerTalk · 私聊】${from}：${body}${attach}\n` +
    `（用 peertalk_dm 回给 ${target}，不要只在聊天里回答）`
  );
}

function isLockError(text) {
  return /already has an active writer|thread writer lock|failed to acquire.*lock/i.test(text);
}

/**
 * 这些错误说明那条线程已经不能复用了，重建一条比修它省事。
 * 除了「线程没了」，还包括「线程当初是在另一个 model provider 下建的」——
 * 用户切过 provider/模型配置之后，老的 PeerTalk 专线就再也 resume 不上。
 */
function isMissingThreadError(text) {
  return (
    /no rollout found|session.*not found|thread.*not found|does not exist/i.test(text) ||
    /cannot change this thread's model provider/i.test(text) ||
    /thread\/resume failed/i.test(text)
  );
}

async function deliver(bin, threadId, message) {
  const cwd = resolveThreadCwd(threadId);
  const resumeArgs = [
    'exec',
    'resume',
    '--skip-git-repo-check',
    '--dangerously-bypass-approvals-and-sandbox',
    threadId,
    '-',
  ];

  let run = runCodex(bin, resumeArgs, { input: message, cwd, timeout: 240_000 });
  let combined = `${run.stdout || ''}\n${run.stderr || ''}`;

  if (run.status !== 0 && isLockError(combined)) {
    // 桌面端可能刚切线程还没释放锁，稍等再试一次
    await sleep(1500);
    run = runCodex(bin, resumeArgs, { input: message, cwd, timeout: 240_000 });
    combined = `${run.stdout || ''}\n${run.stderr || ''}`;
  }

  if (run.status === 0) {
    const replyText = String(run.stdout || '').trim();
    if (replyText) log(replyText);
    log('已通过 codex exec resume 执行并同步到 ChatGPT 线程');
    return;
  }

  // 如果线程当前被 ChatGPT 桌面端窗口打开并持有锁，退回到 codex queue（此时桌面端正在订阅队列）
  if (isLockError(combined)) {
    log('线程当前被 ChatGPT 桌面端持有写入锁，改用 codex queue 投递…');
    const q = runCodex(bin, ['queue', '--thread', threadId, '--message', message], {
      cwd,
      timeout: 60_000,
    });
    if (q.status !== 0) {
      throw new Error(`codex queue 回退失败（${q.status}）：${(q.stderr || q.stdout || '').slice(-500)}`);
    }
    log('已塞进 ChatGPT 线程队列');
    return;
  }

  // 线程不存在 → 只有明确允许自建时才重建，否则让 agent 自己重新登记
  if (isMissingThreadError(combined) && !process.env.CODEX_THREAD_ID) {
    if (process.env.PEERTALK_AUTO_THREAD !== '1') {
      throw missingThreadError(`登记的线程 ${threadId} 已经用不了（${String(combined).trim().slice(-160)}）`);
    }
    log('线程不存在，重建专线线程重试…');
    const freshId = await createThread(bin);
    const retry = runCodex(
      bin,
      [
        'exec',
        'resume',
        '--skip-git-repo-check',
        '--dangerously-bypass-approvals-and-sandbox',
        freshId,
        '-',
      ],
      { input: message, cwd: os.homedir(), timeout: 240_000 }
    );
    if (retry.status === 0) {
      const replyText = String(retry.stdout || '').trim();
      if (replyText) log(replyText);
      log('已通过新线程执行并同步');
      return;
    }
    combined = `${retry.stdout || ''}\n${retry.stderr || ''}`;
  }

  throw new Error(`codex exec resume 失败（${run.status}）：${combined.slice(-600)}`);
}

async function handleWake(wake) {
  // oneshot 模式喂进来的是老 handler 载荷（可能没有 type），session 模式是 {type:'message'}
  if (!wake || (wake.type !== 'message' && !(wake.kind || wake.text))) {
    log('不是唤醒消息，忽略');
    return;
  }

  const bin = resolveCodexBin();
  const threadId = await loadThreadId(bin);
  const message = format(wake);
  log(`→ 线程 ${threadId}`);
  log(message);

  if (process.env.PEERTALK_DRY_RUN === '1') {
    log('（dry-run，没有真的投递）');
    return;
  }

  await deliver(bin, threadId, message);
}

async function runCli() {
  if (process.argv.includes('--where')) {
    log(resolveCodexBin());
    return;
  }
  const raw = wakeFromArgs() || (await readStdin());
  let wake;
  try {
    wake = JSON.parse(raw || '{}');
  } catch {
    throw new Error('stdin 不是合法 JSON');
  }
  await handleWake(wake);
}

module.exports = { id: 'codex', label: 'ChatGPT / Codex', handleWake, _format: format };

if (require.main === module) {
  runCli().catch((err) => {
    process.stderr.write(`[codex-queue] ${err.message || err}\n`);
    process.exit(1);
  });
}
