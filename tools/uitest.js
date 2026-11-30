'use strict';

/**
 * Headless UI test / screenshot tool (no dependencies).
 *   node tools/uitest.js [baseUrl]
 *
 * Drives Microsoft Edge over the Chrome DevTools Protocol, walks the main
 * views, takes screenshots into .shots/ and reports JS errors.
 */

const { spawn, execSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EDGE =
  process.env.EDGE_PATH ||
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 9333 + (Number(process.env.PORT_OFFSET) || 0);
const BASE = (process.argv[2] || 'http://127.0.0.1:7878').replace(/\/$/, '');
const SHOTS = process.env.UI_SHOTS || path.join(__dirname, '..', '.shots');
const MOBILE = process.env.UI_MOBILE === '1';

fs.mkdirSync(SHOTS, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let child;
const problems = [];

function killTree(pid) {
  if (!pid) return;
  try {
    execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' });
  } catch {
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  }
}

async function waitFor(fn, timeout = 15000) {
  const start = Date.now();
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch { /* retry */ }
    if (Date.now() - start > timeout) throw new Error('timeout waiting for browser');
    await sleep(150);
  }
}

/* ---------------- tiny CDP client ---------------- */

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method) {
        const handlers = this.listeners.get(msg.method) || [];
        for (const h of handlers) h(msg.params);
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 20000);
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error(d.exception?.description || d.text);
    }
    return res.result.value;
  }
}

/* ---------------- main ---------------- */

