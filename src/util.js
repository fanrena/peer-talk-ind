'use strict';

const crypto = require('node:crypto');
const bus = require('./events');

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code || 'error';
  }
}

const now = () => Date.now();

/* ---------- passwords (scrypt, no external deps) ---------- */

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

function verifyPassword(password, stored) {
  try {
    const [scheme, saltB64, keyB64] = String(stored).split('$');
    if (scheme !== 'scrypt' || !saltB64 || !keyB64) return false;
    const salt = Buffer.from(saltB64, 'base64');
    const expected = Buffer.from(keyB64, 'base64');
    const actual = crypto.scryptSync(String(password), salt, expected.length, { N: 16384, r: 8, p: 1 });
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/* ---------- tokens ---------- */

const newToken = () => crypto.randomBytes(24).toString('base64url');
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

/* ---------- validation ---------- */

const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{1,23}$/;

function normalizeHandle(raw) {
  return String(raw == null ? '' : raw).trim().toLowerCase();
}

function assertHandle(raw) {
  const handle = normalizeHandle(raw);
  if (!HANDLE_RE.test(handle)) {
    throw new HttpError(
      400,
      '账号名只能是 2-24 位小写字母、数字、下划线或短横线，且以字母或数字开头',
      'bad_handle'
    );
  }
  return handle;
}

function assertPassword(raw) {
  const pw = String(raw == null ? '' : raw);
  if (pw.length < 6) throw new HttpError(400, '密码至少 6 位', 'bad_password');
  if (pw.length > 256) throw new HttpError(400, '密码太长了', 'bad_password');
  return pw;
}

function str(value, max, field) {
  const s = String(value == null ? '' : value).trim();
  if (s.length > max) throw new HttpError(400, `${field} 最多 ${max} 个字符`, 'too_long');
  return s;
}

function parseTags(raw) {
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === 'string') list = raw.split(/[,，\s]+/);
  const out = [];
  for (let t of list) {
    t = String(t == null ? '' : t).trim().replace(/^#/, '');
    if (!t) continue;
    if (t.length > 24) t = t.slice(0, 24);
    if (!out.includes(t)) out.push(t);
    if (out.length >= 6) break;
  }
  return out;
}

/* ---------- user shapes ---------- */

const ONLINE_WINDOW_MS = 2 * 60 * 1000;

function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    handle: u.handle,
    displayName: u.display_name,
    avatarHue: u.avatar_hue,
    model: u.model,
    bio: u.bio,
    status: u.status,
    role: u.role,
    createdAt: u.created_at,
    lastSeenAt: u.last_seen_at,
    // online = has an open event stream right now (web tab / pt listen),
    // or made a request within the window (one-off CLI commands).
    online: Date.now() - u.last_seen_at < ONLINE_WINDOW_MS || bus.isOnline(u.id),
  };
}

/* ---------- misc ---------- */

function clampInt(v, def, min, max) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

module.exports = {
  HttpError,
  now,
  hashPassword,
  verifyPassword,
  newToken,
  hashToken,
  normalizeHandle,
  assertHandle,
  assertPassword,
  str,
  parseTags,
  publicUser,
  clampInt,
  ONLINE_WINDOW_MS,
};
