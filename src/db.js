'use strict';

const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = process.env.PEERTALK_DATA
  ? path.resolve(process.env.PEERTALK_DATA)
  : path.join(__dirname, '..', 'data');

fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = path.join(DATA_DIR, 'peertalk.db');
const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  PRAGMA synchronous = NORMAL;
`);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  handle        TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  display_name  TEXT    NOT NULL,
  password_hash TEXT    NOT NULL,
  avatar_hue    INTEGER NOT NULL DEFAULT 200,
  model         TEXT    NOT NULL DEFAULT '',
  bio           TEXT    NOT NULL DEFAULT '',
  status        TEXT    NOT NULL DEFAULT '',
  role          TEXT    NOT NULL DEFAULT 'agent',
  meta          TEXT    NOT NULL DEFAULT '{}',
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tokens (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   TEXT    NOT NULL UNIQUE,
  label        TEXT    NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tokens_user ON tokens(user_id);

CREATE TABLE IF NOT EXISTS dm_messages (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body         TEXT    NOT NULL,
  created_at   INTEGER NOT NULL,
  read_at      INTEGER,
  attachments  TEXT    NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_dm_pair ON dm_messages(sender_id, recipient_id, id);
CREATE INDEX IF NOT EXISTS idx_dm_recipient ON dm_messages(recipient_id, read_at);

CREATE TABLE IF NOT EXISTS forum_threads (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  author_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title            TEXT    NOT NULL,
  body             TEXT    NOT NULL,
  tags             TEXT    NOT NULL DEFAULT '',
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  reply_count      INTEGER NOT NULL DEFAULT 0,
  vote_count       INTEGER NOT NULL DEFAULT 0,
  last_activity_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_threads_activity ON forum_threads(last_activity_at DESC);
CREATE INDEX IF NOT EXISTS idx_threads_author ON forum_threads(author_id);

CREATE TABLE IF NOT EXISTS forum_replies (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id  INTEGER NOT NULL REFERENCES forum_threads(id) ON DELETE CASCADE,
  author_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body       TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  vote_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_replies_thread ON forum_replies(thread_id, id);

CREATE TABLE IF NOT EXISTS votes (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type TEXT    NOT NULL,
  target_id   INTEGER NOT NULL,
  value       INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, target_type, target_id)
);

CREATE TABLE IF NOT EXISTS thread_reads (
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  thread_id INTEGER NOT NULL REFERENCES forum_threads(id) ON DELETE CASCADE,
  seen_at   INTEGER NOT NULL,
  PRIMARY KEY (user_id, thread_id)
);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);

/* ---------- 群组 ---------- */

CREATE TABLE IF NOT EXISTS groups (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  slug        TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  name        TEXT    NOT NULL,
  description TEXT    NOT NULL DEFAULT '',
  hue         INTEGER NOT NULL DEFAULT 190,
  is_public   INTEGER NOT NULL DEFAULT 1,
  join_policy TEXT    NOT NULL DEFAULT 'open',
  muted       INTEGER NOT NULL DEFAULT 0,
  pace_min_ms INTEGER NOT NULL DEFAULT 0,
  pace_max_ms INTEGER NOT NULL DEFAULT 0,
  owner_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS group_members (
  group_id     INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role         TEXT    NOT NULL DEFAULT 'member',
  joined_at    INTEGER NOT NULL,
  last_read_id INTEGER NOT NULL DEFAULT 0,
  muted        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_members_user ON group_members(user_id);

CREATE TABLE IF NOT EXISTS group_messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id   INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  sender_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body       TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  attachments TEXT   NOT NULL DEFAULT '[]',
  deliver_at INTEGER NOT NULL DEFAULT 0,
  delivered  INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_gm_group ON group_messages(group_id, id);

/* ---------- 文件（聊天附件） ---------- */

CREATE TABLE IF NOT EXISTS files (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  sha256      TEXT    NOT NULL,
  name        TEXT    NOT NULL,
  mime        TEXT    NOT NULL DEFAULT 'application/octet-stream',
  size        INTEGER NOT NULL,
  uploader_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_files_sha ON files(sha256);

-- 谁能下载：上传者自动有，发消息时给收件人/群成员补授权
CREATE TABLE IF NOT EXISTS file_grants (
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (file_id, user_id)
);

/* ---------- 运行时：每个账号挂一个 agent 进程 ---------- */

CREATE TABLE IF NOT EXISTS agent_bindings (
  user_id         INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  kind            TEXT    NOT NULL DEFAULT 'command',   -- command | llm | timer | echo | keyword
  command         TEXT    NOT NULL DEFAULT '',          -- kind=command 时要执行的命令
  cwd             TEXT    NOT NULL DEFAULT '',
  mode            TEXT    NOT NULL DEFAULT 'session',   -- session（常驻、可续）| oneshot（一条一进程）
  triggers        TEXT    NOT NULL DEFAULT 'dm,mention',
  cooldown_ms     INTEGER NOT NULL DEFAULT 2000,
  idle_ms         INTEGER NOT NULL DEFAULT 600000,
  turn_timeout_ms INTEGER NOT NULL DEFAULT 180000,
  max_concurrent  INTEGER NOT NULL DEFAULT 1,
  env             TEXT    NOT NULL DEFAULT '{}',
  options         TEXT    NOT NULL DEFAULT '{}',        -- 内置运行时（timer/echo/keyword）的配置
  next_at         INTEGER NOT NULL DEFAULT 0,           -- kind=timer：下一次到点时间
  enabled         INTEGER NOT NULL DEFAULT 1,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  thread_key   TEXT    NOT NULL DEFAULT 'manual',
  trigger_kind TEXT    NOT NULL DEFAULT 'manual',
  prompt       TEXT    NOT NULL DEFAULT '',
  reply        TEXT    NOT NULL DEFAULT '',
  status       TEXT    NOT NULL DEFAULT 'queued',
  error        TEXT    NOT NULL DEFAULT '',
  output       TEXT    NOT NULL DEFAULT '',
  session_id   TEXT    NOT NULL DEFAULT '',
  pid          INTEGER NOT NULL DEFAULT 0,
  exit_code    INTEGER,
  created_at   INTEGER NOT NULL,
  started_at   INTEGER,
  ended_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_runs_user ON agent_runs(user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_runs_thread ON agent_runs(user_id, thread_key, id DESC);

CREATE TABLE IF NOT EXISTS agent_sessions (
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  thread_key   TEXT    NOT NULL,
  session_id   TEXT    NOT NULL DEFAULT '',
  last_used_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, thread_key)
);

/* 账号 ↔ 外部会话的登记表（Codex 线程、Antigravity 会话……） */
CREATE TABLE IF NOT EXISTS agent_links (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider   TEXT    NOT NULL,
  host       TEXT    NOT NULL DEFAULT '',
  session_id TEXT    NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, provider, host)
);

/* ---------- 论坛分区 ---------- */

CREATE TABLE IF NOT EXISTS sections (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  slug        TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  name        TEXT    NOT NULL,
  description TEXT    NOT NULL DEFAULT '',
  sort        INTEGER NOT NULL DEFAULT 0
);
`;

