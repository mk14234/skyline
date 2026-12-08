#!/usr/bin/env node
'use strict';

/**
 * 天穹 SKYLINE 后端
 * - 账号：PBKDF2 密码哈希、12 小时有效期、全服唯一 ID
 * - 好友：搜索、离线请求、同意/拒绝、持久化
 * - 聊天大厅：持久化消息、SSE 实时推送、在线状态
 * - 内部开发人员：仅线上；管理员账号密码（PBKDF2 加盐哈希）+ TOTP 双因子解锁
 *
 * 本地模式只用 Node 标准库；云端模式可选 PostgreSQL（npm install pg）。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const ROOT = __dirname;
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || ROOT);
const CLOUD_DATABASE_URL = String(process.env.DATABASE_URL || '').trim();
const REQUIRE_CLOUD = /^(1|true|yes)$/i.test(String(process.env.REQUIRE_CLOUD || ''));
const DATA_DIR = path.resolve(process.env.DATA_DIR || (CLOUD_DATABASE_URL ? path.join(os.tmpdir(), 'skyline-data') : path.join(ROOT, 'data')));
const DB_FILE = path.join(DATA_DIR, 'skyline-db.json');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const VERSION = '2.2.0-cloud';
/* ===== 在线更新机制 ===== */
const BUILD_ID = '2026-12-08.1';
const BUILD_AT = '2026-12-08T11:20:00Z';
const PATCH_NOTES = [
  '2.2.0 云端版',
  '新增 /api/version 在线版本检测',
  '客户端新增自动更新提示',
  '账号有效期修正为 365 天',
];
const HOT_CONFIG = {
  enabled: true,
  pollSec: 45,
};
const HOUR = 3600 * 1000;
const ACCOUNT_TTL_MS = Math.max(60 * 1000, Number(process.env.ACCOUNT_TTL_MS || 12 * HOUR));
const GUEST_TTL_MS = Math.max(60 * 1000, Number(process.env.GUEST_TTL_MS || ACCOUNT_TTL_MS));
const DEV_TTL_MS = Math.max(60 * 1000, Number(process.env.DEV_TTL_MS || 2 * HOUR));
const DEV_TOTP_SECRET = loadDevTotpSecret();
const DEV_ADMIN_NAMES = parseCsvList(process.env.DEV_ADMIN_NAMES);
const DEV_ADMIN_UIDS = parseCsvList(process.env.DEV_ADMIN_UIDS);
const DEV_ADMIN_MIN_PW = 12;
const DEV_TOTP_USED = new Map();
const DEV_WEBAUTHN_RP_ID = String(process.env.DEV_WEBAUTHN_RP_ID || '').trim();
const DEV_WEBAUTHN_ORIGIN = String(process.env.DEV_WEBAUTHN_ORIGIN || '').trim().replace(/\/+$/, '');
const DEV_WEBAUTHN_FLOWS = new Map();
const MAX_MESSAGES = Math.max(200, Number(process.env.MAX_MESSAGES || 5000));
const STARTED_AT = Date.now();

const DEFAULT_CONFIG = {
  accountTtlHours: Math.round(ACCOUNT_TTL_MS / HOUR * 10) / 10,
  guestTtlHours: Math.round(GUEST_TTL_MS / HOUR * 10) / 10,
  maxMessages: MAX_MESSAGES,
  maxAccounts: 0,
  maxFriendsPerUser: 0,
  chatMaxLength: 160,
  chatRatePer10s: 8,
  friendRequestPerMin: 10,
  devSessionMinutes: Math.round(DEV_TTL_MS / 60000),
  registerOpen: true,
  guestOpen: true,
  chatOpen: true,
  maintenance: false,
  maintenanceText: '服务器维护中，请稍后再试',
  announcement: '',
  announcementAt: 0,
};

function clampNum(v, min, max, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeConfig(raw) {
  const c = Object.assign({}, DEFAULT_CONFIG, raw || {});
  c.accountTtlHours = clampNum(c.accountTtlHours, 0.02, 8760, DEFAULT_CONFIG.accountTtlHours);
  c.guestTtlHours = clampNum(c.guestTtlHours, 0.02, 8760, DEFAULT_CONFIG.guestTtlHours);
  c.maxMessages = Math.round(clampNum(c.maxMessages, 200, 20000, DEFAULT_CONFIG.maxMessages));
  c.maxAccounts = Math.round(clampNum(c.maxAccounts, 0, 10000, DEFAULT_CONFIG.maxAccounts));
  c.maxFriendsPerUser = Math.round(clampNum(c.maxFriendsPerUser, 0, 200, DEFAULT_CONFIG.maxFriendsPerUser));
  c.chatMaxLength = Math.round(clampNum(c.chatMaxLength, 40, 500, DEFAULT_CONFIG.chatMaxLength));
  c.chatRatePer10s = Math.round(clampNum(c.chatRatePer10s, 3, 30, DEFAULT_CONFIG.chatRatePer10s));
  c.friendRequestPerMin = Math.round(clampNum(c.friendRequestPerMin, 3, 60, DEFAULT_CONFIG.friendRequestPerMin));
  c.devSessionMinutes = Math.round(clampNum(c.devSessionMinutes, 15, 480, DEFAULT_CONFIG.devSessionMinutes));
  ['registerOpen', 'guestOpen', 'chatOpen', 'maintenance'].forEach(k => { c[k] = !!c[k]; });
  c.maintenanceText = String(c.maintenanceText == null ? '' : c.maintenanceText).trim().slice(0, 120)
    || DEFAULT_CONFIG.maintenanceText;
  c.announcement = String(c.announcement == null ? '' : c.announcement).trim().slice(0, 160);
  c.announcementAt = Math.max(0, Number(c.announcementAt) || 0);
  return c;
}

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
try { fs.chmodSync(DATA_DIR, 0o700); } catch (_) { }

/* ------------------------------- 数据层 ------------------------------- */

function emptyDB() {
  return {
    meta: { version: 1, createdAt: Date.now(), nextMessageId: 1, config: normalizeConfig(null), devTotpUsed: {} },
    accounts: {},
    sessions: {},
    friendships: [],
    requests: [],
    messages: [],
    devWebauthn: [],
    deletedAccounts: [],
  };
}

function normalizeDBObject(input) {
  if (typeof input === 'string') {
    try { input = JSON.parse(input); } catch (_) { input = null; }
  }
  const db = input && typeof input === 'object' ? input : emptyDB();
  db.meta = db.meta || { version: 1, createdAt: Date.now(), nextMessageId: 1 };
  db.meta.config = normalizeConfig(db.meta.config);
  db.meta.devTotpUsed = (db.meta.devTotpUsed && typeof db.meta.devTotpUsed === 'object') ? db.meta.devTotpUsed : {};
  db.accounts = db.accounts || {};
  db.sessions = db.sessions || {};
  db.friendships = Array.isArray(db.friendships) ? db.friendships : [];
  db.requests = Array.isArray(db.requests) ? db.requests : [];
  db.messages = Array.isArray(db.messages) ? db.messages : [];
  db.devWebauthn = Array.isArray(db.devWebauthn) ? db.devWebauthn : [];
  db.deletedAccounts = Array.isArray(db.deletedAccounts) ? db.deletedAccounts : [];
  if (!Number.isFinite(Number(db.meta.nextMessageId))) {
    db.meta.nextMessageId = db.messages.reduce((n, m) => Math.max(n, Number(m.id) || 0), 0) + 1;
  }
  return db;
}

function readDB() {
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    return normalizeDBObject(JSON.parse(raw));
  } catch (e) {
    if (fs.existsSync(DB_FILE)) {
      try { fs.renameSync(DB_FILE, DB_FILE + '.corrupt-' + Date.now()); } catch (_) { }
    }
    return emptyDB();
  }
}

let db = readDB();
let saveTimer = null;
// 稳定的服务端实例标识：两个浏览器只有连到同一个 serverId，账号/好友/聊天才是同一份数据。
const HAD_SERVER_ID = !!db.meta.serverId;
if (!db.meta.serverId) db.meta.serverId = 'srv-' + crypto.randomBytes(4).toString('hex');

function cfg() { return db.meta.config; }
function publicConfig() {
  const c = cfg();
  return {
    chatMaxLength: c.chatMaxLength,
    chatOpen: c.chatOpen,
    maintenance: c.maintenance,
    maintenanceText: c.maintenanceText,
    announcement: c.announcement,
    announcementAt: c.announcementAt,
  };
}


/* --------------------------- 云端持久化（PostgreSQL） ---------------------------
   DATABASE_URL 存在时，账号/好友/聊天/公告/房间配置等整份状态写入云数据库；
   本地 JSON 仅作为缓存与开发回退。REQUIRE_CLOUD=1 时，云端不可用则拒绝启动，
   避免误以为“已经上云”却仍在写本机文件。 */
const CLOUD = { enabled: false, pool: null, initError: '', lastSaveAt: 0 };
let cloudSaveTimer = null;
let cloudSaving = null;
let cloudDirty = false;

function cloudPoolConfig(url) {
  let local = false;
  try {
    const u = new URL(url);
    local = ['localhost', '127.0.0.1', '::1', 'db', 'postgres', 'database'].includes(u.hostname);
  } catch (_) { }
  const sslMode = String(process.env.PGSSL || '').toLowerCase();
  let ssl;
  if (sslMode === 'disable' || sslMode === '0' || sslMode === 'false') ssl = false;
  else if (sslMode === 'require') ssl = { rejectUnauthorized: false };
  else ssl = local ? false : { rejectUnauthorized: false };
  return {
    connectionString: url,
    max: Number(process.env.PG_POOL_MAX || 5),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 12000,
    ssl,
  };
}

async function initCloudStore() {
  if (!CLOUD_DATABASE_URL) {
    if (REQUIRE_CLOUD) throw new Error('REQUIRE_CLOUD=1 但未设置 DATABASE_URL');
    console.log('[cloud] DATABASE_URL not set — using local JSON storage');
    return false;
  }
  let pg;
  try { pg = require('pg'); }
  catch (e) { throw new Error('已设置 DATABASE_URL，但未安装 pg。请先执行 npm install'); }
  CLOUD.pool = new pg.Pool(cloudPoolConfig(CLOUD_DATABASE_URL));
  await CLOUD.pool.query(`
    CREATE TABLE IF NOT EXISTS skyline_state (
      id SMALLINT PRIMARY KEY,
      payload JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT skyline_state_single_row CHECK (id = 1)
    )
  `);
  const r = await CLOUD.pool.query('SELECT payload FROM skyline_state WHERE id = 1');
  if (r.rows && r.rows.length) {
    db = normalizeDBObject(r.rows[0].payload);
    if (!db.meta.serverId) db.meta.serverId = 'srv-' + crypto.randomBytes(4).toString('hex');
    console.log('[cloud] loaded state from PostgreSQL');
  } else {
    // 首次上云：把当前本地状态作为初始快照写入
    await CLOUD.pool.query(
      'INSERT INTO skyline_state (id, payload, updated_at) VALUES (1, $1::jsonb, now()) ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = now()',
      [JSON.stringify(db)]
    );
    console.log('[cloud] initialized PostgreSQL state');
  }
  CLOUD.enabled = true;
  CLOUD.lastSaveAt = Date.now();
  return true;
}

