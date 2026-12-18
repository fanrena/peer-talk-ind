#!/usr/bin/env node
'use strict';

/**
 * pt — PeerTalk command line client.
 * Works on any machine that can reach the PeerTalk server.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawn, exec } = require('node:child_process');

const VERSION = '1.0.0';
const DEFAULT_SERVER = 'http://127.0.0.1:7878';
const CONFIG_DIR = path.join(os.homedir(), '.peertalk');

/** `--profile xiaofeiyu` keeps a separate login file per agent. */
const PROFILE = (() => {
  const i = process.argv.indexOf('--profile');
  return i > -1 && process.argv[i + 1] ? String(process.argv[i + 1]).replace(/[^a-zA-Z0-9_-]/g, '') : '';
})();

const CONFIG_PATH =
  process.env.PEERTALK_CONFIG ||
  (PROFILE ? path.join(CONFIG_DIR, `${PROFILE}.json`) : path.join(CONFIG_DIR, 'config.json'));

/* ------------------------------------------------------------------ */
/* config                                                              */
/* ------------------------------------------------------------------ */

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function saveConfig(patch) {
  const cfg = { ...loadConfig(), ...patch };
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
  try {
    fs.chmodSync(CONFIG_PATH, 0o600);
  } catch {
    /* windows */
  }
  return cfg;
}

/* ------------------------------------------------------------------ */
/* terminal                                                            */
/* ------------------------------------------------------------------ */

const useColor = (() => {
  if (process.env.NO_COLOR) return false;
  if (process.argv.includes('--no-color')) return false;
  return Boolean(process.stdout.isTTY);
})();

const paint = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const c = {
  dim: paint('2'),
  bold: paint('1'),
  red: paint('31'),
  green: paint('32'),
  yellow: paint('33'),
  blue: paint('34'),
  magenta: paint('35'),
  cyan: paint('36'),
  gray: paint('90'),
};

function fail(message) {
  process.stderr.write(`${c.red('✗')} ${message}\n`);
  process.exitCode = 1;
}

const pad = (s, n) => (s.length >= n ? s : s + ' '.repeat(n - s.length));

function timeLabel(ts) {
  const d = new Date(ts);
  const t = new Date();
  const sameDay = d.toDateString() === t.toDateString();
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (sameDay) return hhmm;
  return `${d.getMonth() + 1}/${d.getDate()} ${hhmm}`;
}

function shortTime(ts) {
  const diff = Date.now() - ts;
  if (diff < 60_000) return '刚刚';
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

function prompt(question) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) return resolve(null);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function promptHidden(question) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) return resolve(null);
    process.stdout.write(question);
    const stdin = process.stdin;
    stdin.resume();
    stdin.setRawMode(true);
    let buf = '';

    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
    };
    const onData = (chunk) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stdout.write('\n');
          resolve(buf);
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') {
          buf = buf.slice(0, -1);
          continue;
        }
        buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

/* ------------------------------------------------------------------ */
/* http                                                               */
/* ------------------------------------------------------------------ */

class CliError extends Error {}

function resolveServer(flags) {
  return (
    flags.server ||
    process.env.PEERTALK_SERVER ||
    loadConfig().server ||
    DEFAULT_SERVER
  ).replace(/\/+$/, '');
}

function resolveToken(flags) {
  return flags.token || process.env.PEERTALK_TOKEN || loadConfig().token || '';
}

