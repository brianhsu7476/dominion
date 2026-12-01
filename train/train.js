#!/usr/bin/env node
// 拓荒牌庫 價值網路訓練（自我對戰 + 蒙地卡羅目標）。不需要任何套件，Node.js >= 18。
//
//   node train/train.js train [-m train/model.json] [--fresh] [--iters 50] [--games 2000] [--workers N]
//   node train/train.js eval  [-m train/model.json] [--vs bigmoney | 另一個.json] [--games 1000] [--players 2]
//   node train/train.js export [-m train/model.json] [-o model.js]
//
// 每一輪：各執行緒用目前的網路自我對戰（含一部分對「簡單」電腦的對局），記下每個買牌／獲得決定之後的
// 局面特徵；遊戲結束後，該玩家的目標值 = (人數 - 名次) / (人數 - 1)。用這些資料訓練網路，
// 每輪結束後存檔並匯出 ../model.js（網頁與伺服器使用的權重）。
'use strict';

const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const fs = require('fs');
const os = require('os');
const path = require('path');
const G = require('../logic.js');
const A = require('../ai.js');

const D = A.D;

// ---------------- 對局 ----------------
// seats: 每個座位的 { level, net, temp, eps, rec }
function playGame(n, seats, seed) {
  const g = G.newGame({ n, seed, quiet: true });
  const recs = seats.map(() => []);
  const opts = seats.map((s, i) => ({
    level: s.level, net: s.net, temp: s.temp || 0, eps: s.eps || 0,
    record: s.rec ? (p, x) => recs[i].push(Float32Array.from(x)) : null,
  }));
  let steps = 0;
  while (!g.over) {
    const p = G.actor(g);
    const a = A.chooseAction(g, p, opts[p]);
    const err = G.apply(g, p, a);
    if (err) throw new Error(`電腦的動作不合法：${err} ${JSON.stringify(a)}`);
    if (++steps > 20000) throw new Error('對局太長');
  }
  return { result: g.result, recs };
}

function worker() {
  const { net, games, seedBase, mode, vsNet, n: fixedN } = workerData;
  const xs = [], ys = [];
  const stats = { games: 0, wins: 0, ties: 0 };
  for (let k = 0; k < games; k++) {
    const seed = (seedBase + k * 7919) | 0;
    if (mode === 'eval') {
      // 座位 0 = 受測網路，其餘 = 對手
      const n = fixedN;
      const seats = [{ level: 2, net }];
      for (let i = 1; i < n; i++) seats.push(vsNet ? { level: 2, net: vsNet } : { level: 0 });
      const { result } = playGame(n, seats, seed);
      stats.games++;
      if (result.rank[0] === 1) { if (result.winners.length > 1) stats.ties++; else stats.wins++; }
      continue;
    }
    const r = Math.random();
    const n = r < 0.7 ? 2 : r < 0.9 ? 3 : 4;
    const seats = [];
    for (let i = 0; i < n; i++) {
      if (net && i > 0 && Math.random() < 0.25) seats.push({ level: 0 });
      else if (net) seats.push({ level: 2, net, temp: 0.01, eps: 0.03, rec: true });
      else seats.push({ level: 0, rec: true }); // 還沒有網路：先用簡單策略產生資料（不會記錄，見下）
    }
    const { result, recs } = playGame(n, seats, seed);
    stats.games++;
    for (let i = 0; i < n; i++) {
      const y = (n - result.rank[i]) / (n - 1);
      for (const x of recs[i]) { xs.push(x); ys.push(y); }
    }
  }
  const X = new Float32Array(xs.length * D);
  xs.forEach((x, i) => X.set(x, i * D));
  parentPort.postMessage({ X, Y: Float32Array.from(ys), stats }, [X.buffer]);
}

function runWorkers(nWorkers, data, total) {
  const per = Math.ceil(total / nWorkers);
  const jobs = [];
  for (let w = 0; w < nWorkers; w++) {
    jobs.push(new Promise((resolve, reject) => {
      const wk = new Worker(__filename, { workerData: { ...data, games: per, seedBase: (Math.random() * 2 ** 31) | 0 } });
      wk.once('message', resolve);
      wk.once('error', reject);
    }));
  }
  return Promise.all(jobs);
}

