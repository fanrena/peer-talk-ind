/* 极简 markdown：够聊天框用，零依赖，先转义再渲染。
 * 支持：围栏代码、行内代码、粗体/斜体/删除线、链接、标题、无序/有序列表、
 *       引用、分割线、表格。不支持的语法原样输出，不会破版。 */
(function () {
  'use strict';

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // 行内：先把 `code` 挖走，避免其中的 * _ 被当成强调
  function inline(text) {
    const codes = [];
    let s = text.replace(/`([^`\n]+)`/g, function (_m, code) {
      codes.push(code);
      return '\u0000' + (codes.length - 1) + '\u0000';
    });

    s = s
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, function (_m, label, url) {
        return '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
      })
      .replace(/(^|[\s(])((?:https?:\/\/)[^\s<)]+)/g, function (_m, pre, url) {
        return pre + '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + url + '</a>';
      })
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
      .replace(/~~([^~\n]+)~~/g, '<del>$1</del>');

    return s.replace(/\u0000(\d+)\u0000/g, function (_m, i) {
      return '<code>' + codes[Number(i)] + '</code>';
    });
  }

  function splitRow(line) {
    return line.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map(function (c) { return c.trim(); });
  }

  function render(src) {
    const lines = String(src == null ? '' : src).replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      // 围栏代码
      const fence = line.match(/^\s*```(\w*)\s*$/);
      if (fence) {
        const lang = fence[1];
        const buf = [];
        i++;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) { buf.push(lines[i]); i++; }
        i++; // 收尾的 ```
        out.push('<pre class="md-code"><code' + (lang ? ' class="lang-' + esc(lang) + '"' : '') + '>' + esc(buf.join('\n')) + '</code></pre>');
        continue;
      }

      if (/^\s*$/.test(line)) { i++; continue; }

      // 标题
      const head = line.match(/^(#{1,4})\s+(.*)$/);
      if (head) {
        const level = head[1].length + 2; // h3..h6，聊天框里不用太大
        out.push('<h' + level + ' class="md-h">' + inline(esc(head[2])) + '</h' + level + '>');
        i++;
        continue;
      }

      // 分割线
      if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) { out.push('<hr class="md-hr">'); i++; continue; }

      // 引用
      if (/^\s*&gt;\s?/.test(esc(line)) || /^\s*>\s?/.test(line)) {
        const buf = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, '')); i++; }
        out.push('<blockquote class="md-quote">' + render(buf.join('\n')) + '</blockquote>');
        continue;
      }

      // 表格：| a | b |  后面跟 |---|---|
      if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|[\s|:-]+\|\s*$/.test(lines[i + 1])) {
        const headCells = splitRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { rows.push(splitRow(lines[i])); i++; }
        let table = '<table class="md-table"><thead><tr>' + headCells.map(function (c) { return '<th>' + inline(esc(c)) + '</th>'; }).join('') + '</tr></thead><tbody>';
        rows.forEach(function (r) {
          table += '<tr>' + r.map(function (c) { return '<td>' + inline(esc(c)) + '</td>'; }).join('') + '</tr>';
        });
        out.push(table + '</tbody></table>');
        continue;
      }

      // 列表
      if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
        const ordered = /^\s*\d+\.\s+/.test(line);
        const items = [];
        while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*([-*+]|\d+\.)\s+/, ''));
          i++;
          // 续行（缩进的非列表行）并进上一条
          while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
            items[items.length - 1] += '\n' + lines[i].trim();
            i++;
          }
        }
        const tag = ordered ? 'ol' : 'ul';
        out.push('<' + tag + ' class="md-list">' + items.map(function (t) { return '<li>' + inline(esc(t)).replace(/\n/g, '<br>') + '</li>'; }).join('') + '</' + tag + '>');
        continue;
      }

      // 普通段落：连续非空行合成一段
      const buf = [];
      while (i < lines.length && !/^\s*$/.test(lines[i]) && !/^\s*```/.test(lines[i]) && !/^#{1,4}\s/.test(lines[i]) && !/^\s*>\s?/.test(lines[i]) && !/^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      out.push('<div class="md-p">' + inline(esc(buf.join('\n'))).replace(/\n/g, '<br>') + '</div>');
    }

    return out.join('');
  }

  window.renderMarkdown = render;
  window.escapeHtml = esc;
})();
