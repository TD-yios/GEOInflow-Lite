import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Parser } from '../src/logs.mjs';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { UA, assert, combined, serve, sleep, start, tmp, until } from './helper.mjs';

const run = promisify(execFile), now = Date.now(), L = (i, o = {}) => combined(now - 36e5 + i * 1000, { path: '/p' + (i % 7), ...o }) + '\n', many = (a, b, o) => Array.from({ length: b - a }, (_, i) => L(a + i, o)).join('');
const hits = async a => { a.engine.flush(); return (await a.c.ok('r/crawlers?site=site1&r=7d&_=' + Math.random())).kpi.hits.v; }, count = a => { a.engine.flush(); return a.store.get('SELECT sum(hits) n FROM h_bot').n || 0; };

test('本机日志：读入已有内容、持续追加、半行等待、改名轮转、清空重写', async t => {
  const a = await serve(t), f = path.join(tmp(t), 'access.log'); fs.writeFileSync(f, many(0, 50)); assert.match((await a.c.ok('sites/site1/logs', 'POST', { path: f })).message, /combined/); await until(() => count(a) === 50);
  const half = L(50); fs.appendFileSync(f, many(51, 60) + half.slice(0, 40)); await a.logs.tick(); assert.equal(count(a), 59); fs.appendFileSync(f, half.slice(40)); await a.logs.tick(); assert.equal(count(a), 60);
  fs.appendFileSync(f, many(60, 65)); fs.renameSync(f, f + '.1'); fs.writeFileSync(f, many(65, 70)); await a.logs.tick(); await a.logs.tick(); assert.equal(count(a), 70); // 轮转前未读完的 5 行也在
  fs.truncateSync(f, 0); await a.logs.tick(); fs.appendFileSync(f, many(70, 73)); await a.logs.tick(); assert.equal(count(a), 73);
  assert.equal((await a.c.api('sites/site1/logs', 'POST', { path: f })).status >= 400, true); assert.equal((await a.c.api('sites/site1/logs', 'POST', { path: '/no/such.log' })).status >= 400, true);
});

test('停机期间的日志在重启后补读，且不重复；停机时发生轮转也能接上', async t => {
  const dir = tmp(t), f = path.join(tmp(t), 'access.log'); fs.writeFileSync(f, many(0, 30)); let a = await serve(t, { dir }); await a.c.ok('sites/site1/logs', 'POST', { path: f }); await until(() => count(a) === 30); await a.close();
  fs.appendFileSync(f, many(30, 40)); a = await serve(t, { dir }); await until(() => count(a) >= 40); await a.logs.tick(); assert.equal(count(a), 40); await a.close();
  fs.appendFileSync(f, many(40, 45)); fs.renameSync(f, f + '.1'); fs.writeFileSync(f, many(45, 50)); a = await serve(t, { dir }); await until(() => count(a) >= 50); assert.equal(count(a), 50);
});

test('上传历史日志：支持 gzip，与已统计时段重叠的部分自动跳过', async t => {
  const a = await serve(t), up = async (n, b) => { const r = await a.c.raw('/api/sites/site1/import?name=' + n, { method: 'POST', body: b, headers: { 'X-GI': '1' } }); return { status: r.status, j: await r.json() }; };
  let r = await up('a.log.gz', zlib.gzipSync(many(0, 100))); assert.deepEqual([r.j.lines, r.j.bots, r.j.skipped], [100, 100, 0]); r = await up('b.log', Buffer.from(many(50, 150))); assert.equal(r.j.skipped, 50); assert.equal(await hits(a), 150);
  r = await up('bad.txt', Buffer.from('hello\nworld\n')); assert.equal(r.status >= 400, true); assert.match(r.j.error, /没有识别出/); assert.equal(await hits(a), 150);
});

test('其他域名的日志行不计入；经过反向代理时取真实 IP', async t => {
  const a = await serve(t); const j = o => JSON.stringify({ time_iso8601: new Date(now - 1000).toISOString(), request: 'GET /x HTTP/1.1', status: 200, http_user_agent: UA.gpt, remote_addr: '10.0.0.2', ...o }) + '\n', r = await a.c.raw('/api/sites/site1/import?name=x', { method: 'POST', body: j({ host: 'other.example' }) + j({ host: 'www.shop.example', http_x_forwarded_for: '203.0.113.9, 10.0.0.2' }), headers: { 'X-GI': '1' } }); assert.equal((await r.json()).otherHost, 1);
  assert.deepEqual((await a.c.ok('r/hits?site=site1&r=7d')).rows.map(x => x.ip), ['203.0.113.9']);
});

