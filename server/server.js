#!/usr/bin/env node
// 拓荒牌庫伺服器：提供網頁、帳號與積分、連線對戰。無任何外部相依套件（Node.js >= 18）。
//
// 環境變數：
//   PORT         監聽的 port（預設 7008）
//   HOST         監聽的位址（預設 0.0.0.0；放在 nginx / 通道後面建議設 127.0.0.1）
//   DATA_DIR     資料存放的資料夾（預設 <專案>/data）
//   ADMIN_TOKEN  管理用 API 的密碼。未設定時讀取 DATA_DIR/admin_token，
//                檔案不存在就自動產生一組（權限 600，只有你自己讀得到）
//   TRUST_PROXY  設為 1 時以 X-Forwarded-For 判斷來源 IP（只用於限流）
//   ALLOWED_ORIGINS  允許跨網域使用 API 的網頁來源，以逗號分隔（預設 https://brianhsu7476.github.io）
//
// 資料：
//   DATA_DIR/games/<id>.json   每局的 setup、動作紀錄、結果與公開紀錄（重放即可還原整局）
//   DATA_DIR/games/<id>.txt    同一局的公開紀錄文字
//   DATA_DIR/rooms.json        目前的房間（重啟後還原）
//   DATA_DIR/users.json 等     帳號與積分（見 accounts.js）
//
// 多人共用的主機：所有資料檔都只有啟動伺服器的使用者能讀寫（資料夾 700、檔案 600）。
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const G = require('../logic.js');
const A = require('../ai.js');

const ROOT = path.resolve(__dirname, '..');
const PORT = +process.env.PORT || 7008;
const HOST = process.env.HOST || '0.0.0.0';
const DATA = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const ALLOWED_ORIGINS = new Set((process.env.ALLOWED_ORIGINS || 'https://brianhsu7476.github.io')
  .split(',').map((x) => x.trim().replace(/\/+$/, '')).filter(Boolean));
const GAMES_DIR = path.join(DATA, 'games');

process.umask(0o077);
for (const d of [DATA, GAMES_DIR]) {
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(d, 0o700); } catch { /* 不是自己的資料夾就略過 */ }
}

const TOKEN_FILE = path.join(DATA, 'admin_token');
const ADMIN_TOKEN = (() => {
  if (process.env.ADMIN_TOKEN) return process.env.ADMIN_TOKEN;
  try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch { /* 尚未產生 */ }
  const t = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(TOKEN_FILE, t + '\n', { mode: 0o600 });
  return t;
})();

// 電腦玩家的權重（model.js）；更新 model.js 後要重啟伺服器
function loadModel() {
  try {
    const src = fs.readFileSync(path.join(ROOT, 'model.js'), 'utf8');
    const ok = A.loadNet(JSON.parse(src.slice(src.indexOf('{'), src.lastIndexOf('}') + 1)));
    console.log(ok ? `電腦玩家模型：${A.modelVersion()}` : 'model.js 與目前的特徵不符，電腦改用簡單策略');
  } catch (e) {
    console.log('沒有可用的 model.js，電腦改用簡單策略');
  }
}
loadModel();