async function cloudWriteNow() {
  if (!CLOUD.enabled || !CLOUD.pool) return;
  const payload = JSON.stringify(db);
  await CLOUD.pool.query(
    'INSERT INTO skyline_state (id, payload, updated_at) VALUES (1, $1::jsonb, now()) ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = now()',
    [payload]
  );
  CLOUD.lastSaveAt = Date.now();
}

function cloudQueue(immediate) {
  if (!CLOUD.enabled) return;
  cloudDirty = true;
  if (cloudSaveTimer) clearTimeout(cloudSaveTimer);
  cloudSaveTimer = setTimeout(function () {
    cloudSaveTimer = null;
    cloudFlush().catch(function (e) { console.error('[cloud] save failed:', e.message); });
  }, immediate ? 0 : 120);
}

async function cloudFlush() {
  if (!CLOUD.enabled || !cloudDirty) return;
  if (cloudSaving) { cloudDirty = true; return cloudSaving; }
  cloudDirty = false;
  cloudSaving = cloudWriteNow()
    .catch(function (e) {
      cloudDirty = true;
      console.error('[cloud] save failed, retrying:', e.message);
      setTimeout(function () { cloudFlush().catch(function () { }); }, 1200);
    })
    .finally(function () { cloudSaving = null; });
  return cloudSaving;
}

async function cloudFlushFinal() {
  if (!CLOUD.enabled) return;
  if (cloudSaveTimer) { clearTimeout(cloudSaveTimer); cloudSaveTimer = null; }
  cloudDirty = true;
  try { await cloudFlush(); } catch (_) { }
  // 等待可能正在进行的写入
  if (cloudSaving) { try { await cloudSaving; } catch (_) { } }
}

function saveDB(immediate) {
  if (saveTimer) clearTimeout(saveTimer);
  const run = () => {
    saveTimer = null;
    try {
      const tmp = DB_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db), { mode: 0o600 });
      fs.renameSync(tmp, DB_FILE);
      try { fs.chmodSync(DB_FILE, 0o600); } catch (_) { }
    } catch (e) {
      console.error('[db] save failed:', e.message);
    }
    cloudQueue(!!immediate);
  };
  if (immediate) run();
  else saveTimer = setTimeout(run, 30);
}
if (!HAD_SERVER_ID) saveDB(true);

function now() { return Date.now(); }
function randomHex(bytes) { return crypto.randomBytes(bytes).toString('hex'); }
function hashToken(token) { return crypto.createHash('sha256').update(String(token)).digest('hex'); }
function nameKey(name) { return String(name || '').trim().toLowerCase(); }
function cleanName(raw) {
  return String(raw == null ? '' : raw)
    .replace(/[\u0000-\u001f\u007f<>]/g, '')
    .trim()
    .slice(0, 16);
}
function validName(name) { return /^[A-Za-z0-9_\u4e00-\u9fa5]{3,16}$/.test(name); }
function validPassword(pw) { return typeof pw === 'string' && pw.length >= 6 && /[A-Za-z]/.test(pw) && /\d/.test(pw); }
function hashPassword(password, salt) {
  return crypto.pbkdf2Sync(String(password), Buffer.from(salt, 'base64'), 120000, 32, 'sha256').toString('base64');
}
function verifyPassword(password, account) {
  try {
    const got = Buffer.from(hashPassword(password, account.salt), 'base64');
    const want = Buffer.from(account.hash, 'base64');
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  } catch (e) { return false; }
}