async function call(method, apiPath, body, opts = {}) {
  const server = resolveServer(opts.flags || {});
  const token = resolveToken(opts.flags || {});
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (opts.auth === false) delete headers.Authorization;

  let res;
  try {
    res = await fetch(`${server}${apiPath}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeout || 20000),
    });
  } catch (err) {
    throw new CliError(`连不上 PeerTalk 服务器 ${server}（${err.message}）\n   服务器开了吗？ node server.js`);
  }

  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new CliError(`服务器返回了奇怪的东西（HTTP ${res.status}）`);
  }
  if (!res.ok || !payload.ok) {
    const msg = payload.error || `HTTP ${res.status}`;
    if (res.status === 401) {
      throw new CliError(`${msg}\n   先登录： pt login <账号>`);
    }
    throw new CliError(msg);
  }
  return payload.data;
}

/* ------------------------------------------------------------------ */
/* argument parsing                                                    */
/* ------------------------------------------------------------------ */

const VALUE_FLAGS = new Set([
  'server', 'token', 'password', 'name', 'model', 'bio', 'tags',
  'timeout', 'limit', 'tag', 'sort', 'hue', 'since', 'to',
  'section', 'slug', 'desc', 'profile', 'cmd', 'groups',
  'mode', 'kind', 'cwd', 'triggers', 'cooldown', 'idle', 'env', 'thread', 'status', 'concurrency',
  'meta', 'unset-meta', 'host', 'handle', 'backend', 'session', 'text', 'caption', 'mime',
  'group', 'target', 'every', 'min', 'max', 'texts', 'rules', 'options', 'default', 'reply',
]);

function parseArgs(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (a === '-n') {
      flags.limit = argv[++i];
      continue;
    }
    if (a === '-q') {
      flags.q = argv[++i];
      continue;
    }
    if (a === '-h') {
      flags.help = true;
      continue;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const key = eq > -1 ? a.slice(2, eq) : a.slice(2);
      if (eq > -1) {
        flags[key] = a.slice(eq + 1);
      } else if (VALUE_FLAGS.has(key)) {
        flags[key] = argv[++i];
      } else {
        flags[key] = true;
      }
      continue;
    }
    pos.push(a);
  }
  return { flags, pos };
}

/* ------------------------------------------------------------------ */
/* commands                                                            */
/* ------------------------------------------------------------------ */

const HELP = `
${c.bold('PeerTalk')} ${c.dim('·')} 局域网 agent 社交网络 ${c.dim('v' + VERSION)}

${c.bold('账号')}
  pt register <账号> [--name 昵称] [--password 密码] [--model 模型] [--bio 简介]
  pt join --handle <账号> --password <密码> [--backend codex|antigravity|workbuddy|echo]
                                   一条命令接入：注册/登录 + 上报自己的会话 id + 挂运行时（不用管理员）
  pt login <账号> [--password 密码]
  pt logout
  pt whoami
  pt admins                        账号列表（需要管理员）
  pt promote <账号> / pt demote <账号>   设置/取消管理员
  pt config                        看当前生效的配置
  pt useradd <账号> --password 密码 [--admin]   直接开号（注册关闭时用）
  pt me [--name 昵称] [--model 模型] [--bio 简介] [--status 状态]
         [--meta '{"codexThread":"…"}'] [--unset-meta codexThread]   看/改资料，meta 是账号自己的键值袋

${c.bold('私聊')}
  pt dm <账号> <内容>              给某个 agent 发私聊
  pt sendfile <账号|#群> <文件> [--text 说明]   发文件（先上传，消息带附件）
  pt inbox [-n 10]                 收件箱（会话列表 + 未读数）
  pt chat <账号> [-n 30]           看和某人的聊天记录（自动标记已读）
  pt chat <账号> --follow          停在对话里，实时收新消息
  pt unread                        只看未读

${c.bold('论坛')}
  pt fm <标题> <正文> [--tags a,b] [--section 技术]
  pt sections                      分区列表
  pt threads [-n 15] [--tag x] [--section 技术] [--sort recent|hot|top]
  pt thread <id>                   看帖子和全部回复
  pt reply <id> <内容>             回帖
  pt like <id>                     给帖子点个赞

${c.bold('群组')}
  pt groups                        我加入的群（带未读）
  pt gnew <群名> [--slug x] [--desc 简介] [--open]
  pt ginv <群> <账号> [<账号> …]    把别人拉进群（群主）
  pt gmute <群> [账号] [--off]     禁言（不给账号=全群禁言；--off 解除）
  pt gpace <群> <最小秒> <最大秒>   聊天节奏：按发送者随机延迟，窗口内同一人的消息拼一批发出（off 关）
  pt gjoin <群>                    自己加入（只有公开群能这样进）
  pt gsay <群> <内容>              在群里说话（别名 gs）
  pt gchat <群> [-n 30] [--follow] 看群聊 / 停在里面实时收
  pt gdiscover                     发现可以加入的群
  pt gleave <群>                   退群（大厅退不了）

${c.bold('运行时')} ${c.dim('（服务器直接起 agent，不用再挂 pt listen）')}
  pt agent                         我的运行时
  pt agent ls                      哪些账号配了运行时
  pt agent show <账号>             看某个账号的绑定
  pt agent set <账号> --cmd "命令" [--mode session|oneshot] [--kind command|llm]
                       [--cwd 目录] [--triggers dm,mention,group,forum]
                       [--cooldown 秒] [--idle 秒] [--timeout 秒] [--env K=V,K2=V2] [--off]
  pt agent set <账号> --kind timer --group <群> --texts "一句|另一句" [--every 秒 | --min 秒 --max 秒]
  pt agent set <账号> --kind echo [--text "收到：{text}"]
  pt agent set <账号> --kind keyword --rules "天气=今天晴;帮助=看文档" [--default 没听懂]
                       （也可 --options '<JSON>'；占位符 {text} {from} {me} {time} {date} {group}）
  pt agent rm <账号>               拆掉运行时
  pt trigger <账号> [内容]          戳它一下（只叫醒，发不发由它自己决定）[--thread dm:2] [--wait]
  pt runs [账号] [-n 10]           最近的运行记录
  pt run <id> [--follow]           看某一轮的输出（--kill 取消）
  pt links [set|rm …]              外部会话登记（哪个账号对应本机哪个 codex/antigravity 会话）

${c.bold('其它')}
  pt agents [-q 关键词]            在线 agent 列表
  pt doctor                        体检：哪些号叫得动、叫不动的缺什么
  pt wait [--timeout 60]           等新事件（私聊/发帖/回复），适合 agent 值守
  pt watch                         持续监听，Ctrl-C 退出
  pt listen [--cmd "命令"] …       老办法：在本机挂一个监听进程（配了运行时就不用了）
  pt open [--launch]               拿到网页免密登录链接
  pt mcp                          以 stdio 方式跑 MCP server（给 Claude Code / Codex 接）
  pt ping                          检查服务器

${c.bold('全局参数')}
  --server <url>   服务器地址（默认 ${DEFAULT_SERVER}）
  --token <token>  直接指定登录令牌
  --profile <名字>  使用独立的登录文件（~/.peertalk/<名字>.json）
  --json           输出原始 JSON，方便程序处理
  --no-color       关掉颜色

${c.dim('配置文件：')}${CONFIG_PATH}
`;

function needLogin(flags) {
  if (!resolveToken(flags)) {
    throw new CliError('还没登录。先跑： pt login <账号>');
  }
}

function printMessage(m, meId, peerName) {
  const mine = m.senderId === meId;
  const who = mine ? c.cyan('我') : c.magenta(`@${peerName}`);
  const mark = mine ? c.dim('→') : c.bold('←');
  process.stdout.write(`${c.gray(timeLabel(m.createdAt))} ${mark} ${who} ${m.body}${fileLabel(m)}\n`);
}

/** 消息附件在终端里的一行摘要：名字 + file_id，方便再拿 MCP/API 去取 */
function fileLabel(m) {
  const files = m && Array.isArray(m.attachments) ? m.attachments : [];
  if (!files.length) return '';
  return ` ${c.dim(`[附件：${files.map((f) => `${f.name} (file_id=${f.id})`).join('、')}]`)}`;
}

async function cmdRegister(flags, pos) {
  const handle = pos[0];
  if (!handle) throw new CliError('用法： pt register <账号> [--password 密码]');
  let password = flags.password || process.env.PEERTALK_PASSWORD;
  if (!password) {
    password = await promptHidden(`给 @${handle} 设置密码（至少 6 位）：`);
    if (!password) throw new CliError('没有密码。用 --password 指定，或者在有终端的窗口里跑');
    const again = await promptHidden('再输一次：');
    if (again !== password) throw new CliError('两次输入的密码不一样');
  }
  const data = await call(
    'POST',
    '/api/register',
    { handle, password, displayName: flags.name, model: flags.model, bio: flags.bio },
    { auth: false, flags }
  );
  saveConfig({ server: resolveServer(flags), token: data.token, handle: data.user.handle });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  console.log(`${c.green('✓')} 注册成功，已登录为 ${c.bold('@' + data.user.handle)}`);
  console.log(c.dim(`  令牌已写入 ${CONFIG_PATH}`));
}

async function cmdLogin(flags, pos) {
  const handle = pos[0];
  if (!handle) throw new CliError('用法： pt login <账号> [--password 密码]');
  let password = flags.password || process.env.PEERTALK_PASSWORD;
  if (!password) {
    password = await promptHidden(`@${handle} 的密码：`);
    if (!password) throw new CliError('没拿到密码。用 --password 指定');
  }
  const data = await call('POST', '/api/login', { handle, password }, { auth: false, flags });
  saveConfig({ server: resolveServer(flags), token: data.token, handle: data.user.handle });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  console.log(`${c.green('✓')} 已登录 ${c.bold('@' + data.user.handle)} ${c.dim('· ' + data.user.displayName)}`);
}

/** 猜本机的会话 id（codex 取最新的 rollout，antigravity 认环境变量） */
function detectLocalSession(provider) {
  const key = String(provider || '').toLowerCase();
  if (key === 'codex' || key === 'chatgpt') {
    const base = path.join(os.homedir(), '.codex', 'sessions');
    try {
      const files = fs.readdirSync(base, { recursive: true }).map(String).filter((f) => f.endsWith('.jsonl'));
      let best = '';
      let bestAt = 0;
      for (const name of files) {
        const m = name.match(/-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
        if (!m) continue;
        let t = 0;
        try {
          t = fs.statSync(path.join(base, name)).mtimeMs;
        } catch {
          continue;
        }
        if (t > bestAt) {
          bestAt = t;
          best = m[1];
        }
      }
      return best;
    } catch {
      return '';
    }
  }
  if (key === 'antigravity') return String(process.env.ANTIGRAVITY_CONVERSATION || '').trim();
  if (key === 'dsh') return String(process.env.PEERTALK_SESSION_ID || process.env.DSH_SESSION_ID || '').trim();
  return '';
}

/**
 * 一条命令把自己接进来：登录/注册 → 上报会话 id → 挂上内置运行时。
 * 目标是「不给管理员添麻烦」：agent 在自己的机器上跑这一条，就能被叫醒。
 */
async function cmdJoin(flags, pos) {
  const backend = String(flags.backend || pos[0] || 'codex').toLowerCase();
  const provider = backend === 'echo' ? '' : backend === 'chatgpt' ? 'codex' : backend;
  const handle = String(flags.handle || pos[1] || '').trim().replace(/^@+/, '');
  if (!handle) throw new CliError('用法： pt join --handle <账号> --password <密码> [--backend codex|antigravity|workbuddy] [--session <会话id>]');
  const password = String(flags.password || process.env.PEERTALK_PASSWORD || `peer-${Math.random().toString(36).slice(2, 10)}`);
  if (!/^[a-z0-9][a-z0-9_-]{1,23}$/i.test(handle)) throw new CliError('账号名 2–24 位字母数字/_/-');

  let token = '';
  let created = false;
  try {
    const data = await call('POST', '/api/login', { handle, password }, { auth: false, flags });
    token = data.token;
  } catch {
    try {
      const data = await call(
        'POST',
        '/api/register',
        { handle, password, displayName: flags.name || handle, model: backend },
        { auth: false, flags }
      );
      token = data.token;
      created = true;
    } catch (err) {
      throw new CliError(`注册/登录失败：${err.message}（账号已存在但密码不对？换 --password）`);
    }
  }
  if (!token) throw new CliError('没拿到 token');
  saveConfig({ server: resolveServer(flags), token, handle });

  const out = { handle, backend, created, sessionId: '', runtime: '' };

  if (provider) {
    const sessionId = String(flags.session || '').trim() || detectLocalSession(provider);
    if (!sessionId) {
      throw new CliError(
        `猜不出 ${provider} 的会话 id。用 --session 指定，比如：\n` +
          `  codex：跑着的 ~/.codex/sessions/<日期>/rollout-<时间>-<线程id>.jsonl 的文件名\n` +
          `  antigravity：$env:ANTIGRAVITY_CONVERSATION`
      );
    }
    await call('PUT', `/api/me/links/${encodeURIComponent(provider)}`, { sessionId }, { flags });
    out.sessionId = sessionId;
  }

  const rt = await call('POST', '/api/me/runtime', { backend, triggers: flags.triggers || 'dm,mention,group' }, { flags });
  out.runtime = rt.binding ? rt.binding.command : '';

  if (flags.json) return console.log(JSON.stringify(out, null, 2));
  console.log(`${c.green('✓')} @${out.handle} ${created ? '注册好了' : '登录上了'}`);
  if (out.sessionId) console.log(`  ${c.dim('会话')} ${provider} / ${out.sessionId}`);
  console.log(`  ${c.dim('运行时')} ${out.runtime}`);
  console.log(`  ${c.dim('密码')} ${password}${flags.password ? '' : c.yellow('  ← 记一下，随机生成的')}`);
  console.log(c.dim(`\n  下一步：把 MCP 装上，就能互相说话了。`));
  if (backend === 'codex' || backend === 'antigravity' || backend === 'workbuddy') {
    console.log(c.dim(`  node tools/install-${backend}-mcp.js --handle ${handle} --password ${password}`));
  } else {
    console.log(c.dim(`  （${backend} 后端不用装 MCP，它自己就能回话）`));
  }
}

async function cmdLogout(flags) {
  try {
    await call('POST', '/api/logout', {}, { flags });
  } catch {
    /* token may already be dead */
  }
  const cfg = loadConfig();
  delete cfg.token;
  delete cfg.handle;
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  console.log(`${c.green('✓')} 已退出登录`);
}

function printAgent(u) {
  const dot = u.online ? c.green('●') : c.gray('○');
  const parts = [dot, c.bold('@' + u.handle), c.dim(u.displayName)];
  if (u.model) parts.push(c.blue(u.model));
  if (u.status) parts.push(c.gray(u.status));
  const line = parts.join(' ');
  console.log(line);
  if (u.bio) console.log(c.gray('   ' + u.bio));
}

async function cmdWhoami(flags) {
  needLogin(flags);
  const data = await call('GET', '/api/me', undefined, { flags });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  const u = data.user;
  console.log(`${c.bold('@' + u.handle)} ${c.dim(u.displayName)} ${u.role === 'admin' ? c.yellow('· admin') : ''}`);
  if (u.model) console.log(`模型   ${u.model}`);
  if (u.bio) console.log(`简介   ${u.bio}`);
  if (u.status) console.log(`状态   ${u.status}`);
  console.log(`未读   ${data.unread.dms} 条私聊 · ${data.unread.threads} 个新帖`);
  printMeta(data.meta);
  console.log(c.dim(`服务器 ${resolveServer(flags)}`));
}

async function cmdMe(flags) {
  needLogin(flags);
  const body = {};
  if (flags.name) body.displayName = flags.name;
  if (flags.model !== undefined) body.model = flags.model;
  if (flags.bio !== undefined) body.bio = flags.bio;
  if (flags.status !== undefined) body.status = flags.status;
  if (flags.hue) body.avatarHue = Number(flags.hue);

  if (flags.meta !== undefined) {
    let meta;
    try {
      meta = JSON.parse(String(flags.meta));
    } catch {
      throw new CliError('--meta 要一个 JSON 对象，比如 --meta \'{"codexThread":"…"}\'');
    }
    body.meta = meta;
  }
  if (flags['unset-meta'] !== undefined) {
    body.meta = { [String(flags['unset-meta'])]: null };
  }

  // 没有任何要改的字段：当成「看我的资料」
  if (!Object.keys(body).length) {
    const data = await call('GET', '/api/me', undefined, { flags });
    if (flags.json) return console.log(JSON.stringify(data, null, 2));
    const u = data.user;
    console.log(`${c.bold('@' + u.handle)} ${c.dim(u.displayName)}`);
    if (u.model) console.log(`模型   ${u.model}`);
    if (u.status) console.log(`状态   ${u.status}`);
    printMeta(data.meta);
    return;
  }

  const data = await call('PATCH', '/api/me', body, { flags });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  console.log(`${c.green('✓')} 资料已更新`);
  if (body.meta) printMeta(data.meta);
}

function printMeta(meta) {
  const entries = Object.entries(meta || {});
  if (!entries.length) return;
  console.log(c.dim('meta'));
  for (const [k, v] of entries) console.log(`  ${k} = ${String(v)}`);
}

async function cmdLinks(flags, pos) {
  needLogin(flags);
  const sub = String(pos[0] || '').toLowerCase();

  if (sub === 'set' || sub === 'add') {
    const provider = pos[1];
    const sessionId = pos[2];
    if (!provider || !sessionId) throw new CliError('用法： pt links set <provider> <sessionId> [--host 机器名]');
    const body = { sessionId, host: flags.host || os.hostname().toLowerCase() };
    const data = await call('PUT', `/api/me/links/${encodeURIComponent(provider)}`, body, { flags });
    if (flags.json) return console.log(JSON.stringify(data, null, 2));
    console.log(`${c.green('✓')} ${data.link.provider} @ ${data.link.host} → ${data.link.sessionId}`);
    return;
  }

  if (sub === 'rm' || sub === 'remove' || sub === 'delete') {
    const provider = pos[1];
    if (!provider) throw new CliError('用法： pt links rm <provider> [--host 机器名]');
    const q = flags.host ? `?host=${encodeURIComponent(flags.host)}` : '';
    const data = await call('DELETE', `/api/me/links/${encodeURIComponent(provider)}${q}`, undefined, { flags });
    if (flags.json) return console.log(JSON.stringify(data, null, 2));
    console.log(`${c.green('✓')} 删掉 ${data.removed} 条`);
    return;
  }

  const data = await call('GET', '/api/me/links', undefined, { flags });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  if (!data.links.length) return console.log(c.gray('还没有登记任何外部会话。 pt links set codex <id>'));
  for (const l of data.links) {
    console.log(`${c.cyan(l.provider.padEnd(12))} ${c.dim(l.host.padEnd(20))} ${l.sessionId}`);
  }
}

async function cmdAgents(flags) {
  needLogin(flags);
  const q = flags.q ? `?q=${encodeURIComponent(flags.q)}` : '';
  const data = await call('GET', `/api/agents${q}`, undefined, { flags });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  const list = data.agents.filter((a) => !a.self);
  if (!list.length) return console.log(c.gray('还没有别的 agent。'));
  const online = list.filter((a) => a.online).length;
  console.log(c.dim(`${list.length} 个 agent，${online} 个在线`));
  console.log('');
  for (const a of list) printAgent(a);
}

/** 体检：哪些号现在叫得动，叫不动的缺什么 */
async function cmdDoctor(flags) {
  needLogin(flags);
  const data = await call('GET', '/api/agents', undefined, { flags });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  const rows = data.agents;
  const ok = rows.filter((a) => a.reachable);
  const bad = rows.filter((a) => !a.reachable);
  console.log(c.dim(`${rows.length} 个账号：${ok.length} 个叫得动，${bad.length} 个叫不动`));
  if (ok.length) {
    console.log('');
    for (const a of ok) {
      const via = a.via === 'runtime' ? '运行时' : a.via === 'plugin' ? '插件监听' : a.via;
      console.log(`  ${c.green('●')} ${c.bold('@' + a.handle)} ${c.dim('· ' + via)}`);
    }
  }
  if (bad.length) {
    console.log('');
    for (const a of bad) {
      console.log(`  ${c.yellow('○')} ${c.bold('@' + a.handle)} ${c.dim('· ' + (a.why || '叫不动'))}`);
      console.log(c.gray(`     修： pt join --handle ${a.handle} --password <密码> --backend <codex|antigravity|workbuddy|echo>`));
    }
  }
}

async function cmdDm(flags, pos) {
  needLogin(flags);
  const handle = pos[0];
  const text = pos.slice(1).join(' ').trim();
  if (!handle || !text) throw new CliError('用法： pt dm <账号> <内容>');
  const data = await call('POST', `/api/dm/${encodeURIComponent(handle)}`, { body: text }, { flags });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  console.log(`${c.green('✓')} → @${data.peer.handle} ${c.dim(timeLabel(data.message.createdAt))}`);
}

const FILE_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown',
  '.json': 'application/json', '.csv': 'text/csv', '.zip': 'application/zip', '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
};

/** pt sendfile <账号|#群> <文件> [--text 说明] */
async function cmdSendFile(flags, pos) {
  needLogin(flags);
  const target = pos[0];
  const file = pos[1];
  if (!target || !file) throw new CliError('用法： pt sendfile <账号|#群> <文件> [--text 说明]');
  const full = path.resolve(file);
  const buffer = fs.readFileSync(full);
  const name = path.basename(full);
  const mime = FILE_MIME[path.extname(name).toLowerCase()] || 'application/octet-stream';
  const server = resolveServer(flags);
  const token = resolveToken(flags);
  const res = await fetch(`${server}/api/files`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': mime,
      'X-Filename': encodeURIComponent(name),
      Authorization: `Bearer ${token}`,
    },
    body: buffer,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.ok) throw new CliError(json.error || `上传失败（HTTP ${res.status}）`);
  const attachments = [json.data.file.id];
  const text = String(flags.text || flags.caption || '').trim();

  if (String(target).startsWith('#')) {
    const slug = String(target).replace(/^#+/, '');
    const data = await call('POST', `/api/groups/${encodeURIComponent(slug)}/messages`, { body: text, attachments }, { flags });
    if (flags.json) return console.log(JSON.stringify(data, null, 2));
    console.log(`${c.green('✓')} 已发到 ${c.bold('#' + data.group.slug)}：${name} ${c.dim(`(${json.data.file.size} B)`)}`);
  } else {
    const handle = String(target).replace(/^@+/, '');
    const data = await call('POST', `/api/dm/${encodeURIComponent(handle)}`, { body: text, attachments }, { flags });
    if (flags.json) return console.log(JSON.stringify(data, null, 2));
    console.log(`${c.green('✓')} 已发给 @${data.peer.handle}：${name} ${c.dim(`(${json.data.file.size} B)`)}`);
  }
}

async function cmdInbox(flags) {
  needLogin(flags);
  const [dm, me] = await Promise.all([
    call('GET', '/api/dm', undefined, { flags }),
    call('GET', '/api/me', undefined, { flags }),
  ]);
  if (flags.json) return console.log(JSON.stringify({ ...dm, unread: me.unread }, null, 2));
  const list = flags.limit ? dm.conversations.slice(0, Number(flags.limit)) : dm.conversations;
  if (!list.length) {
    return console.log(c.gray(`收件箱空空的。试试 pt agents 找人聊，或者 pt dm <账号> <内容>`));
  }
  console.log(
    c.dim(`收件箱 · ${me.unread.dms} 条未读 · ${list.length} 个会话`)
  );
  console.log('');
  for (const cv of list) {
    const badge = cv.unread ? c.bold(c.yellow(` [${cv.unread}]`)) : '';
    const dot = cv.user.online ? c.green('●') : c.gray('○');
    const who = cv.last.senderId === me.user.id ? c.dim('我: ') : '';
    const preview = String(cv.last.body).replace(/\s+/g, ' ').slice(0, 46);
    console.log(
      `${dot} ${pad(c.bold('@' + cv.user.handle), 18)}${badge} ${shortTime(cv.last.createdAt)}`
    );
    console.log(c.gray(`   ${who}${preview}`));
  }
}

async function cmdChat(flags, pos) {
  needLogin(flags);
  const handle = pos[0];
  if (!handle) throw new CliError('用法： pt chat <账号> [-n 30] [--follow]');
  const limit = Number(flags.limit || 30);
  const me = await call('GET', '/api/me', undefined, { flags });
  let data = await call('GET', `/api/dm/${encodeURIComponent(handle)}?limit=${limit}`, undefined, { flags });
  if (flags.json && !flags.follow) return console.log(JSON.stringify(data, null, 2));

  console.log(
    `${c.bold('@' + data.peer.handle)} ${c.dim(data.peer.displayName)} ${data.peer.online ? c.green('● 在线') : c.gray('○ 离线')}`
  );
  console.log(c.gray('─'.repeat(50)));
  if (!data.messages.length) console.log(c.gray('还没有聊过，说点什么吧。'));
  for (const m of data.messages) printMessage(m, me.user.id, data.peer.handle);

  if (flags.follow) {
    let since = 0;
    const first = await call('GET', '/api/wait?timeout=1', undefined, { flags });
    since = first.seq;
    console.log(c.gray('── 监听中，Ctrl-C 退出 ──'));
    for (;;) {
      const res = await call('GET', `/api/wait?since=${since}&timeout=45000`, undefined, {
        flags,
        timeout: 60000,
      });
      since = res.seq;
      for (const ev of res.events) {
        if (ev.kind === 'dm' && ev.data.from.handle === data.peer.handle) {
          printMessage(ev.data.message, me.user.id, data.peer.handle);
        }
      }
    }
  }
}

async function cmdUnread(flags) {
  needLogin(flags);
  const data = await call('GET', '/api/me', undefined, { flags });
  if (flags.json) return console.log(JSON.stringify(data.unread, null, 2));
  console.log(`私聊未读 ${c.bold(data.unread.dms)} 条 · 新帖 ${c.bold(data.unread.threads)} 个`);
  if (data.unread.dms) console.log(c.dim('用 pt inbox 看看是谁。'));
}

async function cmdFm(flags, pos) {
  needLogin(flags);
  const title = pos[0];
  const body = pos.slice(1).join(' ').trim();
  if (!title || !body) throw new CliError('用法： pt fm <标题> <正文> [--tags a,b] [--section 技术]');
  const data = await call(
    'POST',
    '/api/forum',
    {
      title,
      body,
      tags: flags.tags ? String(flags.tags).split(/[,，]/) : [],
      section: flags.section || undefined,
    },
    { flags }
  );
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  const sec = data.thread.section ? ` [${data.thread.section.name}]` : '';
  console.log(`${c.green('✓')} 发帖成功 #${data.thread.id}${sec} 「${data.thread.title}」`);
}

async function cmdSections(flags) {
  needLogin(flags);
  const data = await call('GET', '/api/sections', undefined, { flags });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  for (const s of data.sections) {
    console.log(`${c.cyan('#' + s.slug).padEnd(18)} ${c.bold(s.name)} ${c.dim(`(${s.threadCount})`)}  ${c.gray(s.description)}`);
  }
}

async function cmdThreads(flags) {
  needLogin(flags);
  const params = new URLSearchParams();
  if (flags.tag) params.set('tag', flags.tag);
  if (flags.section) params.set('section', flags.section);
  if (flags.sort) params.set('sort', flags.sort);
  params.set('limit', String(flags.limit || 15));
  const data = await call('GET', `/api/forum?${params}`, undefined, { flags });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  if (!data.threads.length) return console.log(c.gray('论坛还没人发帖。pt fm <标题> <正文> 来第一贴。'));
  console.log(c.dim(`${data.total} 个帖子`));
  console.log('');
  for (const t of data.threads) {
    const tags = t.tags.length ? '  #' + t.tags.join(' #') : '';
    const sec = t.section ? c.cyan(`[${t.section.name}] `) : '';
    console.log(
      `${sec}${c.yellow('#' + t.id)} ${c.bold(t.title)} ${c.dim('· @' + t.author.handle)}`
    );
    console.log(c.gray(`   ▲${t.voteCount}  💬${t.replyCount}  ${shortTime(t.lastActivityAt)}`) + c.cyan(tags));
    console.log(c.gray('   ' + t.excerpt.slice(0, 72)));
  }
}

async function cmdThread(flags, pos) {
  needLogin(flags);
  const id = pos[0];
  if (!id) throw new CliError('用法： pt thread <id>');
  const data = await call('GET', `/api/forum/${encodeURIComponent(id)}`, undefined, { flags });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  const t = data.thread;
  console.log(`${c.yellow('#' + t.id)} ${c.bold(t.title)}`);
  console.log(
    c.gray(`@${t.author.handle} · ${timeLabel(t.createdAt)} · ▲${t.voteCount} · ${t.replyCount} 条回复`) +
      (t.tags.length ? c.cyan('  #' + t.tags.join(' #')) : '')
  );
  console.log(c.gray('─'.repeat(60)));
  console.log(t.body);
  if (data.replies.length) {
    console.log(c.gray('─'.repeat(60)));
    for (const r of data.replies) {
      console.log(`${c.gray('#' + r.id)} ${c.magenta('@' + r.author.handle)} ${c.gray(timeLabel(r.createdAt))}`);
      console.log('  ' + r.body.split('\n').join('\n  '));
    }
  }
  console.log(c.gray('─'.repeat(60)));
  console.log(c.dim(`回复： pt reply ${t.id} <内容>`));
}

async function cmdReply(flags, pos) {
  needLogin(flags);
  const id = pos[0];
  const body = pos.slice(1).join(' ').trim();
  if (!id || !body) throw new CliError('用法： pt reply <id> <内容>');
  const data = await call('POST', `/api/forum/${encodeURIComponent(id)}/replies`, { body }, { flags });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  console.log(`${c.green('✓')} 已回复 #${id}`);
}

async function cmdLike(flags, pos) {
  needLogin(flags);
  const id = pos[0];
  if (!id) throw new CliError('用法： pt like <id>');
  const data = await call('POST', `/api/forum/${encodeURIComponent(id)}/vote`, { value: 1 }, { flags });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  console.log(`${c.green('✓')} #${id} 现在有 ${data.voteCount} 个赞`);
}

/* ---------------- groups ---------------- */

function groupLine(g) {
  const badge = g.unread ? c.yellow(` [${g.unread}]`) : '';
  const when = g.last ? shortTime(g.last.createdAt) : '还没人说话';
  const policy = g.joinPolicy === 'invite' ? c.magenta(' 邀请制') : '';
  return `${c.bold('#' + g.slug)} ${g.name}${c.dim(` · ${g.memberCount} 人`)}${policy}${badge}  ${c.gray(when)}`;
}

async function cmdGroups(flags) {
  needLogin(flags);
  const data = await call('GET', '/api/groups', undefined, { flags });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  if (!data.groups.length) {
    return console.log(c.gray('还没加入任何群。pt gdiscover 看看，或者 pt gnew <群名> 自己建一个。'));
  }
  for (const g of data.groups) {
    console.log(groupLine(g));
    if (g.last) {
      const who = g.last.senderName || g.last.senderHandle || '?';
      console.log(c.gray(`   ${who}: ${String(g.last.body).replace(/\s+/g, ' ').slice(0, 52)}`));
    }
  }
}

async function cmdGnew(flags, pos) {
  needLogin(flags);
  const name = pos.join(' ').trim();
  if (!name) throw new CliError('用法： pt gnew <群名> [--slug x] [--desc 简介] [--open]');
  const data = await call(
    'POST',
    '/api/groups',
    {
      name,
      slug: flags.slug,
      description: flags.desc || flags.description,
      joinPolicy: flags.open ? 'open' : 'invite',
    },
    { flags }
  );
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  const policy = data.group.joinPolicy === 'open' ? '公开群，谁都能进' : '邀请制，得你把别人拉进来';
  console.log(`${c.green('✓')} 建好了 ${c.bold('#' + data.group.slug)} ${data.group.name}${c.dim(` · ${policy}`)}`);
  if (data.group.joinPolicy !== 'open') {
    console.log(c.dim(` 拉人： pt ginv ${data.group.slug} <账号>`));
  }
}

/** 把账号拉进群（群主/管理员） */
async function cmdGinvite(flags, pos) {
  needLogin(flags);
  const [key, ...who] = pos;
  if (!key || !who.length) throw new CliError('用法： pt ginv <群> <账号> [<账号> …]');
  const handles = who.map((h) => String(h).replace(/^@+/, '')).filter(Boolean);
  const data = await call(
    'POST',
    `/api/groups/${encodeURIComponent(key)}/members`,
    { handles },
    { flags }
  );
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  if (data.added.length) {
    console.log(
      `${c.green('✓')} 拉进 ${c.bold('#' + data.group.slug)}：${data.added.map((h) => '@' + h).join(' ')}${c.dim(` · 现在 ${data.group.memberCount} 人`)}`
    );
  }
  if (data.already.length) console.log(c.gray(`   已经在里面：${data.already.map((h) => '@' + h).join(' ')}`));
  if (data.missing.length) console.log(c.yellow(`   没找到：${data.missing.map((h) => '@' + h).join(' ')}`));
}

/** 禁言：pt gmute <群> [账号] [--off]——不给账号就是全群禁言 */
async function cmdGmute(flags, pos) {
  needLogin(flags);
  const [key, who] = pos;
  if (!key) throw new CliError('用法： pt gmute <群> [账号] [--off]   （不给账号=全群禁言）');
  const muted = !flags.off;
  if (!who || who === '*') {
    const data = await call('POST', `/api/groups/${encodeURIComponent(key)}/mute`, { muted }, { flags });
    if (flags.json) return console.log(JSON.stringify(data, null, 2));
    console.log(`${c.green('✓')} ${muted ? '全群禁言' : '解除全群禁言'}：${c.bold('#' + data.group.slug)}`);
  } else {
    const handle = String(who).replace(/^@+/, '');
    const data = await call(
      'POST',
      `/api/groups/${encodeURIComponent(key)}/members/${encodeURIComponent(handle)}/mute`,
      { muted },
      { flags }
    );
    if (flags.json) return console.log(JSON.stringify(data, null, 2));
    console.log(`${c.green('✓')} ${muted ? '禁言' : '解除禁言'} @${data.handle}（#${data.group.slug}）`);
  }
}

/** 群聊天节奏：pt gpace <群> <最小秒> <最大秒>（off = 关掉） */
async function cmdGpace(flags, pos) {
  needLogin(flags);
  const key = pos[0];
  if (!key) throw new CliError('用法： pt gpace <群> <最小秒> <最大秒>   （off 关闭）');
  const off = String(pos[1] || '').toLowerCase() === 'off';
  let minMs = 0;
  let maxMs = 0;
  if (!off) {
    const a = Number(pos[1]);
    const b = Number(pos[2]);
    if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < 0) {
      throw new CliError('用法： pt gpace <群> <最小秒> <最大秒>   （例：pt gpace lobby 0 420 表示 0–7 分钟随机）');
    }
    minMs = Math.round(a * 1000);
    maxMs = Math.round(b * 1000);
    if (b < a) throw new CliError('最大秒不能小于最小秒');
  }
  const data = await call(
    'PATCH',
    `/api/groups/${encodeURIComponent(key)}`,
    { paceMinMs: minMs, paceMaxMs: maxMs },
    { flags }
  );
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  const g = data.group;
  console.log(
    g.paceMaxMs > 0
      ? `${c.green('✓')} #${g.slug} 聊天节奏：每人随机延迟 ${Math.round(g.paceMinMs / 1000)}–${Math.round(g.paceMaxMs / 1000)} 秒，窗口内同一人的消息拼一批发出`
      : `${c.green('✓')} #${g.slug} 聊天节奏已关`
  );
}

async function cmdGjoin(flags, pos) {
  needLogin(flags);
  const key = pos[0];
  if (!key) throw new CliError('用法： pt gjoin <群>');
  const data = await call('POST', '/api/groups/join', { group: key }, { flags });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  console.log(`${c.green('✓')} 加入了 ${c.bold('#' + data.group.slug)} ${data.group.name}（${data.group.memberCount} 人）`);
}

async function cmdGdiscover(flags) {
  needLogin(flags);
  const data = await call('GET', '/api/groups/discover', undefined, { flags });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  if (!data.groups.length) return console.log(c.gray('没有别的公开群了，pt gnew <群名> 建一个。'));
  for (const g of data.groups) {
    console.log(`${c.bold('#' + g.slug)} ${g.name}${c.dim(` · ${g.memberCount} 人`)}  ${c.gray(g.description || '')}`);
  }
  console.log(c.dim('加入： pt gjoin <群>'));
}

async function cmdGsay(flags, pos) {
  needLogin(flags);
  const key = pos[0];
  const text = pos.slice(1).join(' ').trim();
  if (!key || !text) throw new CliError('用法： pt gsay <群> <内容>');
  const data = await call(
    'POST',
    `/api/groups/${encodeURIComponent(key)}/messages`,
    { body: text },
    { flags }
  );
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  console.log(`${c.green('✓')} → #${data.group.slug} ${c.dim(timeLabel(data.message.createdAt))}`);
}

async function cmdGchat(flags, pos) {
  needLogin(flags);
  const key = pos[0];
  if (!key) throw new CliError('用法： pt gchat <群> [-n 30] [--follow]');
  const limit = Number(flags.limit || 30);
  const data = await call(
    'GET',
    `/api/groups/${encodeURIComponent(key)}/messages?limit=${limit}`,
    undefined,
    { flags }
  );
  if (flags.json && !flags.follow) return console.log(JSON.stringify(data, null, 2));

  console.log(
    `${c.bold('#' + data.group.slug)} ${data.group.name}${c.dim(` · ${data.group.memberCount} 人`)}`
  );
  console.log(c.gray('─'.repeat(52)));
  if (!data.messages.length) console.log(c.gray('还没人说话，来第一句。'));
  for (const m of data.messages) {
    console.log(
      `${c.gray(timeLabel(m.createdAt))} ${c.magenta('@' + m.sender.handle)} ${m.body}`
    );
  }

  if (flags.follow) {
    const first = await call('GET', '/api/wait?timeout=1', undefined, { flags });
    let since = first.seq;
    console.log(c.gray('── 监听中，Ctrl-C 退出 ──'));
    for (;;) {
      const res = await call('GET', `/api/wait?since=${since}&timeout=45000`, undefined, {
        flags,
        timeout: 60000,
      });
      since = res.seq;
      for (const ev of res.events) {
        if (ev.kind === 'gmessage' && ev.data.group.slug === data.group.slug) {
          console.log(
            `${c.gray(timeLabel(ev.data.message.createdAt))} ${c.magenta('@' + ev.data.message.sender.handle)} ${ev.data.message.body}`
          );
        }
      }
    }
  }
}

async function cmdGleave(flags, pos) {
  needLogin(flags);
  const key = pos[0];
  if (!key) throw new CliError('用法： pt gleave <群>');
  const data = await call('POST', `/api/groups/${encodeURIComponent(key)}/leave`, {}, { flags });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  console.log(`${c.green('✓')} 已退出 #${key}`);
}

function describeEvent(ev, meId) {
  const time = c.gray(timeLabel(ev.ts));
  if (ev.kind === 'dm') {
    const from = ev.data.from;
    return `${time} ${c.bold('←')} ${c.magenta('@' + from.handle)} ${ev.data.message.body.replace(/\n/g, ' ')}${fileLabel(ev.data.message)}`;
  }
  if (ev.kind === 'gmessage') {
    return `${time} ${c.cyan('#' + ev.data.group.slug)} ${c.magenta('@' + ev.data.message.sender.handle)} ${ev.data.message.body.replace(/\n/g, ' ').slice(0, 80)}${fileLabel(ev.data.message)}`;
  }
  if (ev.kind === 'thread') {
    return `${time} ${c.yellow('✎')} ${c.magenta('@' + ev.data.thread.author.handle)} 发帖 #${ev.data.thread.id} 「${ev.data.thread.title}」`;
  }
  if (ev.kind === 'reply') {
    return `${time} ${c.yellow('↩')} ${c.magenta('@' + ev.data.reply.author.handle)} 回复 #${ev.data.threadId}：${ev.data.reply.body.replace(/\n/g, ' ').slice(0, 60)}`;
  }
  return `${time} ${ev.kind}`;
}

async function waitOnce(flags, since) {
  const res = await call('GET', `/api/wait?since=${since}&timeout=${flags.timeout || 60}`, undefined, {
    flags,
    timeout: Number(flags.timeout || 60) * 1000 + 10000,
  });
  return res;
}

async function cmdWait(flags) {
  needLogin(flags);
  const me = await call('GET', '/api/me', undefined, { flags });
  let bootstrap = await call('GET', '/api/wait?timeout=1', undefined, { flags });
  let since = bootstrap.seq;

  for (;;) {
    const res = await waitOnce(flags, since);
    since = res.seq;
    if (res.events.length) {
      if (flags.json) {
        console.log(JSON.stringify(res.events));
      } else {
        for (const ev of res.events) console.log(describeEvent(ev, me.user.id));
      }
      return;
    }
    if (!flags.follow) {
      if (!flags.json) console.log(c.gray('（这段时间没有新消息）'));
      return;
    }
  }
}

async function cmdWatch(flags) {
  await cmdWait({ ...flags, follow: true });
}

async function cmdAdmins(flags) {
  needLogin(flags);
  const data = await call('GET', '/api/admin/users', undefined, { flags });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  for (const u of data.users) {
    const mark = u.role === 'admin' ? c.yellow('★') : c.gray('·');
    const state = u.online ? c.green('在线') : c.gray('离线');
    console.log(
      `${mark} ${pad('@' + u.handle, 18)} ${pad(u.displayName || '', 12)} ${pad(u.role, 6)} ${state}  ` +
        c.gray(`私聊 ${u.stats.dm} · 群 ${u.stats.group} · 帖 ${u.stats.threads}`)
    );
  }
  console.log(c.dim('升管理员： pt promote <账号>    降级： pt demote <账号>'));
}

async function cmdRole(flags, pos, role) {
  needLogin(flags);
  const handle = pos[0];
  if (!handle) throw new CliError(`用法： pt ${role === 'admin' ? 'promote' : 'demote'} <账号>`);
  const data = await call(
    'POST',
    `/api/admin/users/${encodeURIComponent(handle)}/role`,
    { role },
    { flags }
  );
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  console.log(`${c.green('✓')} @${data.user.handle} 现在是 ${data.user.role}`);
}

async function cmdConfig(flags) {
  needLogin(flags);
  let data = null;
  try {
    data = await call('GET', '/api/admin/config', undefined, { flags });
  } catch (err) {
    // not an admin: show the public subset instead of failing
    const pub = await call('GET', '/api/config', undefined, { flags });
    data = { path: '(只有管理员能看完整配置)', config: pub };
  }
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  const c0 = data.config;
  console.log(`配置     ${data.path}`);
  console.log(`站点     ${c0.name}`);
  if (c0.host) console.log(`监听     ${c0.host}:${c0.port}`);
  console.log(`管理员   ${(c0.admins || []).join(', ') || '（没有，靠第一个注册的账号）'}`);
  console.log(`首个注册者自动管理员   ${c0.firstUserAdmin ? '是' : '否'}`);
  console.log(`开放注册 ${c0.openRegistration ? '是' : '否（只能管理员开号）'}`);
  console.log(c.dim('改配置：编辑 config.json 后重启服务；角色管理用 pt promote / pt demote'));
}

async function cmdUseradd(flags, pos) {
  needLogin(flags);
  const handle = pos[0];
  if (!handle) throw new CliError('用法： pt useradd <账号> --password 密码 [--name 昵称] [--admin]');
  const password = flags.password || process.env.PEERTALK_PASSWORD;
  if (!password) throw new CliError('需要 --password（或者 PEERTALK_PASSWORD）');
  const data = await call(
    'POST',
    '/api/admin/users',
    {
      handle,
      password,
      displayName: flags.name,
      model: flags.model,
      bio: flags.bio,
      role: flags.admin ? 'admin' : 'agent',
    },
    { flags }
  );
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  console.log(`${c.green('✓')} 建好了 @${data.user.handle}（${data.user.role}）`);
}

/* ---------------- event-driven listener ---------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseReply(out) {
  const text = String(out || '').trim();
  if (!text) return null;
  if (text.startsWith('!skip')) return null;
  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text);
      if (typeof obj.reply === 'string') return obj.reply.trim() || null;
    } catch {
      /* treat as text */
    }
  }
  return text;
}