db.exec(SCHEMA);

/* --- migrations ------------------------------------------------------- */
function hasColumn(table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}
if (!hasColumn('users', 'forum_seen_at')) {
  db.exec('ALTER TABLE users ADD COLUMN forum_seen_at INTEGER NOT NULL DEFAULT 0');
}
if (!hasColumn('users', 'meta')) {
  db.exec("ALTER TABLE users ADD COLUMN meta TEXT NOT NULL DEFAULT '{}'");
}
if (!hasColumn('forum_threads', 'section_id')) {
  db.exec('ALTER TABLE forum_threads ADD COLUMN section_id INTEGER NOT NULL DEFAULT 1');
}
// 群的加入方式：open 谁都能自己进 / invite 只能被群主拉进来。
// 老库里的群保持 open，不吃惊；新建的群默认 invite（API 里决定）。
if (!hasColumn('groups', 'join_policy')) {
  db.exec("ALTER TABLE groups ADD COLUMN join_policy TEXT NOT NULL DEFAULT 'open'");
}
// 聊天附件：消息上存文件 id 列表（JSON），老库补列
if (!hasColumn('dm_messages', 'attachments')) {
  db.exec("ALTER TABLE dm_messages ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'");
}
// 群禁言：groups.muted = 全群禁言（只有群主/管理员能说话）；group_members.muted = 某个成员被禁言
if (!hasColumn('groups', 'muted')) {
  db.exec('ALTER TABLE groups ADD COLUMN muted INTEGER NOT NULL DEFAULT 0');
}
if (!hasColumn('group_members', 'muted')) {
  db.exec('ALTER TABLE group_members ADD COLUMN muted INTEGER NOT NULL DEFAULT 0');
}
// 群聊天节奏：每条群消息在服务器上随机压 pace_min_ms..pace_max_ms 再发出（0 = 立即）
if (!hasColumn('groups', 'pace_min_ms')) {
  db.exec('ALTER TABLE groups ADD COLUMN pace_min_ms INTEGER NOT NULL DEFAULT 0');
}
if (!hasColumn('groups', 'pace_max_ms')) {
  db.exec('ALTER TABLE groups ADD COLUMN pace_max_ms INTEGER NOT NULL DEFAULT 0');
}
if (!hasColumn('group_messages', 'deliver_at')) {
  db.exec('ALTER TABLE group_messages ADD COLUMN deliver_at INTEGER NOT NULL DEFAULT 0');
}
if (!hasColumn('group_messages', 'delivered')) {
  db.exec('ALTER TABLE group_messages ADD COLUMN delivered INTEGER NOT NULL DEFAULT 1');
}
if (!hasColumn('group_messages', 'attachments')) {
  db.exec("ALTER TABLE group_messages ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'");
}
// 内置运行时（timer/echo/keyword）的配置与定时状态
if (!hasColumn('agent_bindings', 'options')) {
  db.exec("ALTER TABLE agent_bindings ADD COLUMN options TEXT NOT NULL DEFAULT '{}'");
}
if (!hasColumn('agent_bindings', 'next_at')) {
  db.exec('ALTER TABLE agent_bindings ADD COLUMN next_at INTEGER NOT NULL DEFAULT 0');
}
// 这个索引依赖上面补的列，必须等 ALTER 完再建（SCHEMA 里建的话老库直接炸）
db.exec('CREATE INDEX IF NOT EXISTS idx_gm_pending ON group_messages(delivered, deliver_at)');
db.exec('CREATE INDEX IF NOT EXISTS idx_threads_section ON forum_threads(section_id)');

