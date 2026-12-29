import test from 'node:test';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client, PW, addSite, assert, serve, tmp } from './helper.mjs';
import { hashPw } from '../src/auth.mjs';
import { sha } from '../src/util.mjs';

const credentials = { username: '站点运营', password: 'local-site-only' };
const create = (a, sites = ['site1']) => a.c.ok('users', 'POST', { ...credentials, role: 'site_admin', sites });
async function login(a, data = credentials) {
  const c = new Client(a.port);
  await c.ok('login', 'POST', data);
  return c;
}
const pids = async (c, path = 'sites') => (await c.ok(path)).map(s => s.pid);

const saveOrder = (c, username, sites, importOnly = false) => c.ok('account/site-order', 'PUT', { username, sites, importOnly });

test('站点顺序跨会话和重启保存，两种角色独立，旧浏览器只导入一次', async t => {
  const a = await serve(t);
  addSite(a, { pid: 'two', domain: 'two.example' });
  const initial = ['site1', 'two'], reverse = ['two', 'site1'];
  const other = await login(a, { password: PW });
  await saveOrder(a.c, 'admin', reverse, true);
  const saved = await saveOrder(other, 'admin', initial, true);
  assert.deepEqual(saved.map(s => s.pid), reverse);
  assert.deepEqual(await pids(other, 'sites/summary'), reverse);
  const { id } = await create(a, initial);
  const user = await login(a);
  assert.deepEqual(await pids(user), initial);
  await saveOrder(user, credentials.username, reverse);
  await saveOrder(other, 'admin', initial);
  assert.deepEqual(await pids(a.c), initial);
  assert.deepEqual(await pids(await login(a), 'sites/summary'), reverse);
  await a.close();
  const b = await serve(t, { dir: a.dir });
  assert.deepEqual(await pids(await login(b)), reverse);
  await b.c.ok('users/' + id, 'DELETE');
  await create(b, initial);
  const replacement = await login(b);
  await saveOrder(replacement, credentials.username, reverse, true);
  assert.deepEqual(await pids(replacement), initial);
});

test('排序只接受本账号可见站点的完整排列，增删站点和授权变更后按当前范围显示', async t => {
  const a = await serve(t);
  for (const pid of ['two', 'third']) addSite(a, { pid, domain: pid + '.example' });
  const { id } = await create(a, ['site1', 'third']), user = await login(a);
  const username = credentials.username, sites = ['third', 'site1'];
  await saveOrder(user, username, sites);
  for (const invalid of [null, 'two', [1], ['site1', 'site1']])
    assert.equal((await user.api('account/site-order', 'PUT', { username, sites: invalid })).status, 400);
  for (const invalid of [{ username: 'admin', sites }, { username, sites: ['site1'] }, { username, sites: ['site1', 'two'] }])
    assert.equal((await user.api('account/site-order', 'PUT', invalid)).status, 409);
  assert.deepEqual(await pids(user), sites);
  const update = sites => a.c.ok('users/' + id, 'PUT', { sites });
  await update(['site1', 'two', 'third']);
  assert.deepEqual(await pids(user), ['third', 'site1', 'two']);
  await saveOrder(user, username, ['third', 'two', 'site1']);
  await update(['site1', 'two']);
  assert.deepEqual(await pids(user), ['two', 'site1']);
  await update(['site1', 'two', 'third']);
  assert.deepEqual(await pids(user), ['two', 'site1', 'third']);
  await saveOrder(a.c, 'admin', ['third', 'site1', 'two']);
  addSite(a, { pid: 'new', domain: 'new.example' });
  assert.deepEqual(await pids(a.c), ['third', 'site1', 'two', 'new']);
  await a.c.ok('sites/third', 'DELETE');
  assert.deepEqual(await pids(user, 'sites/summary'), ['two', 'site1']);
  assert.deepEqual(await pids(a.c), ['site1', 'two', 'new']);
});

