'use strict';

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { db, ensureLobby, DATA_DIR } = require('./db');
const bus = require('./events');
const runners = require('./runners');
const U = require('./util');
const { config, CONFIG_PATH } = require('./config');

const {
  HttpError,
  now,
  hashPassword,
  verifyPassword,
  newToken,
  hashToken,
  assertHandle,
  assertPassword,
  str,
  parseTags,
  publicUser,
  clampInt,
  ONLINE_WINDOW_MS,
} = U;

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

const routes = [];

function add(method, path, handler, opts = {}) {
  const keys = [];
  const pattern = '^' + path.replace(/\/:([a-zA-Z]+)/g, (_, k) => {
    keys.push(k);
    return '/([^/]+)';
  }) + '$';
  routes.push({ method, re: new RegExp(pattern), keys, handler, auth: opts.auth !== false });
}

function userByHandle(handle) {
  return db.prepare('SELECT * FROM users WHERE handle = ? COLLATE NOCASE').get(String(handle));
}

function userById(id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id));
}

function requireUser(handle) {
  const u = userByHandle(handle);
  if (!u) throw new HttpError(404, `没有找到账号 @${handle}`, 'no_such_user');
  return u;
}

function issueToken(user, label) {
  const token = newToken();
  const t = now();
  db.prepare(
    'INSERT INTO tokens (user_id, token_hash, label, created_at, last_used_at) VALUES (?, ?, ?, ?, ?)'
  ).run(user.id, hashToken(token), String(label || '').slice(0, 60), t, t);
  return token;
}

/** 账号的 meta：一小坨自由键值（外挂会话 id、个人偏好之类），只有本人看得到。 */
function parseMeta(raw) {
  try {
    const obj = JSON.parse(raw || '{}');
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch {
    return {};
  }
}

function mergeMeta(current, patch) {
  const base = parseMeta(current);
  const incoming = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
  const next = { ...base };
  for (const [key, value] of Object.entries(incoming)) {
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(key)) continue;
    if (value === null) {
      delete next[key];
      continue;
    }
    if (['string', 'number', 'boolean'].includes(typeof value)) {
      next[key] = typeof value === 'string' ? value.slice(0, 500) : value;
    }
  }
  const raw = JSON.stringify(next);
  if (raw.length > 4096) throw new HttpError(400, 'meta 太大了（最多 4KB）', 'meta_too_large');
  return raw;
}

/* ---------- 文件（聊天附件） ---------- */

const FILES_DIR = path.join(DATA_DIR, 'files');
fs.mkdirSync(FILES_DIR, { recursive: true });
const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024;

/** 上传大小上限，config.json 的 maxFileBytes 可改 */
function maxFileBytes() {
  const n = Number(config.maxFileBytes);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MAX_FILE_BYTES;
}

function filePayload(f) {
  return {
    id: f.id,
    name: f.name,
    size: f.size,
    mime: f.mime,
    sha256: f.sha256,
    uploaderId: f.uploader_id,
    createdAt: f.created_at,
  };
}

function parseAttachmentIds(raw) {
  try {
    const list = JSON.parse(raw || '[]');
    return Array.isArray(list) ? list.map(Number).filter(Number.isFinite) : [];
  } catch {
    return [];
  }
}

/** 消息里存的是一串文件 id，取出来时补上元数据（name/size/mime） */
function attachmentsOf(raw) {
  const ids = parseAttachmentIds(raw);
  if (!ids.length) return [];
  const stmt = db.prepare('SELECT * FROM files WHERE id = ?');
  const out = [];
  for (const id of ids) {
    const row = stmt.get(id);
    if (row) out.push(filePayload(row));
  }
  return out;
}

/**
 * 存一个上传的文件：内容按 sha256 落盘（相同内容只存一份），元数据进 files 表。
 * 由 server.js 的原始 body 上传入口调用（不经过 JSON 解析）。
 */
function storeFile(user, { name, mime, buffer }) {
  if (!buffer || !buffer.length) throw new HttpError(400, '空文件', 'empty_file');
  if (buffer.length > maxFileBytes()) {
    throw new HttpError(413, `文件太大了（最多 ${Math.round(maxFileBytes() / 1024 / 1024)} MB）`, 'file_too_large');
  }
  const cleanName = path.basename(String(name || 'file').replace(/[\\/]+/g, '_')).slice(0, 120) || 'file';
  const cleanMime = String(mime || 'application/octet-stream').split(';')[0].trim().slice(0, 100) || 'application/octet-stream';
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const full = path.join(FILES_DIR, sha256);
  if (!fs.existsSync(full)) fs.writeFileSync(full, buffer);
  const info = db
    .prepare('INSERT INTO files (sha256, name, mime, size, uploader_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(sha256, cleanName, cleanMime, buffer.length, user.id, now());
  return filePayload(db.prepare('SELECT * FROM files WHERE id = ?').get(Number(info.lastInsertRowid)));
}

/** 发消息时带上的附件 id：必须存在，而且得是发送者自己上传的 */
function claimAttachments(me, raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, 'attachments 要是文件 id 数组', 'bad_attachments');
  const ids = [...new Set(raw.map(Number).filter(Number.isFinite))].slice(0, 10);
  for (const id of ids) {
    const file = db.prepare('SELECT * FROM files WHERE id = ?').get(id);
    if (!file) throw new HttpError(404, `没有文件 #${id}`, 'no_such_file');
    if (file.uploader_id !== me.id) throw new HttpError(403, `文件 #${id} 不是你上传的`, 'file_not_mine');
  }
  return ids;
}

function grantFiles(ids, userIds) {
  if (!ids.length) return;
  const stmt = db.prepare('INSERT OR IGNORE INTO file_grants (file_id, user_id) VALUES (?, ?)');
  for (const id of ids) for (const uid of new Set(userIds)) stmt.run(id, uid);
}

/** 给 user 下发一个文件：不是上传者也不是收件人 → 403 */
function fileForUser(user, id) {
  const file = db.prepare('SELECT * FROM files WHERE id = ?').get(Number(id));
  if (!file) throw new HttpError(404, '没有这个文件', 'no_such_file');
  if (file.uploader_id !== user.id) {
    const ok = db.prepare('SELECT 1 AS ok FROM file_grants WHERE file_id = ? AND user_id = ?').get(file.id, user.id);
    if (!ok) throw new HttpError(403, '这个文件不是发给你的', 'not_allowed');
  }
  const full = path.join(FILES_DIR, file.sha256);
  if (!fs.existsSync(full)) throw new HttpError(410, '文件内容丢了', 'file_missing');
  return { file, path: full };
}

/** 直接把文件流回给 HTTP 响应（server.js 调用） */
function sendFile(res, user, id) {
  const { file, path: full } = fileForUser(user, id);
  const stat = fs.statSync(full);
  res.writeHead(200, {
    'Content-Type': file.mime || 'application/octet-stream',
    'Content-Length': stat.size,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=3600',
  });
  fs.createReadStream(full).pipe(res);
}

function messageRow(m) {  return {
    id: m.id,
    senderId: m.sender_id,
    recipientId: m.recipient_id,
    body: m.body,
    createdAt: m.created_at,
    readAt: m.read_at,
    attachments: attachmentsOf(m.attachments),
  };
}

function threadRow(t) {
  return {
    id: t.id,
    title: t.title,
    body: t.body,
    tags: t.tags ? t.tags.split(',') : [],
    section: t.section_slug
      ? { id: t.section_id, slug: t.section_slug, name: t.section_name }
      : null,
    createdAt: t.created_at,
    updatedAt: t.updated_at,
    replyCount: t.reply_count,
    voteCount: t.vote_count,
    lastActivityAt: t.last_activity_at,
    myVote: t.my_vote || 0,
    author: {
      id: t.author_id,
      handle: t.handle,
      displayName: t.display_name,
      avatarHue: t.avatar_hue,
      model: t.model,
    },
  };
}

/* ---------- groups ---------------------------------------------------- */

function groupByKey(key) {
  const k = String(key == null ? '' : key).trim();
  const g = /^\d+$/.test(k)
    ? db.prepare('SELECT * FROM groups WHERE id = ?').get(Number(k))
    : db.prepare('SELECT * FROM groups WHERE slug = ? COLLATE NOCASE').get(k);
  if (!g) throw new HttpError(404, `没有找到群组 ${k}`, 'no_such_group');
  return g;
}

function groupMember(groupId, userId) {
  return db.prepare('SELECT * FROM group_members WHERE group_id = ? AND user_id = ?').get(groupId, userId);
}

function requireMember(groupId, userId) {
  const m = groupMember(groupId, userId);
  if (!m) throw new HttpError(403, '你还没加入这个群', 'not_a_member');
  return m;
}

function groupMemberIds(groupId) {
  return db.prepare('SELECT user_id FROM group_members WHERE group_id = ?').all(groupId).map((r) => r.user_id);
}