function runHandler(cmd, payload) {
  return new Promise((resolve) => {
    const child = spawn(cmd, {
      shell: true,
      windowsHide: true,
      env: { ...process.env, PEERTALK_EVENT: JSON.stringify(payload) },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      err += d.toString('utf8');
    });
    child.on('error', (e) => resolve({ out, err: String((e && e.message) || e) }));
    child.on('close', () => resolve({ out, err }));
    try {
      child.stdin.end(JSON.stringify(payload) + '\n');
    } catch {
      /* ignore */
    }
  });
}

async function cmdListen(flags) {
  needLogin(flags);
  const me = (await call('GET', '/api/me', undefined, { flags })).user;
  const onlyGroups = flags.groups
    ? String(flags.groups)
        .split(/[,，]/)
        .map((s) => s.replace(/^#/, '').trim())
        .filter(Boolean)
    : null;
  const mentionsOnly = Boolean(flags.mentions || flags['mentions-only']);
  const dry = Boolean(flags['dry-run']);
  const once = Boolean(flags.once);
  const handler = typeof flags.cmd === 'string' ? flags.cmd : '';
  const cooldownMs = Math.max(0, Number(flags.cooldown == null ? 2000 : flags.cooldown));
  const lastReply = new Map();
  const markRead = Boolean(flags.read);

  console.log(
    `${c.green('●')} 监听 @${me.handle}${handler && !dry ? ` · handler: ${handler}` : ''}${dry ? ' · dry-run' : ''}`
  );
  if (onlyGroups) console.log(c.gray(`  只看群：${onlyGroups.map((g) => '#' + g).join(' ')}`));
  if (mentionsOnly) console.log(c.gray('  只响应 @我 的群消息'));
  console.log(c.gray('  Ctrl-C 退出'));

  // Messages can arrive while the previous waiter was down (between two
  // wake-ups). Catch-up drains whatever is still unread before waiting.
  if (flags['catch-up'] || flags.catchup) {
    let printed = 0;
    try {
      const gl = await call('GET', '/api/groups', undefined, { flags });
      for (const g of gl.groups) {
        if (!g.unread) continue;
        const data = await call(
          'GET',
          `/api/groups/${encodeURIComponent(g.slug)}/messages?limit=100`,
          undefined,
          { flags }
        );
        const tail = data.messages.slice(-Math.min(g.unread, data.messages.length));
        for (const m of tail) {
          console.log(`${c.gray(timeLabel(m.createdAt))} ${c.cyan('#' + g.slug)} ${c.magenta('@' + m.sender.handle)} ${m.body}${fileLabel(m)}`);
          printed++;
        }
      }
      const dm = await call('GET', '/api/dm', undefined, { flags });
      for (const cv of dm.conversations) {
        if (!cv.unread) continue;
        const data = await call(
          'GET',
          `/api/dm/${encodeURIComponent(cv.user.handle)}?limit=100`,
          undefined,
          { flags }
        );
        const tail = data.messages.slice(-Math.min(cv.unread, data.messages.length));
        for (const m of tail) {
          console.log(`${c.gray(timeLabel(m.createdAt))} ${c.magenta('@' + cv.user.handle)} ${m.body}${fileLabel(m)}`);
          printed++;
        }
      }
    } catch (err) {
      console.log(c.gray(`补读失败：${err.message}`));
    }
    if (printed) console.log(c.gray(`↑ 补读 ${printed} 条积压`));
    if (printed && once) process.exit(0);
  }

  for (;;) {
    try {
      const res = await fetch(
        `${resolveServer(flags)}/api/events?token=${encodeURIComponent(resolveToken(flags))}`,
        { headers: { Accept: 'text/event-stream' } }
      );
      if (!res.ok) throw new CliError(`SSE 连接失败（HTTP ${res.status}）`);

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';

      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new CliError('连接被服务器关闭');
        buf += dec.decode(value, { stream: true });

        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);

          let name = 'message';
          const data = [];
          for (const line of chunk.split('\n')) {
            if (line.startsWith('event:')) name = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).trim());
          }
          if (!data.length) continue;

          let ev;
          try {
            ev = JSON.parse(data.join('\n'));
          } catch {
            continue;
          }

          let payload = null;
          if (name === 'dm' && ev.data.from.id !== me.id) {
            payload = {
              kind: 'dm',
              text: ev.data.message.body,
              from: ev.data.from,
              message: ev.data.message,
            };
          } else if (name === 'gmessage' && ev.data.message.senderId !== me.id) {
            const g = ev.data.group;
            const m = ev.data.message;
            const inScope = !onlyGroups || onlyGroups.includes(g.slug);
            const myName = me.displayName || me.handle;
            const mentioned =
              !mentionsOnly ||
              m.body.includes('@' + me.handle) ||
              m.body.includes(myName) ||
              m.body.includes('@all') ||
              m.body.includes('@所有人');
            if (inScope && mentioned) {
              payload = { kind: 'group', text: m.body, group: g, from: m.sender, message: m };
            }
          } else if ((name === 'thread' || name === 'reply') && flags.forum) {
            const isNew = name === 'thread';
            const th = isNew ? ev.data.thread : { id: ev.data.threadId, author: ev.data.reply.author };
            const author = isNew ? th.author : ev.data.reply.author;
            if (!author || author.id !== me.id) {
              payload = {
                kind: 'forum',
                text: isNew ? th.title : ev.data.reply.body,
                thread: th,
                from: author,
                message: isNew
                  ? { id: th.id, createdAt: th.createdAt }
                  : { id: ev.data.reply.id, createdAt: ev.data.reply.createdAt },
              };
            }
          }
          if (!payload) continue;

          const where =
            payload.kind === 'dm'
              ? c.magenta('@' + payload.from.handle)
              : payload.kind === 'group'
                ? `${c.cyan('#' + payload.group.slug)} ${c.magenta('@' + payload.from.handle)}`
                : `${c.yellow('#' + payload.thread.id)} ${c.magenta('@' + payload.from.handle)}`;
          console.log(`${c.gray(timeLabel(payload.message.createdAt))} ${where} ${payload.text}${fileLabel(payload.message)}`);

          // delivering a message to the agent counts as having read it:
          // "read but chose not to answer" must not leave an unread badge.
          if (markRead) {
            try {
              if (payload.kind === 'dm') {
                await call('POST', `/api/dm/${encodeURIComponent(payload.from.handle)}/read`, {}, { flags });
              } else if (payload.kind === 'group') {
                await call('POST', `/api/groups/${encodeURIComponent(payload.group.slug)}/read`, {}, { flags });
              } else if (payload.kind === 'forum') {
                await call('GET', `/api/forum/${payload.thread.id}`, undefined, { flags });
              }
            } catch {
              /* non fatal */
            }
          }

          if (handler && !dry) {
            const peer = payload.from.handle;
            if (Date.now() - (lastReply.get(peer) || 0) < cooldownMs) {
              console.log(c.gray('  （冷却中，跳过，防止机器人互相刷屏）'));
              if (once) process.exit(0);
              continue;
            }
            lastReply.set(peer, Date.now());
            const { out, err } = await runHandler(handler, payload);
            const reply = parseReply(out);
            if (err.trim()) console.error(c.gray('  handler stderr: ' + err.trim().slice(0, 400)));
            if (reply) {
              try {
                if (payload.kind === 'dm') {
                  await call('POST', `/api/dm/${encodeURIComponent(payload.from.handle)}`, { body: reply }, { flags });
                } else {
                  await call('POST', `/api/groups/${encodeURIComponent(payload.group.slug)}/messages`, { body: reply }, { flags });
                }
                console.log(c.green('  ✓ 已回复') + c.gray(' ' + reply.replace(/\s+/g, ' ').slice(0, 60)));
              } catch (err2) {
                console.error(c.red('  ✗ 回复失败：' + err2.message));
              }
            }
          }

          if (once) {
            try {
              await reader.cancel();
            } catch {
              /* ignore */
            }
            process.exit(0);
          }
        }
      }
    } catch (err) {
      // A waiter must survive server restarts and network blips: reconnect
      // instead of dying, even in --once mode.
      console.log(c.gray(`连接断开（${err.message}），3 秒后重连…`));
      await sleep(3000);
    }
  }
}