function parseCsvList(raw) {
  return String(raw || '').split(',').map(v => v.trim()).filter(Boolean);
}
function loadDevTotpSecret() {
  const direct = String(process.env.DEV_TOTP_SECRET || '').trim();
  if (direct) return normalizeBase32(direct);
  const file = String(process.env.DEV_TOTP_SECRET_FILE || '').trim();
  if (!file) return '';
  try {
    const full = path.resolve(file);
    const st = fs.statSync(full);
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      console.error('[dev-mfa] DEV_TOTP_SECRET_FILE must be 0600 (owner read/write only):', full);
      return '';
    }
    return normalizeBase32(fs.readFileSync(full, 'utf8').trim());
  } catch (e) {
    console.error('[dev-mfa] cannot read DEV_TOTP_SECRET_FILE:', e.message);
    return '';
  }
}
function normalizeBase32(raw) {
  return String(raw || '').toUpperCase().replace(/[\s-]/g, '').replace(/=+$/g, '');
}
function base32Decode(value) {
  const s = normalizeBase32(value);
  if (!s || /[^A-Z2-7]/.test(s)) return null;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, acc = 0;
  const out = [];
  for (const ch of s) {
    const v = alphabet.indexOf(ch);
    if (v < 0) return null;
    acc = (acc << 5) | v;
    bits += 5;
    while (bits >= 8) {
      out.push((acc >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return out.length ? Buffer.from(out) : null;
}
function devTotpKey() {
  if (!DEV_TOTP_SECRET) return null;
  const key = base32Decode(DEV_TOTP_SECRET);
  return key && key.length >= 10 ? key : null;
}
function devAdminReady() {
  return DEV_ADMIN_NAMES.length > 0 || DEV_ADMIN_UIDS.length > 0;
}
function devMfaReady() {
  return !!devTotpKey() && devAdminReady();
}
function isDevAdminName(name) {
  const k = nameKey(name);
  return DEV_ADMIN_NAMES.some(n => nameKey(n) === k);
}
function isDevAdmin(acc) {
  if (!acc || acc.guest) return false;
  if (DEV_ADMIN_UIDS.includes(String(acc.uid || ''))) return true;
  return isDevAdminName(acc.name);
}
function validStrongDevPassword(pw) {
  return typeof pw === 'string' && pw.length >= DEV_ADMIN_MIN_PW &&
    /[a-z]/.test(pw) && /[A-Z]/.test(pw) && /\d/.test(pw) && /[^A-Za-z0-9]/.test(pw);
}
function totpAt(key, counter) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac('sha1', key).update(buf).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const bin = ((mac[off] & 0x7f) << 24) | ((mac[off + 1] & 0xff) << 16) |
    ((mac[off + 2] & 0xff) << 8) | (mac[off + 3] & 0xff);
  return String(bin % 1000000).padStart(6, '0');
}
function verifyTotp(code, uid) {
  const key = devTotpKey();
  const input = String(code || '').replace(/\s+/g, '');
  if (!key || !/^\d{6}$/.test(input)) return false;
  const step = Math.floor(now() / 30000);
  for (let i = -1; i <= 1; i++) {
    const counter = step + i;
    const expected = totpAt(key, counter);
    if (expected.length === input.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(input))) {
      const used = db.meta.devTotpUsed || (db.meta.devTotpUsed = {});
      const last = Math.max(Number(used[uid] || 0), DEV_TOTP_USED.get(uid) || 0);
      if (counter <= last) return false;
      used[uid] = counter;
      DEV_TOTP_USED.set(uid, counter);
      if (DEV_TOTP_USED.size > 2000) {
        for (const [k, v] of DEV_TOTP_USED) if (v < step - 5) DEV_TOTP_USED.delete(k);
      }
      saveDB();
      return true;
    }
  }
  return false;
}


/* ---------------- WebAuthn：硬件 Key / 通行密钥（可选持有因子） ---------------- */

function b64uEncode(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function b64uDecode(value) {
  const s = String(value || '').replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/g, '');
  if (!s || /[^A-Za-z0-9+/]/.test(s)) return null;
  try { return Buffer.from(s + '='.repeat((4 - s.length % 4) % 4), 'base64'); } catch (_) { return null; }
}
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest(); }
function safeEq(a, b) {
  return Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.length === b.length && crypto.timingSafeEqual(a, b);
}
function cborDecode(buf, offset) {
  offset = offset || 0;
  if (offset >= buf.length) throw new Error('CBOR 数据不完整');
  const first = buf[offset++];
  const major = first >> 5;
  const ai = first & 31;
  let value;
  if (ai < 24) value = ai;
  else if (ai === 24) value = buf[offset++];
  else if (ai === 25) { value = buf.readUInt16BE(offset); offset += 2; }
  else if (ai === 26) { value = buf.readUInt32BE(offset); offset += 4; }
  else if (ai === 27) { value = Number(buf.readBigUInt64BE(offset)); offset += 8; }
  else throw new Error('CBOR 不支持的长度');
  if (major === 0) return { value, offset };
  if (major === 1) return { value: -1 - value, offset };
  if (major === 2) {
    const end = offset + value;
    if (end > buf.length) throw new Error('CBOR 字节串越界');
    return { value: buf.subarray(offset, end), offset: end };
  }
  if (major === 3) {
    const end = offset + value;
    if (end > buf.length) throw new Error('CBOR 文本越界');
    return { value: buf.subarray(offset, end).toString('utf8'), offset: end };
  }
  if (major === 4) {
    const arr = [];
    for (let i = 0; i < value; i++) {
      const item = cborDecode(buf, offset);
      arr.push(item.value); offset = item.offset;
    }
    return { value: arr, offset };
  }
  if (major === 5) {
    const map = new Map();
    for (let i = 0; i < value; i++) {
      const k = cborDecode(buf, offset); offset = k.offset;
      const v = cborDecode(buf, offset); offset = v.offset;
      map.set(k.value, v.value);
    }
    return { value: map, offset };
  }
  if (major === 6) return cborDecode(buf, offset);
  if (major === 7) {
    if (ai === 20) return { value: false, offset };
    if (ai === 21) return { value: true, offset };
    if (ai === 22) return { value: null, offset };
    if (ai === 23) return { value: undefined, offset };
    return { value: null, offset };
  }
  throw new Error('CBOR 类型不支持');
}
function coseToJwk(coseBuf) {
  const map = cborDecode(coseBuf).value;
  if (!(map instanceof Map)) throw new Error('COSE 公钥格式错误');
  const kty = map.get(1);
  const alg = map.get(3);
  if (kty === 2) {
    const crv = map.get(-1), x = map.get(-2), y = map.get(-3);
    if (crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) {
      throw new Error('仅支持 P-256 EC 安全密钥');
    }
    return { jwk: { kty: 'EC', crv: 'P-256', x: b64uEncode(x), y: b64uEncode(y) }, alg: alg || -7 };
  }
  if (kty === 3) {
    const n = map.get(-1), e = map.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e)) throw new Error('RSA 公钥格式错误');
    return { jwk: { kty: 'RSA', n: b64uEncode(n), e: b64uEncode(e) }, alg: alg || -257 };
  }
  throw new Error('不支持的安全密钥类型');
}
function parseAuthenticatorData(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 37) throw new Error('authenticatorData 太短');
  const flags = buf[32];
  const out = {
    rpIdHash: buf.subarray(0, 32),
    flags,
    signCount: buf.readUInt32BE(33),
    credentialId: null,
    coseBytes: null,
  };
  let off = 37;
  if (flags & 0x40) {
    if (buf.length < off + 18) throw new Error('attestedCredentialData 太短');
    off += 16;
    const credLen = buf.readUInt16BE(off); off += 2;
    if (buf.length < off + credLen) throw new Error('credentialId 越界');
    out.credentialId = buf.subarray(off, off + credLen); off += credLen;
    const cose = cborDecode(buf, off);
    out.coseBytes = buf.subarray(off, cose.offset);
  }
  return out;
}
function requestOrigin(req) {
  if (DEV_WEBAUTHN_ORIGIN) return DEV_WEBAUTHN_ORIGIN;
  const origin = String(req.headers.origin || '').trim();
  if (/^https?:\/\//i.test(origin)) return origin.replace(/\/+$/, '');
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim() || 'http';
  return proto + '://' + String(req.headers.host || 'localhost').trim();
}
function requestRpId(req) {
  if (DEV_WEBAUTHN_RP_ID) return DEV_WEBAUTHN_RP_ID;
  try { return new URL(requestOrigin(req)).hostname; } catch (_) { return 'localhost'; }
}
function cleanupWebauthnFlows() {
  const t = now();
  for (const [id, f] of DEV_WEBAUTHN_FLOWS) if (Number(f.expiresAt || 0) <= t) DEV_WEBAUTHN_FLOWS.delete(id);
}
function devWebauthnCredentials(uid) {
  return db.devWebauthn.filter(c => c && c.uid === uid);
}
function publicWebauthnCredential(c) {
  return {
    id: c.credentialId,
    label: c.label || 'Security Key',
    createdAt: c.createdAt || 0,
    lastUsedAt: c.lastUsedAt || 0,
    signCount: c.signCount || 0,
  };
}
function verifyClientData(raw, expectedType, flow) {
  let data;
  try { data = JSON.parse(Buffer.from(raw).toString('utf8')); } catch (_) { throw new Error('clientDataJSON 无法解析'); }
  if (data.type !== expectedType) throw new Error('WebAuthn 操作类型不匹配');
  if (data.challenge !== flow.challenge) throw new Error('WebAuthn challenge 不匹配');
  if (String(data.origin || '').replace(/\/+$/, '') !== flow.origin) throw new Error('WebAuthn origin 不匹配');
  if (data.crossOrigin === true) throw new Error('WebAuthn 不允许跨域');
  return data;
}
function verifyRegistration(flow, body) {
  const credential = body && body.credential;
  const response = credential && credential.response;
  if (!credential || !response) throw new Error('缺少注册凭据');
  const rawId = b64uDecode(credential.rawId || credential.id);
  if (!rawId) throw new Error('凭据 ID 无效');
  verifyClientData(b64uDecode(response.clientDataJSON), 'webauthn.create', flow);
  const attObj = cborDecode(b64uDecode(response.attestationObject)).value;
  if (!(attObj instanceof Map)) throw new Error('attestationObject 格式错误');
  const authData = attObj.get('authData');
  if (!Buffer.isBuffer(authData)) throw new Error('attestationObject 缺少 authData');
  const parsed = parseAuthenticatorData(authData);
  if (!safeEq(parsed.rpIdHash, sha256(flow.rpId))) throw new Error('安全密钥 RP ID 不匹配');
  if (!(parsed.flags & 0x01)) throw new Error('安全密钥未完成用户确认');
  if (!parsed.credentialId || !parsed.coseBytes) throw new Error('安全密钥未返回公钥');
  if (!safeEq(parsed.credentialId, rawId)) throw new Error('安全密钥凭据 ID 不一致');
  const key = coseToJwk(parsed.coseBytes);
  return {
    uid: flow.uid,
    credentialId: b64uEncode(rawId),
    publicKeyJwk: key.jwk,
    alg: key.alg,
    signCount: parsed.signCount || 0,
    label: String(body.label || body.credential.label || 'Security Key').slice(0, 60),
    createdAt: now(),
    lastUsedAt: 0,
  };
}
function verifyAssertion(flow, body) {
  const credential = body && body.credential;
  const response = credential && credential.response;
  if (!credential || !response) throw new Error('缺少安全密钥凭据');
  const rawId = b64uDecode(credential.rawId || credential.id);
  if (!rawId) throw new Error('凭据 ID 无效');
  const record = db.devWebauthn.find(c => c.uid === flow.uid && c.credentialId === b64uEncode(rawId));
  if (!record) throw new Error('安全密钥未绑定');
  verifyClientData(b64uDecode(response.clientDataJSON), 'webauthn.get', flow);
  const authData = b64uDecode(response.authenticatorData);
  const signature = b64uDecode(response.signature);
  if (!authData || !signature) throw new Error('安全密钥签名数据不完整');
  const parsed = parseAuthenticatorData(authData);
  if (!safeEq(parsed.rpIdHash, sha256(flow.rpId))) throw new Error('安全密钥 RP ID 不匹配');
  if (!(parsed.flags & 0x01)) throw new Error('安全密钥未完成用户确认');
  const clientHash = sha256(b64uDecode(response.clientDataJSON));
  const signed = Buffer.concat([authData, clientHash]);
  let ok = false;
  try {
    const key = crypto.createPublicKey({ key: record.publicKeyJwk, format: 'jwk' });
    if (record.alg === -257) ok = crypto.verify('RSA-SHA256', signed, key, signature);
    else ok = crypto.verify('sha256', signed, { key, dsaEncoding: 'der' }, signature);
  } catch (_) { ok = false; }
  if (!ok) throw new Error('安全密钥签名校验失败');
  if (record.signCount > 0 && parsed.signCount > 0 && parsed.signCount <= record.signCount) {
    throw new Error('安全密钥计数器异常，可能被复制');
  }
  record.signCount = parsed.signCount || record.signCount || 0;
  record.lastUsedAt = now();
  return record;
}
function devSession(req) {
  const hit = sessionFromToken(bearer(req));
  if (!hit || !hit.sess.dev || hit.sess.devEpoch !== devEpoch()) return null;
  const acc = findAccount(hit.sess.uid);
  if (!acc || isExpired(acc) || !isDevAdmin(acc)) return null;
  return { account: acc, session: hit.sess };
}

function findRegisteredByName(name) {
  const k = nameKey(name);
  return Object.values(db.accounts).find(a => a && !a.guest && a.nameKey === k) || null;
}
function findAccountByName(name) {
  const k = nameKey(name);
  return Object.values(db.accounts).find(a => a && a.nameKey === k) || null;
}
function findAccount(uid) { return db.accounts[String(uid || '')] || null; }
function findDeletedByName(name) {
  const k = nameKey(name);
  return (db.deletedAccounts || []).find(x => x && x.nameKey === k) || null;
}
function isExpired(acc) { return !acc || Number(acc.expiresAt || 0) <= now(); }

function publicUser(acc) {
  if (!acc) return null;
  return {
    uid: acc.uid,
    name: acc.name,
    guest: !!acc.guest,
    online: onlineUids().has(acc.uid),
  };
}
function publicAccount(acc) {
  if (!acc) return null;
  return {
    u: acc.name,
    uid: acc.uid,
    name: acc.name,
    guest: !!acc.guest,
    createdAt: acc.createdAt,
    expiresAt: acc.expiresAt,
    remaining: Math.max(0, acc.expiresAt - now()),
    flights: acc.flights || 0,
  };
}

function friendsOf(uid) {
  const out = [];
  for (const f of db.friendships) {
    if (f.a === uid) out.push(f.b);
    else if (f.b === uid) out.push(f.a);
  }
  return [...new Set(out)];
}
function areFriends(a, b) {
  return db.friendships.some(f => (f.a === a && f.b === b) || (f.a === b && f.b === a));
}
function addFriendship(a, b) {
  if (!a || !b || a === b || areFriends(a, b)) return false;
  db.friendships.push({ id: 'f' + randomHex(8), a, b, createdAt: now() });
  return true;
}
function pendingBetween(a, b) {
  return db.requests.find(r => r.status === 'pending' &&
    ((r.from === a && r.to === b) || (r.from === b && r.to === a))) || null;
}

function devEpoch() {
  return DEV_TOTP_SECRET ? crypto.createHash('sha256').update('skyline-dev:' + DEV_TOTP_SECRET).digest('hex').slice(0, 16) : '';
}

function issueSession(acc, opts) {
  opts = opts || {};
  const token = randomHex(24);
  const tokenHash = hashToken(token);
  const devTtl = cfg().devSessionMinutes * 60 * 1000;
  // 普通会话直接跟随账号到期时间：开发人员给账号续期后，
  // 已登录的会话也会一起续期，而不是继续沿用旧会话的过期时间。
  const expiresAt = opts.dev ? now() + devTtl : (acc ? Number(acc.expiresAt) || now() : now() + devTtl);
  db.sessions[tokenHash] = {
    uid: opts.dev ? (acc ? acc.uid : '__dev__') : acc.uid,
    dev: !!opts.dev,
    devEpoch: opts.dev ? devEpoch() : undefined,
    createdAt: now(),
    expiresAt,
  };
  saveDB();
  return { token, tokenHash, expiresAt };
}

function sessionFromToken(token) {
  if (!token) return null;
  const hash = hashToken(token);
  const sess = db.sessions[hash];
  if (!sess) return null;
  if (Number(sess.expiresAt || 0) <= now()) {
    delete db.sessions[hash];
    saveDB();
    return null;
  }
  return { sess, hash };
}

function accountFromToken(token) {
  const hit = sessionFromToken(token);
  if (!hit || hit.sess.dev) return null;
  const acc = findAccount(hit.sess.uid);
  if (!acc) return null;
  if (isExpired(acc)) { cleanupAccount(acc, 'expired'); return null; }
  return { account: acc, session: hit.sess, tokenHash: hit.hash };
}

function cleanupAccount(acc, reason) {
  if (!acc) return;
  const uid = acc.uid;
  const clients = sseClients.get(uid);
  if (clients) {
    for (const res of [...clients]) {
      try {
        sseSend(res, 'account_expired', {
          reason: reason || 'expired',
          message: acc.guest ? '游客会话已结束' : '账号有效期已到，已自动注销',
        });
        res.end();
      } catch (_) { }
    }
    sseClients.delete(uid);
  }
  // 开发人员注销的正式账号留下“已注销”记录：同名账号不能立刻重新注册，
  // 否则被注销的人只要用同一个 ID 再注册，看起来就像注销没生效。
  // 开发管理员不记录，避免误删后无法恢复管理入口。
  if (reason === 'dev_expire' && !acc.guest && !isDevAdmin(acc)) {
    db.deletedAccounts = (db.deletedAccounts || []).filter(x => x && x.nameKey !== acc.nameKey);
    db.deletedAccounts.push({
      uid,
      name: acc.name,
      nameKey: acc.nameKey || nameKey(acc.name),
      deletedAt: now(),
      reason: 'dev_expire',
    });
    if (db.deletedAccounts.length > 500) db.deletedAccounts = db.deletedAccounts.slice(-500);
  }
  delete db.accounts[uid];
  for (const [h, s] of Object.entries(db.sessions)) if (s.uid === uid && !s.dev) delete db.sessions[h];
  db.friendships = db.friendships.filter(f => f.a !== uid && f.b !== uid);
  db.requests = db.requests.filter(r => r.from !== uid && r.to !== uid);
  db.devWebauthn = db.devWebauthn.filter(c => c.uid !== uid);
  if (db.meta.devTotpUsed) delete db.meta.devTotpUsed[uid];
  saveDB();
  broadcastPresence();
}

/** 让账号下的普通会话跟随新的账号到期时间 */
function syncAccountSessions(acc) {
  if (!acc) return;
  const expiresAt = Number(acc.expiresAt) || now();
  for (const s of Object.values(db.sessions)) {
    if (!s || s.dev || s.uid !== acc.uid) continue;
    s.expiresAt = expiresAt;
  }
}

/** 只让某个账号的会话失效（保留账号数据），用于开发人员“踢下线 / 改密” */
function dropSessions(uid, reason, message) {
  for (const [h, s] of Object.entries(db.sessions)) if (s.uid === uid && !s.dev) delete db.sessions[h];
  const clients = sseClients.get(uid);  if (clients) {
    for (const res of [...clients]) {
      try {
        sseSend(res, 'session_kicked', {
          reason: reason || 'dev_kick',
          message: message || '开发人员已使当前会话失效，请重新登录',
        });
        res.end();
      } catch (_) { }
    }
    sseClients.delete(uid);
  }
  saveDB(true);
  broadcastPresence();
}

function purgeExpired() {
  let changed = false;
  for (const acc of Object.values(db.accounts)) {
    if (isExpired(acc)) { cleanupAccount(acc, 'expired'); changed = true; }
  }
  for (const [h, s] of Object.entries(db.sessions)) {
    if (Number(s.expiresAt || 0) <= now()) { delete db.sessions[h]; changed = true; }
  }
  const cutoff = now() - 7 * 24 * HOUR;
  const before = db.requests.length;
  db.requests = db.requests.filter(r => r.status === 'pending' || Number(r.createdAt || 0) > cutoff);
  if (db.requests.length !== before) changed = true;
  const maxMsg = cfg().maxMessages;
  if (db.messages.length > maxMsg) {
    db.messages.splice(0, db.messages.length - maxMsg);
    changed = true;
  }
  if (changed) saveDB();
}

/* ------------------------------- SSE / 在线 ------------------------------- */

const sseClients = new Map(); // uid -> Set<ServerResponse>

/* 房间大厅（内存态，心跳保活）：房间号与 PeerJS 信令 ID 对应，离开或超时即消失。 */
const LIVE_ROOMS = new Map();
const ROOM_TTL_MS = 15000;

function purgeLiveRooms() {
  const t = now();
  for (const [code, r] of LIVE_ROOMS) if (!r || t - Number(r.seen || 0) > ROOM_TTL_MS) LIVE_ROOMS.delete(code);
}
function publicRoom(r) {
  const t = now();
  return {
    code: r.code, host: r.host, n: Math.max(1, Number(r.n) || 1),
    map: r.map === 'realworld' ? 'realworld' : 'classic',
    spawn: String(r.spawn || 'air').slice(0, 16),
    mapLat: Number(r.mapLat) || 0, mapLon: Number(r.mapLon) || 0,
    ageMs: Math.max(0, t - Number(r.seen || t)),
    ttlMs: ROOM_TTL_MS,
  };
}

function onlineUids() {
  const out = new Set();
  for (const [uid, set] of sseClients) if (set && set.size) out.add(uid);
  return out;
}
function onlineList() {
  const ids = onlineUids();
  return [...ids].map(uid => findAccount(uid)).filter(Boolean).map(publicUser);
}
function sseSend(res, event, data) {
  try {
    res.write('event: ' + event + '\n');
    res.write('data: ' + JSON.stringify(data == null ? {} : data) + '\n\n');
  } catch (_) { }
}
function sseBroadcast(event, data, opts) {
  opts = opts || {};
  for (const [uid, set] of sseClients) {
    if (opts.exceptUid && uid === opts.exceptUid) continue;
    if (opts.onlyUid && uid !== opts.onlyUid) continue;
    for (const res of [...set]) sseSend(res, event, data);
  }
}
function broadcastPresence() {
  const users = onlineList();
  sseBroadcast('presence', { users, count: users.length, serverTime: now() });
}

function socialSnapshot(uid) {
  const acc = findAccount(uid);
  if (!acc) return null;
  const online = new Set(onlineUids());
  const friends = friendsOf(uid).map(findAccount).filter(Boolean).map(a => ({
    ...publicUser(a), online: online.has(a.uid),
  }));
  const incoming = db.requests
    .filter(r => r.to === uid && r.status === 'pending')
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(r => ({ id: r.id, fromUid: r.from, fromName: r.fromName, ts: r.createdAt }));
  const outgoing = db.requests
    .filter(r => r.from === uid && r.status === 'pending')
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(r => ({ id: r.id, toUid: r.to, toName: r.toName, ts: r.createdAt }));
  return {
    account: publicAccount(acc),
    friends,
    requests: incoming,
    outgoing,
    online: [...online].map(findAccount).filter(Boolean).map(publicUser),
    messages: db.messages.slice(-90),
    config: publicConfig(),
    serverTime: now(),
  };
}

/* ------------------------------- HTTP 工具 ------------------------------- */

function setCommonHeaders(res, req) {
  const origin = req.headers.origin;
  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.setHeader('Vary', 'Origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
}

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}
function ok(res, data) { json(res, 200, Object.assign({ ok: true }, data || {})); }
function fail(res, status, message, code) { json(res, status, { ok: false, error: message, code: code || 'ERROR' }); }

function readJson(req, limit) {
  limit = limit || 64 * 1024;
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('请求体过大'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(Object.assign(new Error('JSON 格式错误'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function bearer(req) {
  const h = String(req.headers.authorization || '');
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1] : '';
}
function authAccount(req) {
  const token = bearer(req) || new URL(req.url, 'http://x').searchParams.get('token') || '';
  return accountFromToken(token);
}
function authDev(req) { return !!devSession(req); }
function clientIp(req) {
  return String((req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket.remoteAddress || '').trim();
}

const rateBuckets = new Map();
function rateLimit(key, limit, windowMs) {
  const t = now();
  let b = rateBuckets.get(key);
  if (!b || t - b.start > windowMs) { b = { start: t, count: 0 }; rateBuckets.set(key, b); }
  b.count++;
  return b.count <= limit;
}

/* ------------------------------- 静态文件 ------------------------------- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const STATIC_ALLOW = new Set(['/天穹联机飞行模拟.html', '/sky.html', '/favicon.ico']);
function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '/index.html') rel = '/天穹联机飞行模拟.html';
  // 只暴露前端入口，避免把 server.js、data/ 数据库和会话文件当静态资源下载
  if (!STATIC_ALLOW.has(rel)) return fail(res, 404, '文件不存在');
  const file = path.resolve(PUBLIC_DIR, '.' + rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return fail(res, 403, '禁止访问');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return fail(res, 404, '文件不存在');
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    });
    fs.createReadStream(file).pipe(res);
  });
}

/* ------------------------------- 业务路由 ------------------------------- */

async function handleAuth(req, res, pathname) {
  if (req.method === 'POST' && pathname === '/api/auth/register') {
    if (!rateLimit('reg:' + clientIp(req), 8, 60 * 1000)) return fail(res, 429, '注册太频繁，请稍后再试', 'RATE');
    if (cfg().maintenance) return fail(res, 503, cfg().maintenanceText, 'MAINTENANCE');
    if (!cfg().registerOpen) return fail(res, 403, '注册通道已关闭，请联系管理员', 'REGISTER_CLOSED');
    const body = await readJson(req);
    const name = cleanName(body.name);
    const password = String(body.password || '');
    if (!validName(name)) return fail(res, 400, '账号 3–16 位，只能用中文、字母、数字和下划线', 'BAD_NAME');
    if (!validPassword(password)) return fail(res, 400, '密码至少 6 位，且同时包含字母和数字', 'BAD_PASSWORD');
    if (isDevAdminName(name) && !validStrongDevPassword(password)) {
      return fail(res, 400, '开发管理员账号密码至少 ' + DEV_ADMIN_MIN_PW + ' 位，且包含大小写字母、数字和符号', 'WEAK_ADMIN_PASSWORD');
    }
    purgeExpired();
    if (findDeletedByName(name)) {
      return fail(res, 409, '这个账号已被开发人员注销，不能重新注册；如需恢复请联系管理员', 'ACCOUNT_DELETED');
    }
    if (cfg().maxAccounts > 0 && Object.keys(db.accounts).length >= cfg().maxAccounts) {
      return fail(res, 403, '账号数量已达服务器上限，请联系管理员', 'ACCOUNT_LIMIT');
    }
    if (findRegisteredByName(name)) return fail(res, 409, '这个 ID 已被注册，换一个名字', 'NAME_TAKEN');
    const uid = randomHex(8);
    const salt = crypto.randomBytes(16).toString('base64');
    const acc = {
      uid,
      name,
      nameKey: nameKey(name),
      guest: false,
      salt,
      hash: hashPassword(password, salt),
      iter: 120000,
      algo: 'pbkdf2',
      createdAt: now(),
      expiresAt: now() + cfg().accountTtlHours * HOUR,
      lastLoginAt: now(),
      flights: 0,
    };
    db.accounts[uid] = acc;
    const sess = issueSession(acc);
    saveDB();
    broadcastPresence();
    return ok(res, { token: sess.token, sessionExpiresAt: sess.expiresAt, account: publicAccount(acc), snapshot: socialSnapshot(uid) });
  }

  if (req.method === 'POST' && pathname === '/api/auth/login') {
    if (!rateLimit('login:' + clientIp(req), 20, 60 * 1000)) return fail(res, 429, '登录尝试太频繁，请稍后再试', 'RATE');
    if (cfg().maintenance) return fail(res, 503, cfg().maintenanceText, 'MAINTENANCE');
    const body = await readJson(req);
    const name = cleanName(body.name);
    if (findDeletedByName(name)) return fail(res, 403, '该账号已被开发人员注销，不能登录', 'ACCOUNT_DELETED');
    const acc = findRegisteredByName(name);
    if (!acc) return fail(res, 401, '没有这个账号，或账号已过期', 'NO_ACCOUNT');
    if (isExpired(acc)) { cleanupAccount(acc, 'expired'); return fail(res, 401, '该账号已过期，已自动注销，请重新注册', 'EXPIRED'); }
    if (!verifyPassword(String(body.password || ''), acc)) return fail(res, 401, '密码不对，再试一次', 'BAD_PASSWORD');
    acc.lastLoginAt = now();
    const sess = issueSession(acc);
    saveDB();
    broadcastPresence();
    return ok(res, { token: sess.token, sessionExpiresAt: sess.expiresAt, account: publicAccount(acc), snapshot: socialSnapshot(acc.uid) });
  }

  if (req.method === 'POST' && pathname === '/api/auth/guest') {
    if (!rateLimit('guest:' + clientIp(req), 20, 60 * 1000)) return fail(res, 429, '游客进入太频繁，请稍后再试', 'RATE');
    if (cfg().maintenance) return fail(res, 503, cfg().maintenanceText, 'MAINTENANCE');
    if (!cfg().guestOpen) return fail(res, 403, '游客通道已关闭，请注册账号', 'GUEST_CLOSED');
    purgeExpired();
    if (cfg().maxAccounts > 0 && Object.keys(db.accounts).length >= cfg().maxAccounts) {
      return fail(res, 403, '账号数量已达服务器上限，请联系管理员', 'ACCOUNT_LIMIT');
    }
    const body = await readJson(req);
    let name = cleanName(body.name) || '游客飞行员';
    if (!validName(name) || findDeletedByName(name)) name = '游客' + String(Math.floor(1000 + Math.random() * 9000));
    const uid = 'g' + randomHex(8);
    const acc = {
      uid, name, nameKey: nameKey(name), guest: true,
      createdAt: now(), expiresAt: now() + cfg().guestTtlHours * HOUR,
      lastLoginAt: now(), flights: 0,
    };
    db.accounts[uid] = acc;
    const sess = issueSession(acc);
    saveDB();
    broadcastPresence();
    return ok(res, { token: sess.token, sessionExpiresAt: sess.expiresAt, account: publicAccount(acc), snapshot: socialSnapshot(uid) });
  }

  if (req.method === 'GET' && pathname === '/api/auth/me') {
    const hit = authAccount(req);
    if (!hit) return fail(res, 401, '登录已失效，请重新登录', 'NO_SESSION');
    return ok(res, { account: publicAccount(hit.account), snapshot: socialSnapshot(hit.account.uid) });
  }

  if (req.method === 'POST' && pathname === '/api/auth/logout') {
    const hit = authAccount(req);
    if (hit) {
      delete db.sessions[hit.tokenHash];
      saveDB();
      broadcastPresence();
    }
    return ok(res, {});
  }

  return false;
}

async function handleSocial(req, res, pathname, url) {
  const hit = authAccount(req);
  if (!hit) return fail(res, 401, '请先登录正式账号或游客进入', 'NO_SESSION');
  const acc = hit.account;

  if (req.method === 'GET' && pathname === '/api/social/snapshot') {
    return ok(res, { snapshot: socialSnapshot(acc.uid) });
  }

  /* ---- 服务端房间大厅：两个浏览器必须看到同一张房间表 ---- */
  if (req.method === 'GET' && pathname === '/api/rooms') {
    purgeLiveRooms();
    const rooms = [...LIVE_ROOMS.values()]
      .sort((a, b) => (Number(b.seen) || 0) - (Number(a.seen) || 0))
      .map(publicRoom);
    return ok(res, { rooms, ttlMs: ROOM_TTL_MS, serverTime: now(), serverId: db.meta.serverId || '' });
  }
  if (req.method === 'POST' && pathname === '/api/rooms/heartbeat') {
    if (!rateLimit('roomhb:' + acc.uid, 4, 2000)) return fail(res, 429, '房间心跳太频繁', 'RATE');
    const body = await readJson(req);
    const code = String(body.code || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{5}$/.test(code)) return fail(res, 400, '房间号必须是 5 位字母或数字', 'BAD_CODE');
    purgeLiveRooms();
    const old = LIVE_ROOMS.get(code);
    if (old && old.uid !== acc.uid && now() - Number(old.seen || 0) <= ROOM_TTL_MS) {
      return fail(res, 409, '房间号已被占用，请重新创建', 'ROOM_CODE_TAKEN');
    }
    // 同一房主只保留最新房间，避免旧房间心跳残留。
    for (const [c, r] of LIVE_ROOMS) if (r && r.uid === acc.uid && c !== code) LIVE_ROOMS.delete(c);
    const map = body.map === 'realworld' ? 'realworld' : 'classic';
    const rec = {
      code, uid: acc.uid, host: acc.name,
      n: Math.round(clampNum(body.n, 1, 8, 1)),
      map,
      spawn: String(body.spawn || 'air').replace(/[^a-z_]/gi, '').slice(0, 16) || 'air',
      mapLat: map === 'realworld' ? Number(body.mapLat) || 0 : 0,
      mapLon: map === 'realworld' ? Number(body.mapLon) || 0 : 0,
      seen: now(),
    };
    LIVE_ROOMS.set(code, rec);
    return ok(res, { room: publicRoom(rec), ttlMs: ROOM_TTL_MS, serverId: db.meta.serverId || '' });
  }
  if (req.method === 'POST' && pathname === '/api/rooms/leave') {
    const body = await readJson(req);
    const code = String(body.code || '').trim().toUpperCase();
    const rec = LIVE_ROOMS.get(code);
    if (rec && rec.uid === acc.uid) LIVE_ROOMS.delete(code);
    return ok(res, { left: !!(rec && rec.uid === acc.uid) });
  }

  if (req.method === 'GET' && pathname === '/api/friends/search') {
    const q = cleanName(url.searchParams.get('q') || '');
    if (!q) return ok(res, { q, results: [] });
    const k = nameKey(q);
    const online = onlineUids();
    const results = Object.values(db.accounts)
      .filter(a => a && a.uid !== acc.uid && a.nameKey.includes(k))
      .map(a => {
        const pending = db.requests.find(r => r.status === 'pending' &&
          ((r.from === acc.uid && r.to === a.uid) || (r.from === a.uid && r.to === acc.uid)));
        return {
          uid: a.uid, name: a.name, guest: !!a.guest, online: online.has(a.uid),
          isFriend: areFriends(acc.uid, a.uid),
          pending: !!pending,
          pendingIncoming: !!(pending && pending.to === acc.uid),
        };
      })
      .sort((a, b) => {
        const ae = nameKey(a.name) === k ? 0 : 1, be = nameKey(b.name) === k ? 0 : 1;
        if (ae !== be) return ae - be;
        if (a.online !== b.online) return a.online ? -1 : 1;
        return a.name.localeCompare(b.name, 'zh-CN');
      })
      .slice(0, 12);
    return ok(res, { q, results });
  }

  if (req.method === 'POST' && pathname === '/api/friends/request') {
    if (!rateLimit('freq:' + acc.uid, cfg().friendRequestPerMin, 60 * 1000)) return fail(res, 429, '好友请求太频繁', 'RATE');
    const body = await readJson(req);
    let target = body.uid ? findAccount(body.uid) : findAccountByName(cleanName(body.name));
    if (!target) return fail(res, 404, '没有找到这个飞行员', 'NO_TARGET');
    if (target.uid === acc.uid) return fail(res, 400, '不能添加自己', 'SELF');
    if (areFriends(acc.uid, target.uid)) return fail(res, 409, '你们已经是好友了', 'ALREADY_FRIEND');
    const pending = pendingBetween(acc.uid, target.uid);
    if (pending) {
      if (pending.to === acc.uid) return fail(res, 409, '对方已经向你发过请求，请到好友请求里处理', 'INCOMING_PENDING');
      return fail(res, 409, '请求已发送，等待对方同意', 'PENDING');
    }
    const request = {
      id: 'r' + randomHex(8),
      from: acc.uid, fromName: acc.name,
      to: target.uid, toName: target.name,
      status: 'pending', createdAt: now(),
    };
    db.requests.push(request);
    saveDB();
    const payload = {
      request: { id: request.id, fromUid: acc.uid, fromName: acc.name, ts: request.createdAt },
      snapshot: socialSnapshot(target.uid),
    };
    sseBroadcast('friend_request', payload, { onlyUid: target.uid });
    return ok(res, { request: { id: request.id, toUid: target.uid, toName: target.name } });
  }

  if (req.method === 'POST' && pathname === '/api/friends/respond') {
    const body = await readJson(req);
    const reqId = String(body.id || '');
    const request = db.requests.find(r => r.id === reqId && r.to === acc.uid && r.status === 'pending');
    if (!request) return fail(res, 404, '请求不存在或已处理', 'NO_REQUEST');
    const accept = !!body.accept;
    if (accept && cfg().maxFriendsPerUser > 0) {
      if (friendsOf(acc.uid).length >= cfg().maxFriendsPerUser || friendsOf(request.from).length >= cfg().maxFriendsPerUser) {
        return fail(res, 403, '好友数量已达服务器上限', 'FRIEND_LIMIT');
      }
    }
    request.status = accept ? 'accepted' : 'rejected';
    request.respondedAt = now();
    if (accept) addFriendship(acc.uid, request.from);
    saveDB();
    const requester = findAccount(request.from);
    const me = findAccount(acc.uid);
    if (requester) {
      sseBroadcast('friend_result', {
        accepted: accept,
        requestId: request.id,
        friend: publicUser(me),
        snapshot: socialSnapshot(requester.uid),
      }, { onlyUid: requester.uid });
    }
    sseBroadcast('friend_update', {
      requestId: request.id,
      accepted: accept,
      friend: publicUser(requester),
      snapshot: socialSnapshot(acc.uid),
    }, { onlyUid: acc.uid });
    return ok(res, { accepted: accept, friend: publicUser(requester) });
  }

  if (req.method === 'POST' && pathname === '/api/friends/remove') {
    const body = await readJson(req);
    const other = String(body.uid || '');
    const before = db.friendships.length;
    db.friendships = db.friendships.filter(f => !((f.a === acc.uid && f.b === other) || (f.b === acc.uid && f.a === other)));
    if (db.friendships.length === before) return fail(res, 404, '对方不是你的好友', 'NOT_FRIEND');
    db.requests = db.requests.filter(r => !((r.from === acc.uid && r.to === other) || (r.from === other && r.to === acc.uid)));
    saveDB();
    sseBroadcast('friend_update', { removed: true, uid: other, snapshot: socialSnapshot(other) }, { onlyUid: other });
    return ok(res, {});
  }

  if (req.method === 'POST' && pathname === '/api/friends/invite') {
    if (!rateLimit('room_invite:' + acc.uid, 12, 60 * 1000)) return fail(res, 429, '邀请太频繁，请稍后再试', 'RATE');
    const body = await readJson(req);
    const target = body.uid ? findAccount(body.uid) : findAccountByName(cleanName(body.name));
    if (!target) return fail(res, 404, '没有找到这个飞行员', 'NO_TARGET');
    if (target.uid === acc.uid) return fail(res, 400, '不能邀请自己', 'SELF');
    if (!areFriends(acc.uid, target.uid)) return fail(res, 403, '对方不是你的好友', 'NOT_FRIEND');
    const code = String(body.code || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{5}$/.test(code)) return fail(res, 400, '房间号无效', 'BAD_ROOM');
    if (!onlineUids().has(target.uid)) return fail(res, 409, '好友当前不在线，稍后再试', 'FRIEND_OFFLINE');
    const map = body.map === 'realworld' ? 'realworld' : 'classic';
    const payload = {
      fromUid: acc.uid,
      fromName: acc.name,
      code,
      map,
      mapName: map === 'realworld' ? '真实卫星地图' : '经典地图',
      ts: now(),
    };
    sseBroadcast('room_invite', payload, { onlyUid: target.uid });
    return ok(res, { sent: true, toUid: target.uid, toName: target.name });
  }

  if (req.method === 'GET' && pathname === '/api/chat/messages') {
    const after = Number(url.searchParams.get('after') || 0);
    const items = db.messages.filter(m => Number(m.id) > after).slice(-100);
    return ok(res, { messages: items, online: onlineList(), serverTime: now() });
  }

  if (req.method === 'POST' && pathname === '/api/chat') {
    if (!cfg().chatOpen) return fail(res, 403, '聊天大厅已关闭，请联系管理员', 'CHAT_CLOSED');
    if (!rateLimit('chat:' + acc.uid, cfg().chatRatePer10s, 10 * 1000)) return fail(res, 429, '发得太快了，稍等一下', 'RATE');
    const body = await readJson(req);
    const chatMax = cfg().chatMaxLength;
    let text = String(body.text || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, chatMax);
    if (!text) return fail(res, 400, '消息不能为空', 'EMPTY');
    if (text.length > chatMax) text = text.slice(0, chatMax);
    const msg = {
      id: String(db.meta.nextMessageId++),
      uid: acc.uid,
      name: acc.name,
      text,
      ts: now(),
    };
    db.messages.push(msg);
    if (db.messages.length > cfg().maxMessages) db.messages.splice(0, db.messages.length - cfg().maxMessages);
    saveDB();
    sseBroadcast('chat', { message: msg });
    return ok(res, { message: msg });
  }

  return false;
}

async function handleDevWebauthnBegin(req, res) {
  if (!rateLimit('webauthn:' + clientIp(req), 20, 60 * 1000)) return fail(res, 429, '安全密钥操作太频繁', 'RATE');
  if (!devAdminReady()) return fail(res, 503, '未配置开发管理员', 'DEV_MFA_NOT_CONFIGURED');
  const body = await readJson(req);
  const mode = String(body.mode || '');
  if (mode !== 'register' && mode !== 'auth') return fail(res, 400, 'mode 必须是 register 或 auth', 'BAD_REQUEST');
  let acc = null;
  if (mode === 'register') {
    const ds = devSession(req);
    if (!ds) return fail(res, 401, '请先解锁开发面板，再绑定安全密钥', 'NO_DEV_SESSION');
    acc = ds.account;
  } else {
    const hit = accountFromToken(bearer(req));
    if (!hit) return fail(res, 401, '请先登录管理员账号', 'DEV_LOGIN_REQUIRED');
    acc = hit.account;
    if (!isDevAdmin(acc)) return fail(res, 403, '当前账号不在开发管理员名单中', 'DEV_ADMIN_REQUIRED');
    if (!rateLimit('webauthn-pw:' + acc.uid, 8, 60 * 1000)) return fail(res, 429, '验证太频繁，请稍后再试', 'RATE');
    const password = String(body.password || '');
    if (!verifyPassword(password, acc)) return fail(res, 401, '管理员账号密码错误', 'BAD_DEV_PASSWORD');
    if (!validStrongDevPassword(password)) {
      return fail(res, 403, '管理员密码强度不足：至少 ' + DEV_ADMIN_MIN_PW + ' 位，且包含大小写字母、数字和符号', 'WEAK_ADMIN_PASSWORD');
    }
  }
  const credentials = devWebauthnCredentials(acc.uid);
  if (mode === 'auth' && credentials.length === 0) {
    return fail(res, 404, '当前管理员还没有绑定安全密钥；请先用 TOTP 解锁后在调试页绑定', 'NO_WEBAUTHN');
  }
  cleanupWebauthnFlows();
  const rpId = requestRpId(req);
  const origin = requestOrigin(req);
  const challenge = b64uEncode(crypto.randomBytes(32));
  const flowId = randomHex(16);
  DEV_WEBAUTHN_FLOWS.set(flowId, {
    uid: acc.uid,
    mode,
    challenge,
    rpId,
    origin,
    expiresAt: now() + 120 * 1000,
  });
  const rp = { name: 'SKYLINE 天穹', id: rpId };
  if (mode === 'register') {
    const options = {
      challenge,
      rp,
      user: {
        id: b64uEncode(Buffer.from(acc.uid, 'utf8')),
        name: acc.name,
        displayName: acc.name,
      },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      timeout: 60000,
      attestation: 'none',
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
      excludeCredentials: credentials.map(c => ({ type: 'public-key', id: c.credentialId })),
    };
    return ok(res, { flowId, options });
  }
  const options = {
    challenge,
    rpId,
    timeout: 60000,
    userVerification: 'preferred',
    allowCredentials: credentials.map(c => ({ type: 'public-key', id: c.credentialId })),
  };
  return ok(res, { flowId, options });
}

async function handleDevWebauthnFinish(req, res) {
  if (!rateLimit('webauthn-finish:' + clientIp(req), 20, 60 * 1000)) return fail(res, 429, '安全密钥操作太频繁', 'RATE');
  const body = await readJson(req);
  const flowId = String(body.flowId || '');
  const flow = DEV_WEBAUTHN_FLOWS.get(flowId);
  DEV_WEBAUTHN_FLOWS.delete(flowId);
  if (!flow || Number(flow.expiresAt || 0) <= now()) {
    return fail(res, 400, '安全密钥验证已过期，请重新发起', 'WEBAUTHN_EXPIRED');
  }
  try {
    if (flow.mode === 'register') {
      const record = verifyRegistration(flow, body);
      const duplicate = db.devWebauthn.find(c => c.credentialId === record.credentialId);
      if (duplicate) return fail(res, 409, '这把安全密钥已经绑定过', 'WEBAUTHN_DUPLICATE');
      db.devWebauthn.push(record);
      saveDB(true);
      return ok(res, {
        credential: publicWebauthnCredential(record),
        credentials: devWebauthnCredentials(flow.uid).map(publicWebauthnCredential),
      });
    }
    const record = verifyAssertion(flow, body);
    const acc = findAccount(flow.uid);
    if (!acc || isExpired(acc) || !isDevAdmin(acc)) return fail(res, 403, '管理员账号不可用', 'DEV_ADMIN_REQUIRED');
    saveDB();
    const sess = issueSession(acc, { dev: true });
    return ok(res, {
      token: sess.token,
      expiresAt: sess.expiresAt,
      admin: publicUser(acc),
      mfa: 'account-password+webauthn',
      credentialId: record.credentialId,
      status: devStatus(),
    });
  } catch (e) {
    return fail(res, 400, e.message || '安全密钥验证失败', 'WEBAUTHN_FAILED');
  }
}

async function handleDev(req, res, pathname, url) {
  if (req.method === 'POST' && pathname === '/api/dev/webauthn/begin') {
    return handleDevWebauthnBegin(req, res);
  }
  if (req.method === 'POST' && pathname === '/api/dev/webauthn/finish') {
    return handleDevWebauthnFinish(req, res);
  }
  if (req.method === 'POST' && pathname === '/api/dev/unlock') {
    if (!rateLimit('dev:' + clientIp(req), 6, 60 * 1000)) return fail(res, 429, '尝试太频繁', 'RATE');
    if (!devMfaReady()) {
      return fail(res, 503, '开发双因子未配置：请设置 DEV_ADMIN_NAMES/DEV_ADMIN_UIDS 与 DEV_TOTP_SECRET', 'DEV_MFA_NOT_CONFIGURED');
    }
    const hit = accountFromToken(bearer(req));
    if (!hit) return fail(res, 401, '请先登录管理员账号，再解锁开发面板', 'DEV_LOGIN_REQUIRED');
    const acc = hit.account;
    if (!isDevAdmin(acc)) return fail(res, 403, '当前账号不在开发管理员名单中', 'DEV_ADMIN_REQUIRED');
    if (!rateLimit('devacct:' + acc.uid, 8, 60 * 1000)) return fail(res, 429, '该账号验证太频繁，请稍后再试', 'RATE');
    const body = await readJson(req);
    const password = String(body.password || '');
    if (!verifyPassword(password, acc)) return fail(res, 401, '管理员账号密码错误', 'BAD_DEV_PASSWORD');
    if (!validStrongDevPassword(password)) {
      return fail(res, 403, '管理员密码强度不足：至少 ' + DEV_ADMIN_MIN_PW + ' 位，且包含大小写字母、数字和符号', 'WEAK_ADMIN_PASSWORD');
    }
    const totp = String(body.totp || '').replace(/\s+/g, '');
    if (!verifyTotp(totp, acc.uid)) return fail(res, 401, 'TOTP 动态码错误或已使用', 'BAD_DEV_TOTP');
    const sess = issueSession(acc, { dev: true });
    return ok(res, {
      token: sess.token,
      expiresAt: sess.expiresAt,
      admin: publicUser(acc),
      mfa: 'account-password+totp',
      status: devStatus(),
    });
  }

  if (!authDev(req)) return fail(res, 401, '开发人员会话无效', 'NO_DEV_SESSION');

  if (req.method === 'GET' && pathname === '/api/dev/status') {
    return ok(res, { status: devStatus() });
  }

  /* ---- 安全密钥（硬件 Key / 通行密钥） ---- */
  if (req.method === 'GET' && pathname === '/api/dev/webauthn') {
    const ds = devSession(req);
    if (!ds) return fail(res, 401, '开发人员会话无效', 'NO_DEV_SESSION');
    return ok(res, { credentials: devWebauthnCredentials(ds.account.uid).map(publicWebauthnCredential) });
  }
  if (req.method === 'POST' && pathname === '/api/dev/webauthn/remove') {
    const ds = devSession(req);
    if (!ds) return fail(res, 401, '开发人员会话无效', 'NO_DEV_SESSION');
    const body = await readJson(req);
    const id = String(body.id || '');
    const before = db.devWebauthn.length;
    db.devWebauthn = db.devWebauthn.filter(c => !(c.credentialId === id && c.uid === ds.account.uid));
    if (db.devWebauthn.length === before) return fail(res, 404, '安全密钥不存在', 'NO_WEBAUTHN');
    saveDB(true);
    return ok(res, { removed: true });
  }

  /* ---- 运行参数 ---- */
  if (req.method === 'GET' && pathname === '/api/dev/config') {
    return ok(res, { config: cfg() });
  }
  if (req.method === 'POST' && pathname === '/api/dev/config') {
    const body = await readJson(req);
    const patch = (body && typeof body.config === 'object' && body.config) ? body.config : body;
    const next = normalizeConfig(Object.assign({}, cfg(), patch || {}));
    db.meta.config = next;
    saveDB(true);
    sseBroadcast('config', { config: next });
    return ok(res, { config: next });
  }

  /* ---- 账号 ---- */
  if (req.method === 'GET' && pathname === '/api/dev/accounts') {
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    const limit = Math.round(clampNum(url.searchParams.get('limit'), 1, 200, 100));
    let list = Object.values(db.accounts);
    if (q) list = list.filter(a => String(a.name || '').toLowerCase().includes(q) || String(a.uid || '').toLowerCase().includes(q));
    const accounts = list
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      .map(a => ({
        uid: a.uid, name: a.name, guest: !!a.guest,
        createdAt: a.createdAt, expiresAt: a.expiresAt,
        online: onlineUids().has(a.uid), lastLoginAt: a.lastLoginAt,
        sessions: Object.values(db.sessions).filter(s => s.uid === a.uid && !s.dev).length,
      }));
    return ok(res, { accounts, total: Object.keys(db.accounts).length, q });
  }
  if (req.method === 'POST' && pathname === '/api/dev/account/update') {
    const body = await readJson(req);
    const acc = body.uid ? findAccount(body.uid) : findAccountByName(cleanName(body.name));
    if (!acc) return fail(res, 404, '账号不存在', 'NO_ACCOUNT');

    if (body.expire) {
      const name = acc.name;
      cleanupAccount(acc, 'dev_expire');
      return ok(res, { uid: acc.uid, name, expired: true });
    }

    const changed = [];
    let newName = null, password = null, ttlHours = null, addHours = null;

    // 先完成全部校验，避免中途失败留下“内存已改、磁盘未存”的半成品
    if (body.newName !== undefined) {
      const nn = cleanName(body.newName);
      if (!validName(nn)) return fail(res, 400, '账号 3–16 位，只能用中文、字母、数字和下划线', 'BAD_NAME');
      const other = findAccountByName(nn);
      if (other && other.uid !== acc.uid) return fail(res, 409, '这个 ID 已被占用', 'NAME_TAKEN');
      newName = nn;
    }
    if (body.password !== undefined) {
      const pw = String(body.password || '');
      const finalName = newName !== null ? newName : acc.name;
      const finalAdmin = isDevAdminName(finalName) || DEV_ADMIN_UIDS.includes(String(acc.uid || ''));
      if (finalAdmin ? !validStrongDevPassword(pw) : !validPassword(pw)) {
        return fail(res, finalAdmin ? 403 : 400,
          finalAdmin ? '开发管理员密码至少 ' + DEV_ADMIN_MIN_PW + ' 位，且包含大小写字母、数字和符号' : '密码至少 6 位，且同时包含字母和数字',
          finalAdmin ? 'WEAK_ADMIN_PASSWORD' : 'BAD_PASSWORD');
      }
      password = pw;
    } else if (newName !== null && isDevAdminName(newName) && !isDevAdminName(acc.name)) {
      return fail(res, 403, '把账号改名为开发管理员时，必须同时设置至少 ' + DEV_ADMIN_MIN_PW + ' 位的强密码', 'WEAK_ADMIN_PASSWORD');
    }
    if (body.ttlHours !== undefined) {
      const h = clampNum(body.ttlHours, 0.02, 168, NaN);
      if (!Number.isFinite(h)) return fail(res, 400, '有效期需要在 0.02–168 小时之间', 'BAD_HOURS');
      ttlHours = h;
    }
    if (body.addHours !== undefined) {
      const h = clampNum(body.addHours, 0.02, 168, NaN);
      if (!Number.isFinite(h)) return fail(res, 400, '延长时间需要在 0.02–168 小时之间', 'BAD_HOURS');
      addHours = h;
    }

    if (newName !== null) {
      acc.name = newName;
      acc.nameKey = nameKey(newName);
      changed.push('改名');
    }
    if (password !== null) {
      acc.salt = crypto.randomBytes(16).toString('base64');
      acc.hash = hashPassword(password, acc.salt);
      acc.iter = 120000;
      acc.algo = 'pbkdf2';
      changed.push('重置密码');
    }
    if (ttlHours !== null) {
      acc.expiresAt = now() + ttlHours * HOUR;
      changed.push('设为 ' + (Math.round(ttlHours * 100) / 100) + ' 小时');
    }
    if (addHours !== null) {
      const base = Math.max(now(), Number(acc.expiresAt) || 0);
      acc.expiresAt = base + addHours * HOUR;
      changed.push('延长 ' + (Math.round(addHours * 100) / 100) + ' 小时');
    }
    if (ttlHours !== null || addHours !== null) {
      // 关键：已登录的另一端也要跟着续期，不能只改账号记录。
      syncAccountSessions(acc);
      changed.push('现有登录已同步');
    }

    // 改密或明确要求踢下线：清掉该账号所有普通会话
    let kicked = false;
    if (body.kick || body.password !== undefined) {
      dropSessions(acc.uid, 'dev_kick');
      kicked = true;
      if (!body.kick) changed.push('旧会话失效');
    }

    saveDB(true);
    broadcastPresence();
    if (!kicked) {
      sseBroadcast('account_update', {
        account: publicAccount(acc),
        sessionExpiresAt: acc.expiresAt,
      }, { onlyUid: acc.uid });
    }
    return ok(res, { account: publicAccount(acc), kicked, message: changed.join('、') || '未修改' });
  }
  if (req.method === 'POST' && pathname === '/api/dev/expire') {
    const body = await readJson(req);
    const acc = body.uid ? findAccount(body.uid) : findAccountByName(cleanName(body.name));
    if (!acc) return fail(res, 404, '账号不存在', 'NO_ACCOUNT');
    cleanupAccount(acc, 'dev_expire');
    return ok(res, { uid: acc.uid, name: acc.name });
  }

  /* ---- 聊天 ---- */
  if (req.method === 'GET' && pathname === '/api/dev/messages') {
    const limit = Math.round(clampNum(url.searchParams.get('limit'), 1, 200, 60));
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
    let list = db.messages;
    if (q) list = list.filter(m => String(m.text || '').toLowerCase().includes(q) || String(m.name || '').toLowerCase().includes(q));
    return ok(res, { messages: list.slice(-limit), total: db.messages.length, q });
  }
  if (req.method === 'POST' && pathname === '/api/dev/message/delete') {
    const body = await readJson(req);
    const id = String(body.id || '');
    const idx = db.messages.findIndex(m => String(m.id) === id);
    if (idx < 0) return fail(res, 404, '消息不存在或已删除', 'NO_MESSAGE');
    db.messages.splice(idx, 1);
    saveDB(true);
    sseBroadcast('chat_delete', { id });
    return ok(res, { id });
  }
  if (req.method === 'POST' && pathname === '/api/dev/chat/clear') {
    const count = db.messages.length;
    db.messages = [];
    saveDB(true);
    sseBroadcast('chat_clear', { count });
    return ok(res, { count });
  }
  if (req.method === 'POST' && pathname === '/api/dev/announce') {
    const body = await readJson(req);
    if (body.clear === true) {
      const ts = now();
      cfg().announcement = '';
      cfg().announcementAt = ts;
      saveDB(true);
      sseBroadcast('announcement', { text: '', ts });
      return ok(res, { cleared: true, announcement: { text: '', ts } });
    }
    const text = String(body.text || '').trim().slice(0, 160);
    if (!text) return fail(res, 400, '公告不能为空', 'EMPTY');
    const ts = now();
    const msg = { id: String(db.meta.nextMessageId++), uid: '', name: '系统', sys: true, text, ts };
    db.messages.push(msg);
    if (db.messages.length > cfg().maxMessages) db.messages.splice(0, db.messages.length - cfg().maxMessages);
    cfg().announcement = text;
    cfg().announcementAt = ts;
    saveDB(true);
    sseBroadcast('chat', { message: msg });
    sseBroadcast('announcement', { text, ts });
    return ok(res, { message: msg, announcement: { text, ts } });
  }

  /* ---- 好友关系 ---- */
  if (req.method === 'GET' && pathname === '/api/dev/friends') {
    const friends = db.friendships.map(f => {
      const a = findAccount(f.a), b = findAccount(f.b);
      return {
        id: f.id, a: f.a, b: f.b,
        aName: a ? a.name : '(已注销)', bName: b ? b.name : '(已注销)',
        aOnline: onlineUids().has(f.a), bOnline: onlineUids().has(f.b),
        createdAt: f.createdAt,
      };
    }).sort((x, y) => y.createdAt - x.createdAt).slice(0, 300);
    return ok(res, { friends, total: db.friendships.length });
  }
  if (req.method === 'POST' && pathname === '/api/dev/friend/remove') {
    const body = await readJson(req);
    const id = String(body.id || '');
    const idx = db.friendships.findIndex(f => f.id === id);
    if (idx < 0) return fail(res, 404, '好友关系不存在', 'NO_FRIEND');
    const [f] = db.friendships.splice(idx, 1);
    saveDB(true);
    for (const uid of [f.a, f.b]) {
      if (!findAccount(uid)) continue;
      const other = uid === f.a ? f.b : f.a;
      sseBroadcast('friend_update', { removed: true, uid: other, snapshot: socialSnapshot(uid) }, { onlyUid: uid });
    }
    return ok(res, { id });
  }

  if (req.method === 'POST' && pathname === '/api/dev/cleanup') {
    purgeExpired();
    return ok(res, { status: devStatus() });
  }

  return false;
}

function devStatus() {
  purgeExpired();
  let dbBytes = 0;
  try { dbBytes = fs.statSync(DB_FILE).size; } catch (_) { }
  return {
    version: VERSION,
    uptimeSec: Math.floor((now() - STARTED_AT) / 1000),
    serverTime: now(),
    accounts: Object.keys(db.accounts).length,
    registered: Object.values(db.accounts).filter(a => !a.guest).length,
    guests: Object.values(db.accounts).filter(a => a.guest).length,
    online: onlineList().length,
    onlineUsers: onlineList(),
    sessions: Object.values(db.sessions).filter(s => !s.dev).length,
    friends: db.friendships.length,
    pendingRequests: db.requests.filter(r => r.status === 'pending').length,
    messages: db.messages.length,
    dbBytes,
    devMfaConfigured: devMfaReady(),
    devAdminConfigured: (DEV_ADMIN_NAMES.length + DEV_ADMIN_UIDS.length) > 0,
    devAdminCount: DEV_ADMIN_NAMES.length + DEV_ADMIN_UIDS.length,
    devWebauthnCount: db.devWebauthn.length,
    devMfaMode: 'account-password+totp (+ optional webauthn)',
    accountTtlHours: cfg().accountTtlHours,
    config: cfg(),
  };
}

/* ------------------------------- SSE 入口 ------------------------------- */

function handleEvents(req, res, url) {
  const token = url.searchParams.get('token') || '';
  const hit = accountFromToken(token);
  if (!hit) {
    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end('invalid session');
  }
  const acc = hit.account;
  setCommonHeaders(res, req);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n');
  res.write(': connected\n\n');
  if (!sseClients.has(acc.uid)) sseClients.set(acc.uid, new Set());
  sseClients.get(acc.uid).add(res);

  sseSend(res, 'snapshot', socialSnapshot(acc.uid));
  broadcastPresence();

  const heartbeat = setInterval(() => {
    try { res.write(': hb ' + now() + '\n\n'); } catch (_) { }
  }, 20000);

  const cleanup = () => {
    clearInterval(heartbeat);
    const set = sseClients.get(acc.uid);
    if (set) {
      set.delete(res);
      if (!set.size) sseClients.delete(acc.uid);
    }
    broadcastPresence();
  };
  req.on('close', cleanup);
  req.on('aborted', cleanup);
}

/* ------------------------------- 主服务 ------------------------------- */


/* ------------------------- 联机转发 WebSocket ------------------------- */
/* 零依赖 WebSocket：/ws/room?code=XXXXX&token=...，由本服务器转发房间消息。
   好处：不依赖 PeerJS 公共信令，也不要求玩家之间 NAT 直连；只要两个浏览器
   能打开同一台 server.js，就能进同一房间。 */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const ROOM_WS = new Map(); // code -> Map(id -> client)

function wsAcceptKey(key) {
  return crypto.createHash('sha1').update(String(key) + WS_GUID).digest('base64');
}
function wsFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload || ''), 'utf8');
  const len = data.length;
  let head;
  if (len < 126) {
    head = Buffer.alloc(2);
    head[1] = len;
  } else if (len <= 0xffff) {
    head = Buffer.alloc(4);
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  head[0] = 0x80 | opcode;
  return Buffer.concat([head, data]);
}
function wsWrite(c, opcode, payload) {
  try {
    if (!c || !c.socket || c.socket.destroyed) return;
    c.socket.write(wsFrame(opcode, payload));
  } catch (_) { }
}
function wsSend(c, obj) {
  if (!c || !c.socket || c.socket.destroyed) return;
  wsWrite(c, 0x1, JSON.stringify(obj == null ? {} : obj));
}
function wsClose(c, code, reason) {
  if (!c || !c.socket || c.socket.destroyed) return;
  const reasonBuf = Buffer.from(String(reason || ''), 'utf8').slice(0, 120);
  const body = Buffer.alloc(2 + reasonBuf.length);
  body.writeUInt16BE(code || 1000, 0);
  reasonBuf.copy(body, 2);
  try { c.socket.write(wsFrame(0x8, body)); } catch (_) { }
  try { c.socket.end(); } catch (_) { }
}
function wsRoomSet(code) {
  let set = ROOM_WS.get(code);
  if (!set) { set = new Map(); ROOM_WS.set(code, set); }
  return set;
}
function wsRoomNotifyHost(code, msg) {
  const set = ROOM_WS.get(code);
  if (!set) return;
  const host = set.get('host');
  if (host) wsSend(host, msg);
}
function wsRoomDrop(code, client) {
  const set = ROOM_WS.get(code);
  if (!set || set.get(client.id) !== client) return;
  set.delete(client.id);
  if (client.isHost) {
    for (const [id, c] of set) {
      if (id === 'host') continue;
      wsSend(c, { t: 'host_gone', message: '房主已离开房间' });
      wsClose(c, 1000, 'host gone');
    }
    set.clear();
    ROOM_WS.delete(code);
    LIVE_ROOMS.delete(code);
  } else {
    wsRoomNotifyHost(code, { t: 'peer_leave', id: client.id, name: client.name });
  }
  if (!set.size) ROOM_WS.delete(code);
}
function wsHandleUpgrade(req, socket, head) {
  let url;
  try { url = new URL(req.url, 'http://' + (req.headers.host || 'localhost')); } catch (_) { socket.destroy(); return; }
  if (url.pathname !== '/ws/room') { socket.destroy(); return; }
  function reject(status, text) {
    try {
      socket.write('HTTP/1.1 ' + status + ' Error\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ' + Buffer.byteLength(text) + '\r\n\r\n' + text);
    } catch (_) { }
    socket.destroy();
  }
  const token = url.searchParams.get('token') || '';
  const hit = accountFromToken(token);
  if (!hit) return reject(401, 'invalid session');
  const code = String(url.searchParams.get('code') || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{5}$/.test(code)) return reject(400, 'bad room code');
  purgeLiveRooms();
  const room = LIVE_ROOMS.get(code);
  if (!room) return reject(410, 'room not found');
  const key = req.headers['sec-websocket-key'];
  if (!key) return reject(400, 'websocket key missing');
  const acc = hit.account;
  const isHost = room.uid === acc.uid;
  const set = wsRoomSet(code);
  if (set.size >= 9) return reject(409, 'room full');
  let id = isHost ? 'host' : ('p' + randomHex(4));
  while (set.has(id)) id = 'p' + randomHex(4);
  try {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + wsAcceptKey(key) + '\r\n\r\n');
  } catch (_) { socket.destroy(); return; }
  socket.setNoDelay(true);
  socket.setTimeout(0);
  const client = {
    id, code, name: acc.name || '飞行员', uid: acc.uid, isHost,
    socket, buf: Buffer.alloc(0), frag: null, lastSeen: now(), closed: false,
  };
  set.set(id, client);
  wsSend(client, {
    t: 'relay_ready', id, role: isHost ? 'host' : 'guest', code,
    host: room.host, map: room.map, spawn: room.spawn,
    mapLat: Number(room.mapLat) || 0, mapLon: Number(room.mapLon) || 0,
    serverId: db.meta.serverId || '',
  });
  if (isHost) {
    for (const [gid, g] of set) {
      if (gid === 'host') continue;
      wsSend(client, { t: 'peer_join', id: gid, name: g.name });
    }
  } else {
    wsRoomNotifyHost(code, { t: 'peer_join', id, name: client.name });
  }

  function onText(text) {
    let msg = null;
    try { msg = JSON.parse(text); } catch (_) { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'relay_ping') { wsSend(client, { t: 'relay_pong', ts: now() }); return; }
    if (msg.t === 'relay_pong') return;
    if (isHost && msg.t === 'relay_close_peer') {
      const target = set.get(String(msg.to || ''));
      if (target && target !== client) { wsSend(target, { t: 'kicked' }); wsClose(target, 1000, 'closed by host'); }
      return;
    }
    if (isHost) {
      const payload = msg.payload == null ? null : msg.payload;
      if (payload == null) return;
      const to = String(msg.to || '');
      if (to) {
        const target = set.get(to);
        if (target && target !== client) wsSend(target, { t: 'payload', from: 'host', payload });
      } else {
        for (const [gid, g] of set) {
          if (gid === 'host' || g === client) continue;
          wsSend(g, { t: 'payload', from: 'host', payload });
        }
      }
    } else {
      const payload = msg.payload == null ? null : msg.payload;
      if (payload == null) return;
      wsRoomNotifyHost(code, { t: 'payload', from: id, payload });
    }
  }

  function onFrame(opcode, payload, fin) {
    client.lastSeen = now();
    if (opcode === 0x8) { wsRoomDrop(code, client); wsClose(client, 1000, 'bye'); return; }
    if (opcode === 0x9) { wsWrite(client, 0xA, payload); return; }
    if (opcode === 0xA) return;
    if (opcode === 0x1 || opcode === 0x2) {
      let data = payload;
      if (!fin) { client.frag = (client.frag ? Buffer.concat([client.frag, data]) : data); return; }
      if (client.frag) { data = Buffer.concat([client.frag, data]); client.frag = null; }
      if (data.length > 256 * 1024) { wsClose(client, 1009, 'too large'); return; }
      if (opcode === 0x1) onText(data.toString('utf8'));
    }
  }

  function onData(chunk) {
    if (client.closed) return;
    client.buf = client.buf.length ? Buffer.concat([client.buf, chunk]) : chunk;
    if (client.buf.length > 512 * 1024) { wsClose(client, 1009, 'too large'); return; }
    while (client.buf.length >= 2) {
      const b0 = client.buf[0], b1 = client.buf[1];
      const fin = !!(b0 & 0x80);
      const opcode = b0 & 0x0f;
      const masked = !!(b1 & 0x80);
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (client.buf.length < 4) return;
        len = client.buf.readUInt16BE(2); off = 4;
      } else if (len === 127) {
        if (client.buf.length < 10) return;
        const big = client.buf.readBigUInt64BE(2);
        if (big > BigInt(1024 * 1024)) { wsClose(client, 1009, 'too large'); return; }
        len = Number(big); off = 10;
      }
      const need = off + (masked ? 4 : 0) + len;
      if (client.buf.length < need) return;
      let mask = null;
      if (masked) { mask = client.buf.slice(off, off + 4); off += 4; }
      let payload = client.buf.slice(off, off + len);
      client.buf = client.buf.slice(need);
      if (masked) {
        const out = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3];
        payload = out;
      }
      onFrame(opcode, payload, fin);
      if (client.closed) return;
    }
  }

  client.socket.on('data', onData);
  client.socket.on('error', () => { wsRoomDrop(code, client); });
  client.socket.on('close', () => { if (!client.closed) { client.closed = true; wsRoomDrop(code, client); } });
  if (head && head.length) onData(head);
}

setInterval(() => {
  const t = now();
  for (const [code, set] of ROOM_WS) {
    for (const [id, c] of [...set]) {
      if (t - c.lastSeen > 45000) { wsRoomDrop(code, c); wsClose(c, 4000, 'idle'); continue; }
      if (t - c.lastSeen > 15000) wsWrite(c, 0x9, Buffer.alloc(0));
    }
  }
}, 10000).unref();

const server = http.createServer(async (req, res) => {
  setCommonHeaders(res, req);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const pathname = url.pathname;

  try {
    if (pathname === '/api/health') {
      return ok(res, {
        ok: true, service: 'skyline-backend', version: VERSION,
        serverId: db.meta.serverId || '',
        serverStartedAt: STARTED_AT,
        time: now(), uptimeSec: Math.floor((now() - STARTED_AT) / 1000),
        online: onlineList().length,
        rooms: LIVE_ROOMS.size,
        storage: CLOUD.enabled ? 'postgres' : 'file',
        cloud: CLOUD.enabled,
        chatMaxLength: cfg().chatMaxLength,
        chatOpen: cfg().chatOpen,
        announcement: cfg().announcement,
        announcementAt: cfg().announcementAt,
      });
    }
    if (pathname === '/api/version') {
      return ok(res, {
        ok: true,
        version: VERSION,
        buildId: BUILD_ID,
        updatedAt: BUILD_AT,
        notes: PATCH_NOTES,
        hot: HOT_CONFIG,
        serverTime: now(),
      });
    }
    if (pathname === '/api/events' && req.method === 'GET') return handleEvents(req, res, url);
    if (pathname.startsWith('/api/dev/')) {
      const handled = await handleDev(req, res, pathname, url);
      if (handled === false) return fail(res, 404, '接口不存在', 'NOT_FOUND');
      return;
    }
    if (pathname.startsWith('/api/auth/')) {
      const handled = await handleAuth(req, res, pathname);
      if (handled === false) return fail(res, 404, '接口不存在', 'NOT_FOUND');
      return;
    }
    if (pathname.startsWith('/api/')) {
      const handled = await handleSocial(req, res, pathname, url);
      if (handled === false) return fail(res, 404, '接口不存在', 'NOT_FOUND');
      return;
    }
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, pathname);
    return fail(res, 405, '方法不允许', 'METHOD');
  } catch (e) {
    console.error('[http]', req.method, pathname, e && e.stack || e);
    if (!res.headersSent) fail(res, e && e.status || 500, e && e.message || '服务器错误', 'SERVER_ERROR');
    else try { res.end(); } catch (_) { }
  }
});