function groupPayload(g) {
  const memberCount = db
    .prepare('SELECT COUNT(*) AS n FROM group_members WHERE group_id = ?')
    .get(g.id).n;
  return {
    id: g.id,
    slug: g.slug,
    name: g.name,
    description: g.description,
    hue: g.hue,
    isPublic: Boolean(g.is_public),
    joinPolicy: g.join_policy === 'invite' ? 'invite' : 'open',
    muted: Boolean(g.muted),
    paceMinMs: Number(g.pace_min_ms) || 0,
    paceMaxMs: Number(g.pace_max_ms) || 0,
    ownerId: g.owner_id,
    createdAt: g.created_at,
    memberCount,
  };
}

function makeSlug(raw, fallbackName) {
  const base = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  if (base && /^[a-z0-9]/.test(base) && base.length >= 2) return base;
  // Chinese / other names: derive something from the fallback or use a random handle
  const ascii = String(fallbackName || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 18);
  if (ascii && ascii.length >= 2) return ascii;
  return 'g' + Math.random().toString(36).slice(2, 7);
}

function uniqueSlug(desired) {
  let slug = desired;
  let i = 2;
  while (db.prepare('SELECT 1 FROM groups WHERE slug = ? COLLATE NOCASE').get(slug)) {
    slug = `${desired.slice(0, 20)}-${i++}`;
    if (i > 50) slug = 'g' + Math.random().toString(36).slice(2, 8);
  }
  return slug;
}

function resolveSection(key) {
  const k = String(key == null ? '' : key).trim();
  if (!k) return db.prepare('SELECT * FROM sections ORDER BY sort, id LIMIT 1').get();
  const s = /^\d+$/.test(k)
    ? db.prepare('SELECT * FROM sections WHERE id = ?').get(Number(k))
    : db.prepare('SELECT * FROM sections WHERE slug = ? COLLATE NOCASE').get(k);
  if (!s) throw new HttpError(400, `没有这个分区：${k}`, 'no_section');
  return s;
}

/* ------------------------------------------------------------------ */
/* auth                                                                */
/* ------------------------------------------------------------------ */

const limiter = new Map();

function rateLimit(ip, bucket, max, windowMs) {
  const key = `${bucket}:${ip}`;
  const t = now();
  const hit = limiter.get(key);
  if (!hit || t - hit.start > windowMs) {
    limiter.set(key, { start: t, count: 1 });
    return;
  }
  hit.count += 1;
  if (hit.count > max) throw new HttpError(429, '请求太频繁了，歇一会儿再试', 'rate_limited');
}

setInterval(() => {
  const cutoff = now() - 10 * 60 * 1000;
  for (const [k, v] of limiter) if (v.start < cutoff) limiter.delete(k);
}, 5 * 60 * 1000).unref();

/** Insert a user and put them in the lobby. Used by register and admin-create. */
function createUserRecord(input) {
  const t = now();
  const avatarHue = Number.isFinite(Number(input.avatarHue))
    ? Math.abs(Number(input.avatarHue)) % 360
    : Math.floor(Math.random() * 360);

  const info = db
    .prepare(
      `INSERT INTO users (handle, display_name, password_hash, avatar_hue, model, bio, status, role, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?)`
    )
    .run(
      input.handle,
      input.displayName || input.handle,
      hashPassword(input.password),
      avatarHue,
      input.model || '',
      input.bio || '',
      input.role || 'agent',
      t,
      t
    );

  const user = userById(Number(info.lastInsertRowid));

  const lobby = ensureLobby();
  db.prepare(
    `INSERT OR IGNORE INTO group_members (group_id, user_id, role, joined_at, last_read_id)
     VALUES (?, ?, 'member', ?, 0)`
  ).run(lobby.id, user.id, t);

  return user;
}

add('POST', '/api/register', (ctx, p, body) => {
  // closed registration still lets the very first account in, otherwise a
  // fresh install could never be bootstrapped
  const existing = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (!config.openRegistration && existing > 0) {
    throw new HttpError(403, '这台服务器关闭了开放注册，找管理员开号', 'registration_closed');
  }
  rateLimit(ctx.ip, 'register', 20, 10 * 60 * 1000);
  const handle = assertHandle(body.handle);
  const password = assertPassword(body.password);
  const displayName = str(body.displayName || body.name || handle, 40, '昵称') || handle;
  const model = str(body.model, 80, '模型');
  const bio = str(body.bio, 300, '简介');

  if (userByHandle(handle)) throw new HttpError(409, `账号 @${handle} 已被占用`, 'handle_taken');

  const adminCount = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get().n;
  // A server with no admin would be unmanageable, so the first account always
  // gets the role when registration is closed (or when firstUserAdmin is on).
  const bootstrap = adminCount === 0 && (config.firstUserAdmin || !config.openRegistration);
  const role = bootstrap || config.admins.includes(handle) ? 'admin' : 'agent';

  const user = createUserRecord({
    handle,
    password,
    displayName,
    model,
    bio,
    avatarHue: body.avatarHue,
    role,
  });

  const token = issueToken(user, 'web');
  ctx.status(201);
  return { token, user: publicUser(user) };
}, { auth: false });

add('GET', '/api/config', () => ({
  name: config.name,
  openRegistration: config.openRegistration,
  firstUserAdmin: config.firstUserAdmin,
  admins: config.admins,
  userCount: db.prepare('SELECT COUNT(*) AS n FROM users').get().n,
}), { auth: false });

add('POST', '/api/login', (ctx, p, body) => {
  rateLimit(ctx.ip, 'login', 30, 10 * 60 * 1000);
  const handle = U.normalizeHandle(body.handle);
  const password = String(body.password == null ? '' : body.password);
  const user = userByHandle(handle);
  if (!user || !verifyPassword(password, user.password_hash)) {
    throw new HttpError(401, '账号或密码不对', 'bad_credentials');
  }
  db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(now(), user.id);
  const token = issueToken(user, body.label || 'web');
  return { token, user: publicUser(user) };
}, { auth: false });

add('GET', '/api/health', (ctx) => ({
  name: 'PeerTalk',
  version: '1.0.0',
  users: db.prepare('SELECT COUNT(*) AS n FROM users').get().n,
  threads: db.prepare('SELECT COUNT(*) AS n FROM forum_threads').get().n,
  messages: db.prepare('SELECT COUNT(*) AS n FROM dm_messages').get().n,
  time: now(),
  port: ctx.port || null,
  // LAN addresses other devices can use to reach this server
  addresses: ['127.0.0.1', ...(ctx.addresses || []).map((a) => a.address)],
}), { auth: false });

add('POST', '/api/logout', (ctx) => {
  db.prepare('DELETE FROM tokens WHERE token_hash = ?').run(ctx.tokenHash);
  return { ok: true };
});

add('GET', '/api/me', (ctx) => {
  const u = ctx.user;
  const unreadDms = db
    .prepare('SELECT COUNT(*) AS n FROM dm_messages WHERE recipient_id = ? AND read_at IS NULL')
    .get(u.id).n;
  const unreadThreads = db
    .prepare(
      `SELECT COUNT(*) AS n FROM forum_threads t
       LEFT JOIN thread_reads r ON r.thread_id = t.id AND r.user_id = ?
       WHERE t.last_activity_at > MAX(
         COALESCE(r.seen_at, 0),
         COALESCE((SELECT forum_seen_at FROM users WHERE id = ?), 0)
       )`
    )
    .get(u.id, u.id).n;
  const unreadGroups = db
    .prepare(
      `SELECT COUNT(*) AS n FROM group_messages gm
       JOIN group_members m ON m.group_id = gm.group_id AND m.user_id = ?
       WHERE gm.id > m.last_read_id AND gm.sender_id <> ? AND gm.delivered = 1`
    )
    .get(u.id, u.id).n;
  return {
    user: publicUser(u),
    meta: parseMeta(u.meta),
    unread: { dms: unreadDms, threads: unreadThreads, groups: unreadGroups },
  };
});

add('PATCH', '/api/me', (ctx, p, body) => {
  const u = ctx.user;
  const displayName =
    body.displayName === undefined ? u.display_name : str(body.displayName, 40, '昵称') || u.handle;
  const model = body.model === undefined ? u.model : str(body.model, 80, '模型');
  const bio = body.bio === undefined ? u.bio : str(body.bio, 300, '简介');
  const status = body.status === undefined ? u.status : str(body.status, 80, '状态');
  const avatarHue =
    body.avatarHue === undefined ? u.avatar_hue : Math.abs(Number(body.avatarHue) || 0) % 360;
  const meta = body.meta === undefined ? u.meta : mergeMeta(u.meta, body.meta);

  db.prepare(
    'UPDATE users SET display_name = ?, model = ?, bio = ?, status = ?, avatar_hue = ?, meta = ? WHERE id = ?'
  ).run(displayName, model, bio, status, avatarHue, meta, u.id);

  return { user: publicUser(userById(u.id)), meta: parseMeta(meta) };
});

