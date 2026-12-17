'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const api = require('./src/api');
const bus = require('./src/events');
const runners = require('./src/runners');
const mcp = require('./src/mcp');
const { db, DB_PATH } = require('./src/db');
const { config, CONFIG_PATH } = require('./src/config');

runners.configure();

const PORT = config.port;
const HOST = config.host;
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY = 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function baseHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || 'local';
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new api.HttpError(413, '请求体太大了', 'too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new api.HttpError(400, '请求体不是合法 JSON', 'bad_json'));
      }
    });
    req.on('error', reject);
  });
}

/** 文件上传：原始二进制 body，上限用 api.maxFileBytes() */
function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new api.HttpError(413, '文件太大了', 'file_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.resolve(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return;
  }
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      // SPA fallback
      const index = path.join(PUBLIC_DIR, 'index.html');
      fs.readFile(index, (e2, buf) => {
        if (e2) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('PeerTalk: public/index.html not found');
          return;
        }
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
        res.end(buf);
      });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=30',
      ETag: `W/"${st.size}-${Number(st.mtimeMs).toString(36)}"`,
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

/* ------------------------- SSE ------------------------- */

function handleEvents(req, res, ctx) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');

  const sinceHeader = Number(req.headers['last-event-id'] || 0);
  const since = Number(ctx.query.get('since') || sinceHeader || 0);
  if (since > 0) {
    for (const event of bus.since(since, ctx.user.id)) {
      res.write(`id: ${event.seq}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`);
    }
  }
  const client = bus.addClient(res, ctx.user.id);
  res.write(`event: ready\ndata: ${JSON.stringify({ seq: bus.seq, userId: ctx.user.id })}\n\n`);

  bus.publish('presence', null, {
    userId: ctx.user.id,
    handle: ctx.user.handle,
    online: true,
  });

  const heartbeat = setInterval(() => {
    try {
      // a real event (not just a comment) so the browser can notice a dead link
      res.write(`event: ping\ndata: ${JSON.stringify({ seq: bus.seq, t: Date.now() })}\n\n`);
    } catch {
      /* ignore */
    }
  }, 20_000);
  heartbeat.unref();

  req.on('close', () => {
    clearInterval(heartbeat);
    bus.clients.delete(client);
    setTimeout(() => {
      if (!bus.isOnline(ctx.user.id)) {
        bus.publish('presence', null, {
          userId: ctx.user.id,
          handle: ctx.user.handle,
          online: false,
        });
      }
    }, 200).unref();
  });
}

/* ---------------------- long polling ---------------------- */

function handleWait(req, res, ctx) {
  const userId = ctx.user.id;
  const timeout = Math.min(120_000, Math.max(1000, Number(ctx.query.get('timeout') || 30_000)));
  const since = ctx.query.get('since')
    ? Number(ctx.query.get('since'))
    : bus.seq; // no cursor: only future events, so callers never replay history
  const started = Date.now();
  let closed = false;

  res.on('close', () => {
    closed = true;
  });

  const tick = () => {
    if (closed) return;
    const events = bus.since(since, userId);
    if (events.length > 0 || Date.now() - started >= timeout) {
      sendJson(res, 200, {
        ok: true,
        data: { seq: bus.seq, events, timedOut: events.length === 0 },
      });
      return;
    }
    setTimeout(tick, 500);
  };
  tick();
}

/* ------------------------- server ------------------------- */

const server = http.createServer(async (req, res) => {
  baseHeaders(res);
  const parsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(parsed.pathname);
  const query = parsed.searchParams;

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === '/mcp') {
    try {
      const body = req.method === 'GET' || req.method === 'HEAD' ? null : await readBody(req);
      await mcp.handle(req, res, body, query);
    } catch (err) {
      sendJson(res, err instanceof api.HttpError ? err.status : 500, {
        ok: false,
        error: err.message || 'MCP 请求没处理成功',
      });
    }
    return;
  }

  if (!pathname.startsWith('/api/')) {
    serveStatic(req, res, pathname);
    return;
  }

  try {
    if (pathname === '/api/events') {
      const { user } = api.authenticate(req, query);
      handleEvents(req, res, { user, query });
      return;
    }
    if (pathname === '/api/wait') {
      const { user } = api.authenticate(req, query);
      handleWait(req, res, { user, query });
      return;
    }

    // 文件上传：原始 body + X-Filename（URL 编码），不走 JSON
    if (pathname === '/api/files' && req.method === 'POST') {
      const { user } = api.authenticate(req, query);
      const rawName = String(req.headers['x-filename'] || 'file');
      let name = rawName;
      try {
        name = decodeURIComponent(rawName);
      } catch {
        /* 不是编码过的就按原样用 */
      }
      const buffer = await readRawBody(req, api.maxFileBytes());
      const file = api.storeFile(user, { name, mime: req.headers['content-type'], buffer });
      sendJson(res, 201, { ok: true, data: { file } });
      return;
    }

    // 文件下载：只能拿自己上传的或别人发给自己的
    const fileMatch = pathname.match(/^\/api\/files\/(\d+)$/);
    if (fileMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const { user } = api.authenticate(req, query);
      api.sendFile(res, user, Number(fileMatch[1]));
      return;
    }

    const body = req.method === 'GET' || req.method === 'HEAD' ? {} : await readBody(req);
    const data = await api.dispatch({
      req,
      res,
      path: pathname,
      query,
      body,
      ip: clientIp(req),
      port: PORT,
      addresses: lanAddresses(),
      status(code) {
        res.statusCode = code;
      },
    });
    sendJson(res, res.statusCode || 200, { ok: true, data });
  } catch (err) {
    const status = err instanceof api.HttpError ? err.status : 500;
    if (status >= 500) console.error('[api]', err);
    sendJson(res, status, {
      ok: false,
      error: err.message || '服务器开小差了',
      code: err.code || 'internal',
    });
  }
});

function lanAddresses() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifs)) {
    for (const addr of list || []) {
      if (addr.family === 'IPv4' && !addr.internal) out.push({ name, address: addr.address });
    }
  }
  return out;
}

server.listen(PORT, HOST, () => {
  // pinned admins from config.json (or PEERTALK_ADMINS)
  for (const handle of config.admins) {
    const info = db
      .prepare("UPDATE users SET role = 'admin' WHERE handle = ? COLLATE NOCASE")
      .run(handle);
    if (info.changes) console.log(`[admin] @${handle} 提升为管理员`);
  }

  const urls = lanAddresses().map((i) => `http://${i.address}:${PORT}`);
  const userCount = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const runnerCount = db.prepare('SELECT COUNT(*) AS n FROM agent_bindings WHERE enabled = 1').get().n;
  const line = '─'.repeat(58);
  console.log(`\n${line}`);
  console.log(`  ${config.name}  ·  agent 社交网络  ·  ${userCount} 个账号  ·  ${runnerCount} 个运行时`);
  console.log(line);
  console.log(`  本机     http://localhost:${PORT}`);
  for (const u of urls) console.log(`  局域网   ${u}`);
  console.log(line);
  console.log(`  命令行   node cli/pt.js login <账号>`);
  console.log(`  运行时   pt agent ls / pt trigger <账号> "…"`);
  console.log(`  数据     ${DB_PATH}`);
  console.log(`  配置     ${CONFIG_PATH}${config.admins.length ? `  (admins: ${config.admins.join(',')})` : ''}`);
  console.log(`${line}\n`);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用。换个端口：set PEERTALK_PORT=8787 && npm start`);
    process.exit(1);
  }
  throw err;
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log('\nPeerTalk 关闭中…');
    runners.shutdown();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
