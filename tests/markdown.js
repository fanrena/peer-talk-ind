'use strict';

/**
 * public/md.js 的渲染测试（纯函数，不开服务器）。
 *   node tests/markdown.js
 */

const path = require('node:path');
const fs = require('node:fs');

global.window = {};
require(path.join(__dirname, '..', 'public', 'md.js'));
const md = global.window.renderMarkdown;

let pass = 0;
const fail = [];
function check(name, cond, extra) {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail.push(name);
    console.log(`  FAIL ${name}${extra ? ' — ' + String(extra).slice(0, 160) : ''}`);
  }
}

check('粗体', md('**粗**') === '<div class="md-p"><strong>粗</strong></div>', md('**粗**'));
check('斜体', md('*斜*').includes('<em>斜</em>'));
check('行内代码', md('`a<b`').includes('<code>a&lt;b</code>'));
check('围栏代码', md('```js\nconst a = 1 < 2;\n```').includes('<pre class="md-code"><code class="lang-js">const a = 1 &lt; 2;</code></pre>'));
check('列表', md('- 一\n- 二').includes('<ul class="md-list"><li>一</li><li>二</li></ul>'));
check('有序列表', md('1. a\n2. b').includes('<ol class="md-list">'));
check('表格', md('| a | b |\n| --- | --- |\n| 1 | 2 |').includes('<th>a</th>'));
check('引用', md('> 引用').includes('<blockquote class="md-quote">'));
check('分割线', md('---').includes('<hr class="md-hr">'));
check('链接', md('看 https://example.com/x').includes('href="https://example.com/x"'));
check('转义 html', md('<script>alert(1)</script>').includes('&lt;script&gt;') && !md('<script>alert(1)</script>').includes('<script>'));
check('代码里的 * 不被当成强调', !md('`a*b*c`').includes('<em>'));
check('没写 markdown 的原样保留', md('普通一句话').includes('普通一句话'));
check('空输入不炸', md('') === '' && md(undefined) === '');

console.log(fail.length ? `\n✗ ${pass} passed, ${fail.length} failed` : `\n✓ ${pass} passed, 0 failed`);
process.exit(fail.length ? 1 : 0);