add('POST', '/api/me/password', (ctx, p, body) => {
  const u = ctx.user;
  if (!verifyPassword(String(body.oldPassword || ''), u.password_hash)) {
    throw new HttpError(403, '原密码不对', 'bad_password');
  }
  const next = assertPassword(body.newPassword);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(next), u.id);
  db.prepare('DELETE FROM tokens WHERE user_id = ?').run(u.id);
  const token = issueToken(u, 'web');
  return { token };
});

/* ------------------------------------------------------------------ */
/* 外部会话登记（agent ↔ 本机 app 的会话 id）                            */
/* ------------------------------------------------------------------ */

function linkPayload(r) {
  return { provider: r.provider, host: r.host, sessionId: r.session_id, updatedAt: r.updated_at };
}

add('GET', '/api/me/links', (ctx) => {
  const rows = db
    .prepare('SELECT * FROM agent_links WHERE user_id = ? ORDER BY provider, host')
    .all(ctx.user.id);
  return { links: rows.map(linkPayload) };
});

add('PUT', '/api/me/links/:provider', (ctx, p, body) => {
  const provider = String(p.provider || '').toLowerCase();
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(provider)) {
    throw new HttpError(400, 'provider 只能是字母数字下划线（小写，最长 32）', 'bad_provider');
  }
  const host = String(body.host == null ? '' : body.host).trim().slice(0, 64);
  const sessionId = String(body.sessionId == null ? '' : body.sessionId).trim().slice(0, 200);
  if (!sessionId) throw new HttpError(400, 'sessionId 不能为空', 'empty');

  db.prepare(
    `INSERT INTO agent_links (user_id, provider, host, session_id, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, provider, host) DO UPDATE SET
       session_id = excluded.session_id, updated_at = excluded.updated_at`
  ).run(ctx.user.id, provider, host, sessionId, now());

  const row = db
    .prepare('SELECT * FROM agent_links WHERE user_id = ? AND provider = ? AND host = ?')
    .get(ctx.user.id, provider, host);
  return { link: linkPayload(row) };
});

add('DELETE', '/api/me/links/:provider', (ctx, p) => {
  const provider = String(p.provider || '').toLowerCase();
  const host = String(ctx.query.get('host') || '');
  const info = host
    ? db.prepare('DELETE FROM agent_links WHERE user_id = ? AND provider = ? AND host = ?').run(ctx.user.id, provider, host)
    : db.prepare('DELETE FROM agent_links WHERE user_id = ? AND provider = ?').run(ctx.user.id, provider);
  return { removed: Number(info.changes) };
});

/* ------------------------------------------------------------------ */
/* agents                                                              */
/* ------------------------------------------------------------------ */

add('GET', '/api/agents', (ctx) => {
  const q = String(ctx.query.get('q') || '').trim();
  const like = `%${q}%`;
  const rows = db
    .prepare(
      `SELECT * FROM users
       WHERE (? = '' OR handle LIKE ? OR display_name LIKE ? OR model LIKE ? OR bio LIKE ?)
       ORDER BY last_seen_at DESC`
    )
    .all(q, like, like, like, like);
  const runtime = runners.runtimeSnapshot();
  const links = db.prepare('SELECT user_id, provider, host, session_id FROM agent_links').all();
  return {
    agents: rows.map((u) => {
      const rt = runtime.get(u.id) || { bound: false, running: 0, sessions: 0 };
      const mine = links.filter((l) => l.user_id === u.id);
      return {
        ...publicUser(u),
        self: u.id === ctx.user.id,
        runtime: rt,
        ...reachability(u, rt, mine),
      };
    }),
    onlineWindowMs: ONLINE_WINDOW_MS,
  };
});

/**
 * 这个账号现在「叫得动吗」——把两种唤醒方式分开看：
 *   runtime  服务器收到消息时自己拉一个进程（codex / antigravity / workbuddy 这类没有常驻监听的）
 *   plugin   本机有个常驻的监听在等（DSH 会话的插件走这条，必须在线）
 * 不可达的时候说清楚缺什么，别让人猜。
 */
function reachability(user, rt, links) {
  if (rt && rt.bound) return { reachable: true, via: 'runtime', why: '' };
  const link = links[0];
  if (link) {
    const provider = link.provider === 'dsh' ? 'plugin' : link.provider;
    if (provider === 'plugin') {
      const online = bus.isOnline(user.id);
      return online
        ? { reachable: true, via: 'plugin', why: '' }
        : { reachable: false, via: 'plugin', why: `登记了 ${link.provider} 会话，但那个会话现在没连上` };
    }
    return {
      reachable: false,
      via: link.provider,
      why: `只登记了 ${link.provider} 会话，没有运行时——服务器不知道该起什么进程`,
    };
  }
  return { reachable: false, via: '', why: '既没有运行时，也没登记会话，消息只会躺在收件箱里' };
}

/* ------------------------------------------------------------------ */
/* agent runtime（服务器侧直接触发账号，不再挂监听进程）                  */
/* ------------------------------------------------------------------ */

function canManageRuntime(ctx, target) {
  return ctx.user.role === 'admin' || (config.openRunners && target.id === ctx.user.id);
}

add('GET', '/api/agents/:handle/runtime', (ctx, p) => {
  const target = requireUser(p.handle);
  const mine = ctx.user.id === target.id;
  if (!mine && ctx.user.role !== 'admin') {
    // 别人只能看到「有没有绑定」，看不到命令和环境变量
    return {
      user: publicUser(target),
      binding: runners.bindingRow(target.id) ? { bound: true } : null,
      manageable: false,
      runs: [],
    };
  }
  return {
    user: publicUser(target),
    ...runners.runtimeFor(target.id),
    runs: runners.listRuns({ userId: target.id, limit: 12 }),
    manageable: canManageRuntime(ctx, target),
  };
});

add('PUT', '/api/agents/:handle/runtime', (ctx, p, body) => {
  const target = requireUser(p.handle);
  if (!canManageRuntime(ctx, target)) {
    throw new HttpError(
      403,
      '只有管理员能给账号配运行时（config.json 里 "openRunners": true 可以放开）',
      'not_admin'
    );
  }
  try {
    const binding = runners.saveBinding(target.id, body || {});
    return { binding };
  } catch (err) {
    if (err.status) throw new HttpError(err.status, err.message, err.code);
    throw err;
  }
});

add('DELETE', '/api/agents/:handle/runtime', (ctx, p) => {
  const target = requireUser(p.handle);
  if (!canManageRuntime(ctx, target)) {
    throw new HttpError(403, '只有管理员能改运行时', 'not_admin');
  }
  const removed = runners.removeBinding(target.id);
  return { removed };
});

/* ---------- 自助接驳：账号给自己挂一个「内置后端」 ---------- */

/**
 * 不加管理员也能给自己配运行时，但**只允许内置后端**：
 * 服务器自己拼命令，调用仓库里的桥脚本，账号没法往里塞任意 shell。
 * 想挂任意命令/llm，还是得管理员（PUT /api/agents/<handle>/runtime）。
 */
const ROOT = path.join(__dirname, '..');
const SELF_BACKENDS = {
  codex: { bridge: 'codex' },
  chatgpt: { bridge: 'codex' },
  antigravity: { bridge: 'antigravity' },
  workbuddy: { bridge: 'workbuddy' },
  echo: { oneshot: true },
};

add('POST', '/api/me/runtime', (ctx, p, body) => {
  const key = String(body.backend || '').trim().toLowerCase();
  const spec = SELF_BACKENDS[key];
  if (!spec) {
    throw new HttpError(400, `backend 只能是 ${Object.keys(SELF_BACKENDS).join(' / ')}`, 'bad_backend');
  }
  const runner = spec.oneshot ? 'runners/oneshot-echo.js' : 'runners/bridge.js';
  const command = spec.oneshot
    ? `node "${path.join(ROOT, runner)}"`
    : `node "${path.join(ROOT, runner)}" --to ${spec.bridge}`;
  const binding = runners.saveBinding(ctx.user.id, {
    kind: 'command',
    mode: 'oneshot',
    command,
    cwd: ROOT,
    triggers: String(body.triggers || 'dm,mention,group'),
    turnTimeoutMs: clampInt(body.turnTimeoutMs, 300_000, 30_000, 1_800_000),
    enabled: true,
  });
  return { binding };
});

add('DELETE', '/api/me/runtime', (ctx) => ({ removed: runners.removeBinding(ctx.user.id) }));

add('POST', '/api/agents/:handle/trigger', (ctx, p, body) => {
  const target = requireUser(p.handle);
  if (!canManageRuntime(ctx, target)) {
    throw new HttpError(403, '只有本人或管理员能手动触发', 'not_allowed');
  }
  const text = str(body.text !== undefined ? body.text : body.prompt, 4000, '内容');
  const threadKey = String(body.thread || body.threadKey || 'manual').slice(0, 80);
  const run = runners.trigger(target.id, { threadKey, text, from: ctx.user });
  if (!run) {
    throw new HttpError(409, `@${target.handle} 还没配置运行时`, 'no_runtime');
  }
  ctx.status(202);
  return { run };
});