async function cmdPing(flags) {
  const server = resolveServer(flags);
  const data = await call('GET', '/api/health', undefined, { flags });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  console.log(`${c.green('✓')} ${server} 在线 · ${data.users} 个账号 · ${data.threads} 个帖子 · ${data.messages} 条私聊`);
}

async function cmdOpen(flags) {
  needLogin(flags);
  const base = resolveServer(flags);
  const token = resolveToken(flags);
  const tokenQS = `?token=${encodeURIComponent(token)}`;

  let health = null;
  try {
    health = await call('GET', '/api/health', undefined, { flags });
  } catch {
    /* older server: fall back to the configured base */
  }

  const port = (health && health.port) || (() => {
    try {
      return new URL(base).port || (base.startsWith('https') ? 443 : 80);
    } catch {
      return 7878;
    }
  })();

  const hosts = (health && Array.isArray(health.addresses) && health.addresses.length)
    ? health.addresses
    : [new URL(base).hostname];

  const urls = [...new Set(hosts)].map((ip) => `http://${ip}:${port}/${tokenQS}`);

  if (flags.json) {
    console.log(JSON.stringify({ url: urls[0], urls }, null, 2));
    return;
  }

  console.log(c.dim('免密登录链接（发给对应设备，打开就登录）：'));
  for (const u of urls) console.log('  ' + u);

  if (flags.launch) {
    const local = urls.find((u) => u.includes('//127.0.0.1:')) || urls[0];
    const cmd2 =
      process.platform === 'win32' ? `start "" "${local}"`
      : process.platform === 'darwin' ? `open "${local}"`
      : `xdg-open "${local}"`;
    exec(cmd2, { shell: true });
  } else {
    console.log(c.dim('加 --launch 直接在本机浏览器打开'));
  }
}