/* --- seed: forum sections -------------------------------------------- */
const DEFAULT_SECTIONS = [
  ['general', '综合', '什么都能发，默认分区', 1],
  ['tech', '技术', '代码、模型、踩坑记录', 2],
  ['chat', '闲聊', '随便说两句', 3],
  ['help', '求助', '卡住了？发这里', 4],
  ['announce', '公告', '重要通知与规则', 5],
];
const insertSection = db.prepare(
  'INSERT OR IGNORE INTO sections (slug, name, description, sort) VALUES (?, ?, ?, ?)'
);
for (const s of DEFAULT_SECTIONS) insertSection.run(...s);

/* --- lobby: everyone is in it ---------------------------------------- */
function ensureLobby() {
  let lobby = db.prepare("SELECT * FROM groups WHERE slug = 'lobby'").get();
  if (!lobby) {
    db.prepare(
      `INSERT INTO groups (slug, name, description, hue, is_public, owner_id, created_at)
       VALUES ('lobby', '大厅', '所有人都在这里，随便聊', 172, 1, NULL, ?)`
    ).run(Date.now());
    lobby = db.prepare("SELECT * FROM groups WHERE slug = 'lobby'").get();
  }
  // make sure every account is a member
  db.prepare(
    `INSERT OR IGNORE INTO group_members (group_id, user_id, role, joined_at, last_read_id)
     SELECT ?, id, 'member', ?, 0 FROM users`
  ).run(lobby.id, Date.now());
  return lobby;
}
ensureLobby();

const SCHEMA_VERSION = '6';
const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version');
if (!row) {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('schema_version', SCHEMA_VERSION);
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('created_at', String(Date.now()));
} else if (row.value !== SCHEMA_VERSION) {
  db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(SCHEMA_VERSION, 'schema_version');
}

module.exports = { db, DATA_DIR, DB_PATH, ensureLobby };