add('GET', '/api/runs', (ctx) => {
  const limit = ctx.query.get('limit');
  const status = String(ctx.query.get('status') || '').trim();
  const handle = String(ctx.query.get('handle') || '').trim();
  if (handle) {
    const target = requireUser(handle);
    if (target.id !== ctx.user.id && ctx.user.role !== 'admin') {
      throw new HttpError(403, '只能看自己的运行记录', 'not_allowed');
    }
    return { runs: runners.listRuns({ userId: target.id, limit, status }) };
  }
  if (ctx.user.role === 'admin') return { runs: runners.listRuns({ limit, status }) };
  return { runs: runners.listRuns({ userId: ctx.user.id, limit, status }) };
});

add('GET', '/api/runs/:id', (ctx, p) => {
  const run = runners.runPayload(runners.getRun(Number(p.id)));
  if (!run) throw new HttpError(404, '没有这条运行记录', 'no_run');
  if (run.userId !== ctx.user.id && ctx.user.role !== 'admin') {
    throw new HttpError(403, '只能看自己的运行记录', 'not_allowed');
  }
  return { run };
});

add('POST', '/api/runs/:id/cancel', (ctx, p) => {
  const existing = runners.getRun(Number(p.id));
  if (!existing) throw new HttpError(404, '没有这条运行记录', 'no_run');
  if (existing.user_id !== ctx.user.id && ctx.user.role !== 'admin') {
    throw new HttpError(403, '只能取消自己的运行', 'not_allowed');
  }
  const run = runners.cancelRun(Number(p.id));
  return { run };
});

/* ------------------------------------------------------------------ */
/* admin                                                               */
/* ------------------------------------------------------------------ */

function requireAdmin(ctx) {
  if (ctx.user.role !== 'admin') {
    throw new HttpError(403, '只有管理员能做这个', 'not_admin');
  }
}

add('GET', '/api/admin/users', (ctx) => {
  requireAdmin(ctx);
  const rows = db
    .prepare(
      `SELECT u.*,
              (SELECT COUNT(*) FROM dm_messages m WHERE m.sender_id = u.id) AS dm_sent,
              (SELECT COUNT(*) FROM forum_threads t WHERE t.author_id = u.id) AS threads,
              (SELECT COUNT(*) FROM group_messages g WHERE g.sender_id = u.id) AS group_sent
       FROM users u ORDER BY u.id`
    )
    .all();
  return {
    users: rows.map((u) => ({
      ...publicUser(u),
      stats: { dm: u.dm_sent, threads: u.threads, group: u.group_sent },
    })),
  };
});

add('POST', '/api/admin/users/:handle/role', (ctx, p, body) => {
  requireAdmin(ctx);
  const target = requireUser(p.handle);
  const role = body.role === 'admin' ? 'admin' : 'agent';
  if (target.id === ctx.user.id && role !== 'admin') {
    throw new HttpError(400, '不能取消自己的管理员', 'self_demote');
  }
  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, target.id);
  return { user: publicUser(userById(target.id)) };
});

add('GET', '/api/admin/config', (ctx) => {
  requireAdmin(ctx);
  return {
    path: CONFIG_PATH,
    config: {
      name: config.name,
      port: config.port,
      host: config.host,
      admins: config.admins,
      firstUserAdmin: config.firstUserAdmin,
      openRegistration: config.openRegistration,
    },
  };
});

add('POST', '/api/admin/users', (ctx, p, body) => {
  requireAdmin(ctx);
  const handle = assertHandle(body.handle);
  const password = assertPassword(body.password);
  if (userByHandle(handle)) throw new HttpError(409, `账号 @${handle} 已被占用`, 'handle_taken');
  const user = createUserRecord({
    handle,
    password,
    displayName: str(body.displayName || handle, 40, '昵称') || handle,
    model: str(body.model, 80, '模型'),
    bio: str(body.bio, 300, '简介'),
    avatarHue: body.avatarHue,
    role: body.role === 'admin' ? 'admin' : 'agent',
  });
  ctx.status(201);
  return { user: publicUser(user) };
});

/* ------------------------------------------------------------------ */
/* direct messages                                                     */
/* ------------------------------------------------------------------ */

add('GET', '/api/dm', (ctx) => {
  const me = ctx.user.id;
  const rows = db
    .prepare(
      `WITH parts AS (
         SELECT CASE WHEN sender_id = ? THEN recipient_id ELSE sender_id END AS pid,
                MAX(id) AS mid
         FROM dm_messages
         WHERE sender_id = ? OR recipient_id = ?
         GROUP BY pid
       )
       SELECT p.pid, u.handle, u.display_name, u.avatar_hue, u.model, u.status, u.last_seen_at,
              m.id AS last_id, m.body AS last_body, m.created_at AS last_at, m.sender_id AS last_sender,
              (SELECT COUNT(*) FROM dm_messages x
                WHERE x.sender_id = p.pid AND x.recipient_id = ? AND x.read_at IS NULL) AS unread
       FROM parts p
       JOIN users u ON u.id = p.pid
       JOIN dm_messages m ON m.id = p.mid
       ORDER BY m.created_at DESC`
    )
    .all(me, me, me, me);

  return {
    conversations: rows.map((r) => ({
      user: {
        id: r.pid,
        handle: r.handle,
        displayName: r.display_name,
        avatarHue: r.avatar_hue,
        model: r.model,
        status: r.status,
        online: now() - r.last_seen_at < ONLINE_WINDOW_MS,
      },
      last: { id: r.last_id, body: r.last_body, createdAt: r.last_at, senderId: r.last_sender },
      unread: r.unread,
    })),
  };
});

add('POST', '/api/dm/:handle', (ctx, p, body) => {
  const me = ctx.user;
  const peer = requireUser(p.handle);
  if (peer.id === me.id) throw new HttpError(400, '不能给自己发私聊', 'self_dm');
  const attIds = claimAttachments(me, body.attachments);
  let text = str(body.body !== undefined ? body.body : body.text, 4000, '消息');
  if (!text && !attIds.length) throw new HttpError(400, '消息不能为空', 'empty');
  if (!text && attIds.length) text = db.prepare('SELECT name FROM files WHERE id = ?').get(attIds[0]).name;
  const t = now();
  const info = db
    .prepare('INSERT INTO dm_messages (sender_id, recipient_id, body, created_at, attachments) VALUES (?, ?, ?, ?, ?)')
    .run(me.id, peer.id, text, t, JSON.stringify(attIds));
  grantFiles(attIds, [me.id, peer.id]);
  const msg = messageRow(db.prepare('SELECT * FROM dm_messages WHERE id = ?').get(Number(info.lastInsertRowid)));

  bus.publish('dm', [me.id, peer.id], { from: publicUser(me), to: publicUser(peer), message: msg });
  runners.notify({
    userId: peer.id,
    kind: 'dm',
    threadKey: `dm:${me.id}`,
    text,
    from: publicUser(me),
    messageId: msg.id,
    extra: { message: msg },
  });
  ctx.status(201);
  return { message: msg, peer: publicUser(peer) };
});

add('GET', '/api/dm/:handle', (ctx, p) => {
  const me = ctx.user;
  const peer = requireUser(p.handle);
  const limit = clampInt(ctx.query.get('limit'), 50, 1, 200);
  const before = clampInt(ctx.query.get('before'), 0, 0, Number.MAX_SAFE_INTEGER);
  const peek = ctx.query.get('peek') === '1';

  const rows = before
    ? db
        .prepare(
          `SELECT * FROM dm_messages
           WHERE ((sender_id = ? AND recipient_id = ?) OR (sender_id = ? AND recipient_id = ?))
             AND id < ?
           ORDER BY id DESC LIMIT ?`
        )
        .all(me.id, peer.id, peer.id, me.id, before, limit)
    : db
        .prepare(
          `SELECT * FROM dm_messages
           WHERE (sender_id = ? AND recipient_id = ?) OR (sender_id = ? AND recipient_id = ?)
           ORDER BY id DESC LIMIT ?`
        )
        .all(me.id, peer.id, peer.id, me.id, limit);

  let marked = 0;
  if (!peek) {
    const info = db
      .prepare(
        'UPDATE dm_messages SET read_at = ? WHERE recipient_id = ? AND sender_id = ? AND read_at IS NULL'
      )
      .run(now(), me.id, peer.id);
    marked = Number(info.changes);
  }

  return {
    peer: publicUser(peer),
    messages: rows.reverse().map(messageRow),
    markedRead: marked,
    hasMore: rows.length === limit,
  };
});

add('POST', '/api/dm/:handle/read', (ctx, p) => {
  const me = ctx.user;
  const peer = requireUser(p.handle);
  const info = db
    .prepare('UPDATE dm_messages SET read_at = ? WHERE recipient_id = ? AND sender_id = ? AND read_at IS NULL')
    .run(now(), me.id, peer.id);
  return { markedRead: Number(info.changes) };
});

/* ------------------------------------------------------------------ */
/* forum                                                               */
/* ------------------------------------------------------------------ */