// ---------------- 網路與訓練（Adam）----------------
function newNet(H = 64) {
  const W1 = new Float64Array(H * D), b1 = new Float64Array(H), W2 = new Float64Array(H);
  const rn = () => { let u = 0, v = 0; while (!u) u = Math.random(); v = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  for (let i = 0; i < W1.length; i++) W1[i] = rn() * Math.sqrt(2 / D);
  for (let i = 0; i < H; i++) { W2[i] = rn() * Math.sqrt(1 / H); b1[i] = 0.01; }
  return { D, H, W1, b1, W2, b2: 0, version: '', games: 0 };
}
const toJSON = (w) => ({ D: w.D, H: w.H, version: w.version, games: w.games,
  W1: Array.from(w.W1), b1: Array.from(w.b1), W2: Array.from(w.W2), b2: w.b2 });
function fromJSON(o) {
  return { D: o.D, H: o.H, version: o.version || '', games: o.games || 0, W1: Float64Array.from(o.W1),
    b1: Float64Array.from(o.b1), W2: Float64Array.from(o.W2), b2: +o.b2 };
}

function makeAdam(w) {
  const z = () => ({ W1: new Float64Array(w.W1.length), b1: new Float64Array(w.H), W2: new Float64Array(w.H), b2: 0 });
  return { m: z(), v: z(), t: 0 };
}

// 在 (X, Y) 上訓練若干 epoch；回傳平均交叉熵
function train(w, adam, X, Y, epochs, lr = 1e-3, batch = 128) {
  const { H } = w, N = Y.length;
  const gW1 = new Float64Array(w.W1.length), gb1 = new Float64Array(H), gW2 = new Float64Array(H);
  const a = new Float64Array(H);
  const order = Uint32Array.from({ length: N }, (_, i) => i);
  const b1_ = 0.9, b2_ = 0.999, eps = 1e-8;
  let lossSum = 0, lossN = 0;
  for (let ep = 0; ep < epochs; ep++) {
    for (let i = N - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = order[i]; order[i] = order[j]; order[j] = t; }
    for (let s = 0; s < N; s += batch) {
      const e = Math.min(N, s + batch), bs = e - s;
      gW1.fill(0); gb1.fill(0); gW2.fill(0);
      let gb2 = 0;
      for (let k = s; k < e; k++) {
        const idx = order[k], o = idx * D;
        let out = w.b2;
        for (let h = 0; h < H; h++) {
          let z = w.b1[h];
          const ho = h * D;
          for (let i = 0; i < D; i++) z += w.W1[ho + i] * X[o + i];
          a[h] = z > 0 ? z : 0;
          out += w.W2[h] * a[h];
        }
        const pr = 1 / (1 + Math.exp(-out)), y = Y[idx];
        lossSum -= y * Math.log(pr + 1e-9) + (1 - y) * Math.log(1 - pr + 1e-9);
        lossN++;
        const d = (pr - y) / bs;
        gb2 += d;
        for (let h = 0; h < H; h++) {
          if (a[h] <= 0) continue;
          gW2[h] += d * a[h];
          const dh = d * w.W2[h], ho = h * D;
          gb1[h] += dh;
          for (let i = 0; i < D; i++) gW1[ho + i] += dh * X[o + i];
        }
      }
      adam.t++;
      const c1 = 1 - Math.pow(b1_, adam.t), c2 = 1 - Math.pow(b2_, adam.t);
      const step = (p, g, m, v) => {
        for (let i = 0; i < p.length; i++) {
          m[i] = b1_ * m[i] + (1 - b1_) * g[i];
          v[i] = b2_ * v[i] + (1 - b2_) * g[i] * g[i];
          p[i] -= lr * (m[i] / c1) / (Math.sqrt(v[i] / c2) + eps);
        }
      };
      step(w.W1, gW1, adam.m.W1, adam.v.W1);
      step(w.b1, gb1, adam.m.b1, adam.v.b1);
      step(w.W2, gW2, adam.m.W2, adam.v.W2);
      adam.m.b2 = b1_ * adam.m.b2 + (1 - b1_) * gb2;
      adam.v.b2 = b2_ * adam.v.b2 + (1 - b2_) * gb2 * gb2;
      w.b2 -= lr * (adam.m.b2 / c1) / (Math.sqrt(adam.v.b2 / c2) + eps);
    }
  }
  return lossSum / Math.max(1, lossN);
}

// ---------------- 存檔與匯出 ----------------
function save(w, file) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(toJSON(w)));
  fs.renameSync(tmp, file);
}
function exportJs(w, out) {
  const r = (x) => +x.toPrecision(5);
  const o = toJSON(w);
  o.W1 = o.W1.map(r); o.b1 = o.b1.map(r); o.W2 = o.W2.map(r); o.b2 = r(o.b2);
  const tmp = out + '.tmp';
  fs.writeFileSync(tmp, `// 由 train/train.js 產生的電腦玩家權重（${o.version}，訓練 ${o.games} 局）\nwindow.DOM_MODEL = ${JSON.stringify(o)};\n`);
  fs.renameSync(tmp, out);
}