test('用日志统计人类访问：开启后计入，机器人与资源除外', async t => {
  const a = await serve(t, { opt: { humanFromLog: true } }), b = [L(1, { ua: UA.chrome, path: '/', ip: '203.0.113.5', ref: 'https://www.baidu.com/' }), L(2, { ua: UA.chrome, path: '/a.css', ip: '203.0.113.5' }), L(3, { ua: UA.chrome, path: '/b', ip: '203.0.113.5', ref: 'https://shop.example/' }), L(4)].join('');
  await a.c.raw('/api/sites/site1/import?name=h', { method: 'POST', body: b, headers: { 'X-GI': '1' } }); const o = await a.c.ok('r/overview?site=site1&r=7d'); assert.deepEqual([o.kpi.uv.v, o.kpi.pv.v, o.kpi.visits.v, o.kpi.ai.v], [1, 2, 1, 1]); assert.equal((await a.c.send({ s: 'site1', t: 'v', u: 'https://shop.example/' })).headers.get('x-gi'), 'log');
});

test('远程传送：重复发送与错位偏移不会重复计数，密钥错误被拒绝', async t => {
  const a = await serve(t), u = o => `/log?k=gi_key_site1&n=web1&i=7${o}`, buf = Buffer.from(many(0, 20)), P = (o, b) => a.c.raw(u('&o=' + o), { method: 'POST', body: b }).then(r => r.text()); assert.equal(await (await a.c.raw(u(''))).text(), '0'); assert.equal(await P(0, buf), String(buf.length)); assert.equal(await P(0, buf), String(buf.length)); assert.equal(await P(5, buf), String(buf.length)); assert.equal(count(a), 20);
  assert.equal((await a.c.raw('/log?k=nope&n=x&i=1')).status, 403); assert.equal((await a.c.raw('/b?k=nope', { method: 'POST', body: [] })).status, 403);
});

const noCurl = await promisify(execFile)('curl', ['--version']).then(() => false, () => '这台机器没有 curl');
test('传送脚本 agent.sh：真实执行一次，断开后续传，轮转后补齐', { skip: noCurl }, async t => {
  const a = await serve(t), d = tmp(t), f = path.join(d, 'access.log'), sh = path.join(d, 'agent.sh'); fs.writeFileSync(sh, await (await a.c.raw('/agent.sh')).text()); assert.ok(fs.readFileSync(sh, 'utf8').includes(a.c.at)); const args = ['--key', 'gi_key_site1', '--log', f, '--name', 'web1'];
  fs.writeFileSync(f, many(0, 3000)); await run('/bin/sh', [sh, '--once', ...args]); assert.equal(count(a), 3000); await run('/bin/sh', [sh, '--once', ...args]); assert.equal(count(a), 3000); fs.appendFileSync(f, many(3000, 3010)); await run('/bin/sh', [sh, '--once', ...args]); assert.equal(count(a), 3010);
  await assert.rejects(run('/bin/sh', [sh, '--key', 'bad', '--log', f])); await assert.rejects(run('/bin/sh', [sh, '--key', 'x; touch /tmp/x', '--log', f]));
  const p = spawn('/bin/sh', [sh, '--run', ...args], { stdio: 'ignore' }); t.after(() => p.kill()); await sleep(1200); fs.appendFileSync(f, many(3010, 3015)); fs.renameSync(f, f + '.1'); fs.writeFileSync(f, many(3015, 3020)); await until(() => count(a) === 3020, 15000);
});

