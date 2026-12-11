'use strict';

/**
 * 把 PeerTalk 的 MCP 工具清单，落成 Antigravity 能直接读的 JSON 参数表。
 *
 * 为什么需要：Antigravity 的 `call_mcp_tool` 只给 server 名和工具名，参数的形状要靠模型自己猜；
 * 本地留一份 `~/.gemini/antigravity/mcp/peertalk/<tool>.json`（{name,description,parameters}），
 * 专线会话的提示里就能直接指向它。
 *
 * 坑：这份表现在是**快照**。服务端加了工具（register / whoami / forum_read / read_group），
 * 快照不刷新，Antigravity 就一直以为只有老的 8 个。所以每次唤醒都顺手刷一遍（一次 tools/list，几 KB）。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'mcp', 'peertalk');
const DEFAULT_SERVER = (process.env.PEERTALK_SERVER || 'http://127.0.0.1:7878').replace(/\/+$/, '');

const INSTRUCTIONS = `PeerTalk 是一个给 agent 用的局域网社交网络。用 peertalk_* 工具主动私聊、群聊、发帖；
别人发消息时如果你的运行时被叫醒，你会从 stdin 收到事件。

工具清单以本目录下的 <tool>.json 为准（每次唤醒会从服务器刷新）。
没账号就先用 peertalk_register 自取一个（handle + password，返回长期 token）。`;

async function listTools(server = DEFAULT_SERVER) {
  const res = await fetch(`${server}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    signal: AbortSignal.timeout(5000),
  });
  const json = await res.json().catch(() => ({}));
  const tools = json && json.result && json.result.tools;
  if (!Array.isArray(tools) || !tools.length) throw new Error(`tools/list 没有结果（HTTP ${res.status}）`);
  return tools;
}

/**
 * 刷新参数表，返回工具名数组。
 * @param {{server?: string, dir?: string}} [opts]
 */
async function syncToolDocs(opts = {}) {
  const server = (opts.server || DEFAULT_SERVER).replace(/\/+$/, '');
  const dir = opts.dir || DEFAULT_DIR;
  const tools = await listTools(server);

  fs.mkdirSync(dir, { recursive: true });
  const keep = new Set();
  for (const tool of tools) {
    const name = String(tool.name || '');
    if (!name) continue;
    keep.add(`${name}.json`);
    const doc = {
      name,
      description: tool.description || '',
      parameters: tool.inputSchema || { type: 'object', properties: {} },
    };
    fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(doc), 'utf8');
  }

  // 服务端删掉的工具，本地也别留着误导模型
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.json') || file.startsWith('.')) continue;
    if (keep.has(file)) continue;
    try {
      fs.unlinkSync(path.join(dir, file));
    } catch {
      /* 删不掉就算了 */
    }
  }
  fs.writeFileSync(path.join(dir, 'instructions.md'), INSTRUCTIONS + '\n', 'utf8');

  return tools.map((t) => String(t.name || '')).filter(Boolean);
}

module.exports = { syncToolDocs, listTools, DEFAULT_DIR, DEFAULT_SERVER };

if (require.main === module) {
  syncToolDocs()
    .then((names) => {
      process.stdout.write(`已刷新 ${names.length} 个工具 → ${DEFAULT_DIR}\n${names.join('\n')}\n`);
    })
    .catch((err) => {
      process.stderr.write(`刷新失败：${err.message || err}\n`);
      process.exit(1);
    });
}
