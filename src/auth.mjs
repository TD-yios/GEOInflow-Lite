// 系统管理员沿用原密码，站点管理员按账号单独授权。
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { parseUa } from './ua.mjs';
import { sha, token } from './util.mjs';
const scrypt = promisify(crypto.scrypt), P = { N: 16384, r: 8, p: 1 }, TTL = 30 * 864e5, hex = s => sha(s).toString('hex');
export const hashPw = async pw => { const s = crypto.randomBytes(16); return `${s.toString('hex')}:${(await scrypt(pw, s, 32, P)).toString('hex')}`; };
export const checkPw = async (pw, h) => { const [s, k] = String(h).split(':'), a = await scrypt(String(pw), Buffer.from(s, 'hex'), 32, P), b = Buffer.from(k, 'hex'); return a.length === b.length && crypto.timingSafeEqual(a, b); };

const error = (status, message) => Object.assign(new Error(message), { status });
const usernameOf = x => typeof x === 'string' ? x.normalize('NFKC').trim() : '';
const userKey = id => 'siteUser:' + id;
const orderKey = id => 'siteOrder:' + (id ?? 'admin');
const nameKey = name => 'siteUsername:' + name.toLowerCase();
// 管理员沿用原来的摘要。站点会话使用独立前缀，旧版本回滚时无法将其识别为管理员。
const sessionPrefix = id => id === null ? '' : 'site:' + id + ':';
const sessionPattern = id => id === null ? '[0-9a-f]*' : sessionPrefix(id) + '*';
const passwordHash = pw => {
  if (typeof pw !== 'string' || pw.length < 8) throw error(400, '密码至少 8 位');
  return hashPw(pw);
};

export class Auth {
  constructor(store) { this.s = store; this.fail = new Map(); this.code = null; this.seen = new Map(); }
  get ready() { return !!this.s.kv('password'); }
  /** 首次设置用的安装码：重启后保持不变，直到完成设置 */
  setupCode() { let c = this.s.kv('setupCode'); if (!c) this.s.setKv('setupCode', c = Array.from(crypto.randomBytes(8), b => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[b % 31]).join('').replace(/^(.{4})/, '$1-')); return c; }
  sameCode(c) { const a = Buffer.from(hex(String(c || '').trim().toUpperCase())), b = Buffer.from(hex(this.setupCode())); return crypto.timingSafeEqual(a, b); }
  async setPassword(pw) {
    const hash = await passwordHash(pw);
    this.s.tx(() => { this.s.setKv('password', hash); this.closeAll(null); });
  }