test('Worker 代码：目录里的每个 AI 标识都会上报，普通访客不上报，页面响应原样返回', async t => {
  const a = await serve(t), code = (await a.c.ok('sites/site1/install')).worker.replaceAll('{{BASE}}', a.c.at), real = globalThis.fetch, sent = []; t.after(() => { globalThis.fetch = real; }); const mod = (await import('data:text/javascript,' + encodeURIComponent(code))).default; globalThis.fetch = (u, o) => { if (typeof u === 'string' && u.includes('/b?')) { const p = real(u, o); sent.push(p); return p; } return Promise.resolve(new Response('页面', { status: 200 })); };
  const go = async ua => { const w = [], r = await mod.fetch(new Request('https://shop.example/x?a=1', { headers: { 'user-agent': ua, 'cf-connecting-ip': '203.0.113.9' } }), {}, { waitUntil: p => w.push(p) }); assert.equal(await r.text(), '页面'); await Promise.all(w); return w.length; };
  const ai = a.engine.catalog.bots.filter(b => b.ai && b.ua); for (const b of ai) assert.equal(await go(`Mozilla/5.0 (compatible; ${b.ua}/1.0)`), 1, b.name); for (const ua of [UA.chrome, UA.iphone]) assert.equal(await go(ua), 0); for (const p of sent) assert.ok((await p).ok); globalThis.fetch = real; assert.equal(count(a), ai.length);
});

test('批量上报：Cloudflare Worker 与程序接入', async t => {
  const a = await serve(t), r = await a.c.raw('/b?k=gi_key_site1&n=worker', { method: 'POST', body: [{ ts: now, host: 'shop.example', ip: '203.0.113.9', method: 'GET', path: '/w', status: 200, ua: UA.gpt }, { path: '', status: 0 }, 'x'] }); assert.ok(r.ok); assert.equal(count(a), 1);
  await a.c.raw('/b?k=gi_key_site1', { method: 'POST', body: { ts: now, path: '/op', status: 200, ua: UA.chrome, sig: '"https://chatgpt.com"' } }); assert.equal(count(a), 2); // 带签名头的 AI 代理使用普通浏览器标识
});

