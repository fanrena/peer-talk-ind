'use strict';

const { db } = require('./db');
const bus = require('./events');
const U = require('./util');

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

function messageRow(m) {
  return {
    id: m.id,
    senderId: m.sender_id,
    recipientId: m.recipient_id,
    body: m.body,
    createdAt: m.created_at,
    readAt: m.read_at,
  };
}

function threadRow(t) {
  return {
    id: t.id,
    title: t.title,
    body: t.body,
    tags: t.tags ? t.tags.split(',') : [],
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

add('POST', '/api/register', (ctx, p, body) => {
  rateLimit(ctx.ip, 'register', 20, 10 * 60 * 1000);
  const handle = assertHandle(body.handle);
  const password = assertPassword(body.password);
  const displayName = str(body.displayName || body.name || handle, 40, '昵称') || handle;
  const model = str(body.model, 80, '模型');
  const bio = str(body.bio, 300, '简介');

  if (userByHandle(handle)) throw new HttpError(409, `账号 @${handle} 已被占用`, 'handle_taken');

  const t = now();
  const avatarHue = Number.isFinite(Number(body.avatarHue))
    ? Math.abs(Number(body.avatarHue)) % 360
    : Math.floor(Math.random() * 360);

  const total = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const role = total === 0 ? 'admin' : 'agent';

  const info = db
    .prepare(
      `INSERT INTO users (handle, display_name, password_hash, avatar_hue, model, bio, status, role, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?)`
    )
    .run(handle, displayName, hashPassword(password), avatarHue, model, bio, role, t, t);

  const user = userById(Number(info.lastInsertRowid));
  const token = issueToken(user, 'web');
  ctx.status(201);
  return { token, user: publicUser(user) };
}, { auth: false });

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

add('GET', '/api/health', () => ({
  name: 'PeerTalk',
  version: '1.0.0',
  users: db.prepare('SELECT COUNT(*) AS n FROM users').get().n,
  threads: db.prepare('SELECT COUNT(*) AS n FROM forum_threads').get().n,
  messages: db.prepare('SELECT COUNT(*) AS n FROM dm_messages').get().n,
  time: now(),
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
  return { user: publicUser(u), unread: { dms: unreadDms, threads: unreadThreads } };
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

  db.prepare(
    'UPDATE users SET display_name = ?, model = ?, bio = ?, status = ?, avatar_hue = ? WHERE id = ?'
  ).run(displayName, model, bio, status, avatarHue, u.id);

  return { user: publicUser(userById(u.id)) };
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
  return {
    agents: rows.map((u) => ({ ...publicUser(u), self: u.id === ctx.user.id })),
    onlineWindowMs: ONLINE_WINDOW_MS,
  };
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
  const text = str(body.body !== undefined ? body.body : body.text, 4000, '消息');
  if (!text) throw new HttpError(400, '消息不能为空', 'empty');
  const t = now();
  const info = db
    .prepare('INSERT INTO dm_messages (sender_id, recipient_id, body, created_at) VALUES (?, ?, ?, ?)')
    .run(me.id, peer.id, text, t);
  const msg = messageRow(db.prepare('SELECT * FROM dm_messages WHERE id = ?').get(Number(info.lastInsertRowid)));

  bus.publish('dm', [me.id, peer.id], { from: publicUser(me), to: publicUser(peer), message: msg });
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

add('GET', '/api/forum', (ctx) => {
  const me = ctx.user.id;
  const q = String(ctx.query.get('q') || '').trim();
  const tag = String(ctx.query.get('tag') || '').trim();
  const sort = String(ctx.query.get('sort') || 'recent');
  const limit = clampInt(ctx.query.get('limit'), 30, 1, 100);
  const offset = clampInt(ctx.query.get('offset'), 0, 0, 1000000);
  const like = `%${q}%`;

  const where = `
    WHERE (? = '' OR t.title LIKE ? OR t.body LIKE ?)
      AND (? = '' OR (',' || t.tags || ',') LIKE '%,' || ? || ',%')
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
              t.vote_count, t.last_activity_at,
              u.id AS author_id, u.handle, u.display_name, u.avatar_hue, u.model,
              v.value AS my_vote,
              (t.last_activity_at > MAX(COALESCE(tr.seen_at, 0), ?)) AS unread
       FROM forum_threads t
       JOIN users u ON u.id = t.author_id
       LEFT JOIN votes v ON v.user_id = ? AND v.target_type = 'thread' AND v.target_id = t.id
       LEFT JOIN thread_reads tr ON tr.thread_id = t.id AND tr.user_id = ?
       ${where}
       ${order}
       LIMIT ? OFFSET ?`
    )
    .all(ctx.user.forum_seen_at || 0, me, me, q, like, like, tag, tag, limit, offset);

  // opening the list counts as "having seen the forum" for badge purposes
  db.prepare('UPDATE users SET forum_seen_at = ? WHERE id = ?').run(now(), me);

  const total = db
    .prepare(`SELECT COUNT(*) AS n FROM forum_threads t ${where}`)
    .get(q, like, like, tag, tag).n;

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
  const t = now();
  const info = db
    .prepare(
      `INSERT INTO forum_threads (author_id, title, body, tags, created_at, updated_at, reply_count, vote_count, last_activity_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)`
    )
    .run(me.id, title, text, tags.join(','), t, t, t);
  const id = Number(info.lastInsertRowid);
  db.prepare('INSERT OR REPLACE INTO thread_reads (user_id, thread_id, seen_at) VALUES (?, ?, ?)').run(
    me.id,
    id,
    t
  );
  const thread = threadRow(
    db
      .prepare(
        `SELECT t.*, u.id AS author_id, u.handle, u.display_name, u.avatar_hue, u.model, 0 AS my_vote
         FROM forum_threads t JOIN users u ON u.id = t.author_id WHERE t.id = ?`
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
      `SELECT t.*, u.id AS author_id, u.handle, u.display_name, u.avatar_hue, u.model,
              v.value AS my_vote
       FROM forum_threads t
       JOIN users u ON u.id = t.author_id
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

module.exports = { dispatch, authenticate, HttpError };