  users() {
    return this.s.all("SELECT v FROM kv WHERE k GLOB 'siteUser:*'").map(row => {
      const { id, username, sites } = JSON.parse(row.v);
      return { id, username, role: 'site_admin', sites };
    }).sort((a, b) => a.id - b.id);
  }
  async saveUser({ username, password, sites, previousSites, role = 'site_admin' }, id, recheck) {
    if (role !== 'site_admin') throw error(400, '只能分配站点管理员角色');
    const creating = id === null, name = usernameOf(username);
    if (creating && !/^[\p{L}\p{N}_.@+-]{1,64}$/u.test(name)) throw error(400, '用户名限 1 到 64 个字，支持中英文、数字和 _ . @ + -');
    if (!Array.isArray(sites) || !sites.length) throw error(400, '请至少选择一个站点');
    const hash = creating || password !== undefined ? await passwordHash(password) : null;
    return this.s.tx(() => {
      recheck();
      const pids = new Set(sites);
      for (const pid of pids) {
        if (typeof pid !== 'string' || !this.s.get('SELECT 1 FROM site WHERE pid=?', pid)) throw error(400, '所选站点不存在，请刷新后重试');
      }
      let user;
      if (creating) {
        if (name.toLowerCase() === 'admin' || this.s.kv(nameKey(name))) throw error(409, '用户名已存在');
        id = this.s.kv('lastSiteUserId', 0) + 1;
        this.s.setKv('lastSiteUserId', id);
        this.s.setKv(nameKey(name), id);
        user = { id, username: name, password: hash };
      } else {
        user = this.s.kv(userKey(id));
        if (!user) throw error(404, '用户不存在');
        if (username !== undefined && name !== user.username) throw error(400, '用户名不能修改');
        // 防止另一窗口刚撤销的站点被旧表单重新勾回。
        if (previousSites !== undefined) {
          const current = new Set(user.sites);
          if (!Array.isArray(previousSites) || current.size !== previousSites.length || !current.isSubsetOf(new Set(previousSites)))
            throw error(409, '该用户的授权已变更，请刷新后重新编辑');
        }
        if (hash) {
          user.password = hash;
          this.closeAll(id);
        }
      }
      // 新账号从默认顺序开始，避免同名重建后导入原用户的浏览器偏好。
      if (creating) this.s.setKv(orderKey(id), []);
      else this.pruneOrder(id, pid => pids.has(pid));
      this.s.setKv(userKey(id), { ...user, sites: [...pids] });
      return { id };
    });
  }
  deleteUser(id) {
    this.s.tx(() => {
      const user = this.s.kv(userKey(id));
      if (!user) throw error(404, '用户不存在');
      this.closeAll(id);
      this.s.setKv(nameKey(user.username), null);
      this.s.setKv(userKey(id), null);
      this.s.setKv(orderKey(id), null);
    });
  }
  // 与删除站点共用事务。
  detachSite(pid) {
    this.pruneOrder(null, p => p !== pid);
    for (const { id, sites } of this.users()) if (sites.includes(pid)) {
      const key = userKey(id);
      this.pruneOrder(id, p => p !== pid);
      this.s.setKv(key, { ...this.s.kv(key), sites: sites.filter(p => p !== pid) });
    }
  }

  pruneOrder(id, keep) {
    const order = this.s.kv(orderKey(id));
    if (!order) return;
    const next = order.filter(keep);
    if (next.length !== order.length) this.s.setKv(orderKey(id), next);
  }
  // 先按授权得到可见站点，再按偏好排列。未排过序的站点保留原有相对顺序。
  orderedSites(id, sites) {
    const order = this.s.kv(orderKey(id));
    if (!order?.length) return sites;
    const rank = new Map(order.map((pid, i) => [pid, i]));
    return sites.toSorted((a, b) => (rank.get(a.pid) ?? order.length) - (rank.get(b.pid) ?? order.length));
  }
  saveSiteOrder(sess, { username, sites, importOnly = false }, visible) {
    if (username !== sess.username) throw error(409, '登录账号已变化，请刷新页面');
    if (typeof importOnly !== 'boolean' || !Array.isArray(sites) || sites.some(p => typeof p !== 'string') || new Set(sites).size !== sites.length)
      throw error(400, '站点顺序无效');
    const allowed = new Set(visible.map(s => s.pid));
    if (sites.length !== allowed.size || sites.some(pid => !allowed.has(pid))) throw error(409, '站点列表已变化，请重新排序');
    // 在同一次同步操作中判断并写入，多个设备同时升级时只接受第一份旧顺序。
    const key = orderKey(sess.userId);
    if (!importOnly || this.s.kv(key) === null) this.s.setKv(key, sites);
  }