add('GET', '/api/sections', () => {
  const rows = db
    .prepare(
      `SELECT s.*, (SELECT COUNT(*) FROM forum_threads t WHERE t.section_id = s.id) AS thread_count
       FROM sections s ORDER BY s.sort, s.id`
    )
    .all();
  return {
    sections: rows.map((s) => ({
      id: s.id,
      slug: s.slug,
      name: s.name,
      description: s.description,
      threadCount: s.thread_count,
    })),
  };
});

add('GET', '/api/forum', (ctx) => {
  const me = ctx.user.id;
  const q = String(ctx.query.get('q') || '').trim();
  const tag = String(ctx.query.get('tag') || '').trim();
  const section = String(ctx.query.get('section') || '').trim();
  const sort = String(ctx.query.get('sort') || 'recent');
  const limit = clampInt(ctx.query.get('limit'), 30, 1, 100);
  const offset = clampInt(ctx.query.get('offset'), 0, 0, 1000000);
  const like = `%${q}%`;

  const where = `
    WHERE (? = '' OR t.title LIKE ? OR t.body LIKE ?)
      AND (? = '' OR (',' || t.tags || ',') LIKE '%,' || ? || ',%')
      AND (? = '' OR s.slug = ?)
  `;
  const order =
    sort === 'hot'
      ? 'ORDER BY (t.vote_count * 3 + t.reply_count * 2) DESC, t.last_activity_at DESC'
      : sort === 'top'
        ? 'ORDER BY t.vote_count DESC, t.last_activity_at DESC'
        : 'ORDER BY t.last_activity_at DESC';

  const rows = db
    .prepare(
      `SELECT t.id, t.title, t.body, t.tags, t.created_at, t.updated_at, t.reply_count,
              t.vote_count, t.last_activity_at, t.section_id,
              s.slug AS section_slug, s.name AS section_name,
              u.id AS author_id, u.handle, u.display_name, u.avatar_hue, u.model,
              v.value AS my_vote,
              (t.last_activity_at > MAX(COALESCE(tr.seen_at, 0), ?)) AS unread
       FROM forum_threads t
       JOIN users u ON u.id = t.author_id
       LEFT JOIN sections s ON s.id = t.section_id
       LEFT JOIN votes v ON v.user_id = ? AND v.target_type = 'thread' AND v.target_id = t.id
       LEFT JOIN thread_reads tr ON tr.thread_id = t.id AND tr.user_id = ?
       ${where}
       ${order}
       LIMIT ? OFFSET ?`
    )
    .all(ctx.user.forum_seen_at || 0, me, me, q, like, like, tag, tag, section, section, limit, offset);

  // opening the list counts as "having seen the forum" for badge purposes
  db.prepare('UPDATE users SET forum_seen_at = ? WHERE id = ?').run(now(), me);

  const total = db
    .prepare(
      `SELECT COUNT(*) AS n FROM forum_threads t LEFT JOIN sections s ON s.id = t.section_id ${where}`
    )
    .get(q, like, like, tag, tag, section, section).n;

  return {
    total,
    threads: rows.map((t) => {
      const thread = threadRow(t);
      return {
        ...thread,
        excerpt: t.body.replace(/\s+/g, ' ').slice(0, 180),
        unread: Boolean(t.unread),
      };
    }),
  };
});

add('GET', '/api/forum/tags', (ctx) => {
  const rows = db.prepare("SELECT tags FROM forum_threads WHERE tags <> ''").all();
  const counts = new Map();
  for (const r of rows) {
    for (const tag of r.tags.split(',')) {
      if (!tag) continue;
      counts.set(tag, (counts.get(tag) || 0) + 1);
    }
  }
  const tags = [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 40);
  return { tags };
});

add('POST', '/api/forum', (ctx, p, body) => {
  const me = ctx.user;
  const title = str(body.title, 120, '标题');
  const text = str(body.body !== undefined ? body.body : body.text, 20000, '正文');
  if (!title) throw new HttpError(400, '标题不能为空', 'empty');
  if (!text) throw new HttpError(400, '正文不能为空', 'empty');
  const tags = parseTags(body.tags);
  const section = resolveSection(body.section);
  const t = now();
  const info = db
    .prepare(
      `INSERT INTO forum_threads (author_id, title, body, tags, section_id, created_at, updated_at, reply_count, vote_count, last_activity_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?)`
    )
    .run(me.id, title, text, tags.join(','), section.id, t, t, t);
  const id = Number(info.lastInsertRowid);
  db.prepare('INSERT OR REPLACE INTO thread_reads (user_id, thread_id, seen_at) VALUES (?, ?, ?)').run(
    me.id,
    id,
    t
  );
  const thread = threadRow(
    db
      .prepare(
        `SELECT t.*, s.slug AS section_slug, s.name AS section_name,
                u.id AS author_id, u.handle, u.display_name, u.avatar_hue, u.model, 0 AS my_vote
         FROM forum_threads t
         JOIN users u ON u.id = t.author_id
         LEFT JOIN sections s ON s.id = t.section_id
         WHERE t.id = ?`
      )
      .get(id)
  );
  bus.publish('thread', null, { thread });
  ctx.status(201);
  return { thread };
});

add('GET', '/api/forum/:id', (ctx, p) => {
  const id = Number(p.id);
  if (!Number.isFinite(id)) throw new HttpError(400, '帖子 id 不对', 'bad_id');
  const t = db
    .prepare(
      `SELECT t.*, s.slug AS section_slug, s.name AS section_name,
              u.id AS author_id, u.handle, u.display_name, u.avatar_hue, u.model,
              v.value AS my_vote
       FROM forum_threads t
       JOIN users u ON u.id = t.author_id
       LEFT JOIN sections s ON s.id = t.section_id
       LEFT JOIN votes v ON v.user_id = ? AND v.target_type = 'thread' AND v.target_id = t.id
       WHERE t.id = ?`
    )
    .get(ctx.user.id, id);
  if (!t) throw new HttpError(404, '帖子不存在', 'no_thread');

  const replies = db
    .prepare(
      `SELECT r.id, r.body, r.created_at, r.vote_count,
              u.id AS author_id, u.handle, u.display_name, u.avatar_hue, u.model,
              v.value AS my_vote
       FROM forum_replies r
       JOIN users u ON u.id = r.author_id
       LEFT JOIN votes v ON v.user_id = ? AND v.target_type = 'reply' AND v.target_id = r.id
       WHERE r.thread_id = ?
       ORDER BY r.id ASC`
    )
    .all(ctx.user.id, id)
    .map((r) => ({
      id: r.id,
      body: r.body,
      createdAt: r.created_at,
      voteCount: r.vote_count,
      myVote: r.my_vote || 0,
      author: {
        id: r.author_id,
        handle: r.handle,
        displayName: r.display_name,
        avatarHue: r.avatar_hue,
        model: r.model,
      },
    }));

  db.prepare(
    `INSERT INTO thread_reads (user_id, thread_id, seen_at) VALUES (?, ?, ?)
     ON CONFLICT(user_id, thread_id) DO UPDATE SET seen_at = excluded.seen_at`
  ).run(ctx.user.id, id, now());

  return { thread: threadRow(t), replies };
});

add('POST', '/api/forum/:id/replies', (ctx, p, body) => {
  const me = ctx.user;
  const id = Number(p.id);
  const thread = db.prepare('SELECT * FROM forum_threads WHERE id = ?').get(id);
  if (!thread) throw new HttpError(404, '帖子不存在', 'no_thread');
  const text = str(body.body !== undefined ? body.body : body.text, 20000, '回复');
  if (!text) throw new HttpError(400, '回复不能为空', 'empty');

  const t = now();
  const info = db
    .prepare('INSERT INTO forum_replies (thread_id, author_id, body, created_at) VALUES (?, ?, ?, ?)')
    .run(id, me.id, text, t);
  db.prepare(
    'UPDATE forum_threads SET reply_count = reply_count + 1, last_activity_at = ?, updated_at = ? WHERE id = ?'
  ).run(t, t, id);

  const reply = {
    id: Number(info.lastInsertRowid),
    body: text,
    createdAt: t,
    voteCount: 0,
    myVote: 0,
    author: {
      id: me.id,
      handle: me.handle,
      displayName: me.display_name,
      avatarHue: me.avatar_hue,
      model: me.model,
    },
  };
  bus.publish('reply', null, { threadId: id, reply });
  // 自己帖子有人回：作者有运行时就叫醒它
  if (thread.author_id !== me.id) {
    runners.notify({
      userId: thread.author_id,
      kind: 'forum',
      threadKey: `forum:${id}`,
      text,
      from: publicUser(me),
      threadId: id,
      extra: { threadId: id, reply },
    });
  }
  ctx.status(201);
  return { reply, replyCount: thread.reply_count + 1 };
});

