// 連線對戰 / 對電腦計分局 / 觀戰。
// 規則與電腦玩家都在伺服器上執行，每個連線只拿得到自己能看的畫面（看不到別人的手牌與牌庫順序）。
// 房間隨時寫入 DATA_DIR/rooms.json（setup + 動作紀錄），伺服器重啟後重放還原，座位不變。
// 即時更新用 Server-Sent Events（GET /api/rooms/<代碼>/events），動作用 POST。
//
// API（以 Authorization: Bearer <登入憑證> 識別帳號；未登入也能玩，但不計分）：
//   GET  /api/rooms                         大廳：目前的房間列表
//   POST /api/rooms  {name, n, others, options}
//        n: 2～4；others: 其他 n-1 個座位，每個是 'human' | 'ai-2' | 'ai-1' | 'ai-0'（電腦：強 / 標準 / 簡單）
//        options: { kingdom: 'random' | 'starter', turnLimit: 0 | 秒數 }
//        → {code, token, seat}
//   POST /api/rooms/<代碼>/join    {name, token?}  加入空位；token 正確則回到原本的座位
//   GET  /api/rooms/<代碼>/events?token=        SSE（沒有 token 或 token 不對 = 觀戰）
//   POST /api/rooms/<代碼>/act     {token, seq, a}  動作（格式見 logic.js 的 apply）
//   POST /api/rooms/<代碼>/resign  {token}
//   POST /api/rooms/<代碼>/rematch {token}       對局結束後再來一局
'use strict';

const crypto = require('crypto');

// 計分：贏過的每個對手給的分數（名次比對手前面才算）
const SCORE = {
  human: 10, guest: 5, // 有帳號的真人 / 訪客
  ai: { 2: 10, 1: 6, 0: 2 }, // 電腦：強 / 標準 / 簡單
  minTurns: 8, // 少於這個回合數就結束（例如開局就認輸）不計分
};
const LEVEL_NAME = { 2: '強', 1: '標準', 0: '簡單' };
const AI_DELAY = 450; // 電腦每個動作之間的間隔（毫秒），讓人看得清楚

