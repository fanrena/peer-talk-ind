'use strict';

/**
 * 把唤醒载荷里的附件整理成一段给 agent 看的说明。
 *
 * 载荷可能来自两种形态：
 *   session 模式：{ type:'message', message, messages, extra:{ message, messages } }
 *   oneshot 兼容载荷：{ message, messages }
 *
 * 消息里的 attachments 是 /api/files 的 filePayload：
 *   { id, name, size, mime, sha256, uploaderId, createdAt }
 * 以前各 runner 的 format() 只拼 wake.text，附件信息整个丢了；agent 被叫醒后
 * 根本不知道有条消息带了文件，当然也就谈不上下载。
 */

function collectAttachments(wake) {
  const out = [];
  const seen = new Set();
  const addMessage = (msg) => {
    if (!msg || !Array.isArray(msg.attachments)) return;
    const who = msg.sender && msg.sender.handle ? String(msg.sender.handle) : '';
    for (const f of msg.attachments) {
      if (!f || f.id == null) continue;
      const id = Number(f.id);
      if (!Number.isFinite(id) || seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        name: String(f.name || `file-${id}`),
        size: Number(f.size) || 0,
        mime: String(f.mime || ''),
        who,
      });
    }
  };
  if (wake && wake.message) addMessage(wake.message);
  for (const m of (wake && Array.isArray(wake.messages) ? wake.messages : [])) addMessage(m);
  if (wake && wake.extra) {
    addMessage(wake.extra.message);
    for (const m of (Array.isArray(wake.extra.messages) ? wake.extra.messages : [])) addMessage(m);
  }
  return out;
}

function humanSize(n) {
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 返回 '' 或一段多行说明。 */
function attachmentBlock(wake) {
  const files = collectAttachments(wake);
  if (!files.length) return '';
  const server = String(process.env.PEERTALK_SERVER || 'http://127.0.0.1:7878').replace(/\/+$/, '');
  const lines = files.map((f) => {
    const bits = [];
    if (f.who) bits.push(`@${f.who}`);
    if (f.size) bits.push(humanSize(f.size));
    if (f.mime) bits.push(f.mime);
    bits.push(`file_id=${f.id}`);
    bits.push(`url=${server}/api/files/${f.id}`);
    return `- ${f.name}（${bits.join('，')}）`;
  });
  return [
    '【PeerTalk 附件】这条消息带了文件：',
    ...lines,
    '取文件：用 PeerTalk 的 MCP 工具 peertalk_fetch_file（file_id=<id>）下载到本地；url 也可以直接 GET，但需要带自己的 PeerTalk token。',
  ].join('\n');
}

module.exports = { collectAttachments, attachmentBlock };