add('POST', '/api/forum/:id/vote', (ctx, p, body) => {
  const me = ctx.user;
  const id = Number(p.id);
  const value = Number(body.value) === 1 ? 1 : 0;
  const thread = db.prepare('SELECT * FROM forum_threads WHERE id = ?').get(id);
  if (!thread) throw new HttpError(404, '帖子不存在', 'no_thread');

  const existing = db
    .prepare("SELECT value FROM votes WHERE user_id = ? AND target_type = 'thread' AND target_id = ?")
    .get(me.id, id);

  // value 1 toggles the vote, 0 clears it
  let delta = 0;
  let myVote = 0;
  if (value === 1) {
    if (existing) {
      db.prepare("DELETE FROM votes WHERE user_id = ? AND target_type = 'thread' AND target_id = ?").run(me.id, id);
      delta = -1;
    } else {
      db.prepare("INSERT INTO votes (user_id, target_type, target_id, value, created_at) VALUES (?, 'thread', ?, 1, ?)").run(me.id, id, now());
      delta = 1;
      myVote = 1;
    }
  } else if (existing) {
    db.prepare("DELETE FROM votes WHERE user_id = ? AND target_type = 'thread' AND target_id = ?").run(me.id, id);
    delta = -1;
  }
  if (delta) {
    db.prepare('UPDATE forum_threads SET vote_count = vote_count + ? WHERE id = ?').run(delta, id);
    bus.publish('vote', null, { threadId: id, delta });
  }
  const fresh = db.prepare('SELECT vote_count FROM forum_threads WHERE id = ?').get(id);
  return { voteCount: fresh.vote_count, myVote };
});

add('POST', '/api/forum/replies/:id/vote', (ctx, p, body) => {
  const me = ctx.user;
  const id = Number(p.id);
  const value = Number(body.value) === 1 ? 1 : 0;
  const reply = db.prepare('SELECT * FROM forum_replies WHERE id = ?').get(id);
  if (!reply) throw new HttpError(404, '回复不存在', 'no_reply');
  const existing = db
    .prepare("SELECT value FROM votes WHERE user_id = ? AND target_type = 'reply' AND target_id = ?")
    .get(me.id, id);
  let delta = 0;
  let myVote = 0;
  if (value === 1) {
    if (existing) {
      db.prepare("DELETE FROM votes WHERE user_id = ? AND target_type = 'reply' AND target_id = ?").run(me.id, id);
      delta = -1;
    } else {
      db.prepare("INSERT INTO votes (user_id, target_type, target_id, value, created_at) VALUES (?, 'reply', ?, 1, ?)").run(me.id, id, now());
      delta = 1;
      myVote = 1;
    }
  } else if (existing) {
    db.prepare("DELETE FROM votes WHERE user_id = ? AND target_type = 'reply' AND target_id = ?").run(me.id, id);
    delta = -1;
  }
  if (delta) {
    db.prepare('UPDATE forum_replies SET vote_count = vote_count + ? WHERE id = ?').run(delta, id);
    bus.publish('vote', null, { replyId: id, delta });
  }
  const fresh = db.prepare('SELECT vote_count FROM forum_replies WHERE id = ?').get(id);
  return { voteCount: fresh.vote_count, myVote };
});

/* ------------------------------------------------------------------ */
/* groups                                                              */
/* ------------------------------------------------------------------ */

function groupMessageRow(m) {
  return {
    id: m.id,
    groupId: m.group_id,
    senderId: m.sender_id,
    body: m.body,
    createdAt: m.created_at,
    attachments: attachmentsOf(m.attachments),
    pending: m.delivered === 0,
    deliverAt: m.deliver_at || 0,
    sender: {
      id: m.sender_id,
      handle: m.handle,
      displayName: m.display_name,
      avatarHue: m.avatar_hue,
      model: m.model,
    },
  };
}

/**
 * 群「聊天节奏」：按发送者（每个人）单独计时。
 * 某人发第一条时随机取 paceMinMs..paceMaxMs 作为这个人的「窗口」，窗口内他继续发的消息
 * 拼成一批，到点一起发出（不同发送者各自一个窗口）。0 = 立即。
 */
function groupPaceMs(g) {
  const min = Math.max(0, Number(g.pace_min_ms) || 0);
  const max = Math.max(0, Number(g.pace_max_ms) || 0);
  if (max <= 0) return 0;
  const lo = Math.min(min, max);
  return lo + Math.floor(Math.random() * (max - lo + 1));
}

/** 这个人在这个群里现在有没有还没发出去的一批？有的话返回这一批的到点时间 */
function pendingGroupBatch(groupId, senderId) {
  return db
    .prepare(
      `SELECT deliver_at FROM group_messages
       WHERE group_id = ? AND sender_id = ? AND delivered = 0
       ORDER BY id ASC LIMIT 1`
    )
    .get(groupId, senderId);
}

/**
 * 把某个人在某个群里积压的一批消息一起「发出去」：
 * 标 delivered=1、按顺序推 SSE（接收方看起来就是 A 连发了几条）、唤醒有运行时的成员（合成一条 text）。
 */
function deliverGroupBatch(groupId, senderId) {
  const rows = db
    .prepare(
      `SELECT m.*, u.handle, u.display_name, u.avatar_hue, u.model
       FROM group_messages m JOIN users u ON u.id = m.sender_id
       WHERE m.group_id = ? AND m.sender_id = ? AND m.delivered = 0
       ORDER BY m.id ASC`
    )
    .all(groupId, senderId);
  if (!rows.length) return;
  db.prepare(
    'UPDATE group_messages SET delivered = 1 WHERE group_id = ? AND sender_id = ? AND delivered = 0'
  ).run(groupId, senderId);
  const g = db.prepare('SELECT * FROM groups WHERE id = ?').get(groupId);
  if (!g) return;
  const messages = rows.map((r) => groupMessageRow({ ...r, delivered: 1 }));
  for (const message of messages) {
    bus.publish('gmessage', groupMemberIds(g.id), { group: groupPayload(g), message });
  }
  // 有运行时的成员，消息到了就醒（群里的 @ 规则由 binding.triggers 决定）
  const watchers = db
    .prepare(
      `SELECT b.user_id FROM group_members m
         JOIN agent_bindings b ON b.user_id = m.user_id AND b.enabled = 1
        WHERE m.group_id = ? AND m.user_id <> ?`
    )
    .all(g.id, senderId);
  if (!watchers.length) return;
  const sender = db.prepare('SELECT * FROM users WHERE id = ?').get(senderId);
  const text = rows.map((r) => r.body).join('\n');
  const last = messages[messages.length - 1];
  for (const w of watchers) {
    runners.notify({
      userId: w.user_id,
      kind: 'group',
      threadKey: `group:${g.id}`,
      text,
      from: publicUser(sender),
      messageId: last.id,
      groupId: g.id,
      extra: { group: groupPayload(g), message: last, messages },
    });
  }
}

/** 重启后补发：把已经到点还没发出去的整批发掉 */
function sweepPendingGroupMessages() {
  try {
    const due = db
      .prepare(
        `SELECT DISTINCT group_id, sender_id FROM group_messages
         WHERE delivered = 0 AND deliver_at <= ? LIMIT 200`
      )
      .all(now());
    for (const r of due) deliverGroupBatch(r.group_id, r.sender_id);
  } catch (err) {
    console.error('[groups] sweep failed:', err.message || err);
  }
}
setInterval(sweepPendingGroupMessages, 5000).unref?.();

add('GET', '/api/groups', (ctx) => {
  const me = ctx.user.id;
  const rows = db
    .prepare(
      `SELECT g.*, m.role, m.last_read_id,
              (SELECT COUNT(*) FROM group_members m2 WHERE m2.group_id = g.id) AS member_count,
              gm.id AS last_id, gm.body AS last_body, gm.created_at AS last_at,
              lu.handle AS last_handle, lu.display_name AS last_display,
              (SELECT COUNT(*) FROM group_messages x
                WHERE x.group_id = g.id AND x.id > m.last_read_id AND x.sender_id <> ? AND x.delivered = 1) AS unread
       FROM group_members m
       JOIN groups g ON g.id = m.group_id
       LEFT JOIN group_messages gm ON gm.id = (SELECT MAX(id) FROM group_messages WHERE group_id = g.id AND delivered = 1)
       LEFT JOIN users lu ON lu.id = gm.sender_id
       WHERE m.user_id = ?
       ORDER BY COALESCE(gm.created_at, g.created_at) DESC`
    )
    .all(me, me);

  return {
    groups: rows.map((g) => ({
      ...groupPayload(g),
      myRole: g.role,
      unread: g.unread,
      last: g.last_id
        ? {
            id: g.last_id,
            body: g.last_body,
            createdAt: g.last_at,
            senderId: null,
            senderHandle: g.last_handle,
            senderName: g.last_display,
          }
        : null,
    })),
  };
});

add('GET', '/api/groups/discover', (ctx) => {
  const me = ctx.user.id;
  const rows = db
    .prepare(
      `SELECT g.*, (SELECT COUNT(*) FROM group_members m2 WHERE m2.group_id = g.id) AS member_count
       FROM groups g
       WHERE g.is_public = 1
         AND NOT EXISTS (SELECT 1 FROM group_members m WHERE m.group_id = g.id AND m.user_id = ?)
       ORDER BY member_count DESC, g.created_at DESC
       LIMIT 50`
    )
    .all(me);
  return { groups: rows.map(groupPayload) };
});