// ---------------- 指令 ----------------
function args() {
  const a = process.argv.slice(2), o = { cmd: a[0] || 'train', _: [] };
  for (let i = 1; i < a.length; i++) {
    const k = a[i];
    if (k === '--fresh') o.fresh = true;
    else if (k === '-m') o.model = a[++i];
    else if (k === '-o') o.out = a[++i];
    else if (k.startsWith('--')) o[k.slice(2)] = a[++i];
    else o._.push(k);
  }
  return o;
}

async function evalNet(w, opt) {
  const games = +opt.games || 1000, n = +opt.players || 2;
  const workers = +opt.workers || Math.max(1, os.cpus().length - 1);
  let vsNet = null;
  if (opt.vs && opt.vs !== 'bigmoney') vsNet = fromJSON(JSON.parse(fs.readFileSync(opt.vs, 'utf8')));
  const res = await runWorkers(workers, { mode: 'eval', net: w, vsNet, n }, games);
  const s = res.reduce((a, r) => ({ games: a.games + r.stats.games, wins: a.wins + r.stats.wins, ties: a.ties + r.stats.ties }),
    { games: 0, wins: 0, ties: 0 });
  return { ...s, rate: (s.wins + s.ties / 2) / s.games, n };
}

async function main() {
  const opt = args();
  const modelFile = path.resolve(opt.model || path.join(__dirname, 'model.json'));
  const outJs = path.resolve(opt.out || path.join(__dirname, '..', 'model.js'));
  const load = () => fromJSON(JSON.parse(fs.readFileSync(modelFile, 'utf8')));

  if (opt.cmd === 'export') { exportJs(load(), outJs); console.log(`已匯出 ${outJs}`); return; }
  if (opt.cmd === 'eval') {
    const w = load();
    const r = await evalNet(w, opt);
    console.log(`${r.n} 人局，對 ${opt.vs || 'bigmoney'}：${r.games} 局，贏 ${r.wins}、平手 ${r.ties}，勝率 ${(r.rate * 100).toFixed(1)}%`);
    return;
  }
  if (opt.cmd !== 'train') { console.error('用法見檔案開頭的說明'); process.exit(1); }

  let w;
  if (!opt.fresh && fs.existsSync(modelFile)) { w = load(); console.log(`從 ${modelFile} 繼續（已訓練 ${w.games} 局）`); }
  else { w = newNet(+opt.hidden || 64); console.log('從頭開始訓練'); }
  const adam = makeAdam(w);
  const iters = +opt.iters || 50, games = +opt.games || 2000;
  const workers = +opt.workers || Math.max(1, os.cpus().length - 1);
  const bufMax = +opt.buffer || 400000;
  let bufX = new Float32Array(0), bufY = new Float32Array(0);

  for (let it = 1; it <= iters; it++) {
    const t0 = Date.now();
    // 第一輪網路還是隨機的：讓網路也下（eps 探索），資料才涵蓋各種牌
    const res = await runWorkers(workers, { mode: 'self', net: w }, games);
    let n = 0;
    for (const r of res) n += r.Y.length;
    const X = new Float32Array(n * D), Y = new Float32Array(n);
    let o = 0;
    for (const r of res) { X.set(r.X, o * D); Y.set(r.Y, o); o += r.Y.length; }
    // 加入資料緩衝（保留最近的 bufMax 筆）
    const keep = Math.max(0, Math.min(bufY.length, bufMax - n));
    const nx = new Float32Array((keep + n) * D), ny = new Float32Array(keep + n);
    nx.set(bufX.subarray((bufY.length - keep) * D)); ny.set(bufY.subarray(bufY.length - keep));
    nx.set(X, keep * D); ny.set(Y, keep);
    bufX = nx; bufY = ny;
    const t1 = Date.now();
    const loss = train(w, adam, bufX, bufY, 1, +opt.lr || 1e-3);
    w.games += games;
    w.version = `dom-${new Date().toISOString().slice(0, 10)}-${w.games}`;
    save(w, modelFile);
    exportJs(w, outJs);
    let line = `第 ${it}/${iters} 輪：${games} 局、${n} 筆資料（緩衝 ${bufY.length}），loss ${loss.toFixed(4)}，` +
      `對局 ${((t1 - t0) / 1000).toFixed(1)}s、訓練 ${((Date.now() - t1) / 1000).toFixed(1)}s`;
    if (it % (+opt['eval-every'] || 5) === 0 || it === iters) {
      const r = await evalNet(w, { games: 400, workers });
      line += `；對簡單電腦勝率 ${(r.rate * 100).toFixed(1)}%`;
    }
    console.log(line);
  }
}

if (isMainThread) main().catch((e) => { console.error(e); process.exit(1); });
else worker();