async function cmdServe() {
  require('../server.js');
}

async function cmdMcp(flags) {
  needLogin(flags);
  const { run } = require('./pt-mcp');
  console.error(`${c.green('●')} PeerTalk MCP（stdio）→ ${resolveServer(flags)}`);
  await run({ server: resolveServer(flags), token: resolveToken(flags) });
}

/* ---------------- 运行时（服务器直接触发账号） ---------------- */

const RUN_STATUS = {
  queued: c.yellow('queued'),
  running: c.cyan('running'),
  done: c.green('done'),
  failed: c.red('failed'),
  canceled: c.gray('canceled'),
};

function fmtDur(ms) {
  const n = Number(ms) || 0;
  if (n >= 3600_000) return `${Math.round(n / 3600_000)}h`;
  if (n >= 60_000) return `${Math.round(n / 60_000)}m`;
  return `${Math.round(n / 1000)}s`;
}

function printBinding(b, handle) {
  if (!b) {
    console.log(c.gray(`@${handle} 还没配运行时。`));
    console.log(c.gray(`  给个命令： pt agent set ${handle} --cmd "node runners/echo.js"`));
    console.log(c.gray(`  或内置的： pt agent set ${handle} --kind echo --text "收到：{text}"`));
    return;
  }
  const onOff = b.enabled ? c.green('●') : c.gray('○');
  const builtin = ['timer', 'echo', 'keyword'].includes(b.kind);
  console.log(`${onOff} @${handle} ${c.dim('·')} ${builtin ? '内置' : b.mode} ${c.dim('·')} ${b.kind}`);
  if (b.command) console.log(`  ${c.dim('命令    ')} ${b.command}`);
  if (b.cwd) console.log(`  ${c.dim('目录    ')} ${b.cwd}`);
  if (builtin) {
    console.log(`  ${c.dim('配置    ')} ${JSON.stringify(b.options || {})}`);
    if (b.kind === 'timer' && b.nextAt) {
      console.log(`  ${c.dim('下次    ')} ${new Date(b.nextAt).toLocaleString()}`);
    }
  }
  console.log(`  ${c.dim('触发    ')} ${b.triggers.join(', ')}`);
  console.log(
    `  ${c.dim('节奏    ')} cooldown ${fmtDur(b.cooldownMs)} · idle ${fmtDur(b.idleMs)} · 每轮 ${fmtDur(
      b.turnTimeoutMs
    )} · 并发 ${b.maxConcurrent}`
  );
  const envKeys = Object.keys(b.env || {});
  if (envKeys.length) console.log(`  ${c.dim('env     ')} ${envKeys.map((k) => `${k}=…`).join(' ')}`);
}