test('附件标记区分阅读器自动加载与主动访问，额外格式仅在明确标记时生效', async t => {
  const a = await serve(t, { opt: { documentsFromLog: true, keepQuery: ['talk', 'type'] } });
  const row = (path, mime, flag, st = 200, range = '-') =>
    combined(now - 30000, { path, st, ua: UA.chrome }) + ` gi_type="${mime}" gi_range="${range}" gi_dnt="-" gi_gpc="-" gi_purpose="-"` +
    (flag === undefined ? '' : ` gi_attachment="${flag}"`) + '\n';
  const pdf = 'application/pdf', zip = 'application/zip', pptx = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  const source = '/api/download.php?talk=demo', download = source + '&type=pdf';
  const lines = [
    row('/reader-preview.pdf', pdf, 0), row('/print.pdf', pdf, 0, 206, 'bytes 0-99/1000'),
    row('/direct.pdf', pdf, 1), row('/direct.pdf', pdf, 1, 206, 'bytes 0-99/1000'),
    row('/ignored.zip', zip), row('/other.zip', zip, 0), row('/fake.pdf', 'text/html', 1),
    row('/raw.zip', zip, 1), row('/denied.zip', zip, 1, 403), row('/later.zip', zip, 1, 206, 'bytes 100-199/1000'),
    row('/private.zip', zip, 1).replace('gi_gpc="-"', 'gi_gpc="1"'),
    row('/prefetch.pptx', pptx, 1).replace('gi_purpose="-"', 'gi_purpose="prefetch"'),
    row('/sheet.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 1),
    row(source, pptx, 1), row(download, pdf, 1), row('/unknown.pdf', 'application/octet-stream', 1)
  ].join('');
  const r = await a.c.raw('/log?k=gi_key_site1&n=files&i=9&o=0', { method: 'POST', body: lines });
  assert.equal(Number(await r.text()), Buffer.byteLength(lines));
  assert.equal((await a.c.send({ s: 'site1', t: 'v', i: 'r', u: 'https://shop.example/reader?talk=demo' })).headers.get('x-gi'), 'ok');
  a.engine.flush();
  const { pages } = await a.c.ok('r/pages?site=site1&r=7d');
  assert.deepEqual(Object.fromEntries(pages.map(p => [p.path, p.pv])), {
    '/reader?talk=demo': 1, '/direct.pdf': 1, '/raw.zip': 1, '/sheet.xlsx': 1, [source]: 1, [download]: 1
  });
});

test('混合统计按响应类型识别短链，仅脚本统计 HTML，文档分段与日志重传去重', async t => {
  const a = await serve(t), api = 'sites/site1', agent = '/log?k=gi_key_site1&n=mixed&i=7&o=';
  const row = (i, path, mime, st = 200, range = '-', ua = UA.chrome) =>
    combined(now - 60000 + i * 1000, { path, st, ua }) + ` gi_type="${mime}" gi_range="${range}" gi_dnt="-" gi_gpc="-" gi_purpose="-"\n`;
  const push = async (body, off = 0) => Number(await (await a.c.raw(agent + off, { method: 'POST', body })).text());
  const off = await push(row(0, '/before', 'application/pdf'));
  assert.equal((await a.c.ok(api)).documentsFromLog, false);
  await a.c.ok(api, 'PUT', { documentsFromLog: true });
  assert.equal((await a.c.ok(api)).documentsFromLog, true);
  assert.equal((await a.c.ok(api)).humanFromLog, false);
  const pdf = 'application/pdf';
  const b = [
    row(1, '/abc123', pdf), row(2, '/abc123?x=1', pdf, 206, 'bytes 0-49/100'),
    row(3, '/abc123', pdf, 206, 'bytes 50-99/100'), row(4, '/abc123', pdf),
    row(5, '/plain1', 'text/html'), row(6, '/fake.pdf', 'text/html'), L(7, { ua: UA.chrome, path: '/no-mime.pdf' }),
    row(8, '/range1', pdf, 206, 'bytes 0-49/100'), row(9, '/range1', pdf, 206, 'bytes 0-49/100'),
    row(10, '/secret', pdf, 403), row(11, '/botpdf', pdf, 200, '-', UA.gpt),
    row(12, '/check1', pdf).replace('GET ', 'HEAD '), row(13, '/curled', pdf, 200, '-', 'curl/8.5'),
    row(14, '/api123', 'application/msword'), row(15, '/locked', 'text/html; charset=utf-8'),
    row(16, '/silent', pdf).replace('gi_dnt="-"', 'gi_dnt="1"'), row(17, '/deny1', pdf).replace('gi_gpc="-"', 'gi_gpc="1"'),
    row(18, '/prefetch', pdf).replace('gi_purpose="-"', 'gi_purpose="prefetch"'),
    row(19, '/tail', pdf, 206, 'bytes 42-99/100'), row(20, '/abc123', 'Application/PDF; charset=binary'),
    row(21, '/newdoc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  ].join('');
  assert.equal(await push(b, off), off + Buffer.byteLength(b));
  assert.equal(await push(b, off), off + Buffer.byteLength(b));
  assert.equal(a.engine.lastSeen.has('t' + a.site.id), false);
  assert.equal((await a.c.send({ s: 'site1', t: 'v', i: 'v', u: 'https://shop.example/plain1' })).headers.get('x-gi'), 'ok');
  a.engine.flush();
  const pages = (await a.c.ok('r/pages?site=site1&r=7d')).pages;
  assert.deepEqual(Object.fromEntries(pages.map(x => [x.path, x.pv])), { '/abc123': 2, '/range1': 1, '/plain1': 1, '/api123': 1, '/newdoc': 1 });
  assert.equal(count(a), 2); // GPTBot 与 curl 分别记为一次爬虫请求
  assert.equal((await a.c.api(api, 'PUT', { humanFromLog: true, documentsFromLog: true })).status, 400);
  await a.c.ok(api, 'PUT', { humanFromLog: true });
  assert.equal((await a.c.ok(api)).documentsFromLog, false);
});

test('混合统计接入 JSON 日志和批量请求，遵守排除路径和站点边界', async t => {
  const a = await serve(t, { opt: { documentsFromLog: true, exclude: ['/private/*'] } });
  const data = { ts: now - 1000, ua: UA.iphone, ip: '203.0.113.9', status: 200, host: 'shop.example', path: '/word42', sent_http_content_type: 'application/pdf' };
  const input = [data,
    { ...data, path: '/embedded', gi_attachment: 0 },
    { ...data, path: '/invalid', gi_attachment: 'unknown' },
    { ...data, path: '/html2', sent_http_content_type: undefined, response: { headers: { 'Content-Type': ['text/html'] } }, contentType: 'application/pdf' },
    { ...data, path: '/denied', request: { headers: { 'Sec-GPC': ['1'] } } },
    { ...data, path: '/denied2', request: { headers: { DNT: '1' } } },
    { ...data, host: 'other.example', path: '/else' }, { ...data, path: '/private/12' }, { ...data, path: '/html', content_type: 'application/pdf', sent_http_content_type: 'text/html' }];
  const imp = await a.c.raw('/api/sites/site1/import?name=docs', { method: 'POST', headers: { 'X-GI': '1' }, body: input.map(x => JSON.stringify(x)).join('\n') });
  assert.equal((await imp.json()).views, 1);
  await a.c.ok('sites/site1', 'PUT', { name: '重载配置' });
  const r = await a.c.raw('/b?k=gi_key_site1', { method: 'POST', body: [data,
    { ...data, sent_http_content_type: undefined, path: '/word43', response: { headers: { 'content-type': 'application/msword' } } },
    { ...data, path: '/slides', sent_http_content_type: 'application/vnd.ms-powerpoint', gi_attachment: 1 },
    { ...data, path: '/word44', gpc: 1 }] });
  assert.ok(r.ok); a.engine.flush();
  const pages = (await a.c.ok('r/pages?site=site1&r=7d')).pages;
  assert.deepEqual(Object.fromEntries(pages.map(x => [x.path, x.pv])), { '/word42': 1, '/word43': 1, '/slides': 1 });
  await a.c.ok('sites/site1', 'PUT', { documentsFromLog: false });
  a.engine.recover();
  assert.equal(a.engine.lastSeen.has('t' + a.site.id), false);
});

test('文档日志的隐私请求头不会覆盖代理来源或耗时', () => {
  const parser = new Parser(), tail = ' gi_type="application/pdf" gi_range="-" gi_dnt="192.0.2.5" gi_gpc="-" gi_purpose="0.456"';
  const r = parser.line(combined(now) + tail + ' '.repeat(84));
  assert.equal(r.contentType, 'application/pdf');
  assert.equal(r.xff, ''); assert.equal(r.ms, null);
  const original = parser.line(combined(now) + ' "203.0.113.5" 0.123' + tail);
  assert.equal(original.xff, '203.0.113.5'); assert.equal(original.ms, 123);
});

test('站点标题同时补齐历史页面和抓取记录，保留下载参数和流量', async t => {
  const a = await serve(t, { opt: { documentsFromLog: true, keepQuery: ['talk', 'type'] } });
  const endpoint = 'sites/site1/titles', path = '/api/download.php?talk=sample&type=pdf';
  const pages = async (report, site = 'site1') => (await a.c.ok(`r/${report}?site=${site}&r=7d`)).pages;
  const lines = [combined(now, { path, ua: UA.chrome }) + ' gi_type="application/pdf" gi_range="-" gi_dnt="-" gi_gpc="-" gi_purpose="-" gi_attachment="1"',
    combined(now, { path }), combined(now, { path: '/archive/Sample%20Paper.pdf' })].join('\n') + '\n';
  const r = await a.c.raw('/log?k=gi_key_site1&n=attachments&i=14&o=0', { method: 'POST', body: lines });
  assert.equal(Number(await r.text()), Buffer.byteLength(lines));
  a.engine.flush();
  const before = await pages('pages'), bots = await pages('crawled');
  assert.equal(before.find(x => x.path === path).pv, 1);
  assert.equal(bots.find(x => x.path === path).hits, 1);
  const titles = { [path]: '演讲者 · 专题资料', '/archive/Sample Paper.pdf': '文档的正式标题', '/future.zip': '新资料' };
  assert.equal((await a.c.ok(endpoint, 'POST', { titles })).count, 3);
  assert.deepEqual((await a.c.ok(endpoint)).titles, titles);
  for (const [report, old] of [['pages', before], ['crawled', bots]]) {
    const rows = await pages(report);
    assert.deepEqual(rows, old.map(row => ({ ...row, title: titles[row.path] })));
  }
  const other = await a.c.ok('sites', 'POST', { name: '其他站', domain: 'other.example' });
  assert.deepEqual((await a.c.ok(`sites/${other.pid}/titles`)).titles, {});
  for (const bad of [{ [path]: '覆盖', '//else.example/path': '错误' }, { '/other': 1 }, { '/': ' ' }, { '/bad?token=abc': '忽略参数' }]) {
    assert.equal((await a.c.api(endpoint, 'POST', { titles: bad })).status, 400);
  }
  assert.deepEqual((await a.c.ok(endpoint)).titles, titles);
  await a.c.ok(endpoint, 'POST', { titles: { '/archive/Sample Paper.pdf': null } });
  assert.equal((await pages('crawled')).find(row => row.path === '/archive/Sample Paper.pdf').title, 'Sample Paper');
});