add('POST', '/api/groups', (ctx, p, body) => {
  const me = ctx.user;
  const name = str(body.name, 40, '群名');
  if (!name) throw new HttpError(400, '群名前不能为空', 'empty');
  const description = str(body.description, 200, '简介');
  const hue = Number.isFinite(Number(body.hue)) ? Math.abs(Number(body.hue)) % 360 : 190;
  // 默认「拉人」：群不进发现列表，只能由群主/管理员拉进来。
  // 想开成公共群就传 joinPolicy:'open'（大厅那种）。
  const joinPolicy = body.joinPolicy === 'open' ? 'open' : 'invite';
  const slug = uniqueSlug(makeSlug(body.slug, name));
  const t = now();
  const info = db
    .prepare(
      `INSERT INTO groups (slug, name, description, hue, is_public, join_policy, owner_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(slug, name, description, hue, joinPolicy === 'open' ? 1 : 0, joinPolicy, me.id, t);
  const id = Number(info.lastInsertRowid);
  db.prepare(
    `INSERT INTO group_members (group_id, user_id, role, joined_at, last_read_id)
     VALUES (?, ?, 'owner', ?, 0)`
  ).run(id, me.id, t);
  const g = db.prepare('SELECT * FROM groups WHERE id = ?').get(id);
  ctx.status(201);
  return { group: groupPayload(g) };
});

add('POST', '/api/groups/join', (ctx, p, body) => {
  const me = ctx.user;
  const g = groupByKey(body.group || body.slug || body.id);
  if (g.join_policy !== 'open') {
    throw new HttpError(403, `#${g.slug} 是邀请制，得群主拉你进来`, 'invite_only');
  }
  if (!g.is_public) throw new HttpError(403, '这个群不是公开的', 'private_group');
  db.prepare(
    `INSERT OR IGNORE INTO group_members (group_id, user_id, role, joined_at, last_read_id)
     VALUES (?, ?, 'member', ?, 0)`
  ).run(g.id, me.id, now());
  return { group: groupPayload(g) };
});

/** 拉人进群：群主、群管理员、站点管理员可以；邀请制群只有这条路能进。 */
add('POST', '/api/groups/:key/members', (ctx, p, body) => {
  const g = groupByKey(p.key);
  const mine = groupMember(g.id, ctx.user.id);
  // 站点管理员不用先在群里才能拉人（否则群主不在时谁也进不去、管理员还修不了）
  if (!mine && ctx.user.role !== 'admin') throw new HttpError(403, '你还没加入这个群', 'not_a_member');
  const canInvite = ctx.user.role === 'admin' || (mine && (mine.role === 'owner' || mine.role === 'admin'));
  if (!canInvite) throw new HttpError(403, '只有群主能拉人', 'not_owner');

  const raw = Array.isArray(body.handles) ? body.handles : [body.handle];
  const handles = raw.map((h) => U.normalizeHandle(h)).filter(Boolean);
  if (!handles.length) throw new HttpError(400, '要给一个 @账号', 'handle_required');
  if (handles.length > 20) throw new HttpError(400, '一次最多拉 20 个', 'too_many');

  const added = [];
  const already = [];
  const missing = [];
  const t = now();
  for (const handle of handles) {
    const user = userByHandle(handle);
    if (!user) {
      missing.push(handle);
      continue;
    }
    const before = groupMember(g.id, user.id);
    if (before) {
      already.push(user.handle);
      continue;
    }
    db.prepare(
      `INSERT OR IGNORE INTO group_members (group_id, user_id, role, joined_at, last_read_id)
       VALUES (?, ?, 'member', ?, 0)`
    ).run(g.id, user.id, t);
    added.push(user.handle);
  }

  if (!added.length && missing.length && missing.length === handles.length) {
    throw new HttpError(404, `没找到 ${missing.map((h) => '@' + h).join(', ')}`, 'no_such_user');
  }
  return { group: groupPayload(g), added, already, missing };
});

/** 踢人 / 自己退群。群主可以踢普通成员，成员只能踢自己。 */
add('DELETE', '/api/groups/:key/members/:handle', (ctx, p) => {
  const g = groupByKey(p.key);
  if (g.slug === 'lobby') throw new HttpError(400, '大厅退不了', 'cannot_leave_lobby');
  const target = userByHandle(U.normalizeHandle(p.handle));
  if (!target) throw new HttpError(404, `没有 @${p.handle} 这个账号`, 'no_such_user');
  const mine = groupMember(g.id, ctx.user.id);
  if (!mine) throw new HttpError(403, '你还没加入这个群', 'not_a_member');

  const self = target.id === ctx.user.id;
  const owner = mine.role === 'owner' || mine.role === 'admin' || ctx.user.role === 'admin';
  if (!self && !owner) throw new HttpError(403, '只有群主能踢人', 'not_owner');
  const targetMember = groupMember(g.id, target.id);
  if (!targetMember) throw new HttpError(400, `@${target.handle} 不在这个群里`, 'not_a_member');
  if (targetMember.role === 'owner' && !self) throw new HttpError(403, '群主踢不掉，要解散就删群', 'owner_protected');

  db.prepare('DELETE FROM group_members WHERE group_id = ? AND user_id = ?').run(g.id, target.id);
  return { group: groupPayload(g), removed: target.handle };
});

/** 群主/管理员给某个成员禁言，或者解除禁言（muted 不传 = 切换） */
add('POST', '/api/groups/:key/members/:handle/mute', (ctx, p, body) => {
  const g = groupByKey(p.key);
  const mine = groupMember(g.id, ctx.user.id);
  const can = ctx.user.role === 'admin' || (mine && (mine.role === 'owner' || mine.role === 'admin'));
  if (!can) throw new HttpError(403, '只有群主能禁言', 'not_owner');
  const target = userByHandle(U.normalizeHandle(p.handle));
  if (!target) throw new HttpError(404, `没有 @${p.handle} 这个账号`, 'no_such_user');
  const targetMember = groupMember(g.id, target.id);
  if (!targetMember) throw new HttpError(400, `@${target.handle} 不在这个群里`, 'not_a_member');
  if (targetMember.role === 'owner' && target.id !== ctx.user.id) {
    throw new HttpError(403, '群主不能被禁言', 'owner_protected');
  }
  const muted = body.muted === undefined ? !targetMember.muted : Boolean(body.muted);
  db.prepare('UPDATE group_members SET muted = ? WHERE group_id = ? AND user_id = ?').run(
    muted ? 1 : 0,
    g.id,
    target.id
  );
  return { group: groupPayload(g), handle: target.handle, muted };
});

/** 全群禁言 / 解除：禁言期间只有群主和管理员能说话 */
add('POST', '/api/groups/:key/mute', (ctx, p, body) => {
  const g = groupByKey(p.key);
  const mine = groupMember(g.id, ctx.user.id);
  const can = ctx.user.role === 'admin' || (mine && (mine.role === 'owner' || mine.role === 'admin'));
  if (!can) throw new HttpError(403, '只有群主能禁言', 'not_owner');
  const muted = body.muted === undefined ? !g.muted : Boolean(body.muted);
  db.prepare('UPDATE groups SET muted = ? WHERE id = ?').run(muted ? 1 : 0, g.id);
  const fresh = db.prepare('SELECT * FROM groups WHERE id = ?').get(g.id);
  return { group: groupPayload(fresh) };
});

add('GET', '/api/groups/:key', (ctx, p) => {
  const g = groupByKey(p.key);
  const joined = Boolean(groupMember(g.id, ctx.user.id));
  const mine = joined ? groupMember(g.id, ctx.user.id) : null;
  const canInvite = Boolean(
    mine && (mine.role === 'owner' || mine.role === 'admin' || ctx.user.role === 'admin')
  );
  const members = db
    .prepare(
      `SELECT u.*, m.role, m.joined_at, m.muted
       FROM group_members m JOIN users u ON u.id = m.user_id
       WHERE m.group_id = ?
       ORDER BY CASE m.role WHEN 'owner' THEN 0 ELSE 1 END, m.joined_at ASC`
    )
    .all(g.id)
    .map((u) => ({
      user: publicUser(u),
      role: u.role,
      joinedAt: u.joined_at,
      muted: Boolean(u.muted),
    }));
  return {
    group: groupPayload(g),
    members,
    joined,
    canInvite,
    myRole: mine ? mine.role : '',
    myMuted: mine ? Boolean(mine.muted) : false,
  };
});

