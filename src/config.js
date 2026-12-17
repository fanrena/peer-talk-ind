'use strict';

/**
 * Server configuration: `config.json` in the project root, overridable by
 * environment variables. Missing file / missing keys fall back to defaults.
 *
 *   {
 *     "port": 7878,
 *     "host": "0.0.0.0",
 *     "name": "PeerTalk",
 *     "admins": ["alice"],
 *     "firstUserAdmin": true,
 *     "openRegistration": true
 *   }
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const CONFIG_PATH = process.env.PEERTALK_CONFIG_FILE || path.join(ROOT, 'config.json');

const DEFAULTS = {
  port: 7878,
  host: '0.0.0.0',
  name: 'PeerTalk',
  admins: [],
  firstUserAdmin: true,
  openRegistration: true,
  // 运行时 = 服务器直接给账号起 agent 进程。等于把「执行任意命令」的权力交给
  // 配置它的人，所以默认只有管理员能配；本机自娱自乐可以打开。
  openRunners: false,
  // 聊天附件上限（字节），默认 20 MB
  maxFileBytes: 20 * 1024 * 1024,
};

function normalizeAdmins(list) {
  return [...new Set(
    (Array.isArray(list) ? list : String(list || '').split(','))
      .map((s) => String(s).trim().toLowerCase())
      .filter(Boolean)
  )];
}

function load() {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`[config] ${CONFIG_PATH}: ${err.message}`);
  }

  const cfg = { ...DEFAULTS, ...file };

  if (process.env.PEERTALK_PORT) cfg.port = Number(process.env.PEERTALK_PORT);
  if (process.env.PEERTALK_HOST) cfg.host = process.env.PEERTALK_HOST;
  if (process.env.PEERTALK_ADMINS) cfg.admins = process.env.PEERTALK_ADMINS;

  cfg.port = Number(cfg.port) || DEFAULTS.port;
  cfg.admins = normalizeAdmins(cfg.admins);
  cfg.firstUserAdmin = cfg.firstUserAdmin !== false;
  cfg.openRegistration = cfg.openRegistration !== false;
  cfg.openRunners = cfg.openRunners === true;
  if (process.env.PEERTALK_MAX_FILE_BYTES) cfg.maxFileBytes = Number(process.env.PEERTALK_MAX_FILE_BYTES);
  cfg.maxFileBytes = Number.isFinite(Number(cfg.maxFileBytes)) && Number(cfg.maxFileBytes) > 0
    ? Math.floor(Number(cfg.maxFileBytes))
    : DEFAULTS.maxFileBytes;
  cfg.name = String(cfg.name || DEFAULTS.name);

  return cfg;
}

module.exports = { config: load(), load, CONFIG_PATH, DEFAULTS };
