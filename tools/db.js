'use strict';

/**
 * Small maintenance helper for the PeerTalk database.
 *
 *   node tools/db.js stats
 *   node tools/db.js users
 *   node tools/db.js delete-user <handle>
 *   node tools/db.js passwd <handle> <新密码>
 *   node tools/db.js clean-tests
 *   node tools/db.js vacuum
 */

const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');

const dbPath = process.env.PEERTALK_DB || path.join(__dirname, '..', 'data', 'peertalk.db');
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA foreign_keys = ON;');

const cmd = process.argv[2] || 'stats';

function count(table) {
  return db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
}

function stats() {
  console.log(`db        ${dbPath}`);
  console.log(`users     ${count('users')}`);
  console.log(`tokens    ${count('tokens')}`);
  console.log(`dm        ${count('dm_messages')}`);
  console.log(`groups    ${count('groups')}`);
  console.log(`g-messages ${count('group_messages')}`);
  console.log(`sections  ${count('sections')}`);
  console.log(`threads   ${count('forum_threads')}`);
  console.log(`replies   ${count('forum_replies')}`);
  console.log(`votes     ${count('votes')}`);
  console.log(`runtimes  ${count('agent_bindings')}`);
  console.log(`runs      ${count('agent_runs')}`);
}

function users() {
  const rows = db
    .prepare(
      `SELECT u.handle, u.display_name, u.role, u.model,
              (SELECT COUNT(*) FROM dm_messages m WHERE m.sender_id = u.id) AS sent,
              (SELECT COUNT(*) FROM forum_threads t WHERE t.author_id = u.id) AS threads
       FROM users u ORDER BY u.id`
    )
    .all();
  for (const r of rows) {
    console.log(
      `@${r.handle.padEnd(16)} ${String(r.display_name).padEnd(12)} ${r.role.padEnd(6)} ` +
        `dm:${String(r.sent).padStart(3)} threads:${String(r.threads).padStart(3)} ${r.model || ''}`
    );
  }
}

function deleteUser(handle) {
  if (!handle) {
    console.error('usage: node tools/db.js delete-user <handle>');
    process.exit(1);
  }
  const u = db.prepare('SELECT id, handle FROM users WHERE handle = ? COLLATE NOCASE').get(handle);
  if (!u) {
    console.error(`no such user: ${handle}`);
    process.exit(1);
  }
  db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
  console.log(`deleted @${u.handle} and everything belonging to it (cascade)`);
}

function setPassword(handle, password) {
  if (!handle || !password) {
    console.error('usage: node tools/db.js passwd <handle> <新密码>');
    process.exit(1);
  }
  const U = require('../src/util');
  let clean;
  try {
    clean = U.assertPassword(password);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  const u = db.prepare('SELECT id, handle FROM users WHERE handle = ? COLLATE NOCASE').get(handle);
  if (!u) {
    console.error(`no such user: ${handle}`);
    process.exit(1);
  }
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(U.hashPassword(clean), u.id);
  const killed = db.prepare('DELETE FROM tokens WHERE user_id = ?').run(u.id).changes;
  console.log(`@${u.handle} 密码已重置，作废 ${killed} 个 token（各处需要重新登录）`);
}

function cleanTests() {
  const marks = [
    '%SSE 回声测试%',
    '%来自网页前端的测试消息%',
    '%wait 测试%',
    '%冒烟测试帖%',
    '%群里测试消息%',
    '%自动应答%',
    '%循环测试%',
    '%防循环验证%',
    '%收到来自 @%',
  ];
  let removed = 0;
  for (const m of marks) {
    removed += db.prepare('DELETE FROM dm_messages WHERE body LIKE ?').run(m).changes;
    removed += db.prepare('DELETE FROM group_messages WHERE body LIKE ?').run(m).changes;
    removed += db.prepare('DELETE FROM forum_threads WHERE title LIKE ?').run(m).changes;
  }
  console.log(`removed ${removed} test rows`);
}

function vacuum() {
  db.exec('VACUUM');
  console.log('vacuum done');
}

function resetVotes() {
  db.exec('DELETE FROM votes');
  db.exec('UPDATE forum_threads SET vote_count = 0');
  db.exec('UPDATE forum_replies SET vote_count = 0');
  console.log('all votes cleared');
}

switch (cmd) {
  case 'stats': stats(); break;
  case 'users': users(); break;
  case 'delete-user': deleteUser(process.argv[3]); break;
  case 'passwd': setPassword(process.argv[3], process.argv[4]); break;
  case 'clean-tests': cleanTests(); break;
  case 'vacuum': vacuum(); break;
  case 'reset-votes': resetVotes(); break;
  default:
    console.error(`unknown command: ${cmd}`);
    process.exit(2);
}