module.exports = function createRooms({ G, A, send, readBody, storeGame, patchGame, readGame, accounts, roomsFile, writeAtomic, fs }) {
  const rooms = new Map();

  // ---------- 保存與還原 ----------
  const KEEP = ['code', 'gameNo', 'gameId', 'n', 'options', 'setup', 'actions', 'scores', 'scoresNote', 'createdAt', 'updatedAt'];
  function serialize(room) {
    const o = {};
    for (const k of KEEP) o[k] = room[k];
    o.seats = room.seats.map((x) => (x ? { token: x.token || null, name: x.name, userId: x.userId || null, ai: !!x.ai, level: x.level } : null));
    return o;
  }
  let persistTimer = null;
  function saveNow() {
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    try { writeAtomic(roomsFile, JSON.stringify([...rooms.values()].map(serialize))); } catch (e) { console.error('保存房間失敗', e); }
  }
  const persist = () => { if (!persistTimer) persistTimer = setTimeout(saveNow, 500); };

  const MAX_ROOMS = 500;
  const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const newCode = () => {
    for (;;) {
      let c = '';
      for (const b of crypto.randomBytes(5)) c += CODE_CHARS[b % CODE_CHARS.length];
      if (!rooms.has(c)) return c;
    }
  };
  const newToken = () => crypto.randomBytes(18).toString('base64url');
  const cleanName = (x) => (typeof x === 'string' ? x.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 20) : '') || '匿名';
  const sameToken = (a, b) => {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const x = Buffer.from(a), y = Buffer.from(b);
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  };
  const seatOf = (room, token) => room.seats.findIndex((x) => x && !x.ai && sameToken(x.token, token));
  const full = (room) => room.seats.every(Boolean);
  const newGameId = (room) => { room.gameId = `room-${room.code}-${Date.now().toString(36)}-${room.gameNo}`; };

  function parseOptions(o) {
    o = o && typeof o === 'object' ? o : {};
    const tl = Math.round(+o.turnLimit || 0);
    return { kingdom: o.kingdom === 'starter' ? 'starter' : 'random', turnLimit: tl >= 15 && tl <= 600 ? tl : 0 };
  }

  // ---------- 狀態推送 ----------
  function publicState(room, seat) {
    let spectators = 0;
    for (const c of room.clients) if (c.seat < 0) spectators++;
    return {
      code: room.code, gameNo: room.gameNo, n: room.n, options: room.options, spectators,
      seats: room.seats.map((x) => (x ? { name: x.name, ai: !!x.ai, level: x.ai ? x.level : null,
        online: x.ai || x.conns > 0, registered: !!x.userId } : null)),
      you: seat, view: room.g ? G.view(room.g, seat) : null,
      deadline: room.deadline || null, auto: room.auto,
      scores: room.scores || null, scoresNote: room.scoresNote || null,
    };
  }
  function broadcast(room) {
    room.updatedAt = Date.now();
    persist();
    for (const c of room.clients) c.res.write(`event: state\ndata: ${JSON.stringify(publicState(room, c.seat))}\n\n`);
  }

  // ---------- 存檔與計分 ----------
  const saveTimers = new Map();
  function save(room, now) {
    if (!room.g) return;
    const id = room.gameId;
    if (saveTimers.has(id)) { if (!now) return; clearTimeout(saveTimers.get(id)); saveTimers.delete(id); }
    const doSave = () => {
      saveTimers.delete(id);
      try {
        const g = room.g;
        const humans = room.seats.filter((x) => x && !x.ai).length;
        storeGame({
          id, mode: humans === room.n ? 'online' : 'online-ai', room: room.code, options: room.options,
          setup: room.setup, actions: room.actions, result: g.result,
          players: room.seats.map((x) => ({ name: x.name, ai: !!x.ai, level: x.ai ? x.level : null,
            user: x.userId ? { id: x.userId, name: x.name } : null })),
          record: g.log.filter((e) => e.to == null).map((e) => e.m).join('\n') + '\n',
        });
        for (const x of room.seats) if (x && x.userId) accounts.indexGame(x.userId, id);
      } catch (e) { console.error('儲存對局失敗', e); }
    };
    if (now) doSave();
    else saveTimers.set(id, setTimeout(doSave, 2000));
  }

  function score(room) {
    const g = room.g, r = g.result;
    const scores = room.seats.map(() => ({ points: null }));
    const rated = { points: {}, rank: r.rank };
    const short = g.players.some((P) => P.turns < SCORE.minTurns);
    room.scoresNote = short ? `少於 ${SCORE.minTurns} 回合，不計分` : null;
    if (!short) {
      room.seats.forEach((x, i) => {
        if (!x || x.ai || !x.userId) return;
        let pts = 0;
        room.seats.forEach((y, j) => {
          if (j === i || r.rank[i] >= r.rank[j]) return;
          if (y.ai) pts += SCORE.ai[y.level];
          else if (y.userId === x.userId) return; // 自己對自己不計分
          else pts += y.userId ? SCORE.human : SCORE.guest;
        });
        scores[i].points = pts;
        rated.points[i] = pts;
        accounts.addPoints(x.userId, pts, r.rank[i] === 1, { gameId: room.gameId, rank: r.rank[i], n: room.n });
      });
    }
    patchGame(room.gameId, { rated: { ...rated, unrated: room.scoresNote || undefined } });
    room.scores = scores;
  }

  function afterChange(room) {
    clearTimeout(room.timer);
    room.timer = null;
    room.deadline = null;
    const g = room.g;
    if (g.over) {
      room.auto = null;
      save(room, true);
      if (!room.scores) score(room);
      broadcast(room);
      return;
    }
    save(room);
    const p = G.actor(g);
    if (room.auto !== null && room.auto !== p) room.auto = null;
    const seat = room.seats[p];
    if (seat.ai || room.auto === p) {
      const seq = g.seq;
      room.timer = setTimeout(() => {
        if (room.g !== g || g.seq !== seq || g.over) return;
        const a = A.chooseAction(g, p, { level: seat.ai ? seat.level : 1 });
        const err = G.apply(g, p, a);
        if (err) { console.error('電腦的動作被拒絕：', err, a); return; }
        room.actions.push({ p, a });
        afterChange(room);
      }, AI_DELAY);
    } else if (room.options.turnLimit) {
      // 時間到了由電腦代打，直到換別人做決定
      const seq = g.seq;
      room.deadline = Date.now() + room.options.turnLimit * 1000;
      room.timer = setTimeout(() => {
        if (room.g !== g || g.seq !== seq || g.over) return;
        room.auto = p;
        afterChange(room);
      }, room.options.turnLimit * 1000);
    }
    broadcast(room);
  }

  function startGame(room) {
    room.g = G.newGame({ n: room.n, names: room.seats.map((x) => x.name), kingdom: room.options.kingdom,
      seed: crypto.randomInt(2 ** 31) });
    room.setup = room.g.setup;
    room.actions = [];
    room.scores = null;
    room.scoresNote = null;
    room.auto = null;
    afterChange(room);
  }

  async function body(req) {
    try { return JSON.parse(await readBody(req, 16 * 1024)) || {}; } catch { return null; }
  }

  // 房間清理：沒人連線且閒置太久的房間刪除
  setInterval(() => {
    const now = Date.now();
    for (const [code, room] of rooms) {
      const idle = now - room.updatedAt;
      if (room.clients.size === 0 && (idle > 2 * 3600e3 || (!room.g && idle > 30 * 60e3))) {
        clearTimeout(room.timer);
        rooms.delete(code);
        persist();
      }
    }
  }, 5 * 60e3).unref();
  setInterval(() => {
    for (const room of rooms.values()) for (const c of room.clients) c.res.write(': ping\n\n');
  }, 25e3).unref();

  // ---------- API ----------
  function listRooms(res) {
    const out = [];
    for (const room of rooms.values()) {
      if (!room.seats.some((x) => x && !x.ai)) continue;
      let spectators = 0;
      for (const c of room.clients) if (c.seat < 0) spectators++;
      out.push({
        code: room.code, n: room.n, options: room.options,
        seats: room.seats.map((x) => (x ? (x.ai ? `電腦（${LEVEL_NAME[x.level]}）` : x.name) : null)),
        waiting: !full(room), started: !!room.g, over: !!(room.g && room.g.over),
        turn: room.g ? Math.max(...room.g.players.map((P) => P.turns)) : 0, spectators, updatedAt: room.updatedAt,
      });
    }
    out.sort((a, b) => (a.waiting !== b.waiting ? (a.waiting ? -1 : 1) : b.updatedAt - a.updatedAt));
    send(res, 200, out.slice(0, 100));
  }

  function seatFor(req, name) {
    const u = accounts.userFromReq(req);
    return { token: newToken(), name: u ? u.name : cleanName(name), userId: u ? u.id : null, conns: 0 };
  }

  async function create(req, res) {
    const b = await body(req);
    if (!b) return send(res, 400, { error: 'JSON 格式錯誤' });
    if (rooms.size >= MAX_ROOMS) return send(res, 503, { error: '房間數已達上限，請稍後再試' });
    const n = Math.round(+b.n);
    if (!(n >= 2 && n <= 4)) return send(res, 400, { error: '人數要是 2～4' });
    const others = Array.isArray(b.others) ? b.others.slice(0, n - 1) : [];
    while (others.length < n - 1) others.push('human');
    const room = {
      code: newCode(), gameNo: 1, n, options: parseOptions(b.options), seats: [], setup: null, actions: [], g: null,
      scores: null, scoresNote: null, auto: null, deadline: null, timer: null, clients: new Set(),
      createdAt: Date.now(), updatedAt: Date.now(),
    };
    const me = seatFor(req, b.name);
    room.seats.push(me);
    const used = new Set();
    for (const o of others) {
      const m = /^ai-([012])$/.exec(o);
      if (!m) { room.seats.push(null); continue; }
      const level = +m[1];
      let name = `電腦（${LEVEL_NAME[level]}）`;
      for (let k = 2; used.has(name); k++) name = `電腦${k}（${LEVEL_NAME[level]}）`;
      used.add(name);
      room.seats.push({ ai: true, level, name, conns: 0 });
    }
    newGameId(room);
    rooms.set(room.code, room);
    if (full(room)) startGame(room);
    else persist();
    send(res, 200, { code: room.code, token: me.token, seat: 0 });
  }

  async function join(req, res, room) {
    const b = await body(req);
    if (!b) return send(res, 400, { error: 'JSON 格式錯誤' });
    const mine = seatOf(room, b.token);
    if (mine >= 0) return send(res, 200, { token: b.token, seat: mine });
    const free = room.seats.findIndex((x) => !x);
    if (free < 0) return send(res, 409, { error: '房間已滿，可以觀戰' });
    const seat = seatFor(req, b.name);
    room.seats[free] = seat;
    if (full(room)) startGame(room);
    else broadcast(room);
    send(res, 200, { token: seat.token, seat: free });
  }

  function events(req, res, room, url) {
    const seat = seatOf(room, url.searchParams.get('token'));
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    const client = { res, seat };
    room.clients.add(client);
    if (seat >= 0) room.seats[seat].conns++;
    broadcast(room);
    res.on('close', () => {
      room.clients.delete(client);
      if (seat >= 0 && room.seats[seat]) room.seats[seat].conns = Math.max(0, room.seats[seat].conns - 1);
      broadcast(room);
    });
  }

  // 只保留動作需要的欄位
  function cleanAct(a) {
    if (!a || typeof a !== 'object') return null;
    const o = { t: typeof a.t === 'string' ? a.t.slice(0, 20) : '' };
    if ('i' in a) o.i = a.i;
    if ('id' in a) o.id = typeof a.id === 'string' ? a.id.slice(0, 20) : a.id === null ? null : undefined;
    if (Array.isArray(a.pick)) o.pick = a.pick.slice(0, 20);
    if ('yes' in a) o.yes = a.yes;
    return o;
  }

  async function act(req, res, room) {
    const b = await body(req);
    if (!b) return send(res, 400, { error: 'JSON 格式錯誤' });
    const seat = seatOf(room, b.token);
    if (seat < 0) return send(res, 403, { error: '你不是這個房間的玩家' });
    const g = room.g;
    if (!g) return send(res, 409, { error: '還在等待其他玩家加入' });
    if (b.seq !== g.seq) return send(res, 409, { error: '畫面已更新，請再試一次' });
    const a = cleanAct(b.a);
    const err = G.apply(g, seat, a);
    if (err) return send(res, 400, { error: err });
    room.actions.push({ p: seat, a });
    if (room.auto === seat) room.auto = null;
    afterChange(room);
    send(res, 200, { ok: true });
  }

  async function resign(req, res, room) {
    const b = await body(req);
    const seat = b ? seatOf(room, b.token) : -1;
    if (seat < 0) return send(res, 403, { error: '你不是這個房間的玩家' });
    if (!room.g || room.g.over) return send(res, 409, { error: '對局沒有在進行' });
    G.resign(room.g, seat);
    room.actions.push({ p: -1, a: { t: 'resign', p: seat } });
    afterChange(room);
    send(res, 200, { ok: true });
  }

  async function rematch(req, res, room) {
    const b = await body(req);
    const seat = b ? seatOf(room, b.token) : -1;
    if (seat < 0) return send(res, 403, { error: '你不是這個房間的玩家' });
    if (!room.g || !room.g.over) return send(res, 409, { error: '對局還沒結束' });
    room.gameNo++;
    newGameId(room);
    startGame(room);
    send(res, 200, { ok: true });
  }

  async function handle(req, res, p, url) {
    if (p === '/api/rooms') {
      if (req.method === 'GET') return listRooms(res);
      if (req.method === 'POST') return create(req, res);
      return send(res, 405, { error: '不支援的方法' });
    }
    const m = p.match(/^\/api\/rooms\/([A-Z0-9]{5})\/(join|events|act|resign|rematch)$/);
    if (!m) return send(res, 404, { error: '找不到' });
    const room = rooms.get(m[1]);
    if (!room) return send(res, 404, { error: '找不到這個房間（可能已過期）' });
    const action = m[2];
    if (action === 'events') return req.method === 'GET' ? events(req, res, room, url) : send(res, 405, { error: '不支援的方法' });
    if (req.method !== 'POST') return send(res, 405, { error: '不支援的方法' });
    return ({ join, act, resign, rematch })[action](req, res, room);
  }

  function restore() {
    let list = [];
    try { list = JSON.parse(fs.readFileSync(roomsFile, 'utf8')); } catch { return; }
    for (const o of list) {
      const room = { ...o, clients: new Set(), timer: null, deadline: null, auto: null, g: null,
        seats: o.seats.map((x) => (x ? { ...x, conns: 0 } : null)) };
      if (room.setup) {
        try { room.g = G.replay(room.setup, room.actions); } catch (e) {
          console.error(`房間 ${room.code} 無法還原：`, e.message);
          continue;
        }
      }
      room.updatedAt = Date.now();
      rooms.set(room.code, room);
    }
    for (const room of rooms.values()) {
      if (!room.g) continue;
      if (room.g.over && !room.scores) {
        const gm = readGame(room.gameId);
        if (gm && gm.rated) room.scores = room.seats.map((_, i) => ({ points: gm.rated.points ? gm.rated.points[i] ?? null : null }));
      }
      afterChange(room);
    }
    console.log(`已還原 ${rooms.size} 個房間`);
  }
  restore();

  return { handle, saveNow, count: () => rooms.size };
};
module.exports.SCORE = SCORE;