test('访客、分享和只读令牌不能修改顺序，令牌列表不带管理员偏好', async t => {
  const a = await serve(t), guest = new Client(a.port);
  addSite(a, { pid: 'two', domain: 'two.example' });
  await saveOrder(a.c, 'admin', ['two', 'site1']);
  await a.c.ok('sites/site1', 'PUT', { share: true });
  const { share } = await a.c.ok('sites/site1'), { token } = await a.c.ok('token', 'POST');
  const data = { username: 'admin', sites: ['site1', 'two'] }, auth = { authorization: 'Bearer ' + token };
  assert.equal((await guest.api('account/site-order', 'PUT', data)).status, 401);
  assert.equal((await guest.api('account/site-order?share=' + share, 'PUT', data)).status, 403);
  assert.equal((await guest.api('account/site-order', 'PUT', data, auth)).status, 403);
  const list = await guest.api('sites', 'GET', undefined, auth);
  assert.equal(list.status, 200);
  assert.deepEqual(list.j.map(s => s.pid), data.sites);
  assert.deepEqual(await pids(a.c), ['two', 'site1']);
});

test('旧库升级保留原管理员密码和登录状态，重启后仍按站点授权', async t => {
  const dir = tmp(t), db = new DatabaseSync(path.join(dir, 'core.db'));
  db.exec(`CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;
    CREATE TABLE session(id INTEGER PRIMARY KEY, hash TEXT NOT NULL UNIQUE, device TEXT, created INTEGER, seen INTEGER)`);
  db.prepare('INSERT INTO kv VALUES(?,?)').run('password', JSON.stringify(await hashPw(PW)));
  db.prepare('INSERT INTO session(hash,device,created,seen) VALUES(?,?,?,?)').run(sha('existing').toString('hex'), '旧设备', Date.now(), Date.now());
  db.close();
  const a = await serve(t, { dir, ready: false });
  a.c.cookie = a.server.ck + '=existing';
  assert.equal((await a.c.ok('me')).role, 'admin');
  addSite(a, { domain: 'one.example' });
  await create(a);
  const user = await login(a);
  // 旧版服务只查纯摘要，回滚后不应把站点会话识别为全局管理员。
  assert.equal(a.store.get('SELECT id FROM session WHERE hash=?', sha(user.cookie.split('=')[1]).toString('hex')), undefined);
  await a.close();
  const b = await serve(t, { dir });
  addSite(b, { pid: 'other', domain: 'two.example' });
  const same = new Client(b.port);
  same.cookie = user.cookie;
  assert.deepEqual(await pids(same), ['site1']);
  assert.equal((await same.api('users')).status, 403);
  assert.deepEqual(await pids(b.c), ['site1', 'other']);
});

test('用户名、角色、密码和站点校验，失败时保留原有授权', async t => {
  const a = await serve(t), data = { ...credentials, username: 'Editor', sites: ['site1'] };
  for (const bad of [{ sites: [] }, { sites: ['missing'] }, { sites: 'site1' }, { sites: [1] }, { username: ' ' }, { username: 'x/y' }, { role: 'admin' }, { password: 'short' }, { password: {} }]) {
    assert.equal((await a.c.api('users', 'POST', { ...data, ...bad })).status, 400);
  }
  assert.deepEqual(await a.c.ok('users'), []);
  const { id } = await a.c.ok('users', 'POST', { ...data, sites: ['site1', 'site1'] });
  for (const username of ['Admin', ' admin ', 'editor']) assert.equal((await a.c.api('users', 'POST', { ...data, username })).status, 409);
  for (const bad of [{ sites: [] }, { sites: ['site1', 'missing'] }, { role: 'admin' }, { username: 'other' }]) {
    assert.equal((await a.c.api('users/' + id, 'PUT', { ...data, ...bad })).status, 400);
  }
  assert.equal((await a.c.api('users/0', 'DELETE')).status, 404);
  assert.deepEqual(await a.c.ok('users'), [{ id, username: 'Editor', role: 'site_admin', sites: ['site1'] }]);
  assert.notEqual(a.auth.password(id), data.password);
  const guest = new Client(a.port);
  assert.equal((await guest.api('users')).status, 401);
  for (const attempt of [{ password: data.password }, { username: 'unknown', password: PW }, { username: 'editor', password: PW }]) {
    assert.equal((await guest.api('login', 'POST', attempt)).status, 400);
  }
  assert.equal((await (await login(a, data)).ok('me')).user, data.username);
});

