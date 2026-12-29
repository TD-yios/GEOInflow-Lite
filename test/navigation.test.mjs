import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// 只记录外壳和报表节点，在请求未完成时检查用户正在看的那一页。
function dashboard() {
  const location = {}, document = { documentElement: { dataset: {} }, addEventListener() {} };
  function h(tag, props, ...children) {
    return {
      tag, props, children, dataset: { pid: props?.['data-pid'] }, classList: { contains: () => false, add() {}, remove() {} },
      className: props?.class, textContent: typeof props === 'string' ? props : '',
      setAttribute(k, v) { this[k] = v; }, removeAttribute(k) { delete this[k]; },
      get isConnected() { return root.contains(this); },
      replaceChildren(...next) { this.children = next; },
      insertBefore(node, target) {
        this.children = this.children.filter(child => child !== node);
        this.children.splice(target == null ? this.children.length : this.children.indexOf(target), 0, node);
      },
      contains(node) { return this === node || this.children.some(c => c?.contains?.(node)); },
      focus() {}, scrollIntoView() {}, querySelectorAll() { return []; },
      querySelector(selector) {
        for (const child of this.children.flat()) {
          if (!child?.tag) continue;
          if (child.tag === selector || child.className?.split(' ').includes(selector.slice(1))) return child;
          const match = child.querySelector(selector);
          if (match) return match;
        }
        return null;
      }
    };
  }
  const root = h('div');
  document.getElementById = () => root;
  const pages = Object.fromEntries(['overview','realtime','sources','pages','audience','goals','retention','visits',
    'crawlers','crawled','referrals','hits','audit','install','settings'].map(title => [title, {
    title, load: async () => title, render: value => h('article', value)
  }]));
  const GI = {
    h, pages, icon: h, logo: h, toast() {}, sheet: (...rows) => h('div', {}, ...rows), empty: h,
    keepFocus: (_, run) => run(), closePop() {}, closeLayers() {}, mock: async () => ({})
  };
  const env = {
    window: { GI }, document, location, addEventListener() {}, URLSearchParams,
    localStorage: { getItem() {} }, matchMedia: () => ({ addEventListener() {} }),
    clearTimeout, clearInterval, setInterval() {}, scrollY: 0, scrollTo(x, y) { env.scrollY = y; }
  };
  vm.runInNewContext(fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8'), env);
  Object.assign(GI.state, { me: 'admin', sites: [{ pid: 'a' }, { pid: 'b' }] });
  const go = (page, site = 'a') => { location.hash = '#/s/' + site + '/' + page; return GI.route(); };
  const main = () => root.children[0].children[1];
  return { GI, env, go, pages, view: () => main().children.find(el => el.className === 'view'), title: () => main().children[0].children[1].textContent };
}

async function homeList() {
  const { GI, env } = dashboard(), root = env.document.getElementById();
  env.history = { replaceState(state) { this.state = state; } };
  const ui = { window: {}, document: { addEventListener() {} } };
  vm.runInNewContext(fs.readFileSync(new URL('../public/js/ui.js', import.meta.url), 'utf8'), ui);
  Object.assign(GI, { C: { sparkFlow: () => null }, F: ui.window.GI.F });
  vm.runInNewContext(fs.readFileSync(new URL('../public/js/pages/system.js', import.meta.url), 'utf8'), env);
  const sites = Array.from({ length: 11 }, (_, i) => ({
    pid: 's' + i, name: '站点' + i, today: { uv: i, pv: 15, ai: 6, aiRef: 0 }, uv: 20 + i, pv: 40, ai: 30, aiRef: 2,
    prev: { uv: 60 - i, pv: 70, ai: 24, aiRef: 0, today: { uv: 11 - i, pv: 12, ai: null, aiRef: 3 } }
  }));
  const writes = [];
  GI.api.get = async () => sites;
  GI.saveSiteOrder = ids => writes.push([...ids]);
  await GI.sitesPage(root);
  const list = root.querySelector('.site-rows'), head = root.querySelector('.site-head');
  const periods = el => el.children.flat().filter(c => c?.className?.includes('site-period'));
  const ranks = () => list.children.map(row => +row.querySelector('.site-rank').textContent);
  const [, prev, next] = root.querySelector('.site-pager').children;
  return { GI, root, list, head, periods, sites, writes, ranks, prev, next };
}

test('首页每页十个站点，排序 ID 连续，跨页移动后保存全部站点', async () => {
  const { GI, root, list, head, periods, sites, writes, ranks, prev, next } = await homeList();
  assert.deepEqual(periods(head).map(group => group.children[0].children[0]), ['今日', '近7天']);
  for (const group of periods(head)) {
    assert.deepEqual(group.children.flat().slice(1).map(c => c.children[0]), ['访客', '浏览量', 'AI 抓取', 'AI 引荐']);
  }
  const values = row => periods(row.querySelector('a')).map(group => group.children.flat().slice(1).map(c => +c.querySelector('b').children[0]));
  assert.deepEqual(values(list.children[0]), [[0, 15, 6, 0], [20, 40, 30, 2]]);
  const before = periods(list.children[0].querySelector('a')).map(group => group.children.flat().slice(1).map(c => c.querySelector('.site-previous').children[0]));
  assert.deepEqual(before, [['11', '12', '–', '3'], ['60', '70', '24', '0']]);
  assert.deepEqual(ranks(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.ok(prev.disabled && !next.disabled);
  next.props.onclick();
  assert.deepEqual(ranks(), [11]);
  assert.ok(!prev.disabled && next.disabled);
  const row = list.children[0], grip = row.querySelector('.site-grip');
  grip.props.onkeydown({ key: 'ArrowUp', currentTarget: { parentElement: row, focus() {} }, preventDefault() {} });
  assert.equal(list.children[9], row);
  assert.equal(root.querySelector('.site-head'), head);
  assert.deepEqual(values(row), [[10, 15, 6, 0], [30, 40, 30, 2]]);
  assert.equal(ranks()[9], 10);
  assert.deepEqual(writes, [[...sites.slice(0, 9), sites[10], sites[9]].map(s => s.pid)]);
  next.props.onclick();
  assert.deepEqual(ranks(), [11]);
  assert.equal(list.children[0].dataset.pid, 's9');
  sites.pop();
  await GI.sitesPage(root);
  assert.equal(root.querySelector('.site-pager'), null);
  assert.equal(root.querySelector('.site-rows').children.length, 10);
});

test('首页分别对比今日和近 7 天的各项指标，区分涨跌、持平、零基数和数据缺失', async () => {
  const { GI, root, sites, periods } = await homeList();
  Object.assign(sites[0], {
    today: { uv: 10, pv: 6, ai: 5, aiRef: 0 }, uv: 9, pv: 10001, ai: 0, aiRef: 2,
    prev: { today: { uv: 8, pv: 9, ai: null, aiRef: 3 }, uv: 9, pv: 10000, ai: 0, aiRef: 0 }
  });
  await GI.sitesPage(root);
  const changes = periods(root.querySelector('.site-row')).map(group => group.children.flat().slice(1).map(metric => {
    const d = metric.querySelector('.delta');
    return d ? [d.className, d.children[0]?.tag, d.children.at(-1)] : null;
  }));
  assert.deepEqual(changes, [
    [['delta good', 'arrowUp', '25%'], ['delta bad', 'arrowDown', '33.3%'], null, ['delta bad', 'arrowDown', '100%']],
    [['delta', undefined, '0%'], ['delta good', 'arrowUp', '<0.1%'], ['delta', undefined, '0%'], ['delta good', 'arrowUp', '新增']]
  ]);
});

test('首页指标按全部站点降序、升序、恢复 ID，同值保持手动顺序且不写入账号', async () => {
  const { list, head, periods, writes, ranks, next } = await homeList();
  const [today, week] = periods(head).map(group => group.children.flat().slice(1));
  assert.equal([...today, ...week].filter(b => b.tag === 'button').length, 8);
  next.props.onclick();
  const row = list.children[0], grip = row.querySelector('.site-grip');
  const up = () => grip.props.onkeydown({ key: 'ArrowUp', currentTarget: { parentElement: row, focus() {} }, preventDefault() {} });
  up();
  assert.equal(writes.length, 1);
  today[0].props.onclick();
  assert.equal(today[0]['data-sort'], 'desc');
  assert.deepEqual(ranks(), [10, 11, 9, 8, 7, 6, 5, 4, 3, 2]);
  assert.equal(list.children[0], row);
  assert.equal(grip.disabled, true);
  up();
  next.props.onclick();
  assert.deepEqual(ranks(), [1]);
  today[0].props.onclick();
  assert.equal(today[0]['data-sort'], 'asc');
  assert.deepEqual(ranks(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 11]);
  week[0].props.onclick();
  assert.equal(week[0]['data-sort'], 'desc');
  assert.equal(today[0]['data-sort'], 'none');
  week[1].props.onclick();
  assert.deepEqual(ranks(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  week[0].props.onclick(); week[0].props.onclick(); week[0].props.onclick();
  assert.equal(week[0]['data-sort'], 'none');
  assert.equal(grip.disabled, false);
  assert.deepEqual(list.children.map(x => x.dataset.pid), writes[0].slice(0, 10));
  assert.equal(writes.length, 1);
  up();
  assert.equal(writes.length, 2);
  assert.equal(writes[1][8], row.dataset.pid);
});

test('登录时只迁移可见站点，采用服务端返回顺序，成功后移除本机旧记录', async () => {
  const { GI, env, go } = dashboard(), key = 'gi-site-order:https://stats.example.com/:admin';
  const saved = new Map([[key, JSON.stringify(['c', 'removed', 'a'])]]);
  env.localStorage = { getItem: k => saved.get(k), removeItem: k => saved.delete(k) };
  const sites = ['b', 'c', 'a'].map(pid => ({ pid }));
  GI.state.me = null;
  GI.api.get = async path => path === 'me' ? { user: 'admin', role: 'admin' } : sites;
  const writes = [];
  GI.api.put = async (path, data) => { writes.push([path, data.username, data.sites.join(''), data.importOnly]); return sites; };
  await go('overview');
  assert.deepEqual(writes, [['account/site-order', 'admin', 'cab', true]]);
  assert.equal(GI.state.sites, sites);
  assert.equal(saved.has(key), false);
});

test('连续排序按顺序写入，读取等待最后一次保存，退出账号后丢弃排队操作', async () => {
  const { GI } = dashboard(), first = Promise.withResolvers(), entered = Promise.withResolvers(), writes = [];
  GI.api.put = async (_, data) => {
    writes.push(data.sites.join(''));
    if (writes.length === 1) { entered.resolve(); await first.promise; }
    return data.sites.map(pid => ({ pid }));
  };
  GI.api.get = async () => GI.state.sites.map(s => s.pid).join('');
  GI.saveSiteOrder(['b', 'a']);
  await entered.promise;
  GI.saveSiteOrder(['a', 'b']);
  const result = GI.loadSites();
  assert.deepEqual(writes, ['ba']);
  first.resolve();
  assert.equal(await result, 'ab');
  const old = GI.saveSiteOrder(['b', 'a']);
  GI.state.me = 'editor';
  await old;
  assert.deepEqual(writes, ['ba', 'ab']);
});

test('切页保留标题、内容和滚动位置，只有最后一次请求能提交', async () => {
  const { GI, go, pages, view, title, env } = dashboard();
  await go('overview');
  const old = view().children[0], first = Promise.withResolvers(), last = Promise.withResolvers();
  assert.equal(old.textContent, 'overview');
  env.scrollY = 320;
  pages.sources.load = () => first.promise;
  pages.pages.load = () => last.promise;
  const slow = go('sources');
  assert.ok(view().children[0] === old, '等待接口时不能清空原报表');
  assert.equal(title(), 'overview');
  assert.equal(env.scrollY, 320);
  assert.equal(GI.isActive(old), false, '切页期间停止旧页的局部刷新');
  const latest = go('pages');
  first.resolve('过期结果'); await slow;
  assert.ok(view().children[0] === old);
  assert.equal(view().inert, true);
  last.resolve('新结果'); await latest;
  assert.equal(title(), 'pages');
  assert.equal(view().children[0].textContent, '新结果');
  assert.equal(GI.isActive(view().children[0]), true);
  assert.equal(GI.isActive(old), false);
  assert.equal(view().inert, false);
  assert.equal(env.scrollY, 0);
});

test('切换站点和首次加载用占位，慢请求出错后能重试，刷新保持位置', async () => {
  const { GI, go, pages, view, env } = dashboard();
  const req = Promise.withResolvers();
  pages.overview.load = () => req.promise;
  const pending = go('overview');
  assert.ok(view().children.length, '首次加载内容区应有占位');
  req.resolve('站点 A'); await pending;
  const old = view().children[0], next = Promise.withResolvers();
  pages.overview.load = () => next.promise;
  const swap = go('overview', 'b');
  assert.ok(view().children.length && view().children[0] !== old);
  next.reject(new Error('网络异常')); await swap;
  assert.equal(view().inert, false);
  assert.equal(view().children[0].tag, 'div');
  pages.overview.load = async () => '站点 B';
  await GI.reload();
  assert.equal(view().children[0].textContent, '站点 B');
  env.scrollY = 150;
  await go('overview?r=7d', 'b');
  assert.equal(env.scrollY, 150);
});

test('分享链接快速切换，晚返回的旧站点信息不能覆盖新请求', async () => {
  const { GI, env, view } = dashboard();
  const a = Promise.withResolvers(), b = Promise.withResolvers();
  GI.mock = async (_, path) => path === 'share' ? (GI.state.share === 'a' ? a : b).promise : {};
  const open = key => { env.location.hash = '#/share/' + key + '/overview'; return GI.route(); };
  const first = open('a'), last = open('b');
  b.resolve({ site: { pid: 'b' } }); await last;
  const report = view().children[0];
  a.resolve({ site: { pid: 'a' } }); await first;
  assert.equal(GI.state.site.pid, 'b');
  assert.ok(view().children[0] === report);
});

test('撤销当前站点后，终止旧页面渲染并返回站点列表', async () => {
  const { GI, env, go, pages } = dashboard();
  Object.assign(GI.state, { me: 'editor', role: 'site_admin' });
  await go('settings');
  GI.mock = null;
  env.fetch = async () => ({ ok: false, status: 403, headers: { get: () => 'application/json' }, json: async () => ({ error: '没有此站点的访问权限' }) });
  pages.overview.load = () => GI.api.get('r/overview?site=a');
  await go('overview');
  assert.equal(env.location.hash, '#/sites');
  assert.equal(GI.state.site, null);
  assert.equal(GI.state.sites.length, 0);
});

test('旧站点延迟返回的权限错误不会打断当前站点编辑', async () => {
  const { GI, env, go, view } = dashboard(), late = Promise.withResolvers();
  Object.assign(GI.state, { me: 'editor', role: 'site_admin' });
  await go('overview');
  GI.mock = null;
  env.fetch = () => late.promise;
  const pending = GI.api.get('r/overview?site=a');
  await go('settings', 'b');
  const form = view();
  late.resolve({ ok: false, status: 403, headers: { get: () => 'application/json' }, json: async () => ({ error: '权限已变更' }) });
  await assert.rejects(pending, { code: 403 });
  assert.equal(env.location.hash, '#/s/b/settings');
  assert.equal(GI.state.site.pid, 'b');
  assert.equal(view(), form);
});