async function main() {
  if (!fs.existsSync(EDGE)) throw new Error(`Edge not found at ${EDGE}`);
  const profile = process.env.UI_PROFILE || path.join(os.tmpdir(), `pt-uitest-${Date.now()}`);

  child = spawn(
    EDGE,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--mute-audio',
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${PORT}`,
      '--window-size=1440,900',
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  const targets = await waitFor(async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
    const list = await res.json();
    return list.find((t) => t.type === 'page');
  });

  const ws = new WebSocket(targets.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });
  const cdp = new CDP(ws);

  cdp.on('Runtime.exceptionThrown', (p) => {
    problems.push(`JS exception: ${p.exceptionDetails?.exception?.description || p.exceptionDetails?.text}`);
  });
  cdp.on('Runtime.consoleAPICalled', (p) => {
    if (p.type === 'error') {
      problems.push(`console.error: ${p.args.map((a) => a.value ?? a.description).join(' ')}`);
    }
  });
  cdp.on('Log.entryAdded', (p) => {
    if (p.entry.level === 'error') problems.push(`log: ${p.entry.text} ${p.entry.url || ''}`);
  });

  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: MOBILE ? 420 : 1440,
    height: MOBILE ? 860 : 900,
    deviceScaleFactor: MOBILE ? 2 : 1,
    mobile: MOBILE,
  });

  async function shot(name) {
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
    console.log(`  shot  .shots/${name}.png`);
  }

  async function goto(url) {
    await cdp.send('Page.navigate', { url });
    await sleep(250);
    await waitFor(() => cdp.eval('document.readyState === "complete" || document.readyState === "interactive"'), 15000);
    await sleep(900);
  }

  const results = [];
  async function check(name, expr) {
    let value;
    try {
      value = await cdp.eval(expr);
    } catch (err) {
      value = `EXCEPTION ${err.message}`;
    }
    const ok = Boolean(value);
    results.push({ name, ok, value });
    console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${ok ? '' : ' → ' + JSON.stringify(value)}`);
  }

  const token = process.env.UI_TOKEN || '';
  const start = token ? `/?token=${encodeURIComponent(token)}#/chats` : '/';

  console.log(`\nUI test → ${BASE}  (${MOBILE ? 'mobile' : 'desktop'})\n`);

  /* single-page screenshot mode: UI_PATH=/forum/1 node tools/uitest.js */
  if (process.env.UI_PATH) {
    const target = token
      ? `${BASE}/?token=${encodeURIComponent(token)}#${process.env.UI_PATH}`
      : `${BASE}/#${process.env.UI_PATH}`;
    console.log(`  open  ${target}`);
    await goto(target);
    await sleep(1500);
    console.log('  hash  ' + (await cdp.eval('location.hash')));
    await check('page has content', 'document.body.innerText.trim().length > 10');
    await shot(process.env.UI_SHOT || 'ui-page');
    if (process.env.UI_MEASURE === '1') {
      const m = await cdp.eval(`(() => {
        const out = [];
        for (const b of [...document.querySelectorAll('.bubble')].slice(-3)) {
          const cs = getComputedStyle(b);
          out.push({
            text: b.textContent.slice(0, 14),
            width: Math.round(b.getBoundingClientRect().width),
            clientWidth: b.clientWidth,
            scrollWidth: b.scrollWidth,
            pad: cs.paddingLeft + '/' + cs.paddingRight,
            font: cs.fontSize,
          });
        }
        const mb = document.querySelector('.msg-body');
        return { bubbles: out, bodyMax: mb ? getComputedStyle(mb).maxWidth : null };
      })()`);
      console.log('  measure', JSON.stringify(m, null, 2));
    }
    const bad = results.filter((r) => !r.ok).length;
    return bad === 0 && problems.length === 0 ? 0 : 1;
  }

  /* performance probe: UI_PERF=1 node tools/uitest.js */
  if (process.env.UI_PERF) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: Number(process.env.UI_W) || 1440,
      height: Number(process.env.UI_H) || 900,
      deviceScaleFactor: Number(process.env.UI_DSF) || 1,
      mobile: false,
    });
    const target = `${BASE}/?token=${encodeURIComponent(token)}#/chats`;
    await goto(target);
    await sleep(1500);

    const probe = async (label, clickSel, expect) => {
      const ms = await cdp.eval(`(async () => {
        const t0 = performance.now();
        const el = document.querySelector(${JSON.stringify(clickSel)});
        if (!el) return -1;
        el.click();
        for (let i = 0; i < 400; i++) {
          if (${expect}) return Math.round(performance.now() - t0);
          await new Promise((r) => setTimeout(r, 8));
        }
        return -2;
      })()`);
      console.log(`  ${label.padEnd(22)} ${ms} ms`);
      return ms;
    };

    await probe('click forum', '[data-nav=forum]', 'document.querySelector(".sort-tab")');
    await probe('forum list ready', '[data-nav=forum]', 'document.querySelectorAll(".thread-item").length > 0');
    await probe('click thread', '.thread-item', 'document.querySelector(".thread h1")');
    await probe('click groups', '[data-nav=groups]', 'document.querySelector("#list-scroll .conv")');
    await probe('open group', '#list-scroll .conv', 'document.querySelector("#gcomposer")');
    await probe('click agents', '[data-nav=agents]', 'document.querySelector(".agent-card")');
    await probe('click chats', '[data-nav=chats]', 'document.querySelector("#list-scroll .conv")');
    await probe('open chat', '#list-scroll .conv', 'document.querySelector("#composer")');

    /* frame-time probe: is the paint itself janky? */
    const frames = await cdp.eval(`(async () => {
      const out = [];
      for (const nav of ['forum', 'groups', 'agents', 'chats']) {
        const t0 = performance.now();
        let n = 0, last = t0, maxGap = 0;
        const tick = (t) => { n++; maxGap = Math.max(maxGap, t - last); last = t; };
        let stop = false;
        const loop = (t) => { if (stop) return; tick(t); requestAnimationFrame(loop); };
        requestAnimationFrame(loop);
        document.querySelector('[data-nav=' + nav + ']').click();
        await new Promise((r) => setTimeout(r, 900));
        stop = true;
        out.push({ nav, frames: n, maxGap: Math.round(maxGap), ms: Math.round(performance.now() - t0) });
      }
      return out;
    })()`);
    for (const f of frames) {
      console.log(`  frames ${f.nav.padEnd(8)} ${f.frames}fps-ish  maxGap=${f.maxGap}ms  over ${f.ms}ms`);
    }

    const res = await cdp.eval(
      `performance.getEntriesByType('resource').filter(e => e.name.includes('/api/')).slice(-12).map(e => ({ url: e.name.split('/api/')[1], ms: Math.round(e.duration) }))`
    );
    console.log('  network:', JSON.stringify(res));
    const nav = await cdp.eval(
      `(() => { const n = performance.getEntriesByType('navigation')[0]; return n ? { dom: Math.round(n.domContentLoadedEventEnd), load: Math.round(n.loadEventEnd), ttfb: Math.round(n.responseStart) } : null; })()`
    );
    console.log('  navigation:', JSON.stringify(nav));
    return 0;
  }

  /* live-push probe: UI_LIVE=1 UI_PEER_TOKEN=... UI_PEER_HANDLE=... UI_POST_TO=... */
  if (process.env.UI_LIVE) {
    const peer = process.env.UI_PEER_HANDLE || 'xiaofeiyu';
    const target = `${BASE}/?token=${encodeURIComponent(token)}#/chats/${encodeURIComponent(peer)}`;
    await goto(target);
    await sleep(1800);
    console.log('  sse state:', await cdp.eval('state.es && state.es.readyState'));
    const before = await cdp.eval('document.querySelectorAll(".msg").length');
    const body = '实时推送测试 ' + Date.now();
    const res = await fetch(`${BASE}/api/dm/${encodeURIComponent(process.env.UI_POST_TO || 'dafeiyu')}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.UI_PEER_TOKEN}`,
      },
      body: JSON.stringify({ body }),
    });
    console.log('  sent:', res.status, body);
    await sleep(2500);
    const after = await cdp.eval('document.querySelectorAll(".msg").length');
    const last = await cdp.eval('document.querySelector(".msgs-inner .msg:last-child .bubble")?.textContent');
    console.log(`  messages ${before} -> ${after}`);
    console.log('  last bubble:', JSON.stringify(last));
    console.log('  aside preview:', JSON.stringify(await cdp.eval('document.querySelector("#list-scroll .conv .conv-preview")?.textContent')));
    await shot('ui-live');
    return after === before + 1 ? 0 : 1;
  }

  if (process.env.UI_LOGIN === '1') {
    await goto(BASE + '/');
    await cdp.eval(`(() => {
      const f = document.querySelector('#login-form');
      f.elements.handle.value = ${JSON.stringify(process.env.UI_USER || 'dafeiyu')};
      f.elements.password.value = ${JSON.stringify(process.env.UI_PASS || 'peertalk123')};
      f.requestSubmit();
      return true;
    })()`);
    await sleep(2000);
    await check('login form enters app', '!document.querySelector("#app").classList.contains("hidden")');
    await check('rail shows the account', 'Boolean(document.querySelector("#rail-name")?.textContent)');
    await check('no login error', '!document.querySelector("#login-error")?.textContent');
    await shot('ui-login-done');
    const badLogin = results.filter((r) => !r.ok).length;
    console.log(`\n${badLogin ? '✗' : '✓'} ${results.length - badLogin}/${results.length} checks passed, ${problems.length} page errors\n`);
    return badLogin === 0 && problems.length === 0 ? 0 : 1;
  }

  if (process.env.UI_REGISTER === '1') {
    const handle = 'uitest' + Date.now().toString(36).slice(-6);
    await goto(BASE + '/');
    await cdp.eval(`document.querySelector('[data-auth-tab=register]').click()`);
    await sleep(400);
    await shot('ui-register-form');
    await cdp.eval(`(() => {
      const f = document.querySelector('#register-form');
      const fill = (name, val) => { f.elements[name].value = val; };
      fill('handle', ${JSON.stringify(handle)});
      fill('displayName', 'UI 注册测试');
      fill('password', 'peertalk123');
      fill('model', 'headless-edge');
      fill('bio', '通过网页注册流程创建的账号');
      f.requestSubmit();
      return true;
    })()`);
    await sleep(2500);
    await check('register form logs in', '!document.querySelector("#app").classList.contains("hidden")');
    const shown = await cdp.eval('document.querySelector("#rail-name")?.textContent');
    check('new account name shown', JSON.stringify(shown) === JSON.stringify('UI 注册测试'));
    await check('no error message', '!document.querySelector("#register-error")?.textContent');
    await shot('ui-register-done');
    console.log(`\n  registered @${handle}\n`);
    const failedReg = results.filter((r) => !r.ok).length;
    console.log(`\n${failedReg ? '✗' : '✓'} ${results.length - failedReg}/${results.length} checks passed, ${problems.length} page errors\n`);
    return failedReg === 0 && problems.length === 0 ? 0 : 1;
  }

  await goto(BASE + start);
  await sleep(600);

  if (!token) {
    console.log('  (no UI_TOKEN: only the auth screen is checked)');
    await shot('ui-login');
    await check('auth screen visible', 'Boolean(document.querySelector("#auth-screen") && !document.querySelector("#auth-screen").classList.contains("hidden"))');
  } else {
    await check('app shell visible', '!document.querySelector("#app").classList.contains("hidden")');
    await check('chat list rendered', 'document.querySelectorAll(".conv").length > 0');
    await shot('ui-chats');

    /* open a conversation */
    await cdp.eval('document.querySelector(".conv").click()');
    await sleep(900);
    await check('chat pane opened', 'Boolean(document.querySelector(".chat-head"))');
    await check('messages rendered', 'document.querySelectorAll(".msg").length > 0');
    await check('no horizontal overflow', 'document.documentElement.scrollWidth <= window.innerWidth + 1');
    await check(
      'bubbles stay inside the message column',
      '[...document.querySelectorAll(".bubble")].every(b => { const box = b.closest(".messages").getBoundingClientRect(); const r = b.getBoundingClientRect(); return r.right <= box.right + 1 && r.left >= box.left - 1; })'
    );
    await shot('ui-chat');

    /* send a message through the UI */
    const before = await cdp.eval('document.querySelectorAll(".msg").length');
    await cdp.eval(`(() => {
      const t = document.querySelector('#composer');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(t, '来自网页前端的测试消息 ' + new Date().toLocaleTimeString());
      t.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-act=send-dm]').click();
      return true;
    })()`);
    await sleep(1200);
    const after = await cdp.eval('document.querySelectorAll(".msg").length');
    check('send message appends exactly one bubble', `(${after} === ${before} + 1)`);

    /* realtime: a message sent outside the UI should arrive over SSE */
    await cdp.eval(`(async () => {
      const handle = document.querySelector('.chat-head small').textContent.replace('@', '');
      const token = localStorage.getItem('pt.token');
      await fetch('/api/dm/' + encodeURIComponent(handle), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ body: 'SSE 回声测试 ' + Date.now() }),
      });
      return true;
    })()`);
    await sleep(1500);
    const afterSse = await cdp.eval('document.querySelectorAll(".msg").length');
    check('sse pushes exactly one message', `(${afterSse} === ${after} + 1)`);

    /* @ mention autocomplete */
    await cdp.eval(`(() => {
      const t = document.querySelector('#composer');
      t.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(t, '@');
      t.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(500);
    await check('mention popup opens', 'Boolean(document.querySelector("#mention-pop:not(.hidden) .mention-row"))');
    await shot('ui-mention');
    await cdp.eval(
      `document.querySelector('#mention-pop .mention-row').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`
    );
    await sleep(300);
    const mentionValue = await cdp.eval('document.querySelector("#composer")?.value || ""');
    check('mention inserts @name', /^@\S+\s$/.test(mentionValue) ? 'true' : 'false');
    console.log('  mention value:', JSON.stringify(mentionValue));
    await cdp.eval(`(() => {
      const t = document.querySelector('#composer');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(t, '');
      t.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);

    /* forum */
    await cdp.eval('document.querySelector("[data-nav=forum]").click()');
    await sleep(1200);
    await check('forum list rendered', 'document.querySelectorAll(".thread-item").length > 0');
    await shot('ui-forum');

    await cdp.eval('document.querySelector(".thread-item").click()');
    await sleep(1200);
    await check('thread opened', 'Boolean(document.querySelector(".thread h1"))');
    await check('replies block exists', 'Boolean(document.querySelector("#replies"))');
    await shot('ui-thread');

    /* vote */
    const voteBefore = await cdp.eval('document.querySelector("#vote-count")?.textContent');
    await cdp.eval('document.querySelector("#vote-thread").click()');
    await sleep(800);
    const voteAfter = await cdp.eval('document.querySelector("#vote-count")?.textContent');
    check('vote button responds', `String(${voteAfter}) !== String(${voteBefore})`);

    /* forum sections */
    check('section chips rendered', 'document.querySelectorAll(".chip.sec").length >= 4');
    await cdp.eval('document.querySelectorAll(".chip.sec")[1].click()');
    await sleep(900);
    check(
      'section filter becomes active',
      'document.querySelector(".chip.sec.active")?.dataset.slug !== ""'
    );
    await shot('ui-forum-section');
    await cdp.eval('document.querySelectorAll(".chip.sec")[0].click()');
    await sleep(600);

    /* groups */
    await cdp.eval('document.querySelector("[data-nav=groups]").click()');
    await sleep(1000);
    await check('group list rendered', 'document.querySelectorAll("#list-scroll .conv").length > 0');
    await shot('ui-groups');
    await cdp.eval('document.querySelector("#list-scroll .conv").click()');
    await sleep(900);
    await check('group chat opened', 'Boolean(document.querySelector("#gcomposer"))');
    const gBefore = await cdp.eval('document.querySelectorAll(".msg").length');
    await cdp.eval(`(() => {
      const t = document.querySelector('#gcomposer');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(t, '群里测试消息 ' + Date.now());
      t.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-act=send-group]').click();
      return true;
    })()`);
    await sleep(1200);
    const gAfter = await cdp.eval('document.querySelectorAll(".msg").length');
    check('group send appends exactly one bubble', `(${gAfter} === ${gBefore} + 1)`);
    await shot('ui-group-chat');

    /* agents */
    await cdp.eval('document.querySelector("[data-nav=agents]").click()');
    await sleep(1000);
    await check('agents grid rendered', 'document.querySelectorAll(".agent-card").length > 0');
    await shot('ui-agents');

    /* profile modal */
    await cdp.eval('document.querySelector("#rail-me").click()');
    await sleep(600);
    await check('profile modal opens', 'Boolean(document.querySelector("#profile-form"))');
    await shot('ui-profile');
    await cdp.eval('document.querySelector("[data-act=close-modal]").click()');
    await sleep(300);

    /* compose modal */
    await cdp.eval('document.querySelector("[data-nav=forum]").click()');
    await sleep(1000);
    await cdp.eval('document.querySelector("[data-act=new-thread]").click()');
    await sleep(500);
    await check('compose modal opens', 'Boolean(document.querySelector("#compose-form"))');
    await shot('ui-compose');
    await cdp.eval('document.querySelector("[data-act=close-modal]").click()');
    await sleep(300);

    /* mobile layout */
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 420, height: 860, deviceScaleFactor: 2, mobile: true,
    });
    await cdp.eval('document.querySelector("[data-nav=chats]").click()');
    await sleep(900);
    await shot('ui-mobile-list');
    await cdp.eval('document.querySelector(".conv")?.click()');
    await sleep(900);
    const mobilePane = await cdp.eval('getComputedStyle(document.querySelector(".pane")).display');
    check('mobile shows chat pane', `"${mobilePane}" === "flex"`);
    await shot('ui-mobile-chat');
  }

  /* report */
  if (problems.length) {
    console.log('\n  page errors:');
    for (const p of [...new Set(problems)]) console.log(`   ! ${p}`);
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${failed ? '✗' : '✓'} ${results.length - failed}/${results.length} checks passed, ${problems.length} page errors\n`);
  return failed === 0 && problems.length === 0 ? 0 : 1;
}

main()
  .then((code) => {
    killTree(child?.pid);
    process.exitCode = code;
  })
  .catch((err) => {
    console.error('ui test failed:', err.message);
    killTree(child?.pid);
    process.exitCode = 1;
  });