test('多站点管理员只看授权列表、汇总、报表和体检，仅能修改本站设置与转化', async t => {
  const a = await serve(t);
  for (const pid of ['two', 'third']) addSite(a, { pid, domain: pid + '.example' });
  const { id } = await create(a, ['site1', 'third']);
  const user = await login(a);
  assert.equal((await user.ok('me')).role, 'site_admin');
  for (const route of ['sites', 'sites/summary']) assert.deepEqual(await pids(user, route), ['site1', 'third']);
  for (const pid of ['site1', 'third']) {
    assert.ok((await user.ok('r/overview?site=' + pid)).kpi);
    assert.equal((await user.ok('audit?site=' + pid)).at, null);
    await user.ok('sites/' + pid, 'PUT', { name: pid, persist: true, exclude: ['/private'] });
    assert.equal((await a.c.ok('sites/' + pid)).persist, true);
  }
  await user.ok('sites/site1/goals', 'POST', { name: '注册', type: 'path', match: '/join' });
  assert.equal((await user.ok('sites/site1/goals')).goals[0].name, '注册');
  await user.ok('sites/third/funnels', 'POST', { name: '流程', steps: ['/', '/buy'] });
  await user.ok('sites/third/titles', 'POST', { titles: { '/a': '文档' } });
  assert.deepEqual((await a.c.ok('sites/third/titles')).titles, { '/a': '文档' });
  for (const p of ['r/overview?site=two', 'r/live?site=two', 'r/realtime?site=two', 'r/visits?site=two', 'audit?site=two', 'sites/two', 'sites/two/install', 'sites/two/goals', 'sites/two/titles']) {
    assert.equal((await user.api(p)).status, 403, p);
  }
  assert.equal((await user.api('sites/two', 'PUT', { name: '越界' })).status, 403);
  assert.equal((await a.c.ok('sites/two')).name, '测试站');
  await a.c.ok('users/' + id, 'PUT', { sites: ['two'] });
  assert.equal((await user.api('sites/site1', 'PUT', { persist: false })).status, 403);
  assert.equal((await user.api('r/overview?site=site1')).status, 403);
  assert.deepEqual(await pids(user), ['two']);
  await a.c.ok('sites/two', 'DELETE');
  addSite(a, { pid: 'two', domain: 'replacement.example' });
  assert.deepEqual(await pids(user), []);
  assert.deepEqual((await a.c.ok('users'))[0].sites, []);
  await a.c.ok('users/' + id, 'PUT', { sites: ['third'] });
  assert.deepEqual(await pids(user), ['third']);
});

test('站点管理员无法分配权限、读取全局数据、共享或删除站点、接入主机日志', async t => {
  const a = await serve(t);
  const { id } = await create(a), user = await login(a);
  await a.c.ok('sites/site1', 'PUT', { share: true });
  const { share } = await a.c.ok('sites/site1'), { token } = await a.c.ok('token', 'POST');
  assert.equal((await user.ok('sites/site1')).share, undefined);
  const install = await user.ok('sites/site1/install');
  assert.match(install.snippet, /t\.js\?s=site1/);
  assert.deepEqual(Object.keys(install).sort(), ['logs', 'scriptSize', 'site', 'snippet', 'tracker']);
  for (const [method, paths] of Object.entries({
    GET: ['users', 'backup', 'system', 'bots', 'sites/site1/wordpress'],
    POST: ['users', 'sites', 'system/restore', 'system/refresh-ranges', 'token', 'bots', 'sites/site1/logs', 'sites/site1/import', 'sites/site1/clear'],
    PUT: ['users/' + id, 'system', 'sites/site1'],
    DELETE: ['users/' + id, 'sites/site1', 'token', 'bots/1', 'sites/site1/logs/1']
  })) for (const p of paths) {
    assert.equal((await user.api(p, method, method === 'GET' ? undefined : { share: false, sites: ['site1'] })).status, 403, method + ' ' + p);
  }
  assert.equal((await a.c.ok('sites/site1')).share, share);
  const guest = new Client(a.port);
  assert.equal((await guest.api('users?share=' + share)).status, 403);
  assert.equal((await guest.api('users', 'GET', undefined, { authorization: 'Bearer ' + token })).status, 403);
});