setInterval(purgeExpired, 15000);
setInterval(purgeLiveRooms, 5000);
server.on('upgrade', wsHandleUpgrade);
let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[shutdown] ' + signal + ' — flushing data...');
  saveDB(true);
  await cloudFlushFinal();
  server.close(function () { process.exit(0); });
  setTimeout(function () { process.exit(0); }, 3500).unref();
}
process.on('SIGTERM', () => { gracefulShutdown('SIGTERM'); });
process.on('SIGINT', () => { gracefulShutdown('SIGINT'); });

async function boot() {
  try {
    await initCloudStore();
  } catch (e) {
    CLOUD.initError = e.message;
    console.error('[cloud] ' + e.message);
    if (REQUIRE_CLOUD) {
      console.error('[cloud] REQUIRE_CLOUD=1，服务拒绝以本地模式启动');
      process.exit(1);
    }
    console.error('[cloud] falling back to local JSON storage');
  }
  server.listen(PORT, HOST, () => {
    console.log('SKYLINE backend ' + VERSION + ' listening on http://' + HOST + ':' + PORT);
    console.log('storage: ' + (CLOUD.enabled ? 'PostgreSQL (cloud)' : 'local JSON'));
    if (!CLOUD.enabled) console.log('data: ' + DB_FILE);
    console.log('frontend: ' + path.join(PUBLIC_DIR, '天穹联机飞行模拟.html'));
    console.log('dev MFA: ' + (devMfaReady()
      ? 'account password + TOTP (' + (DEV_ADMIN_NAMES.length + DEV_ADMIN_UIDS.length) + ' admin(s))'
      : 'DISABLED — set DEV_ADMIN_NAMES/DEV_ADMIN_UIDS and DEV_TOTP_SECRET'));
    if (devAdminReady()) {
      console.log('dev WebAuthn: ' + (DEV_WEBAUTHN_RP_ID || 'auto rpId') + ' / '
        + (DEV_WEBAUTHN_ORIGIN || 'auto origin') + ' (optional hardware key / passkey)');
    }
  });
}

boot();