// ---------------- 靜態檔案 ----------------
const STATIC = {
  '/': 'index.html', '/index.html': 'index.html', '/history.html': 'history.html',
  '/logic.js': 'logic.js', '/ai.js': 'ai.js', '/model.js': 'model.js', '/config.js': 'config.js',
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
const fileCache = new Map();

function loadStatic(name) {
  const full = path.join(ROOT, name);
  const st = fs.statSync(full);
  const c = fileCache.get(name);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c;
  const raw = fs.readFileSync(full);
  const entry = {
    mtimeMs: st.mtimeMs, size: st.size, raw, gz: zlib.gzipSync(raw, { level: 9 }),
    etag: `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`,
  };
  fileCache.set(name, entry);
  return entry;
}

function serveStatic(req, res, name) {
  let f;
  try { f = loadStatic(name); } catch { return send(res, 404, '找不到檔案'); }
  const headers = {
    'Content-Type': TYPES[path.extname(name)] || 'application/octet-stream',
    'Cache-Control': 'no-cache', ETag: f.etag, Vary: 'Accept-Encoding', 'X-Content-Type-Options': 'nosniff',
  };
  if (req.headers['if-none-match'] === f.etag) { res.writeHead(304, headers); return res.end(); }
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  if (gz) headers['Content-Encoding'] = 'gzip';
  const body = gz ? f.gz : f.raw;
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

// ---------------- 工具 ----------------
function send(res, code, body, type = 'text/plain; charset=utf-8') {
  const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(code, { 'Content-Type': typeof body === 'string' ? type : 'application/json; charset=utf-8',
    'Content-Length': buf.length, 'Cache-Control': 'no-store' });
  res.end(buf);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('資料太大'), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

const clientIp = (req) =>
  (TRUST_PROXY && (req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '';

// 限流：一般 POST 每個 IP 每分鐘 600 次；登入／註冊每分鐘 20 次（IP 只放在記憶體裡）
function limiter(max) {
  const hits = new Map();
  setInterval(() => { const now = Date.now(); for (const [ip, h] of hits) if (now - h.start > 60000) hits.delete(ip); }, 60000).unref();
  return (ip) => {
    const now = Date.now();
    let h = hits.get(ip);
    if (!h || now - h.start > 60000) { h = { start: now, n: 0 }; hits.set(ip, h); }
    return ++h.n > max;
  };
}
const rateLimited = limiter(600), authLimited = limiter(20);

// ---------------- 對局紀錄 ----------------
function storeGame(info) {
  const file = path.join(GAMES_DIR, `${info.id}.json`);
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 新的一局 */ }
  const now = new Date().toISOString();
  const rec = { ...info, createdAt: (prev && prev.createdAt) || now, updatedAt: now, finished: !!info.result,
    rated: prev && prev.rated };
  writeAtomic(file, JSON.stringify(rec));
  writeAtomic(path.join(GAMES_DIR, `${info.id}.txt`), info.record);
  return rec;
}
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
function readGame(id) {
  if (!ID_RE.test(id)) return null;
  try { return JSON.parse(fs.readFileSync(path.join(GAMES_DIR, `${id}.json`), 'utf8')); } catch { return null; }
}
function patchGame(id, patch) {
  const g = readGame(id);
  if (g) writeAtomic(path.join(GAMES_DIR, `${id}.json`), JSON.stringify({ ...g, ...patch }));
}
// 已結束的對局才公開完整的動作紀錄（進行中的對局會洩漏手牌）
function publicGame(g) {
  if (!g.finished) return { id: g.id, finished: false, players: g.players.map((x) => ({ name: x.name, ai: x.ai, level: x.level })) };
  return { id: g.id, mode: g.mode, players: g.players.map((x) => ({ name: x.name, ai: x.ai, level: x.level })),
    setup: g.setup, actions: g.actions, result: g.result, rated: g.rated, createdAt: g.createdAt, updatedAt: g.updatedAt,
    record: g.record };
}
function gameSummary(g, userId) {
  const seat = g.players.findIndex((x) => x.user && x.user.id === userId);
  return {
    id: g.id, mode: g.mode, players: g.players.map((x) => x.name), seat, createdAt: g.createdAt, updatedAt: g.updatedAt,
    finished: g.finished, rank: g.result ? g.result.rank : null, vp: g.result ? g.result.vp : null,
    reason: g.result ? g.result.reason : null, kingdom: g.setup ? g.setup.kingdom : null,
    points: g.rated && g.rated.points ? g.rated.points[seat] ?? null : null, unrated: g.rated ? g.rated.unrated || null : null,
  };
}

// ---------------- 帳號 ----------------
const accounts = require('./accounts.js')({ DATA, writeAtomic });

async function authRoute(req, res, action) {
  if (action === 'me') {
    const u = accounts.userFromReq(req);
    return u ? send(res, 200, { user: accounts.publicUser(u) }) : send(res, 401, { error: '尚未登入' });
  }
  if (req.method !== 'POST') return send(res, 405, { error: '不支援的方法' });
  if (action === 'logout') { accounts.logout(req); return send(res, 200, { ok: true }); }
  if (authLimited(clientIp(req))) return send(res, 429, { error: '嘗試太多次，請一分鐘後再試' });
  let b;
  try { b = JSON.parse(await readBody(req, 4096)) || {}; } catch { return send(res, 400, { error: 'JSON 格式錯誤' }); }
  try {
    send(res, 200, action === 'register' ? accounts.register(b.name, b.password) : accounts.login(b.name, b.password));
  } catch (e) {
    send(res, e.code || 500, { error: e.code ? e.message : '伺服器錯誤' });
  }
}

function myGames(req, res) {
  const u = accounts.userFromReq(req);
  if (!u) return send(res, 401, { error: '尚未登入' });
  const out = [];
  for (const id of accounts.gameIds(u.id)) {
    const g = readGame(id);
    if (g) out.push(gameSummary(g, u.id));
  }
  out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  send(res, 200, { user: accounts.publicUser(u), games: out.slice(0, 500) });
}

function isAdmin(req, url) {
  const auth = req.headers.authorization || '';
  const tok = auth.startsWith('Bearer ') ? auth.slice(7) : url.searchParams.get('token') || '';
  const a = Buffer.from(tok), b = Buffer.from(ADMIN_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function adminList(res) {
  const out = [];
  for (const f of fs.readdirSync(GAMES_DIR)) {
    if (!f.endsWith('.json')) continue;
    const g = readGame(f.slice(0, -5));
    if (g) out.push({ id: g.id, mode: g.mode, players: g.players.map((x) => x.name), createdAt: g.createdAt,
      updatedAt: g.updatedAt, actions: g.actions.length, finished: g.finished, rank: g.result ? g.result.rank : null });
  }
  out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  send(res, 200, out);
}

// ---------------- 連線對戰 ----------------
const rooms = require('./rooms.js')({ G, A, send, readBody, storeGame, patchGame, readGame, accounts,
  roomsFile: path.join(DATA, 'rooms.json'), writeAtomic, fs });

for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { rooms.saveNow(); process.exit(0); });

// ---------------- 路由 ----------------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const origin = req.headers.origin;
    if (p.startsWith('/api/') && !p.startsWith('/api/admin/') && origin && ALLOWED_ORIGINS.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          'Access-Control-Max-Age': '86400' });
        return res.end();
      }
    }
    if (p === '/api/health') { res.setHeader('Access-Control-Allow-Origin', '*'); return send(res, 200, { ok: true, model: A.modelVersion() }); }
    if (p === '/api/rooms' || p.startsWith('/api/rooms/')) {
      if (req.method === 'POST' && rateLimited(clientIp(req))) return send(res, 429, { error: '太多請求，請稍後再試' });
      return await rooms.handle(req, res, p, url);
    }
    const am = p.match(/^\/api\/auth\/(register|login|logout|me)$/);
    if (am) return await authRoute(req, res, am[1]);
    if (p === '/api/leaderboard') return send(res, 200, accounts.leaderboard(100));
    if (p === '/api/me/games') return myGames(req, res);
    const gm = p.match(/^\/api\/games\/([A-Za-z0-9_-]{8,64})$/);
    if (gm && req.method === 'GET') {
      const g = readGame(gm[1]);
      return g ? send(res, 200, publicGame(g)) : send(res, 404, { error: '找不到這局' });
    }
    if (p.startsWith('/api/admin/')) {
      if (!isAdmin(req, url)) return send(res, 403, { error: '需要管理密碼' });
      if (p === '/api/admin/games') return adminList(res);
      const m = p.match(/^\/api\/admin\/games\/([A-Za-z0-9_-]{8,64})\.(txt|json)$/);
      if (m) {
        try {
          return send(res, 200, fs.readFileSync(path.join(GAMES_DIR, `${m[1]}.${m[2]}`), 'utf8'),
            m[2] === 'txt' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8');
        } catch { return send(res, 404, { error: '找不到這局' }); }
      }
      return send(res, 404, { error: '找不到' });
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && STATIC[p]) return serveStatic(req, res, STATIC[p]);
    send(res, 404, '找不到頁面');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, e.code === 413 ? 413 : 500, { error: e.code === 413 ? e.message : '伺服器錯誤' });
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`port ${PORT} 已被其他程式使用，請用 PORT=其他號碼 啟動`);
  else console.error(e);
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  console.log(`拓荒牌庫伺服器：http://${HOST}:${PORT}  資料夾：${DATA}`);
  console.log(`管理密碼：${process.env.ADMIN_TOKEN ? '使用環境變數 ADMIN_TOKEN' : `存在 ${TOKEN_FILE}（只有你能讀）`}`);
});