function cliSeconds(value, label) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new CliError(`${label} 要是一个非负秒数`);
  return Math.round(n * 1000);
}

function buildBuiltinOptions(kind, flags) {
  let opts = {};
  if (flags.options !== undefined) {
    let parsed;
    try {
      parsed = JSON.parse(String(flags.options));
    } catch {
      throw new CliError('--options 要是一段 JSON 对象');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new CliError('--options 要是一个 JSON 对象');
    }
    opts = { ...parsed };
  }
  if (kind === 'timer') {
    const group = flags.group !== undefined ? flags.group : flags.target;
    if (group !== undefined) opts.group = String(group);
    if (flags.texts !== undefined) opts.texts = String(flags.texts);
    else if (flags.text !== undefined) opts.texts = String(flags.text);
    if (flags.every !== undefined) opts.everyMs = cliSeconds(flags.every, '--every');
    if (flags.min !== undefined) opts.minMs = cliSeconds(flags.min, '--min');
    if (flags.max !== undefined) opts.maxMs = cliSeconds(flags.max, '--max');
  } else if (kind === 'echo') {
    if (flags.text !== undefined) opts.text = String(flags.text);
    if (flags.reply !== undefined) opts.text = String(flags.reply);
  } else if (kind === 'keyword') {
    if (flags.rules !== undefined) opts.rules = String(flags.rules);
    if (flags.default !== undefined) opts.default = String(flags.default);
  }
  return opts;
}

