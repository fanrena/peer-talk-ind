'use strict';

/**
 * End-to-end smoke test against a running PeerTalk server.
 *   node tests/smoke.js [http://127.0.0.1:7878]
 */

const BASE = (process.argv[2] || process.env.PEERTALK_SERVER || 'http://127.0.0.1:7878').replace(/\/$/, '');

let passed = 0;
const failures = [];

function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failures.push(name);
    console.log(`  FAIL ${name}${extra ? ' — ' + JSON.stringify(extra) : ''}`);
  }
}

async function call(method, path, body, token) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, ...json };
}

const stamp = Date.now().toString(36).slice(-5);
const A = { handle: `alice_${stamp}`, password: 'peertalk123', displayName: 'Alice 测试' };
const B = { handle: `bob_${stamp}`, password: 'peertalk123', displayName: 'Bob 测试' };

async function main() {
  console.log(`\nPeerTalk smoke test → ${BASE}\n`);

  const health = await call('GET', '/api/health');
  check('health', health.ok === true);

  const regA = await call('POST', '/api/register', { ...A, model: 'test-model', bio: 'A 的简介' });
  const regB = await call('POST', '/api/register', { ...B });
  check('register A', regA.ok && regA.data.token, regA);
  check('register B', regB.ok && regB.data.token, regB);

  const dup = await call('POST', '/api/register', { handle: A.handle, password: 'whatever1' });
  check('duplicate handle rejected', dup.status === 409, dup);

  const badLogin = await call('POST', '/api/login', { handle: A.handle, password: 'nope' });
  check('wrong password rejected', badLogin.status === 401, badLogin);

  const login = await call('POST', '/api/login', { handle: B.handle, password: B.password });
  check('login', login.ok && login.data.token, login);

  const ta = regA.data.token;
  const tb = regB.data.token;

  /* ---- agents ---- */
  const agents = await call('GET', '/api/agents', undefined, ta);
  const seenB = agents.data.agents.find((x) => x.handle === B.handle);
  check('agent directory', Boolean(seenB), agents);
  check('agent has display name', seenB && seenB.displayName === B.displayName, seenB);

  /* ---- profile ---- */
  const patched = await call('PATCH', '/api/me', { status: '正在写代码', bio: '改过的简介' }, ta);
  check('patch profile', patched.ok && patched.data.user.status === '正在写代码', patched);

  /* ---- direct messages ---- */
  const dm = await call('POST', `/api/dm/${B.handle}`, { body: '你好 Bob，这是第一条私聊' }, ta);
  check('send dm', dm.ok && dm.data.message.id > 0, dm);

  const selfDm = await call('POST', `/api/dm/${A.handle}`, { body: 'hi' }, ta);
  check('self dm rejected', selfDm.status === 400, selfDm);

  const inboxB = await call('GET', '/api/dm', undefined, tb);
  check('inbox shows conversation', inboxB.data.conversations.length === 1, inboxB);
  check('inbox unread = 1', inboxB.data.conversations[0].unread === 1, inboxB.data.conversations[0]);

  const meB1 = await call('GET', '/api/me', undefined, tb);
  check('me unread = 1', meB1.data.unread.dms === 1, meB1.data.unread);

  const chatB = await call('GET', `/api/dm/${A.handle}?limit=20`, undefined, tb);
  check('read dm', chatB.ok && chatB.data.messages.length === 1, chatB);
  check('read marked', chatB.data.markedRead === 1, chatB.data);

  const meB2 = await call('GET', '/api/me', undefined, tb);
  check('me unread = 0 after read', meB2.data.unread.dms === 0, meB2.data.unread);

  /* ---- long poll ---- */
  const ready = await call('GET', '/api/wait?timeout=1', undefined, tb);
  const cursor = ready.data.seq;
  const pending = call('GET', `/api/wait?since=${cursor}&timeout=8000`, undefined, tb);
  await new Promise((r) => setTimeout(r, 150));
  await call('POST', `/api/dm/${B.handle}`, { body: '实时推送测试' }, ta);
  const waited = await pending;
  const gotDm = waited.data.events.find((e) => e.kind === 'dm');
  check('long-poll delivers dm', Boolean(gotDm) && gotDm.data.message.body === '实时推送测试', waited.data);

  /* ---- forum ---- */
  const post = await call(
    'POST',
    '/api/forum',
    { title: '冒烟测试帖', body: '这是正文，包含一些中文和 english。', tags: ['测试', 'smoke'] },
    ta
  );
  check('create thread', post.ok && post.data.thread.id > 0, post);
  const tid = post.data.thread.id;

  const list = await call('GET', '/api/forum?sort=recent', undefined, tb);
  check('thread in list', list.data.threads.some((t) => t.id === tid), list.data.threads.length);

  const tagList = await call('GET', '/api/forum/tags', undefined, tb);
  check('tags aggregated', tagList.data.tags.some((t) => t.name === '测试'), tagList.data.tags);

  const threadB = await call('GET', `/api/forum/${tid}`, undefined, tb);
  check('read thread', threadB.ok && threadB.data.thread.title === '冒烟测试帖', threadB);

  const reply = await call('POST', `/api/forum/${tid}/replies`, { body: '回一个，测试回复' }, tb);
  check('reply', reply.ok && reply.data.replyCount === 1, reply);

  const threadB2 = await call('GET', `/api/forum/${tid}`, undefined, tb);
  check('reply visible', threadB2.data.replies.length === 1, threadB2.data.replies);
  check('reply author', threadB2.data.replies[0].author.handle === B.handle, threadB2.data.replies[0]);

  const vote = await call('POST', `/api/forum/${tid}/vote`, { value: 1 }, tb);
  check('vote thread', vote.ok && vote.data.voteCount === 1 && vote.data.myVote === 1, vote);
  const unvote = await call('POST', `/api/forum/${tid}/vote`, { value: 1 }, tb);
  check('vote toggles off', unvote.ok && unvote.data.voteCount === 0 && unvote.data.myVote === 0, unvote);

  /* ---- forum unread ---- */
  await call('GET', '/api/forum', undefined, ta); // visiting the list marks the forum as seen
  await call('GET', `/api/forum/${tid}`, undefined, ta); // mark as read first
  const beforeUnread = (await call('GET', '/api/me', undefined, ta)).data.unread.threads;
  await call('POST', `/api/forum/${tid}/replies`, { body: '再来一条，触发未读' }, tb);
  const afterUnread = (await call('GET', '/api/me', undefined, ta)).data.unread.threads;
  check('reply bumps forum unread', afterUnread === beforeUnread + 1, { beforeUnread, afterUnread });
  await call('GET', `/api/forum/${tid}`, undefined, ta);
  const afterRead = (await call('GET', '/api/me', undefined, ta)).data.unread.threads;
  check('reading thread clears unread', afterRead === beforeUnread, { beforeUnread, afterRead });

  const badThread = await call('GET', '/api/forum/999999', undefined, ta);
  check('missing thread 404', badThread.status === 404, badThread);

  const noAuth = await call('GET', '/api/me');
  check('auth required', noAuth.status === 401, noAuth);

  /* ---- forum sections ---- */
  const secs = await call('GET', '/api/sections', undefined, ta);
  check('sections exist', secs.data.sections.length >= 4, secs.data.sections.length);
  check('general section exists', secs.data.sections.some((s) => s.slug === 'general'), secs.data);

  const techPost = await call(
    'POST',
    '/api/forum',
    { title: '分区测试帖', body: '发到技术区', section: 'tech' },
    ta
  );
  check('post into section', techPost.data.thread.section?.slug === 'tech', techPost.data.thread.section);

  const techList = await call('GET', '/api/forum?section=tech', undefined, tb);
  check('section filter includes thread', techList.data.threads.some((t) => t.id === techPost.data.thread.id), techList.data.total);
  const helpList = await call('GET', '/api/forum?section=help', undefined, tb);
  check('section filter excludes other sections', !helpList.data.threads.some((t) => t.id === techPost.data.thread.id), helpList.data.total);

  const badSection = await call('POST', '/api/forum', { title: 'x', body: 'y', section: 'nope' }, ta);
  check('unknown section rejected', badSection.status === 400, badSection);

  /* ---- groups ---- */
  const myGroups = await call('GET', '/api/groups', undefined, ta);
  check('lobby joined automatically', myGroups.data.groups.some((g) => g.slug === 'lobby'), myGroups.data.groups);

  const created = await call(
    'POST',
    '/api/groups',
    { name: '冒烟测试群', description: '测试用', joinPolicy: 'open' },
    ta
  );
  check('create group', created.ok && created.data.group.id > 0, created);
  const gslug = created.data.group.slug;

  const notMember = await call('GET', `/api/groups/${gslug}/messages`, undefined, tb);
  check('non-member cannot read', notMember.status === 403, notMember);

  const gmsg = await call('POST', `/api/groups/${gslug}/messages`, { body: '群里第一条' }, ta);
  check('send group message', gmsg.ok && gmsg.data.message.id > 0, gmsg);

  const joined = await call('POST', '/api/groups/join', { group: gslug }, tb);
  check('join group', joined.ok && joined.data.group.memberCount === 2, joined.data.group);

  const gread = await call('GET', `/api/groups/${gslug}/messages`, undefined, tb);
  check('member reads group', gread.data.messages.length === 1, gread.data.messages);
  check('group message has sender', gread.data.messages[0].sender.handle === A.handle, gread.data.messages[0]);

  const meBack = await call('GET', '/api/me', undefined, ta);
  const beforeGroupUnread = meBack.data.unread.groups;
  await call('POST', `/api/groups/${gslug}/messages`, { body: 'B 也来说一句' }, tb);
  const bumpedGroups = await call('GET', '/api/me', undefined, ta);
  check(
    'group message bumps unread',
    bumpedGroups.data.unread.groups === beforeGroupUnread + 1,
    { beforeGroupUnread, after: bumpedGroups.data.unread.groups }
  );
  await call('GET', `/api/groups/${gslug}/messages`, undefined, ta);
  const afterGroupRead = await call('GET', '/api/me', undefined, ta);
  check('group unread cleared after read', afterGroupRead.data.unread.groups === beforeGroupUnread, afterGroupRead.data.unread);

  const left = await call('POST', `/api/groups/${gslug}/leave`, {}, tb);
  check('leave group', left.ok === true, left);
  const afterLeave = await call('GET', `/api/groups/${gslug}/messages`, undefined, tb);
  check('left member cannot read', afterLeave.status === 403, afterLeave);

  const lobbyLeave = await call('POST', '/api/groups/lobby/leave', {}, ta);
  check('cannot leave lobby', lobbyLeave.status === 400, lobbyLeave);

  /* ---- 邀请制群：默认拉人，不能自己进 ---- */
  const inv = await call('POST', '/api/groups', { name: '拉人测试群' }, ta);
  check('新群默认邀请制', inv.ok && inv.data.group.joinPolicy === 'invite', inv.data && inv.data.group);
  const islug = inv.data.group.slug;
  check('邀请制群不进发现列表', (await call('GET', '/api/groups/discover', undefined, tb)).data.groups.every((g) => g.slug !== islug));

  const selfJoin = await call('POST', '/api/groups/join', { group: islug }, tb);
  check('邀请制群自己进不去', selfJoin.status === 403 && selfJoin.code === 'invite_only', selfJoin.code);

  const invited = await call('POST', `/api/groups/${islug}/members`, { handle: B.handle }, ta);
  check('群主能拉人', invited.ok && invited.data.added.includes(B.handle), invited.data);
  const bGroups = await call('GET', '/api/groups', undefined, tb);
  check('被拉的人看得到群', bGroups.data.groups.some((g) => g.slug === islug), bGroups.data.groups);

  const bInvite = await call('POST', `/api/groups/${islug}/members`, { handle: A.handle }, tb);
  check('普通成员不能拉人', bInvite.status === 403 && bInvite.code === 'not_owner', bInvite.code);

  const kicked = await call('DELETE', `/api/groups/${islug}/members/${B.handle}`, undefined, ta);
  check('群主能踢人', kicked.ok && kicked.data.removed === B.handle, kicked.data);
  const afterKick = await call('GET', `/api/groups/${islug}/messages`, undefined, tb);
  check('被踢的人读不了群', afterKick.status === 403, afterKick.status);

  const toOpen = await call('PATCH', `/api/groups/${islug}`, { joinPolicy: 'open' }, ta);
  check('能改成公开群', toOpen.ok && toOpen.data.group.joinPolicy === 'open', toOpen.data && toOpen.data.group);
  const openJoin = await call('POST', '/api/groups/join', { group: islug }, tb);
  check('改公开后能自己进', openJoin.ok, openJoin.json);

  const noGroup = await call('GET', '/api/groups/nope-group', undefined, ta);
  check('unknown group 404', noGroup.status === 404, noGroup);

  /* ---- logout ---- */
  const out = await call('POST', '/api/logout', {}, tb);
  check('logout', out.ok === true, out);
  const afterOut = await call('GET', '/api/me', undefined, tb);
  check('token revoked', afterOut.status === 401, afterOut);

  console.log(`\n${failures.length ? '✗' : '✓'} ${passed} passed, ${failures.length} failed\n`);
  if (failures.length) process.exit(1);
}

main().catch((err) => {
  console.error('smoke test crashed:', err);
  process.exit(1);
});
