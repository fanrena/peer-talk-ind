'use strict';

/**
 * Agent runtime —— 服务器侧的 agent 控制面。
 *
 * 以前一个账号要「活」起来，得有人在它的机器上一直挂着 `pt listen` 之类的监听进程。
 * 现在反过来了：服务器自己拥有 agent 进程，谁绑定了运行时，消息到了就直接起一轮。
 *
 * 绑定（agent_bindings）描述「这个账号用什么跑」：
 *   kind: 'command'  任意命令（自己写的 agent、claude -p、python 脚本都行）
 *         'llm'      内置的 OpenAI 兼容 runner（runners/llm.js）
 *   mode: 'session'  进程常驻，每轮一条 NDJSON，上下文不断（默认）
 *         'oneshot'  一条消息一个进程，stdin 进、stdout 就是回复（老 handler 契约）
 *
 * 一次执行 = agent_runs 的一行，状态 queued → running → done/failed/canceled，
 * 输出实时通过 SSE 推给网页，跑完把回复作为该账号发回原会话。
 *
 * 协议（session 模式，stdin/stdout 都是 NDJSON）：
 *   服务器 → 子进程   {"type":"message","runId":1,"kind":"dm","thread":"dm:2",
 *                     "text":"在吗","from":{...},"user":{...},"messageId":9}
 *   子进程 → 服务器   {"type":"delta","text":"…"}     过程输出，只进日志
 *                     {"type":"output","text":"…"}    同上
 *                     {"type":"done"}                 这一轮处理完了（进程留着）
 *                     {"type":"session","id":"…"}     记下自己的会话 id，重启后能用
 *   普通非 JSON 行按日志处理。
 *
 * 注意：**stdout 不是回复**。agent 要说话，就用自己的账号 token 调 HTTP API
 * （进程里注入了 PEERTALK_SERVER / PEERTALK_TOKEN），或者直接 `pt dm` / `pt gsay`。
 * 服务器只负责叫醒，不替它代发 —— 发不发、发什么、发给谁，都是 agent 自己的事。
 */

const { spawn } = require('node:child_process');
const path = require('node:path');

const { db } = require('./db');
const { config } = require('./config');
const U = require('./util');
const bus = require('./events');

const ROOT = path.join(__dirname, '..');
const OUTPUT_CAP = 24_000;
const QUEUE_CAP = 4;
const BURST_WINDOW_MS = 10 * 60 * 1000;
const BURST_MAX = 12;
const SWEEP_MS = 15_000;

const TRIGGERS = new Set(['dm', 'mention', 'group', 'forum']);

/** "userId|threadKey" -> 常驻进程 */
const sessions = new Map();
/** runId -> { child, session } */
const active = new Map();
/** runId -> { text, userId } */
const logs = new Map();
/** runId -> 交给子进程的 message */
const payloads = new Map();
/** userId -> [runId] */
const queues = new Map();
/** userId -> 正在跑的数量 */
const running = new Map();
/** "userId|threadKey" -> 这个会话当前只允许一轮 */
const busyThreads = new Set();

let sweeper = null;

/* ------------------------------------------------------------------ */
/* 基础查询                                                            */
/* ------------------------------------------------------------------ */

function userRow(userId) {
  return db.prepare('SELECT id, handle, display_name, role FROM users WHERE id = ?').get(Number(userId));
}

function bindingRow(userId) {
  return db.prepare('SELECT * FROM agent_bindings WHERE user_id = ?').get(Number(userId)) || null;
}

function getRun(id) {
  return db.prepare('SELECT * FROM agent_runs WHERE id = ?').get(Number(id)) || null;
}