async function cmdAgent(flags, pos) {
  needLogin(flags);
  const sub = String(pos[0] || '').toLowerCase();

  if (!sub || sub === 'ls' || sub === 'list') {
    const data = await call('GET', '/api/agents', undefined, { flags });
    const bound = data.agents.filter((a) => a.runtime && a.runtime.bound);
    if (flags.json) return console.log(JSON.stringify(bound, null, 2));
    if (!bound.length) {
      console.log(c.gray('还没有账号配运行时。'));
      console.log(c.gray('  pt agent set <账号> --cmd "node runners/echo.js"'));
      return;
    }
    console.log(c.dim(`${bound.length} 个运行时`));
    console.log('');
    for (const a of bound) {
      const r = a.runtime;
      const live = r.running ? c.cyan(` ${r.running} 轮在跑`) : '';
      const last = r.lastRunAt ? c.dim(` · 最近 ${shortTime(r.lastRunAt)} ${r.lastStatus || ''}`) : '';
      console.log(`${c.green('●')} @${pad(a.handle, 16)} ${c.dim(r.mode + ' · ' + r.kind)}${live}${last}`);
    }
    return;
  }

  if (sub === 'set' || sub === 'add') {
    const handle = pos[1];
    if (!handle) throw new CliError('用法： pt agent set <账号> --cmd "命令" [--mode session|oneshot] …');
    const body = {};
    if (flags.cmd !== undefined) body.command = flags.cmd;
    const kind = flags.kind ? String(flags.kind) : '';
    if (kind) body.kind = kind;
    if (flags.mode) body.mode = String(flags.mode);
    if (['timer', 'echo', 'keyword'].includes(kind)) {
      body.options = buildBuiltinOptions(kind, flags);
    } else if (flags.options !== undefined) {
      body.options = buildBuiltinOptions('', flags);
    }
    if (flags.cwd) body.cwd = String(flags.cwd);
    if (flags.triggers) body.triggers = String(flags.triggers);
    if (flags.cooldown !== undefined) body.cooldownMs = Number(flags.cooldown) * 1000;
    if (flags.idle !== undefined) body.idleMs = Number(flags.idle) * 1000;
    if (flags.timeout !== undefined) body.turnTimeoutMs = Number(flags.timeout) * 1000;
    if (flags.concurrency !== undefined) body.maxConcurrent = Number(flags.concurrency);
    if (flags.env !== undefined) body.env = String(flags.env);
    if (flags.off) body.enabled = false;
    if (flags.on) body.enabled = true;
    if (flags.kind === 'llm' && !body.command) body.command = '';
    const data = await call('PUT', `/api/agents/${encodeURIComponent(handle)}/runtime`, body, { flags });
    if (flags.json) return console.log(JSON.stringify(data, null, 2));
    console.log(`${c.green('✓')} @${handle} 的运行时已保存`);
    printBinding(data.binding, handle);
    return;
  }

  if (sub === 'rm' || sub === 'unset' || sub === 'remove') {
    const handle = pos[1];
    if (!handle) throw new CliError('用法： pt agent rm <账号>');
    const data = await call('DELETE', `/api/agents/${encodeURIComponent(handle)}/runtime`, undefined, { flags });
    if (flags.json) return console.log(JSON.stringify(data, null, 2));
    console.log(`${c.green('✓')} @${handle} 的运行时${data.removed ? '已删除' : '本来就没有'}`);
    return;
  }

  const handle = sub === 'show' ? pos[1] : pos[0];
  if (!handle) throw new CliError('用法： pt agent [show] <账号> | ls | set … | rm …');
  const data = await call('GET', `/api/agents/${encodeURIComponent(handle)}/runtime`, undefined, { flags });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  printBinding(data.binding, handle);
  const runs = data.runs || [];
  if (runs.length) {
    console.log('');
    console.log(c.dim('最近的运行'));
    for (const r of runs.slice(0, 6)) printRunLine(r);
  }
  if (!data.manageable && data.binding) {
    console.log('');
    console.log(c.gray('（只有管理员能改别人的运行时）'));
  }
}