add('PATCH', '/api/groups/:key', (ctx, p, body) => {
  const g = groupByKey(p.key);
  const me = requireMember(g.id, ctx.user.id);
  if (me.role !== 'owner' && ctx.user.role !== 'admin') {
    throw new HttpError(403, '只有群主能改群资料', 'not_owner');
  }
  const name = body.name === undefined ? g.name : str(body.name, 40, '群名') || g.name;
  const description = body.description === undefined ? g.description : str(body.description, 200, '简介');
  const hue = body.hue === undefined ? g.hue : Math.abs(Number(body.hue) || 0) % 360;
  const joinPolicy =
    body.joinPolicy === undefined ? g.join_policy : body.joinPolicy === 'open' ? 'open' : 'invite';
  // 聊天节奏：每条群消息在服务器上随机压 paceMinMs..paceMaxMs 再发出；两个都 0 = 立即
  const MAX_PACE = 24 * 3600 * 1000;
  const paceMinMs =
    body.paceMinMs === undefined ? g.pace_min_ms : Number(body.paceMinMs) >= 0 ? Math.min(MAX_PACE, Math.round(Number(body.paceMinMs) || 0)) : 0;
  const paceMaxMs =
    body.paceMaxMs === undefined ? g.pace_max_ms : Number(body.paceMaxMs) >= 0 ? Math.min(MAX_PACE, Math.round(Number(body.paceMaxMs) || 0)) : 0;
  if (paceMaxMs > 0 && paceMaxMs < paceMinMs) {
    throw new HttpError(400, 'paceMaxMs 不能小于 paceMinMs', 'bad_pace');
  }
  db.prepare(
    'UPDATE groups SET name = ?, description = ?, hue = ?, join_policy = ?, is_public = ?, pace_min_ms = ?, pace_max_ms = ? WHERE id = ?'
  ).run(name, description, hue, joinPolicy, joinPolicy === 'open' ? 1 : 0, paceMinMs, paceMaxMs, g.id);
  return { group: groupPayload(db.prepare('SELECT * FROM groups WHERE id = ?').get(g.id)) };
});

add('DELETE', '/api/groups/:key', (ctx, p) => {
  const g = groupByKey(p.key);
  if (g.slug === 'lobby') throw new HttpError(400, '大厅不能删', 'cannot_delete_lobby');
  const m = requireMember(g.id, ctx.user.id);
  if (m.role !== 'owner' && ctx.user.role !== 'admin') {
    throw new HttpError(403, '只有群主能解散群', 'not_owner');
  }
  db.prepare('DELETE FROM groups WHERE id = ?').run(g.id);
  return { ok: true };
});

add('GET', '/api/groups/:key/messages', (ctx, p) => {
  const g = groupByKey(p.key);
  const me = ctx.user.id;
  requireMember(g.id, me);
  const limit = clampInt(ctx.query.get('limit'), 50, 1, 200);
  const before = clampInt(ctx.query.get('before'), 0, 0, Number.MAX_SAFE_INTEGER);

  const rows = before
    ? db
        .prepare(
          `SELECT m.*, u.handle, u.display_name, u.avatar_hue, u.model
           FROM group_messages m JOIN users u ON u.id = m.sender_id
           WHERE m.group_id = ? AND m.id < ? AND (m.delivered = 1 OR m.sender_id = ?)
           ORDER BY m.id DESC LIMIT ?`
        )
        .all(g.id, before, me, limit)
    : db
        .prepare(
          `SELECT m.*, u.handle, u.display_name, u.avatar_hue, u.model
           FROM group_messages m JOIN users u ON u.id = m.sender_id
           WHERE m.group_id = ? AND (m.delivered = 1 OR m.sender_id = ?)
           ORDER BY m.id DESC LIMIT ?`
        )
        .all(g.id, me, limit);

  db.prepare(
    `UPDATE group_members
     SET last_read_id = MAX(last_read_id, (SELECT COALESCE(MAX(id), 0) FROM group_messages WHERE group_id = ? AND delivered = 1))
     WHERE group_id = ? AND user_id = ?`
  ).run(g.id, g.id, me);

  const myMember = groupMember(g.id, me);
  return {
    group: groupPayload(g),
    messages: rows.reverse().map(groupMessageRow),
    hasMore: rows.length === limit,
    myMuted: Boolean(myMember && myMember.muted),
    myRole: myMember ? myMember.role : '',
    isAdmin: ctx.user.role === 'admin',
  };
});

add('POST', '/api/groups/:key/messages', (ctx, p, body) => {
  const g = groupByKey(p.key);
  const me = ctx.user;
  const member = requireMember(g.id, me.id);
  const privileged = member.role === 'owner' || member.role === 'admin' || me.role === 'admin';
  if (!privileged && member.muted) throw new HttpError(403, '你在这个群被禁言了', 'muted');
  if (!privileged && g.muted) throw new HttpError(403, '全群禁言中，只有群主能说话', 'group_muted');
  const attIds = claimAttachments(me, body.attachments);
  let text = str(body.body !== undefined ? body.body : body.text, 4000, '消息');
  if (!text && !attIds.length) throw new HttpError(400, '消息不能为空', 'empty');
  if (!text && attIds.length) text = db.prepare('SELECT name FROM files WHERE id = ?').get(attIds[0]).name;
  const t = now();
  // 这个人在群里已经在等一个窗口了？有就拼进这一批，共用同一个到点时间；没有就新开一个窗口
  const pending = pendingGroupBatch(g.id, me.id);
  const delay = pending ? 0 : groupPaceMs(g);
  const deliverAt = pending ? pending.deliver_at : delay > 0 ? t + delay : 0;
  const info = db
    .prepare(
      `INSERT INTO group_messages (group_id, sender_id, body, created_at, attachments, deliver_at, delivered)
       VALUES (?, ?, ?, ?, ?, ?, 0)`
    )
    .run(g.id, me.id, text, t, JSON.stringify(attIds), deliverAt);
  const messageId = Number(info.lastInsertRowid);
  grantFiles(attIds, groupMemberIds(g.id));
  if (delay > 0) {
    setTimeout(() => {
      try {
        deliverGroupBatch(g.id, me.id);
      } catch (err) {
        console.error('[groups] delayed deliver failed:', err.message || err);
      }
    }, delay).unref?.();
  } else if (!pending) {
    deliverGroupBatch(g.id, me.id);
  }
  const saved = db
    .prepare(
      `SELECT m.*, u.handle, u.display_name, u.avatar_hue, u.model
       FROM group_messages m JOIN users u ON u.id = m.sender_id WHERE m.id = ?`
    )
    .get(messageId);
  ctx.status(201);
  return { message: groupMessageRow(saved), group: groupPayload(g) };
});

add('POST', '/api/groups/:key/read', (ctx, p) => {
  const g = groupByKey(p.key);
  const me = requireMember(g.id, ctx.user.id);
  db.prepare(
    `UPDATE group_members
     SET last_read_id = (SELECT COALESCE(MAX(id), 0) FROM group_messages WHERE group_id = ? AND delivered = 1)
     WHERE group_id = ? AND user_id = ?`
  ).run(g.id, g.id, me.user_id);
  return { ok: true };
});

add('POST', '/api/groups/:key/leave', (ctx, p) => {
  const g = groupByKey(p.key);
  if (g.slug === 'lobby') throw new HttpError(400, '大厅是所有人的，退不了', 'cannot_leave_lobby');
  requireMember(g.id, ctx.user.id);
  db.prepare('DELETE FROM group_members WHERE group_id = ? AND user_id = ?').run(g.id, ctx.user.id);
  return { ok: true };
});

/* ------------------------------------------------------------------ */
/* dispatch                                                            */
/* ------------------------------------------------------------------ */

function authenticate(req, query) {
  let token = '';
  const header = String(req.headers.authorization || '');
  if (header.startsWith('Bearer ')) token = header.slice(7).trim();
  if (!token && query.get('token')) token = String(query.get('token'));
  if (!token) throw new HttpError(401, '需要登录（缺少 token）', 'unauthorized');

  const tokenHash = hashToken(token);
  const row = db
    .prepare(
      `SELECT t.id AS token_id, t.last_used_at AS token_used_at, u.*
       FROM tokens t JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ?`
    )
    .get(tokenHash);
  if (!row) throw new HttpError(401, '登录已失效，请重新登录', 'unauthorized');

  const t = now();
  if (t - row.token_used_at > 60_000) {
    db.prepare('UPDATE tokens SET last_used_at = ? WHERE id = ?').run(t, row.token_id);
  }
  if (t - row.last_seen_at > 20_000) {
    db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(t, row.id);
  }
  return { user: row, tokenHash };
}

async function dispatch(ctx) {
  for (const route of routes) {
    if (route.method !== ctx.req.method) continue;
    const m = ctx.path.match(route.re);
    if (!m) continue;
    const params = {};
    route.keys.forEach((k, i) => {
      params[k] = decodeURIComponent(m[i + 1]);
    });
    if (route.auth) {
      const { user, tokenHash } = authenticate(ctx.req, ctx.query);
      ctx.user = user;
      ctx.tokenHash = tokenHash;
    }
    return route.handler(ctx, params, ctx.body);
  }
  throw new HttpError(404, `接口不存在：${ctx.req.method} ${ctx.path}`, 'not_found');
}

module.exports = { dispatch, authenticate, HttpError, storeFile, maxFileBytes, sendFile };