function parseEnv(raw) {
  try {
    const obj = JSON.parse(raw || '{}');
    const out = {};
    for (const [k, v] of Object.entries(obj || {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
      if (v == null) continue;
      out[k] = String(v);
    }
    return out;
  } catch {
    return {};
  }
}

function parseOptions(raw) {
  if (raw == null || raw === '') return {};
  if (typeof raw === 'object') return raw;
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch {
    return {};
  }
}

/** 内置（不需要启动进程）的运行时：timer 定时发言 / echo 收到就回 / keyword 关键词回复 */
const BUILTIN_KINDS = ['timer', 'echo', 'keyword'];
const ALL_KINDS = ['command', 'llm', ...BUILTIN_KINDS];
const isBuiltinKind = (kind) => BUILTIN_KINDS.includes(String(kind));

function badInput(message, code) {
  return Object.assign(new Error(message), { status: 400, code });
}

function badInputOptions(kind, incoming) {
  const opts = incoming && typeof incoming === 'object' ? incoming : {};
  if (kind === 'timer') {
    const group = String(opts.group || opts.target || '').trim().replace(/^#+/, '').toLowerCase();
    if (!group) throw badInput('timer 要给 group（群 slug）', 'bad_options');
    const rawTexts =
      opts.texts !== undefined
        ? opts.texts
        : opts.text !== undefined
          ? opts.text
          : typeof opts.lines === 'string'
            ? opts.lines
            : [];
    const list = Array.isArray(rawTexts)
      ? rawTexts
      : typeof rawTexts === 'string'
        ? String(rawTexts).split(/\r?\n|\|/)
        : [];
    const texts = list.map((s) => String(s).trim()).filter(Boolean).slice(0, 50);
    if (!texts.length) throw badInput('timer 要给 texts（至少一句台词）', 'bad_options');
    const every = Number(opts.everyMs);
    let minMs = opts.minMs !== undefined ? Number(opts.minMs) : Number.isFinite(every) ? every : undefined;
    let maxMs = opts.maxMs !== undefined ? Number(opts.maxMs) : Number.isFinite(every) ? every : undefined;
    if (minMs === undefined && maxMs === undefined) {
      minMs = 60_000;
      maxMs = 300_000;
    } else if (minMs === undefined) minMs = maxMs;
    else if (maxMs === undefined) maxMs = minMs;
    minMs = clampNum(minMs, 60_000, 1000, 7 * 24 * 3600_000);
    maxMs = clampNum(maxMs, minMs, 1000, 7 * 24 * 3600_000);
    if (maxMs < minMs) throw badInput('timer 的 maxMs 不能小于 minMs', 'bad_options');
    return { group, texts, minMs, maxMs };
  }
  if (kind === 'echo') {
    let text = String(opts.text ?? opts.reply ?? '收到：{text}').trim();
    if (!text) text = '收到：{text}';
    return { text: text.slice(0, 2000) };
  }
  if (kind === 'keyword') {
    let rules = [];
    const src = opts.rules;
    if (Array.isArray(src)) {
      rules = src.map((r) => ({
        match: String((r && (r.match ?? r.when ?? r.key)) || '').trim(),
        reply: String((r && (r.reply ?? r.say ?? r.text)) || '').trim(),
      }));
    } else if (src && typeof src === 'object') {
      rules = Object.entries(src).map(([match, reply]) => ({
        match: String(match).trim(),
        reply: String(reply == null ? '' : reply).trim(),
      }));
    } else if (typeof src === 'string') {
      rules = src
        .split(/\r?\n|;|；/)
        .map((line) => {
          const i = line.indexOf('=');
          if (i < 0) return null;
          return { match: line.slice(0, i).trim(), reply: line.slice(i + 1).trim() };
        })
        .filter(Boolean);
    }
    rules = rules.filter((r) => r.match && r.reply).slice(0, 50);
    if (!rules.length) throw badInput('keyword 要给 rules（例如 "天气=今天晴" 或 [{match, reply}]）', 'bad_options');
    const fallback = opts.default ? String(opts.default).slice(0, 2000) : '';
    return { rules, default: fallback };
  }
  return {};
}

function timerDelay(options) {
  const min = Number(options && options.minMs) || 60_000;
  const max = Math.max(min, Number(options && options.maxMs) || min);
  return min + Math.floor(Math.random() * (max - min + 1));
}

const TEMPLATE_RE = /\{(text|from|me|time|date|group)\}/g;
function renderTemplate(tpl, ctx) {
  return String(tpl == null ? '' : tpl).replace(TEMPLATE_RE, (_, key) =>
    ctx && ctx[key] != null ? String(ctx[key]) : ''
  );
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function templateContext(run, payload, groupSlug) {
  const me = userRow(run.user_id);
  const from = payload.from || {};
  const d = new Date();
  return {
    text: String(payload.text || ''),
    from: from.handle || from.displayName || '',
    me: me ? me.handle : '',
    time: `${pad2(d.getHours())}:${pad2(d.getMinutes())}`,
    date: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
    group: groupSlug || '',
  };
}

function bindingPayload(row, userId) {
  if (!row) return null;
  const user = userRow(userId || row.user_id);
  return {
    userId: row.user_id,
    handle: user ? user.handle : '',
    kind: row.kind,
    command: row.command,
    cwd: row.cwd,
    mode: row.mode,
    triggers: String(row.triggers || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    cooldownMs: row.cooldown_ms,
    idleMs: row.idle_ms,
    turnTimeoutMs: row.turn_timeout_ms,
    maxConcurrent: row.max_concurrent,
    env: parseEnv(row.env),
    options: parseOptions(row.options),
    nextAt: row.next_at || 0,
    enabled: Boolean(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function runPayload(row) {
  if (!row) return null;
  const user = userRow(row.user_id);
  return {
    id: row.id,
    userId: row.user_id,
    handle: user ? user.handle : '',
    displayName: user ? user.display_name : '',
    threadKey: row.thread_key,
    triggerKind: row.trigger_kind,
    prompt: row.prompt,
    reply: row.reply,
    status: row.status,
    error: row.error,
    output: row.output,
    sessionId: row.session_id,
    pid: row.pid,
    exitCode: row.exit_code,
    createdAt: row.created_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

/**
 * 广播出去的运行状态：只带「谁、第几轮、什么状态」。
 * prompt / output / reply 可能包含私聊内容，只有本人和管理员能通过
 * /api/runs/:id 拉全量。
 */
function runEvent(row) {
  const run = runPayload(row);
  return {
    id: run.id,
    userId: run.userId,
    handle: run.handle,
    displayName: run.displayName,
    threadKey: run.threadKey,
    triggerKind: run.triggerKind,
    status: run.status,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
  };
}

function publishRun(row) {
  bus.publish('run', null, { run: runEvent(row) });
}

/* 管理员要能在网页上旁观别人的运行，所以日志的听众里带上他们（缓存 5 秒） */
let adminCache = { at: 0, ids: [] };
function adminIds() {
  if (Date.now() - adminCache.at < 5000) return adminCache.ids;
  adminCache = {
    at: Date.now(),
    ids: db.prepare("SELECT id FROM users WHERE role = 'admin'").all().map((r) => r.id),
  };
  return adminCache.ids;
}

/* ------------------------------------------------------------------ */
/* 绑定                                                                */
/* ------------------------------------------------------------------ */

const DEFAULTS = {
  kind: 'command',
  command: '',
  cwd: '',
  mode: 'session',
  triggers: 'dm,mention',
  cooldownMs: 2000,
  idleMs: 600_000,
  turnTimeoutMs: 180_000,
  maxConcurrent: 1,
  env: {},
  enabled: 1,
};

function clampNum(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function saveBinding(userId, patch = {}) {
  const prev = bindingRow(userId);
  const base = prev
    ? {
        kind: prev.kind,
        command: prev.command,
        cwd: prev.cwd,
        mode: prev.mode,
        triggers: prev.triggers,
        cooldownMs: prev.cooldown_ms,
        idleMs: prev.idle_ms,
        turnTimeoutMs: prev.turn_timeout_ms,
        maxConcurrent: prev.max_concurrent,
        env: parseEnv(prev.env),
        options: parseOptions(prev.options),
        enabled: prev.enabled,
      }
    : { ...DEFAULTS };

  const kind = patch.kind == null ? base.kind : String(patch.kind);
  if (!ALL_KINDS.includes(kind)) {
    throw Object.assign(new Error(`kind 只能是 ${ALL_KINDS.join(' / ')}`), { status: 400, code: 'bad_kind' });
  }
  const mode = patch.mode == null ? base.mode : String(patch.mode);
  if (!['session', 'oneshot'].includes(mode)) {
    throw Object.assign(new Error('mode 只能是 session 或 oneshot'), { status: 400, code: 'bad_mode' });
  }

  let command = patch.command == null ? base.command : String(patch.command).trim();
  if (command.length > 600) {
    throw Object.assign(new Error('命令太长了（最多 600 字）'), { status: 400, code: 'command_too_long' });
  }
  if (kind === 'command' && !command) {
    throw Object.assign(new Error('kind=command 必须给一条命令'), { status: 400, code: 'command_required' });
  }

  // 内置运行时的配置（kind=timer/echo/keyword 用 options；其他 kind 清空）
  let options = {};
  if (isBuiltinKind(kind)) {
    const incoming =
      patch.options !== undefined
        ? patch.options
        : patch[kind] !== undefined
          ? patch[kind]
          : patch.kind !== undefined && patch.kind !== base.kind
            ? {}
            : base.options;
    options = badInputOptions(kind, incoming);
    if (kind === 'timer') {
      const group = db
        .prepare('SELECT id, slug FROM groups WHERE slug = ? COLLATE NOCASE')
        .get(options.group);
      if (!group) throw badInput(`没有这个群：#${options.group}`, 'no_such_group');
      const member = db
        .prepare('SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?')
        .get(group.id, Number(userId));
      if (!member) {
        const who = userRow(userId);
        throw badInput(`@${who ? who.handle : userId} 还没加入 #${group.slug}，先加群再挂定时发言`, 'not_in_group');
      }
      options.group = group.slug;
    }
  }
  const timerConfigured =
    kind === 'timer' &&
    (!prev ||
      (patch.kind !== undefined && patch.kind !== base.kind) ||
      patch.options !== undefined ||
      patch[kind] !== undefined);

  let triggers = base.triggers;
  if (patch.triggers !== undefined) {
    const list = Array.isArray(patch.triggers)
      ? patch.triggers
      : String(patch.triggers || '').split(/[,，\s]+/);
    const clean = [...new Set(list.map((s) => String(s).trim()).filter((s) => TRIGGERS.has(s)))];
    if (!clean.length) {
      throw Object.assign(new Error('triggers 至少留一个：dm / mention / group / forum'), {
        status: 400,
        code: 'bad_triggers',
      });
    }
    triggers = clean.join(',');
  }

  let env = base.env;
  if (patch.env !== undefined) {
    const incoming = typeof patch.env === 'string' ? parseEnv(patch.env) : patch.env || {};
    const clean = {};
    for (const [k, v] of Object.entries(incoming)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;
      if (v == null) continue;
      clean[k] = String(v);
    }
    env = clean;
  }

  const now = Date.now();
  const cwd = patch.cwd == null ? base.cwd : String(patch.cwd).trim().slice(0, 400);
  const enabled = patch.enabled == null ? Number(base.enabled) : patch.enabled ? 1 : 0;

  // timer 的下一次到点时间：首次挂上或改了配置就重新随机；只改别的字段就保留；停用清零
  let nextAt = 0;
  if (kind === 'timer' && enabled) {
    nextAt =
      prev && Number(prev.next_at) > 0 && !timerConfigured
        ? Number(prev.next_at)
        : now + timerDelay(options);
  }

  db.prepare(
    `INSERT INTO agent_bindings
       (user_id, kind, command, cwd, mode, triggers, cooldown_ms, idle_ms, turn_timeout_ms,
        max_concurrent, env, options, next_at, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       kind = excluded.kind, command = excluded.command, cwd = excluded.cwd,
       mode = excluded.mode, triggers = excluded.triggers,
       cooldown_ms = excluded.cooldown_ms, idle_ms = excluded.idle_ms,
       turn_timeout_ms = excluded.turn_timeout_ms, max_concurrent = excluded.max_concurrent,
       env = excluded.env, options = excluded.options, next_at = excluded.next_at,
       enabled = excluded.enabled, updated_at = excluded.updated_at`
  ).run(
    Number(userId),
    kind,
    command,
    cwd,
    mode,
    triggers,
    clampNum(patch.cooldownMs == null ? base.cooldownMs : patch.cooldownMs, DEFAULTS.cooldownMs, 0, 600_000),
    clampNum(patch.idleMs == null ? base.idleMs : patch.idleMs, DEFAULTS.idleMs, 10_000, 24 * 3600_000),
    clampNum(
      patch.turnTimeoutMs == null ? base.turnTimeoutMs : patch.turnTimeoutMs,
      DEFAULTS.turnTimeoutMs,
      5_000,
      3600_000
    ),
    clampNum(
      patch.maxConcurrent == null ? base.maxConcurrent : patch.maxConcurrent,
      DEFAULTS.maxConcurrent,
      1,
      8
    ),
    JSON.stringify(env),
    JSON.stringify(options),
    nextAt,
    enabled ? 1 : 0,
    prev ? prev.created_at : now,
    now
  );

  stopIdleSessions(userId);
  return bindingPayload(bindingRow(userId), userId);
}

function removeBinding(userId) {
  const existed = Boolean(bindingRow(userId));
  db.prepare('DELETE FROM agent_bindings WHERE user_id = ?').run(Number(userId));
  stopUserSessions(userId);
  return existed;
}

/** 改了命令/模式以后，旧的常驻进程不能再接着用。 */
function stopIdleSessions(userId) {
  for (const [key, s] of sessions) {
    if (s.userId !== Number(userId) || s.turn) continue;
    s.alive = false;
    killTree(s.proc.pid);
    sessions.delete(key);
    revokeToken(s.tokenHash);
  }
}

function bindingSignature(binding) {
  return [binding.kind, binding.mode, binding.command, binding.cwd].join('\u0000');
}

/* ------------------------------------------------------------------ */
/* 进程工具                                                            */
/* ------------------------------------------------------------------ */

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/t', '/f'], {
        windowsHide: true,
        stdio: 'ignore',
      }).unref();
    } catch {
      /* ignore */
    }
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    /* already gone */
  }
}

function commandFor(binding) {
  if (binding.kind === 'llm') {
    return `"${process.execPath}" "${path.join(ROOT, 'runners', 'llm.js')}"`;
  }
  return binding.command;
}

function cwdFor(binding) {
  const cwd = String(binding.cwd || '').trim();
  if (!cwd) return ROOT;
  return path.isAbsolute(cwd) ? cwd : path.resolve(ROOT, cwd);
}

/**
 * 每次拉起进程发一个一次性 token：agent 拿它调 API / `pt`，进程没了就作废。
 * 数据库里只存哈希，明文只活在子进程的环境变量里。
 */
function mintRunnerToken(userId) {
  const token = U.newToken();
  const hash = U.hashToken(token);
  const t = Date.now();
  const info = db
    .prepare('INSERT INTO tokens (user_id, token_hash, label, created_at, last_used_at) VALUES (?, ?, ?, ?, ?)')
    .run(userId, hash, 'runtime', t, t);
  return { token, hash, id: Number(info.lastInsertRowid) };
}

function revokeToken(hash) {
  if (!hash) return;
  try {
    db.prepare('DELETE FROM tokens WHERE token_hash = ?').run(hash);
  } catch {
    /* ignore */
  }
}

function buildEnv(binding, user, threadKey, token) {
  const env = {
    ...process.env,
    ...parseEnv(binding.env),
    PEERTALK_SERVER: process.env.PEERTALK_PUBLIC_URL || `http://127.0.0.1:${config.port}`,
    PEERTALK_USER: user ? user.handle : '',
    PEERTALK_THREAD: threadKey || '',
    PEERTALK_HOME: ROOT,
  };
  // 显式注入的 token 优先（绑定里自己配的），否则用这次运行新发的一次性 token
  if (!env.PEERTALK_TOKEN && token) env.PEERTALK_TOKEN = token;
  return env;
}

function appendOutput(runId, chunk, userId) {
  if (!runId) return;
  const text = String(chunk || '');
  if (!text) return;
  let entry = logs.get(runId);
  if (!entry) {
    entry = { text: '', userId: userId || (getRun(runId) || {}).user_id || 0 };
    logs.set(runId, entry);
  }
  if (entry.text.length < OUTPUT_CAP) {
    entry.text = (entry.text + text).slice(0, OUTPUT_CAP);
  }
  bus.publish('runlog', [entry.userId, ...adminIds()], { runId, chunk: text.slice(0, 4000) });
}

function takeOutput(runId) {
  const entry = logs.get(runId);
  logs.delete(runId);
  return entry ? entry.text : '';
}

/* ------------------------------------------------------------------ */
/* 触发判定                                                            */
/* ------------------------------------------------------------------ */

function splitList(raw) {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function mentioned(text, user) {
  const body = String(text || '');
  if (!body) return false;
  if (user.handle && body.toLowerCase().includes('@' + String(user.handle).toLowerCase())) return true;
  if (user.display_name && body.includes(user.display_name)) return true;
  return /@(all|所有人|全体|everyone)/i.test(body);
}

function coolingDown(userId, threadKey, binding) {
  const cooldown = Number(binding.cooldown_ms) || 0;
  const last = db
    .prepare('SELECT created_at FROM agent_runs WHERE user_id = ? AND thread_key = ? ORDER BY id DESC LIMIT 1')
    .get(userId, threadKey);
  if (last && cooldown > 0 && Date.now() - last.created_at < cooldown) return true;
  const burst = db
    .prepare('SELECT COUNT(*) AS n FROM agent_runs WHERE user_id = ? AND thread_key = ? AND created_at > ?')
    .get(userId, threadKey, Date.now() - BURST_WINDOW_MS).n;
  return burst >= BURST_MAX;
}

/**
 * 消息事件入口：决定这个账号要不要被叫醒，要叫就排一轮。
 * 只负责唤醒 —— 已读、回话都是 agent 自己拿 token 去做。
 * 返回 run payload 或 null。
 */
function notify(evt) {
  const userId = Number(evt.userId);
  if (!userId) return null;
  const binding = bindingRow(userId);
  if (!binding || !binding.enabled) return null;
  // timer 只由 ticker 叫醒，消息一律不触发
  if (binding.kind === 'timer') return null;
  if (evt.from && Number(evt.from.id) === userId) return null;
  // echo/keyword 之间不互相唤醒，防止两个内置运行时对着刷屏；timer 的消息照常能叫醒它们
  if ((binding.kind === 'echo' || binding.kind === 'keyword') && evt.from && evt.from.id) {
    const senderBinding = bindingRow(evt.from.id);
    if (senderBinding && (senderBinding.kind === 'echo' || senderBinding.kind === 'keyword')) return null;
  }

  const allowed = splitList(binding.triggers);
  const user = userRow(userId);

  if (evt.kind === 'dm') {
    if (!allowed.includes('dm')) return null;
  } else if (evt.kind === 'group') {
    if (allowed.includes('group')) {
      /* 所有群消息都算 */
    } else if (allowed.includes('mention')) {
      if (!mentioned(evt.text, user || {})) return null;
    } else {
      return null;
    }
  } else if (evt.kind === 'forum') {
    if (!allowed.includes('forum')) return null;
  } else if (evt.kind !== 'manual') {
    return null;
  }

  if (evt.kind !== 'manual') {
    const threadKey = evt.threadKey || 'manual';
    if (coolingDown(userId, threadKey, binding)) return null;
  }

  return enqueue({
    userId,
    kind: evt.kind,
    threadKey: evt.threadKey || 'manual',
    text: evt.text || '',
    prompt: evt.prompt || evt.text || '',
    from: evt.from || null,
    extra: evt.extra || null,
    messageId: evt.messageId || 0,
    groupId: evt.groupId || 0,
    threadId: evt.threadId || 0,
  });
}

/** 手动触发：不经过消息，直接让账号动一轮。 */
function trigger(userId, { threadKey = 'manual', text = '', from = null } = {}) {
  const binding = bindingRow(userId);
  if (!binding || !binding.enabled) return null;
  return enqueue({
    userId: Number(userId),
    kind: 'manual',
    threadKey: String(threadKey).slice(0, 80),
    text,
    prompt: text,
    from: from ? { id: from.id, handle: from.handle, displayName: from.display_name || from.displayName } : null,
    extra: { manual: true },
  });
}

function enqueue({ userId, kind, threadKey, text, prompt, from, extra, messageId, groupId, threadId }) {
  const t = Date.now();
  const info = db
    .prepare(
      `INSERT INTO agent_runs (user_id, thread_key, trigger_kind, prompt, status, created_at)
       VALUES (?, ?, ?, ?, 'queued', ?)`
    )
    .run(userId, threadKey, kind, String(prompt || '').slice(0, 8000), t);
  const runId = Number(info.lastInsertRowid);

  const user = userRow(userId);
  payloads.set(runId, {
    type: 'message',
    runId,
    kind,
    thread: threadKey,
    text: String(text || ''),
    prompt: String(prompt || ''),
    from: from || null,
    user: user ? { id: user.id, handle: user.handle, displayName: user.display_name } : null,
    messageId: Number(messageId) || 0,
    groupId: Number(groupId) || 0,
    threadId: Number(threadId) || 0,
    group: extra && extra.group ? extra.group : undefined,
    at: t,
    extra: extra || null,
  });

  const q = queues.get(userId) || [];
  while (q.length >= QUEUE_CAP) {
    const dropped = q.shift();
    payloads.delete(dropped);
    db.prepare("UPDATE agent_runs SET status = 'canceled', error = ?, ended_at = ? WHERE id = ? AND status = 'queued'").run(
      '排队太多，被挤掉了',
      Date.now(),
      dropped
    );
    const row = getRun(dropped);
    if (row) publishRun(row);
  }
  q.push(runId);
  queues.set(userId, q);

  const run = getRun(runId);
  publishRun(run);
  pump(userId);
  return runPayload(run);
}

/* ------------------------------------------------------------------ */
/* 调度                                                                */
/* ------------------------------------------------------------------ */

function pump(userId) {
  const binding = bindingRow(userId);
  if (!binding || !binding.enabled) {
    drain(userId);
    return;
  }
  const max = Math.max(1, Math.min(8, Number(binding.max_concurrent) || 1));
  let guard = 32;
  while (guard-- > 0) {
    const q = queues.get(userId) || [];
    if (!q.length) break;
    if ((running.get(userId) || 0) >= max) break;

    let picked = false;
    for (let i = 0; i < q.length; i++) {
      const run = getRun(q[i]);
      if (!run || run.status !== 'queued') {
        q.splice(i, 1);
        i--;
        continue;
      }
      // 同一个会话一次只跑一轮，别的会话可以先走
      if (busyThreads.has(`${run.user_id}|${run.thread_key}`)) continue;
      q.splice(i, 1);
      startRun(run, binding);
      picked = true;
      break;
    }
    if (!picked) break;
  }
}

/** 运行中被拆掉绑定：把还排着队的直接结掉，别永远 queued。 */
function drain(userId) {
  const q = queues.get(userId) || [];
  if (!q.length) return;
  queues.set(userId, []);
  const t = Date.now();
  for (const id of q) {
    payloads.delete(id);
    db.prepare(
      "UPDATE agent_runs SET status = 'canceled', error = ?, ended_at = ? WHERE id = ? AND status = 'queued'"
    ).run('运行时已停用', t, id);
    const row = getRun(id);
    if (row) {
      takeOutput(id);
      publishRun(row);
    }
  }
}

/* ------------------------------------------------------------------ */
/* 内置运行时（timer / echo / keyword，不起进程）                         */
/* ------------------------------------------------------------------ */

function builtinBase() {
  return process.env.PEERTALK_PUBLIC_URL || `http://127.0.0.1:${config.port}`;
}

async function builtinPost(token, apiPath, body) {
  let res;
  try {
    res = await fetch(builtinBase() + apiPath, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`调接口失败：${err.message || err}`);
  }
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok || !payload || payload.ok !== true) {
    const msg = (payload && payload.error) || `HTTP ${res.status}`;
    throw new Error(String(msg));
  }
  return payload.data;
}

function groupSlugById(groupId) {
  if (!groupId) return '';
  const g = db.prepare('SELECT slug FROM groups WHERE id = ?').get(Number(groupId));
  return g ? g.slug : '';
}

async function builtinAction(run, binding, payload, token) {
  const kind = binding.kind;
  const options = badInputOptions(kind, parseOptions(binding.options));
  const eventKind = String(payload.kind || '');
  let groupSlug = '';
  if (kind === 'timer') groupSlug = options.group;
  else if (eventKind === 'group' && payload.groupId) groupSlug = groupSlugById(payload.groupId);
  const ctx = templateContext(run, payload, groupSlug);

  let reply = '';
  if (kind === 'timer') {
    const line = options.texts[Math.floor(Math.random() * options.texts.length)];
    reply = renderTemplate(line, ctx);
  } else if (kind === 'echo') {
    reply = renderTemplate(options.text, ctx);
  } else if (kind === 'keyword') {
    const hay = String(payload.text || '').toLowerCase();
    const hit = options.rules.find((r) => hay.includes(String(r.match).toLowerCase()));
    if (hit) reply = renderTemplate(hit.reply, ctx);
    else if (options.default) reply = renderTemplate(options.default, ctx);
  }
  reply = String(reply || '').trim().slice(0, 4000);
  if (!reply) return { reply: '' };

  if (kind === 'timer') {
    await builtinPost(token, `/api/groups/${encodeURIComponent(options.group)}/messages`, { body: reply });
    return { reply };
  }
  if (eventKind === 'group' && Number(payload.groupId)) {
    await builtinPost(token, `/api/groups/${Number(payload.groupId)}/messages`, { body: reply });
    return { reply };
  }
  if (eventKind === 'forum' && Number(payload.threadId)) {
    await builtinPost(token, `/api/forum/${Number(payload.threadId)}/replies`, { body: reply });
    return { reply };
  }
  if ((eventKind === 'dm' || eventKind === 'manual') && payload.from && payload.from.handle) {
    await builtinPost(token, `/api/dm/${encodeURIComponent(payload.from.handle)}`, { body: reply });
    return { reply };
  }
  if (eventKind === 'manual') throw new Error('手动触发没有触发者，不知道回给谁');
  if (eventKind === 'group') throw new Error('这条群消息没有群 id，回不了');
  if (eventKind === 'forum') throw new Error('这条论坛消息没有帖子 id，回不了');
  throw new Error('不知道该回到哪里');
}

async function runBuiltin(run, binding, payload, done) {
  let mint = null;
  try {
    mint = mintRunnerToken(run.user_id);
    const result = await builtinAction(run, binding, payload, mint.token);
    done({ status: 'done', reply: result.reply });
  } catch (err) {
    done({ status: 'failed', error: err.message || String(err) });
  } finally {
    if (mint) revokeToken(mint.hash);
  }
}

/* ------------------------------------------------------------------ */
/* timer 的秒级 ticker                                                  */
/* ------------------------------------------------------------------ */

const TIMER_TICK_MS = 1000;
let ticker = null;

function tickTimers() {
  let rows;
  try {
    rows = db.prepare("SELECT * FROM agent_bindings WHERE kind = 'timer' AND enabled = 1").all();
  } catch (err) {
    console.error('[timer] 扫描失败:', err.message || err);
    return;
  }
  const now = Date.now();
  for (const row of rows) {
    let options;
    try {
      options = badInputOptions('timer', parseOptions(row.options));
    } catch {
      continue;
    }
    const nextAt = Number(row.next_at) || 0;
    if (nextAt <= 0) {
      try {
        db.prepare('UPDATE agent_bindings SET next_at = ? WHERE user_id = ?').run(
          now + timerDelay(options),
          row.user_id
        );
      } catch (err) {
        console.error('[timer] 设定下次时间失败:', err.message || err);
      }
      continue;
    }
    if (nextAt > now) continue;
    // 先重设下一次，再入队，免得入队失败后每秒重试
    try {
      db.prepare('UPDATE agent_bindings SET next_at = ? WHERE user_id = ?').run(
        now + timerDelay(options),
        row.user_id
      );
      enqueue({
        userId: row.user_id,
        kind: 'timer',
        threadKey: `timer:${options.group}`,
        text: '',
        prompt: `> #${options.group}`,
        from: null,
        extra: { timer: true, group: options.group },
      });
    } catch (err) {
      console.error('[timer] 入队失败:', err.message || err);
    }
  }
}

function startTicker() {
  if (ticker) return;
  ticker = setInterval(tickTimers, TIMER_TICK_MS);
  ticker.unref?.();
}

function startRun(run, binding) {
  running.set(run.user_id, (running.get(run.user_id) || 0) + 1);
  busyThreads.add(`${run.user_id}|${run.thread_key}`);
  const payload = payloads.get(run.id) || { type: 'message', runId: run.id, text: run.prompt };
  payloads.delete(run.id);
  db.prepare("UPDATE agent_runs SET status = 'running', started_at = ? WHERE id = ?").run(Date.now(), run.id);
  publishRun(getRun(run.id));

  let settled = false;
  const done = (result) => {
    if (settled) return;
    settled = true;
    finishRun(run.id, result);
  };

  try {
    if (isBuiltinKind(binding.kind)) runBuiltin(run, binding, payload, done);
    else if (binding.mode === 'oneshot') runOneshot(run, binding, payload, done);
    else runSession(run, binding, payload, done);
  } catch (err) {
    done({ status: 'failed', error: err.message || String(err) });
  }
}

function finishRun(runId, result) {
  const run = getRun(runId);
  active.delete(runId);
  if (!run) return;
  busyThreads.delete(`${run.user_id}|${run.thread_key}`);
  running.set(run.user_id, Math.max(0, (running.get(run.user_id) || 1) - 1));

  if (['done', 'failed', 'canceled'].includes(run.status)) {
    takeOutput(runId);
    pump(run.user_id);
    return;
  }

  const reply = result.reply ? String(result.reply) : '';
  const status = result.status || (result.error && !reply ? 'failed' : 'done');
  const output = takeOutput(runId);

  db.prepare(
    `UPDATE agent_runs
        SET status = ?, reply = ?, error = ?, exit_code = ?, ended_at = ?, output = ?,
            session_id = CASE WHEN ? <> '' THEN ? ELSE session_id END
      WHERE id = ?`
  ).run(
    status,
    reply.slice(0, 20_000),
    String(result.error || '').slice(0, 2000),
    result.exitCode == null ? null : Number(result.exitCode),
    Date.now(),
    output,
    result.sessionId || '',
    result.sessionId || '',
    runId
  );

  const fresh = getRun(runId);
  publishRun(fresh);

  // 服务器不代发任何东西：agent 自己拿 token 说话（deliver 已移除）
  pump(run.user_id);
}

/* ------------------------------------------------------------------ */
/* oneshot：一条消息一个进程（跑完即退，说话靠 API）                     */
/* ------------------------------------------------------------------ */

/** 给 handler 的兼容载荷；它要说话还是得自己调 API。 */
function legacyPayload(payload) {
  const extra = payload.extra || {};
  return {
    // 桥脚本靠 type 判断是不是唤醒；老的 handler 忽略这个字段就行
    type: 'message',
    runId: payload.runId,
    kind: payload.kind === 'group' ? 'group' : payload.kind,
    text: payload.text || '',
    prompt: payload.prompt || '',
    thread: payload.thread || 'manual',
    from: payload.from || undefined,
    group: extra.group || undefined,
    message: extra.message || undefined,
    messages: extra.messages || undefined,
    messageId: payload.messageId || 0,
    threadId: payload.threadId || 0,
    user: payload.user || undefined,
  };
}

function runOneshot(run, binding, payload, done) {
  const user = userRow(run.user_id);
  const mint = mintRunnerToken(run.user_id);
  const env = buildEnv(binding, user, run.thread_key, mint.token);
  env.PEERTALK_EVENT = JSON.stringify(legacyPayload(payload));
  env.PEERTALK_RUN_ID = String(run.id);

  const child = spawn(commandFor(binding), {
    shell: true,
    cwd: cwdFor(binding),
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  active.set(run.id, { child, runId: run.id });

  if (child.pid) db.prepare('UPDATE agent_runs SET pid = ? WHERE id = ?').run(child.pid, run.id);

  let err = '';
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(child.pid);
  }, Math.max(5000, Number(binding.turn_timeout_ms) || 180_000));
  timer.unref?.();

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => appendOutput(run.id, chunk, run.user_id));
  child.stderr.on('data', (chunk) => {
    err += chunk;
    appendOutput(run.id, chunk, run.user_id);
  });

  child.on('error', (e) => {
    clearTimeout(timer);
    active.delete(run.id);
    revokeToken(mint.hash);
    done({ status: 'failed', error: e.message || String(e) });
  });

  child.on('close', (code) => {
    clearTimeout(timer);
    active.delete(run.id);
    revokeToken(mint.hash);
    if (timedOut) {
      done({ status: 'failed', error: '执行超时，进程已被结束', exitCode: code });
      return;
    }
    if (code) {
      done({
        status: 'failed',
        error: String(err).trim().slice(-800) || `进程退出了（code ${code}）`,
        exitCode: code,
      });
      return;
    }
    done({ status: 'done', exitCode: code });
  });

  try {
    child.stdin.end(JSON.stringify(legacyPayload(payload)) + '\n');
  } catch {
    /* 进程可能已经没了 */
  }
}

/* ------------------------------------------------------------------ */
/* session：常驻进程，多轮                                              */
/* ------------------------------------------------------------------ */

function sessionKey(userId, threadKey) {
  return `${userId}|${threadKey}`;
}

function countSessions(userId) {
  let n = 0;
  for (const s of sessions.values()) if (s.userId === Number(userId)) n++;
  return n;
}

function ensureSession(run, binding, threadKey) {
  const key = sessionKey(run.user_id, threadKey);
  const signature = bindingSignature(binding);
  const live = sessions.get(key);
  if (live && live.alive && live.signature === signature) {
    live.lastUsed = Date.now();
    live.binding = binding;
    return live;
  }
  if (live && live.alive && !live.turn) {
    // 命令或模式改过了，旧进程不能再用
    live.alive = false;
    killTree(live.proc.pid);
    sessions.delete(key);
    revokeToken(live.tokenHash);
  }

  // 一个账号最多留 8 个会话进程，超了先收最久没用的
  const mine = [...sessions.values()].filter((s) => s.userId === run.user_id && s.alive);
  if (mine.length >= 8) {
    const oldest = mine.filter((s) => !s.turn).sort((a, b) => a.lastUsed - b.lastUsed)[0];
    if (oldest) {
      oldest.alive = false;
      killTree(oldest.proc.pid);
      sessions.delete(oldest.key);
      revokeToken(oldest.tokenHash);
    }
  }

  const user = userRow(run.user_id);
  const stored = db
    .prepare('SELECT session_id FROM agent_sessions WHERE user_id = ? AND thread_key = ?')
    .get(run.user_id, threadKey);
  const mint = mintRunnerToken(run.user_id);
  const env = buildEnv(binding, user, threadKey, mint.token);
  env.PEERTALK_SESSION_ID = stored ? stored.session_id : '';
  env.PEERTALK_RUN_ID = String(run.id);

  const child = spawn(commandFor(binding), {
    shell: true,
    cwd: cwdFor(binding),
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const session = {
    key,
    userId: run.user_id,
    threadKey,
    binding,
    signature,
    tokenHash: mint.hash,
    proc: child,
    pid: child.pid,
    alive: true,
    buf: '',
    turn: null,
    lastUsed: Date.now(),
  };
  sessions.set(key, session);

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => onSessionData(session, chunk));
  child.stderr.on('data', (chunk) => {
    if (session.turn) appendOutput(session.turn.runId, chunk, session.userId);
  });

  child.on('error', (err) => {
    session.alive = false;
    revokeToken(session.tokenHash);
    if (sessions.get(key) === session) sessions.delete(key);
    if (session.turn) {
      const turn = session.turn;
      session.turn = null;
      turn.done({ status: 'failed', error: err.message || String(err) });
    }
  });

  child.on('close', (code) => {
    session.alive = false;
    revokeToken(session.tokenHash);
    if (sessions.get(key) === session) sessions.delete(key);
    if (session.turn) {
      const turn = session.turn;
      session.turn = null;
      turn.done({
        status: 'failed',
        exitCode: code,
        error: `进程退出了（code ${code}）`,
      });
    }
  });

  return session;
}

function onSessionData(session, chunk) {
  session.buf += chunk;
  let idx;
  while ((idx = session.buf.indexOf('\n')) >= 0) {
    const line = session.buf.slice(0, idx).replace(/\r$/, '');
    session.buf = session.buf.slice(idx + 1);
    if (!line.trim()) continue;
    handleSessionLine(session, line);
  }
}

function handleSessionLine(session, line) {
  const turn = session.turn;
  const runId = turn ? turn.runId : 0;

  if (line.startsWith('{')) {
    let msg = null;
    try {
      msg = JSON.parse(line);
    } catch {
      msg = null;
    }
    if (msg && typeof msg === 'object') {
      switch (msg.type) {
        case 'delta':
          if (msg.text) appendOutput(runId, msg.text, session.userId);
          return;
        case 'reply':
          // 不再代发：旧 runner 输出 reply 只当日志，提醒它改用 API
          appendOutput(runId, `[reply 已忽略，请改用 pt dm / API 说话] ${msg.text || ''}\n`, session.userId);
          return;
        case 'skip':
          return;
        case 'session':
          if (msg.id) saveSessionId(session.userId, session.threadKey, String(msg.id));
          return;
        case 'done':
          if (turn) finishTurn(session, { exitCode: null });
          return;
        case 'error':
          if (turn) {
            turn.error = String(msg.message || msg.error || '未知错误');
            appendOutput(runId, `[error] ${turn.error}\n`, session.userId);
          }
          return;
        default:
          appendOutput(runId, line + '\n', session.userId);
          return;
      }
    }
  }

  appendOutput(runId, line + '\n', session.userId);
}

function saveSessionId(userId, threadKey, sessionId) {
  db.prepare(
    `INSERT INTO agent_sessions (user_id, thread_key, session_id, last_used_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, thread_key) DO UPDATE SET session_id = excluded.session_id, last_used_at = excluded.last_used_at`
  ).run(userId, threadKey, sessionId, Date.now());
}

function runSession(run, binding, payload, done) {
  let session;
  try {
    session = ensureSession(run, binding, run.thread_key);
  } catch (err) {
    done({ status: 'failed', error: err.message || String(err) });
    return;
  }

  if (session.turn) {
    // 同一个会话上一轮还没结束（理论上调度已经挡住了），直接报错而不是排队
    done({ status: 'failed', error: '这个会话还有一轮没跑完' });
    return;
  }

  const turn = {
    runId: run.id,
    error: '',
    timer: null,
    done,
  };
  session.turn = turn;
  session.lastUsed = Date.now();

  turn.timer = setTimeout(() => {
    appendOutput(run.id, '\n[timeout] 超过本轮时限，结束进程\n', run.user_id);
    session.turn = null;
    session.alive = false;
    killTree(session.proc.pid);
    sessions.delete(session.key);
    revokeToken(session.tokenHash);
    done({ status: 'failed', error: '执行超时，进程已被结束' });
  }, Math.max(5000, Number(binding.turn_timeout_ms) || 180_000));
  turn.timer.unref?.();

  try {
    session.proc.stdin.write(JSON.stringify(payload) + '\n');
  } catch (err) {
    clearTimeout(turn.timer);
    session.turn = null;
    done({ status: 'failed', error: `写不进去：${err.message}` });
  }
}

function finishTurn(session, { exitCode }) {
  const turn = session.turn;
  if (!turn) return;
  session.turn = null;
  clearTimeout(turn.timer);
  session.lastUsed = Date.now();

  if (turn.error) {
    turn.done({ status: 'failed', error: turn.error, exitCode });
    return;
  }
  turn.done({ status: 'done', exitCode });
}

function stopUserSessions(userId) {
  for (const [key, s] of sessions) {
    if (s.userId !== Number(userId)) continue;
    s.alive = false;
    killTree(s.proc.pid);
    sessions.delete(key);
    revokeToken(s.tokenHash);
  }
}

/* ------------------------------------------------------------------ */
/* 取消 / 收尸                                                         */
/* ------------------------------------------------------------------ */

function cancelRun(runId) {
  const id = Number(runId);
  const run = getRun(id);
  if (!run) return null;
  if (run.status === 'queued') {
    const q = queues.get(run.user_id) || [];
    const idx = q.indexOf(id);
    if (idx >= 0) q.splice(idx, 1);
    payloads.delete(id);
    db.prepare("UPDATE agent_runs SET status = 'canceled', error = ?, ended_at = ? WHERE id = ?").run(
      '取消掉了',
      Date.now(),
      id
    );
    takeOutput(id);
    publishRun(getRun(id));
    return runPayload(getRun(id));
  }
  if (run.status !== 'running') return runPayload(run);

  // 先落状态，再杀进程：进程退出时 finishRun 看到终态就只做收尾
  db.prepare("UPDATE agent_runs SET status = 'canceled', error = ?, ended_at = ? WHERE id = ?").run(
    '被取消了',
    Date.now(),
    id
  );

  const entry = active.get(id);
  if (entry && entry.child) killTree(entry.child.pid);

  for (const [key, s] of sessions) {
    if (s.turn && s.turn.runId === id) {
      const turn = s.turn;
      s.turn = null;
      clearTimeout(turn.timer);
      s.alive = false;
      killTree(s.proc.pid);
      sessions.delete(key);
      revokeToken(s.tokenHash);
      turn.done({ status: 'canceled', error: '被取消了' });
    }
  }

  publishRun(getRun(id));
  return runPayload(getRun(id));
}

function sweep() {
  const now = Date.now();
  for (const [key, s] of sessions) {
    if (s.turn || !s.alive) continue;
    const idle = Number(s.binding.idle_ms) || 600_000;
    if (now - s.lastUsed > idle) {
      s.alive = false;
      killTree(s.proc.pid);
      sessions.delete(key);
      revokeToken(s.tokenHash);
    }
  }
}

function startSweeper() {
  if (sweeper) return;
  sweeper = setInterval(sweep, SWEEP_MS);
  sweeper.unref?.();
}

function shutdown() {
  for (const s of sessions.values()) {
    s.alive = false;
    killTree(s.proc.pid);
    revokeToken(s.tokenHash);
  }
  sessions.clear();
  for (const entry of active.values()) {
    if (entry.child) killTree(entry.child.pid);
  }
  active.clear();
  if (sweeper) clearInterval(sweeper);
  sweeper = null;
  if (ticker) clearInterval(ticker);
  ticker = null;
}

/* ------------------------------------------------------------------ */
/* 查询                                                                */
/* ------------------------------------------------------------------ */

function listRuns({ userId = null, limit = 30, status = '' } = {}) {
  const n = Math.max(1, Math.min(200, Number(limit) || 30));
  const rows = userId
    ? db
        .prepare(
          `SELECT * FROM agent_runs WHERE user_id = ? ${status ? 'AND status = ?' : ''}
           ORDER BY id DESC LIMIT ?`
        )
        .all(...(status ? [userId, status, n] : [userId, n]))
    : db
        .prepare(
          `SELECT * FROM agent_runs ${status ? 'WHERE status = ?' : ''} ORDER BY id DESC LIMIT ?`
        )
        .all(...(status ? [status, n] : [n]));
  return rows.map(runPayload);
}

/** /api/agents 用：一次把所有账号的运行时状态捞出来。 */
function runtimeSnapshot() {
  const rows = db
    .prepare(
      `SELECT b.user_id, b.kind, b.mode, b.enabled,
              (SELECT created_at FROM agent_runs r WHERE r.user_id = b.user_id ORDER BY id DESC LIMIT 1) AS last_at,
              (SELECT status FROM agent_runs r WHERE r.user_id = b.user_id ORDER BY id DESC LIMIT 1) AS last_status
       FROM agent_bindings b`
    )
    .all();
  const map = new Map();
  for (const r of rows) {
    map.set(r.user_id, {
      bound: Boolean(r.enabled),
      kind: r.kind,
      mode: r.mode,
      running: running.get(r.user_id) || 0,
      sessions: countSessions(r.user_id),
      lastRunAt: r.last_at || 0,
      lastStatus: r.last_status || '',
    });
  }
  return map;
}

function runtimeFor(userId) {
  const binding = bindingPayload(bindingRow(userId), userId);
  return {
    binding,
    running: running.get(Number(userId)) || 0,
    sessions: countSessions(userId),
  };
}

function configure(opts = {}) {
  startSweeper();
  startTicker();
}

module.exports = {
  configure,
  notify,
  trigger,
  listRuns,
  getRun,
  runPayload,
  bindingRow,
  saveBinding,
  removeBinding,
  bindingPayload,
  runtimeFor,
  runtimeSnapshot,
  cancelRun,
  shutdown,
  // 测试和调试用
  _sessions: sessions,
  _queues: queues,
  _running: running,
};