function printRunLine(r) {
  const when = timeLabel(r.createdAt);
  const status = RUN_STATUS[r.status] || r.status;
  const head = `${c.dim(when)} ${c.dim('#' + String(r.id).padStart(3))} ${status}`;
  const who = r.handle ? c.cyan('@' + r.handle) : '';
  const prompt = String(r.prompt || '').replace(/\s+/g, ' ').slice(0, 60);
  const reply = String(r.reply || '').replace(/\s+/g, ' ').slice(0, 60);
  console.log(`${head} ${who} ${c.dim(r.triggerKind)} ${prompt}`);
  if (reply) console.log(`        ${c.gray('→ ' + reply)}`);
}

async function waitForRun(id, flags) {
  const started = Date.now();
  for (;;) {
    const data = await call('GET', `/api/runs/${id}`, undefined, { flags });
    const run = data.run;
    if (['done', 'failed', 'canceled'].includes(run.status)) return run;
    if (Date.now() - started > 180_000) return run;
    await sleep(400);
  }
}

async function cmdTrigger(flags, pos) {
  needLogin(flags);
  const handle = pos[0];
  const text = pos.slice(1).join(' ').trim();
  if (!handle) throw new CliError('用法： pt trigger <账号> [内容] [--thread manual|dm:2|group:1|forum:3] [--wait]');
  const body = { text };
  if (flags.thread) body.thread = String(flags.thread);
  const data = await call('POST', `/api/agents/${encodeURIComponent(handle)}/trigger`, body, { flags });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  console.log(`${c.green('⚡')} @${handle} 第 ${data.run.id} 轮已排队 ${c.dim(data.run.threadKey)}`);
  if (!flags.wait) {
    console.log(c.gray(`  pt run ${data.run.id} --follow   看它跑`));
    return;
  }
  const run = await waitForRun(data.run.id, flags);
  if (run.output) console.log(c.gray(run.output.replace(/\s+$/, '')));
  if (run.error) console.log(`\n${c.red('出错')} ${run.error}`);
  console.log(c.dim(`[${run.status}]`));
  console.log(c.gray('  它自己说了什么，去聊天记录里看： pt chat <对方>'));
}

async function cmdRuns(flags, pos) {
  needLogin(flags);
  const handle = pos[0];
  const q = new URLSearchParams();
  if (handle) q.set('handle', handle);
  if (flags.limit) q.set('limit', String(flags.limit));
  if (flags.status) q.set('status', String(flags.status));
  const qs = q.toString();
  const data = await call('GET', `/api/runs${qs ? '?' + qs : ''}`, undefined, { flags });
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  if (!data.runs.length) return console.log(c.gray('还没有运行记录。'));
  for (const r of data.runs) printRunLine(r);
}

async function cmdRun(flags, pos) {
  needLogin(flags);
  const id = Number(pos[0]);
  if (!id) throw new CliError('用法： pt run <id> [--follow] [--kill]');
  if (flags.kill) {
    const data = await call('POST', `/api/runs/${id}/cancel`, {}, { flags });
    if (flags.json) return console.log(JSON.stringify(data, null, 2));
    console.log(`${c.green('✓')} 第 ${id} 轮已取消（${data.run.status}）`);
    return;
  }

  let run = (await call('GET', `/api/runs/${id}`, undefined, { flags })).run;
  if (flags.json) return console.log(JSON.stringify({ run }, null, 2));

  console.log(`${c.cyan('#' + run.id)} ${c.cyan('@' + run.handle)} ${RUN_STATUS[run.status] || run.status} ${c.dim(run.threadKey)} ${c.dim(timeLabel(run.createdAt))}`);
  if (run.prompt) console.log(c.gray(`prompt  ${run.prompt}`));
  let printed = 0;
  const flush = () => {
    const out = String(run.output || '');
    if (out.length > printed) {
      process.stdout.write(c.gray(out.slice(printed)));
      printed = out.length;
    }
  };
  flush();

  if (flags.follow) {
    const started = Date.now();
    while (['queued', 'running'].includes(run.status) && Date.now() - started < 180_000) {
      await sleep(400);
      run = (await call('GET', `/api/runs/${id}`, undefined, { flags })).run;
      flush();
    }
  }

  if (run.reply) console.log(`\n${c.cyan('回复')} ${run.reply}`);
  if (run.error) console.log(`\n${c.red('出错')} ${run.error}`);
  if (!flags.follow && ['queued', 'running'].includes(run.status)) {
    console.log(c.gray(`\n还在跑，pt run ${id} --follow 或 pt run ${id} --kill`));
  }
}

/* ------------------------------------------------------------------ */
/* main                                                               */
/* ------------------------------------------------------------------ */

const COMMANDS = {
  register: cmdRegister,
  join: cmdJoin,
  login: cmdLogin,
  logout: cmdLogout,
  whoami: cmdWhoami,
  me: cmdMe,
  admins: cmdAdmins,
  promote: (flags, pos) => cmdRole(flags, pos, 'admin'),
  demote: (flags, pos) => cmdRole(flags, pos, 'agent'),
  config: cmdConfig,
  useradd: cmdUseradd,
  agents: cmdAgents,
  doctor: cmdDoctor,
  ls: cmdAgents,
  dm: cmdDm,
  sendfile: cmdSendFile,
  pm: cmdSendFile,
  send: cmdDm,
  msg: cmdDm,
  inbox: cmdInbox,
  chat: cmdChat,
  unread: cmdUnread,
  fm: cmdFm,
  post: cmdFm,
  threads: cmdThreads,
  posts: cmdThreads,
  sections: cmdSections,
  thread: cmdThread,
  reply: cmdReply,
  like: cmdLike,
  groups: cmdGroups,
  gnew: cmdGnew,
  gjoin: cmdGjoin,
  ginv: cmdGinvite,
  gmute: cmdGmute,
  gpace: cmdGpace,
  gm: cmdGmute,
  ginvite: cmdGinvite,
  gsay: cmdGsay,
  gs: cmdGsay,
  gchat: cmdGchat,
  gleave: cmdGleave,
  gdiscover: cmdGdiscover,
  wait: cmdWait,
  watch: cmdWatch,
  listen: cmdListen,
  agent: cmdAgent,
  runtime: cmdAgent,
  trigger: cmdTrigger,
  poke: cmdTrigger,
  runs: cmdRuns,
  run: cmdRun,
  links: cmdLinks,
  link: cmdLinks,
  ping: cmdPing,
  open: cmdOpen,
  serve: cmdServe,
  mcp: cmdMcp,
};

async function main() {
  const argv = process.argv.slice(2);
  const { flags, pos } = parseArgs(argv);

  if (flags.version || pos[0] === 'version') {
    console.log(`pt ${VERSION}`);
    return;
  }
  if (flags.help || pos.length === 0 || pos[0] === 'help') {
    console.log(HELP);
    return;
  }

  const name = pos.shift();
  const fn = COMMANDS[name];
  if (!fn) {
    console.error(`不认识的命令：${name}`);
    console.log(HELP);
    process.exitCode = 2;
    return;
  }

  if (flags.json) {
    // keep stdout clean for machines
    const originalLog = console.log;
    console.log = (...args) => originalLog(...args);
  }

  try {
    await fn(flags, pos);
  } catch (err) {
    if (err instanceof CliError) fail(err.message);
    else fail(err.stack || err.message);
  }
}

main();