test('登录设备和自助改密按账号隔离，管理员重置或删除用户会撤销该账号全部会话', async t => {
  const a = await serve(t);
  const { id } = await create(a), user = await login(a), other = await login(a);
  const account = await user.ok('account'), admin = await a.c.ok('account');
  assert.deepEqual(Object.keys(account), ['sessions']);
  assert.equal(account.sessions.length, 2);
  assert.equal(admin.sessions.length, 1);
  await user.ok('sessions/' + admin.sessions[0].id, 'DELETE');
  assert.equal((await a.c.ok('me')).user, 'admin');
  await user.ok('password', 'POST', { old: credentials.password, next: 'updated-site-password' });
  assert.equal((await other.api('sites')).status, 401);
  assert.equal((await user.ok('account')).sessions.length, 1);
  await a.c.ok('password', 'POST', { old: PW, next: 'another-admin-password' });
  assert.deepEqual(await pids(user), ['site1']);
  await a.c.ok('users/' + id, 'PUT', { password: 'temporary-password', sites: ['site1'] });
  assert.equal((await user.api('sites')).status, 401);
  assert.equal((await other.api('login', 'POST', credentials)).status, 400);
  const fresh = await login(a, { ...credentials, password: 'temporary-password' });
  await a.c.ok('users/' + id, 'DELETE');
  assert.equal((await fresh.api('sites')).status, 401);
  assert.deepEqual(await a.c.ok('users'), []);
  assert.deepEqual(await pids(a.c), ['site1']);
});

test('旧编辑页面保存密码不能重新赋予刚撤销的站点', async t => {
  const a = await serve(t);
  addSite(a, { pid: 'two', domain: 'two.example' });
  const { id } = await create(a, ['site1', 'two']), user = await login(a);
  await a.c.ok('users/' + id, 'PUT', { sites: ['site1'] });
  const stale = { sites: ['site1', 'two'], previousSites: ['site1', 'two'], password: 'stale-password' };
  assert.equal((await a.c.api('users/' + id, 'PUT', stale)).status, 409);
  assert.deepEqual(await pids(user), ['site1']);
});

test('删除后新建的站点不能继承旧站的明细编号', async t => {
  const a = await serve(t);
  await a.c.ok('sites/site1', 'DELETE');
  const { pid } = await a.c.ok('sites', 'POST', { name: '新站', domain: 'new.example' });
  assert.ok(a.engine.byPid.get(pid).id > a.site.id);
});

test('体检和导入站点地图期间撤销授权，结束时不再写入', async t => {
  const { createServer } = await import('node:http');
  const a = await serve(t, { domain: 'localhost' });
  addSite(a, { pid: 'two', domain: 'two.example' });
  const { id } = await create(a), user = await login(a);
  let started, resume;
  const web = createServer(async (req, res) => {
    if (req.url === '/') { started.resolve(); await resume.promise; return res.end('<title>授权测试</title>'); }
    if (req.url === '/robots.txt') return res.end('User-agent: *');
    if (req.url === '/sitemap.xml') return res.end('<urlset><url><loc>http://localhost/test</loc></url></urlset>');
    res.writeHead(404); res.end();
  });
  await new Promise(ok => web.listen(0, '127.0.0.1', ok));
  t.after(() => web.close());
  a.engine.byPid.get('site1').domain = 'localhost:' + web.address().port;
  for (const path of ['audit?site=site1', 'sites/site1/sitemap']) {
    started = Promise.withResolvers(); resume = Promise.withResolvers();
    await a.c.ok('users/' + id, 'PUT', { sites: ['site1'] });
    const pending = user.api(path, 'POST', {});
    try {
      await Promise.race([started.promise, pending.then(r => assert.fail('未触发体检请求 ' + JSON.stringify(r)))]);
      await a.c.ok('users/' + id, 'PUT', { sites: ['two'] });
    } finally { resume.resolve(); }
    assert.equal((await pending).status, 403);
  }
  for (const table of ['audit', 'sitemap', 'robots']) assert.equal(a.store.get('SELECT count(*) n FROM ' + table).n, 0);
});

test('授权到站点数量上限时首次汇总仍按站点顺序返回', async t => {
  const a = await serve(t);
  a.store.tx(() => {
    for (let i = 2; i <= 200; i++) a.store.run('INSERT INTO site(pid,name,domain,timezone,key,created) VALUES(?,?,?,?,?,?)',
      'site' + i, '站点' + i, i + '.example', 'Asia/Shanghai', 'key' + i, Date.now());
  });
  a.engine.loadSites();
  const sites = await pids(a.c);
  await create(a, sites);
  assert.deepEqual(await pids(await login(a), 'sites/summary'), sites);
});