  /** 同一来源连续失败后逐次加长等待，全局另有上限防止分布式尝试 */
  guard(ip) { const now = Date.now(); for (const k of [ip, '*']) { const f = this.fail.get(k); if (f && f.until > now) throw Object.assign(new Error(`尝试次数过多，请 ${Math.ceil((f.until - now) / 1000)} 秒后再试`), { status: 429 }); } }
  miss(ip) { const now = Date.now(); if (this.fail.size > 10000) this.fail.clear(); for (const [k, free] of [[ip, 4], ['*', 60]]) { const f = this.fail.get(k) || { n: 0, until: 0, at: now }; if (now - f.at > 9e5) f.n = 0; f.n++; f.at = now; if (f.n > free) f.until = now + Math.min(k === '*' ? 2e4 : 9e5, 2 ** Math.min(20, f.n - free) * 1000); this.fail.set(k, f); } }
  password(userId) {
    return userId === null ? this.s.kv('password') : this.s.kv(userKey(userId))?.password;
  }
  async login(pw, ip, ua, username = 'admin') {
    this.guard(ip);
    const name = usernameOf(username), admin = name.toLowerCase() === 'admin';
    const user = admin ? { id: null, password: this.password(null) } : this.s.kv(userKey(this.s.kv(nameKey(name))));
    // 未知账号也执行口令校验。校验期间若已重置密码或删除账号，旧凭据失效。
    const valid = this.ready && typeof pw === 'string' && await checkPw(pw, user?.password || this.password(null));
    if (!valid || !user || this.password(user.id) !== user.password) { this.miss(ip); throw error(400, '用户名或密码不正确'); }
    this.fail.delete(ip);
    return this.open(ua, user.id);
  }
  open(ua, userId = null) {
    const t = (userId === null ? '' : userId + '.') + token(32), u = parseUa(ua || ''), now = Date.now();
    const hash = sessionPrefix(userId) + hex(t);
    this.s.run('INSERT INTO session(hash,device,created,seen) VALUES(?,?,?,?)', hash, `${u.browser} · ${u.os}`, now, now);
    this.s.run('DELETE FROM session WHERE seen<?', now - TTL);
    return t;
  }
  session(t) {
    if (!t) return null;
    // 账号编号仅用于定位会话。摘要覆盖完整凭据，替换编号也会让凭据失效。
    const match = /^(\d+)\./.exec(t), userId = match ? Number(match[1]) : null;
    const hash = sessionPrefix(userId) + hex(t), now = Date.now();
    const r = this.s.get('SELECT id,seen FROM session WHERE hash=?', hash);
    if (!r || now - r.seen > TTL) return null;
    const username = userId === null ? 'admin' : this.s.kv(userKey(userId))?.username;
    if (!username) return null;
    if (now - r.seen > 6e4) this.s.run('UPDATE session SET seen=? WHERE id=?', now, r.id);
    return { id: r.id, hash, userId, username, role: userId === null ? 'admin' : 'site_admin' };
  }
  sites(userId) {
    return new Set(this.s.kv(userKey(userId))?.sites);
  }
  list(sess) {
    return this.s.all('SELECT id,device,seen FROM session WHERE hash GLOB ? ORDER BY seen DESC', sessionPattern(sess.userId)).map(x => ({ ...x, current: x.id === sess.id }));
  }
  close(sess, id = sess.id) { this.s.run('DELETE FROM session WHERE id=? AND hash GLOB ?', id, sessionPattern(sess.userId)); }
  closeAll(userId, except = 0) { this.s.run('DELETE FROM session WHERE hash GLOB ? AND id<>?', sessionPattern(userId), except); }
  async changePassword(sess, { old, next }, ip) {
    this.guard(ip);
    const hash = this.password(sess.userId);
    if (!hash || typeof old !== 'string' || !(await checkPw(old, hash))) { this.miss(ip); throw error(400, '当前密码不正确'); }
    const updated = await passwordHash(next);
    this.s.tx(() => {
      if (hash !== this.password(sess.userId) || !this.s.get('SELECT 1 FROM session WHERE id=? AND hash=?', sess.id, sess.hash)) throw error(401, '请重新登录');
      if (sess.userId === null) this.s.setKv('password', updated);
      else {
        const key = userKey(sess.userId);
        this.s.setKv(key, { ...this.s.kv(key), password: updated });
      }
      this.closeAll(sess.userId, sess.id);
    });
  }
  newToken() { const t = 'gi_' + token(30); this.s.setKv('token', { h: hex(t), at: Date.now() }); return t; }
  bearer(t) { const k = this.s.kv('token'); return !!k && crypto.timingSafeEqual(Buffer.from(k.h), Buffer.from(hex(t))); }
}
