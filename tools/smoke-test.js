'use strict';
/* 天穹后端冒烟测试
 * 用法：node tools/smoke-test.js
 * 会在系统临时目录建独立数据目录，不触碰 data/；需本机已安装 Node 18+。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const os = require('os');
const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.SMOKE_PORT || 8899);
const BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'skyline-smoke-' + process.pid);
const SMOKE_ADMIN = { name: 'SmokeAdmin', password: 'SmokeAdmin123!' };
const SMOKE_TOTP_SECRET = 'JBSWY3DPEHPK3PXP';

function base32Decode(value) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const s = String(value || '').replace(/[\s-]/g, '').replace(/=+$/g, '').toUpperCase();
  let bits = 0, acc = 0;
  const out = [];
  for (const ch of s) {
    const v = alphabet.indexOf(ch);
    if (v < 0) return null;
    acc = (acc << 5) | v;
    bits += 5;
    while (bits >= 8) { out.push((acc >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
function smokeTotp() {
  const step = Math.floor(Date.now() / 30000);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac('sha1', base32Decode(SMOKE_TOTP_SECRET)).update(buf).digest();
  const off = mac[mac.length - 1] & 15;
  const bin = ((mac[off] & 127) << 24) | ((mac[off + 1] & 255) << 16) |
    ((mac[off + 2] & 255) << 8) | (mac[off + 3] & 255);
  return String(bin % 1000000).padStart(6, '0');
}

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else { fail++; failures.push(name); console.log('FAIL  ' + name + (extra === undefined ? '' : '  ' + JSON.stringify(extra))); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function api(method, p, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let j = null;
  try { j = await res.json(); } catch (e) { }
  return { status: res.status, j };
}

function openSSE(token) {
  return new Promise((resolve, reject) => {
    const req = http.get(BASE + '/api/events?token=' + encodeURIComponent(token), res => {
      if (res.statusCode !== 200) return reject(new Error('sse status ' + res.statusCode));
      let buf = '';
      const events = [];
      const waiters = [];
      res.setEncoding('utf8');
      res.on('data', d => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const raw = buf.slice(0, i); buf = buf.slice(i + 2);
          let ev = 'message', data = '';
          for (const line of raw.split('\n')) {
            if (line.startsWith('event: ')) ev = line.slice(7).trim();
            else if (line.startsWith('data: ')) data += line.slice(6);
          }
          if (!data) continue;
          let payload;
          try { payload = JSON.parse(data); } catch (e) { payload = data; }
          const item = { ev, payload };
          events.push(item);
          for (const w of waiters) if (w.ev === ev) { w.done = true; w.resolve(item); }
          for (let k = waiters.length - 1; k >= 0; k--) if (waiters[k].done) waiters.splice(k, 1);
        }
      });
      const handle = {
        res, req, events,
        waitFor(ev, ms) {
          const hit = events.find(e => e.ev === ev);
          if (hit) return Promise.resolve(hit);
          return new Promise(resolve2 => {
            const w = { ev, done: false, resolve: resolve2 };
            waiters.push(w);
            setTimeout(() => { if (!w.done) { w.done = true; resolve2(null); } }, ms);
          });
        },
        close() { try { req.destroy(); } catch (e) { } }
      };
      resolve(handle);
    });
    req.on('error', reject);
  });
}

(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: Object.assign({}, process.env, {
      PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: DATA,
      DEV_ADMIN_NAMES: SMOKE_ADMIN.name, DEV_TOTP_SECRET: SMOKE_TOTP_SECRET,
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = '';
  srv.stdout.on('data', d => { logs += d; });
  srv.stderr.on('data', d => { logs += d; });

  let up = false;
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) { up = true; break; } } catch (e) { }
    await sleep(250);
  }
  if (!up) { console.log(logs); throw new Error('server failed to start'); }

  // ---- 健康检查 / 静态资源 ----
  let r = await api('GET', '/api/health');
  check('GET /api/health 200 且 ok=true', r.status === 200 && r.j && r.j.ok === true && r.j.service === 'skyline-backend', r);
  const page = await fetch(BASE + '/');
  const html = await page.text();
  check('GET / 返回游戏页面', page.status === 200 && html.includes('天穹') && html.length > 1000000, { status: page.status, len: html.length });
  r = await api('GET', '/server.js');
  check('静态目录不暴露 server.js', r.status === 404, r.status);
  r = await api('GET', '/data/skyline-db.json');
  check('静态目录不暴露 data/skyline-db.json', r.status === 404, r.status);
  r = await api('GET', '/api/nope');
  check('未登录访问未知 /api 路由先返回 401（鉴权优先）', r.status === 401 && r.j.code === 'NO_SESSION', r);

  // ---- 注册 / 登录 ----
  const A = { name: '测试甲A1', password: 'abc123' };
  const B = { name: '测试乙B2', password: 'abc123' };
  r = await api('POST', '/api/auth/register', A);
  check('注册 A 成功并返回 token', r.status === 200 && r.j.ok && r.j.token && r.j.account.name === A.name, r);
  const tokenA = r.j && r.j.token;
  check('注册返回 snapshot 与 12 小时有效期', !!(r.j && r.j.snapshot && r.j.snapshot.account) && r.j.account.remaining > 11 * 3600 * 1000, r.j && r.j.account);

  r = await api('POST', '/api/auth/register', A);
  check('重复 ID 注册被拒 409 NAME_TAKEN', r.status === 409 && r.j.code === 'NAME_TAKEN', r);
  r = await api('POST', '/api/auth/register', { name: '测试丙C3', password: '123456' });
  check('纯数字密码被拒 400 BAD_PASSWORD', r.status === 400 && r.j.code === 'BAD_PASSWORD', r);
  r = await api('POST', '/api/auth/register', { name: 'ab', password: 'abc123' });
  check('账号过短被拒 400 BAD_NAME', r.status === 400 && r.j.code === 'BAD_NAME', r);

  r = await api('POST', '/api/auth/login', { name: A.name, password: 'wrong123' });
  check('错误密码登录 401 BAD_PASSWORD', r.status === 401 && r.j.code === 'BAD_PASSWORD', r);
  r = await api('POST', '/api/auth/login', A);
  check('正确密码登录成功', r.status === 200 && r.j.token, r.status);
  const tokenA2 = r.j && r.j.token;

  r = await api('POST', '/api/auth/register', B);
  const tokenB = r.j && r.j.token;
  check('注册 B 成功', r.status === 200 && !!tokenB, r.status);

  r = await api('POST', '/api/auth/guest', { name: '游客小飞' });
  check('游客入口成功', r.status === 200 && r.j.account.guest === true, r);
  const tokenG = r.j && r.j.token;

  r = await api('GET', '/api/auth/me', null, tokenA2);
  check('GET /api/auth/me 有效会话', r.status === 200 && r.j.account.name === A.name, r);
  r = await api('GET', '/api/auth/me', null, 'badtoken');
  check('无效 token 访问 me 返回 401', r.status === 401 && r.j.code === 'NO_SESSION', r);

  // ---- 好友 ----
  const sseB = await openSSE(tokenB);
  const snapEvt = await sseB.waitFor('snapshot', 3000);
  check('SSE 连接成功并收到 snapshot', !!snapEvt && !!snapEvt.payload.account, snapEvt && snapEvt.ev);

  r = await api('GET', '/api/friends/search?q=' + encodeURIComponent('测试乙'), null, tokenA2);
  check('好友搜索按名字命中 B', r.status === 200 && r.j.results.some(x => x.name === B.name), r.j);
  r = await api('POST', '/api/friends/request', { uid: r.j.results.find(x => x.name === B.name).uid }, tokenA2);
  check('A 向 B 发出好友请求', r.status === 200 && r.j.ok, r);
  const requestId = r.j && r.j.request && r.j.request.id;
  const reqEvt = await sseB.waitFor('friend_request', 2000);
  check('SSE 实时收到 friend_request', !!reqEvt && reqEvt.payload.request.fromName === A.name, reqEvt && reqEvt.payload);

  r = await api('GET', '/api/social/snapshot', null, tokenB);
  check('B 快照收到 pending 请求', r.status === 200 && r.j.snapshot.requests.some(x => x.id === requestId), r.j && r.j.snapshot && r.j.snapshot.requests);
  r = await api('POST', '/api/friends/request', { uid: r.j.snapshot.requests[0].fromUid }, tokenB);
  check('B 反向再请求被拒 409 INCOMING_PENDING', r.status === 409 && r.j.code === 'INCOMING_PENDING', r);

  r = await api('POST', '/api/friends/respond', { id: requestId, accept: false }, tokenB);
  check('B 拒绝好友请求', r.status === 200 && r.j.accepted === false, r);
  r = await api('GET', '/api/social/snapshot', null, tokenA2);
  check('拒绝后 A 好友列表为空', r.j.snapshot.friends.length === 0, r.j.snapshot.friends);

  r = await api('POST', '/api/friends/request', { name: B.name }, tokenA2);
  const requestId2 = r.j && r.j.request && r.j.request.id;
  check('A 再次发起好友请求', r.status === 200 && !!requestId2, r);

  r = await api('POST', '/api/friends/respond', { id: requestId2, accept: true }, tokenB);
  check('B 同意好友请求', r.status === 200 && r.j.accepted === true && r.j.friend.name === A.name, r);
  const friendEvt = await sseB.waitFor('friend_update', 2000);
  check('SSE 收到 friend_update', !!friendEvt, friendEvt && friendEvt.ev);

  r = await api('GET', '/api/social/snapshot', null, tokenA2);
  check('双方好友列表互见', r.j.snapshot.friends.some(f => f.name === B.name), r.j.snapshot.friends);
  r = await api('POST', '/api/friends/remove', { uid: r.j.snapshot.friends[0].uid }, tokenA2);
  check('删除好友成功', r.status === 200 && r.j.ok, r);
  r = await api('GET', '/api/social/snapshot', null, tokenA2);
  check('删除后好友列表清空', r.j.snapshot.friends.length === 0, r.j.snapshot.friends);

  // ---- 聊天 ----
  r = await api('POST', '/api/chat', { text: '冒烟测试消息-SKY-001' }, tokenA2);
  check('发送聊天消息成功', r.status === 200 && r.j.message.text === '冒烟测试消息-SKY-001', r);
  const chatEvt = await sseB.waitFor('chat', 2000);
  check('SSE 实时收到 chat 消息', !!chatEvt && chatEvt.payload.message.text === '冒烟测试消息-SKY-001', chatEvt && chatEvt.payload);
  r = await api('POST', '/api/chat', { text: '   ' }, tokenA2);
  check('空消息被拒 400 EMPTY', r.status === 400 && r.j.code === 'EMPTY', r);
  r = await api('GET', '/api/chat/messages?after=0', null, tokenB);
  check('拉取历史消息包含新消息', r.status === 200 && r.j.messages.some(m => m.text === '冒烟测试消息-SKY-001'), r.j && r.j.messages && r.j.messages.length);
  sseB.close();

  // ---- 开发人员：账号密码 + TOTP 双因子 ----
  r = await api('POST', '/api/auth/register', SMOKE_ADMIN);
  check('开发管理员强密码注册成功', r.status === 200 && !!r.j.token, r);
  const adminToken = r.j && r.j.token;
  r = await api('POST', '/api/dev/unlock', { password: SMOKE_ADMIN.password, totp: '000000' }, adminToken);
  check('错误 TOTP 被拒 401', r.status === 401 && r.j.code === 'BAD_DEV_TOTP', r);
  r = await api('POST', '/api/dev/unlock', { password: SMOKE_ADMIN.password, totp: smokeTotp() }, adminToken);
  check('正确密码 + TOTP 解锁成功', r.status === 200 && !!r.j.token, r);
  const devToken = r.j && r.j.token;
  r = await api('GET', '/api/dev/status', null, devToken);
  check('GET /api/dev/status 返回统计', r.status === 200 && r.j.status.accounts >= 4, r.j && r.j.status);
  r = await api('POST', '/api/dev/announce', { text: '系统维护公告' }, devToken);
  check('开发公告发送成功且标记 sys', r.status === 200 && r.j.message.sys === true, r);
  r = await api('GET', '/api/dev/accounts', null, devToken);
  check('开发账号列表返回', r.status === 200 && Array.isArray(r.j.accounts) && r.j.accounts.length >= 4, r.j && r.j.accounts.length);
  r = await api('POST', '/api/dev/cleanup', {}, devToken);
  check('开发清理接口可调用', r.status === 200 && r.j.ok, r);

  r = await api('GET', '/api/dev/accounts', null, devToken);
  const guest = r.j.accounts.find(a => a.guest);
  r = await api('POST', '/api/dev/expire', { uid: guest.uid }, devToken);
  check('开发强制过期指定账号', r.status === 200 && r.j.uid === guest.uid, r);
  r = await api('GET', '/api/auth/me', null, tokenG);
  check('过期后游客会话失效 401', r.status === 401, r.status);

  // ---- 登出 ----
  r = await api('POST', '/api/auth/logout', {}, tokenB);
  check('登出成功', r.status === 200 && r.j.ok, r);
  r = await api('GET', '/api/auth/me', null, tokenB);
  check('登出后 token 失效', r.status === 401, r.status);

  srv.kill('SIGTERM');
  await sleep(800);
  if (srv.exitCode === null) srv.kill('SIGKILL');
  const db = JSON.parse(fs.readFileSync(path.join(DATA, 'skyline-db.json'), 'utf8'));
  check('SIGTERM 后数据落盘且结构完整', Array.isArray(db.messages) && !!db.accounts && db.meta.nextMessageId > 1, Object.keys(db));

  console.log('\n==== 结果：' + pass + ' 通过 / ' + fail + ' 失败 ====');
  if (fail) { console.log('失败项：' + failures.join(' | ')); process.exitCode = 1; }
  console.log('--- server log ---');
  console.log(logs.trim());
})().catch(e => { console.error('测试脚本异常：', e); process.exit(2); });