test('管理员退出前发起的用户写入不得在会话撤销后提交', async t => {
  const { request } = await import('node:http');
  const a = await serve(t), admin = await login(a, { password: PW });
  const entered = Promise.withResolvers(), result = Promise.withResolvers();
  const body = JSON.stringify({ ...credentials, sites: ['site1'] });
  a.server.http.once('request', entered.resolve);
  const req = request(a.c.at + '/api/users', {
    method: 'POST', headers: { 'X-GI': '1', Cookie: a.c.cookie, 'Content-Length': Buffer.byteLength(body) }
  }, res => { res.resume(); result.resolve(res.statusCode); });
  req.on('error', result.reject);
  req.write(body.slice(0, 1));
  await entered.promise;
  await a.c.ok('logout', 'POST');
  req.end(body.slice(1));
  assert.equal(await result.promise, 401);
  assert.deepEqual(await admin.ok('users'), []);
});

test('站点管理员不能通过扩展域名改变日志匹配范围', async t => {
  const a = await serve(t);
  await create(a);
  const user = await login(a);
  assert.equal((await user.api('sites/site1', 'PUT', { domain: 'shop.example, other.example' })).status, 403);
  assert.equal((await a.c.ok('sites/site1')).domain, 'shop.example');
  await a.c.ok('sites/site1', 'PUT', { domain: 'new.example' });
  await user.ok('sites/site1', 'PUT', { timezone: 'UTC' });
  assert.equal((await user.ok('sites/site1')).domain, 'new.example');
});

test('升级前删除的站点即使编号被复用，恢复旧归档也不会把明细交给新站', async t => {
  const { monthOf } = await import('../src/util.mjs');
  const { UA } = await import('./helper.mjs');
  const a = await serve(t), ts = Date.now() - 150 * 864e5;
  const second = { pid: 'keep', domain: 'keep.example' };
  addSite(a, second);
  for (const site of a.engine.sites.values()) a.engine.hit(site, { ts, ip: '203.0.113.9', ua: UA.gpt, bot: a.engine.catalog.match(UA.gpt), path: '/old', status: 200, bytes: 1 });
  a.engine.flush();
  await a.maintainer.rotate(Date.now());
  await a.c.ok('sites/keep', 'DELETE');
  a.store.setKv('maxDeletedSiteId', null); // 模拟旧版本没有记录已删除的编号。
  const { pid } = await a.c.ok('sites', 'POST', { name: '新站', domain: 'new.example' });
  await a.c.ok('system/restore', 'POST', { name: 'raw-' + monthOf(ts) });
  const count = id => a.store.get('SELECT count(*) n FROM ' + a.store.src('hit', ts - 1000, ts + 1000) + ' WHERE site=?', id).n;
  assert.equal(count(a.site.id), 1);
  assert.equal(count(a.engine.byPid.get(pid).id), 0);
});

test('同名重建不会复用账号，多个站点管理员之间的会话和权限相互隔离', async t => {
  const a = await serve(t);
  addSite(a, { pid: 'two', domain: 'two.example' });
  const { id } = await create(a), first = await login(a);
  const data = { ...credentials, username: '站点维护', sites: ['two'] };
  const second = await a.c.ok('users', 'POST', data), other = await login(a, data);
  assert.deepEqual(await pids(first), ['site1']);
  assert.deepEqual(await pids(other), ['two']);
  const wrong = new Client(a.port);
  wrong.cookie = first.cookie.replace('=' + id + '.', '=' + second.id + '.');
  assert.equal((await wrong.api('sites')).status, 401);
  const devices = (await other.ok('account')).sessions;
  assert.equal(devices.length, 1);
  await first.ok('sessions/' + devices[0].id, 'DELETE');
  await a.c.ok('users/' + id, 'DELETE');
  assert.ok((await create(a)).id > second.id);
  assert.equal((await first.api('sites')).status, 401);
  assert.deepEqual(await pids(other), ['two']);
  await a.auth.setPassword('another-admin-password');
  assert.equal((await a.c.api('sites')).status, 401);
  assert.deepEqual(await pids(other), ['two']);
});
