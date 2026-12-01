// 拓荒牌庫 電腦玩家
//
// 買牌、獲得、移除這類「改變牌組組成」的決定，交給價值網路：
// 把「做完這個決定之後」的局面（雙方牌組組成、供應區剩餘、分數、回合數）轉成特徵，
// 網路估計這個局面的勝率，選勝率最高的。網路由 train/train.js 自我對戰訓練，權重在 model.js。
// 打牌順序、棄牌等比較機械的決定用固定規則。
//
// 強度：2 = 強（照網路選最好的）、1 = 標準（網路 + 一點隨機）、0 = 簡單（固定的存錢策略）
(function (root) {
  'use strict';

  const G = typeof module !== 'undefined' && module.exports ? require('./logic.js') : root.DOM;
  const { CARDS, ALL, INDEX, is } = G;
  const K = ALL.length;
  const D = 3 * K + 8; // 特徵數

  // ---------------- 特徵 ----------------
  function countsOf(P) {
    const c = new Float64Array(K);
    for (const id of G.ownedCards(P)) c[INDEX[id]]++;
    return c;
  }
  function vpOfCounts(c) {
    let vp = 0, tr = 0;
    for (let i = 0; i < K; i++) {
      const d = CARDS[ALL[i]];
      vp += d.vp * c[i];
      if (d.types.includes('treasure')) tr += c[i];
    }
    return vp + c[INDEX.granary] * Math.floor(tr / 4);
  }

  // 玩家 p 的視角。mine / supply 可以是修改過的（做完決定之後的局面）
  function features(g, p, mine, supply) {
    // 對手：取目前分數最高的那位
    let opp = null, oppVp = -1e9;
    for (let q = 0; q < g.n; q++) {
      if (q === p) continue;
      const c = countsOf(g.players[q]), v = vpOfCounts(c);
      if (v > oppVp) { opp = c; oppVp = v; }
    }
    const x = new Float64Array(D);
    let total = 0, empty = 0;
    for (let i = 0; i < K; i++) {
      x[i] = mine[i] / 8;
      x[K + i] = opp[i] / 8;
      const id = ALL[i];
      const init = g.initSupply[id];
      x[2 * K + i] = init ? supply[id] / init : 0;
      if (init && supply[id] === 0) empty++;
      total += mine[i];
    }
    const myVp = vpOfCounts(mine);
    let k = 3 * K;
    x[k++] = myVp / 30;
    x[k++] = oppVp / 30;
    x[k++] = (myVp - oppVp) / 15;
    x[k++] = g.players[p].turns / 25;
    x[k++] = empty / 3;
    x[k++] = total / 40;
    x[k++] = (g.n - 2) / 2;
    x[k++] = g.cur === p ? 1 : 0;
    return x;
  }

  // ---------------- 網路 ----------------
  let net = null;
  function loadNet(m) {
    if (!m || m.D !== D || !m.W1 || m.W1.length !== m.H * D) { net = null; return false; }
    net = { D, H: m.H, W1: Float64Array.from(m.W1), b1: Float64Array.from(m.b1), W2: Float64Array.from(m.W2), b2: +m.b2,
      version: m.version || '' };
    return true;
  }
  const hasNet = () => !!net;
  const modelVersion = () => (net ? net.version : '');
  function value(x, w = net) {
    let s = w.b2;
    for (let h = 0; h < w.H; h++) {
      let a = w.b1[h];
      const o = h * D;
      for (let i = 0; i < D; i++) a += w.W1[o + i] * x[i];
      if (a > 0) s += w.W2[h] * a; // ReLU
    }
    return 1 / (1 + Math.exp(-s));
  }

  // ---------------- 選擇 ----------------
  // cands: [{ key, mine, supply }]，回傳 index。opts.temp > 0 時依 softmax 隨機選；opts.record(x) 收集訓練資料
  function pickByValue(g, p, cands, opts) {
    const xs = cands.map((c) => features(g, p, c.mine, c.supply));
    const w = opts.net || net;
    const vs = xs.map((x) => value(x, w));
    let best = 0;
    for (let i = 1; i < vs.length; i++) if (vs[i] > vs[best]) best = i;
    const temp = opts.temp || 0;
    if (temp > 0 && cands.length > 1) {
      const ex = vs.map((v) => Math.exp((v - vs[best]) / temp));
      let r = Math.random() * ex.reduce((a, b) => a + b, 0);
      for (let i = 0; i < ex.length; i++) { r -= ex[i]; if (r <= 0) { best = i; break; } }
    }
    if (opts.eps && Math.random() < opts.eps) best = Math.floor(Math.random() * cands.length);
    if (opts.record) opts.record(p, xs[best]);
    return best;
  }

  function baseState(g, p) {
    return { mine: countsOf(g.players[p]), supply: { ...g.supply } };
  }
  function withGain(st, id) {
    const mine = Float64Array.from(st.mine), supply = { ...st.supply };
    if (id) { mine[INDEX[id]]++; supply[id]--; }
    return { key: id, mine, supply };
  }
  function withTrash(st, ids) {
    const mine = Float64Array.from(st.mine);
    for (const id of ids) mine[INDEX[id]]--;
    return { key: ids, mine, supply: st.supply };
  }

  const useNet = (opts) => opts.level > 0 && (opts.net || net);

  // ---- 簡單：固定的存錢策略 ----
  function bigMoneyBuy(g, p, coins) {
    const s = g.supply, mine = countsOf(g.players[p]);
    const has = (id) => s[id] > 0;
    const actions = g.kingdom.filter((id) => is(id, 'action'));
    const nAct = actions.reduce((a, id) => a + mine[INDEX[id]], 0);
    const draw = actions.filter((id) => CARDS[id].ai.d >= 2 && CARDS[id].ai.a === 0).sort((a, b) => CARDS[b].cost - CARDS[a].cost);
    if (coins >= 8 && has('vp6') && mine[INDEX.coin3] > 0) return 'vp6';
    if (coins >= 6 && has('vp3') && s.vp6 <= 4) return 'vp3';
    if (coins >= 6 && has('coin3')) return 'coin3';
    if (coins >= 5 && has('vp3') && s.vp6 <= 5) return 'vp3';
    if (coins >= 4 && nAct < 2 && draw.length) {
      const d = draw.find((id) => CARDS[id].cost <= coins && has(id));
      if (d) return d;
    }
    if (coins >= 3 && has('coin2')) return 'coin2';
    if (coins >= 2 && has('vp1') && s.vp6 <= 2) return 'vp1';
    return null;
  }

  // 購買：每次只決定下一張（買完再重新判斷）
  function chooseBuy(g, p, opts) {
    const P = g.players[p];
    const coins = g.coins + (g.bought ? 0 : P.hand.reduce((s, c) => s + CARDS[c].coin, 0));
    if (g.buys <= 0) return null;
    if (!useNet(opts)) return bigMoneyBuy(g, p, coins);
    const st = baseState(g, p);
    const cands = [withGain(st, null)];
    for (const id of g.order) if (g.supply[id] > 0 && CARDS[id].cost <= coins) cands.push(withGain(st, id));
    return cands[pickByValue(g, p, cands, opts)].key;
  }

  // 行動階段：先打給行動的，再打不消耗行動的，最後打終端牌
  function chooseActionCard(g, p) {
    const hand = g.players[p].hand;
    let best = -1, bestScore = -1;
    hand.forEach((c, i) => {
      if (!is(c, 'action')) return;
      const ai = CARDS[c].ai;
      let s;
      if (ai.a >= 2) s = 300 + (ai.d || 0) * 10;
      else if (ai.a === 1) s = 200 + (ai.d || 0) * 10 + CARDS[c].cost;
      else {
        s = 100 + (ai.pri || 30);
        if (c === 'archive') s = 100 + 40 + 6 * Math.max(0, 6 - (hand.length - 1));
        if (c === 'pilgrim' && !hand.some((x, j) => j !== i && wantTrash(g, p, x))) s = 1;
        if (c === 'renovate' && hand.length <= 1) s = 1;
      }
      if (s > bestScore) { bestScore = s; best = i; }
    });
    return best;
  }

  function wantTrash(g, p, c) {
    if (c === 'debt') return true;
    if (c === 'vp1') return g.players[p].turns < 12;
    if (c === 'coin1') {
      const money = G.ownedCards(g.players[p]).reduce((s, x) => s + CARDS[x].coin, 0);
      return money > 7 && g.players[p].turns < 15;
    }
    return false;
  }
  // 棄牌時的順序：分數牌／債務 > 銅錢 > 用不到的行動牌 > 其他
  function discardScore(g, p, c) {
    if (is(c, 'curse') || (is(c, 'victory') && !is(c, 'action'))) return 100;
    if (c === 'coin1') return 50;
    if (is(c, 'action')) return 40 - CARDS[c].cost;
    return 30 - CARDS[c].coin * 10;
  }

  function decide(g, p, d, opts) {
    const P = g.players[p];
    if (d.type === 'yesno') {
      if (d.act === 'topdiscard') {
        const c = d.card;
        return { t: 'yesno', yes: is(c, 'curse') || (is(c, 'victory') && !is(c, 'action')) || c === 'coin1' };
      }
      return { t: 'yesno', yes: true };
    }
    if (d.type === 'gain') {
      if (!useNet(opts)) {
        const best = d.options.slice().sort((a, b) => CARDS[b].cost - CARDS[a].cost || (is(a, 'victory') ? 1 : -1))
          .find((id) => !is(id, 'curse') && !(is(id, 'victory') && g.supply.vp6 > 3));
        return { t: 'gain', id: best || (d.optional ? null : d.options[0]) };
      }
      const st = baseState(g, p);
      const cands = d.options.map((id) => withGain(st, id));
      if (d.optional) cands.push(withGain(st, null));
      return { t: 'gain', id: cands[pickByValue(g, p, cands, opts)].key };
    }
    // cards
    const allowed = d.allowed;
    if (d.act === 'discard') {
      const ord = allowed.slice().sort((a, b) => discardScore(g, p, P.hand[b]) - discardScore(g, p, P.hand[a]));
      return { t: 'pick', pick: ord.slice(0, d.min) };
    }
    if (d.act === 'trash') {
      if (d.src === 'renovate' || d.src === 'smelter') {
        // 試每一張可移除的牌 + 之後能獲得的最好的牌
        const st = baseState(g, p);
        const extra = d.src === 'smelter' ? 3 : 2;
        const cands = [];
        if (d.min === 0) cands.push({ ...withTrash(st, []), pick: [] });
        const seen = new Set();
        for (const i of allowed) {
          const c = P.hand[i];
          if (seen.has(c)) continue;
          seen.add(c);
          const after = withTrash(st, [c]);
          const opt = G.gainOptions(g, CARDS[c].cost + extra, d.src === 'smelter' ? 'treasure' : null);
          if (!opt.length) { cands.push({ ...after, pick: [i] }); continue; }
          for (const id of opt) cands.push({ ...withGain(after, id), pick: [i] });
        }
        if (!useNet(opts)) {
          // 簡單：改建優先移除債務／農田，熔爐把最好的財寶升級
          if (d.src === 'smelter') {
            const t = allowed.find((i) => P.hand[i] === 'coin2') ?? allowed.find((i) => P.hand[i] === 'coin1');
            return { t: 'pick', pick: t === undefined ? [] : [t] };
          }
          const ord = allowed.slice().sort((a, b) => discardScore(g, p, P.hand[b]) - discardScore(g, p, P.hand[a]));
          return { t: 'pick', pick: ord.slice(0, 1) };
        }
        return { t: 'pick', pick: cands[pickByValue(g, p, cands, { ...opts, record: null })].pick };
      }
      // 苦行僧：逐張判斷移除是否讓局面變好
      if (!useNet(opts)) {
        return { t: 'pick', pick: allowed.filter((i) => wantTrash(g, p, P.hand[i])).slice(0, d.max) };
      }
      let st = baseState(g, p);
      const pick = [];
      const left = allowed.slice();
      while (pick.length < d.max) {
        const cands = [{ ...withTrash(st, []), i: -1 }];
        for (const i of left) cands.push({ ...withTrash(st, [P.hand[i]]), i });
        const b = cands[pickByValue(g, p, cands, { ...opts, record: null, eps: 0 })];
        if (b.i < 0) break;
        pick.push(b.i);
        left.splice(left.indexOf(b.i), 1);
        st = b;
      }
      while (pick.length < d.min) pick.push(left.shift());
      return { t: 'pick', pick };
    }
    return { t: 'pick', pick: allowed.slice(0, d.min) };
  }

  // 輪到 p 時要做的動作。opts: { level, temp, eps, record, net }
  function chooseAction(g, p, opts = {}) {
    if (!('level' in opts)) opts = { ...opts, level: 2 };
    if (opts.level === 1 && opts.temp == null) opts = { ...opts, temp: 0.02 };
    if (g.pending) return decide(g, p, g.pending, opts);
    if (g.phase === 'action') {
      const i = g.actions > 0 ? chooseActionCard(g, p) : -1;
      return i >= 0 ? { t: 'play', i } : { t: 'endActions' };
    }
    const id = chooseBuy(g, p, opts);
    return id ? { t: 'buy', id } : { t: 'end' };
  }

  const api = { D, features, countsOf, loadNet, hasNet, value, chooseAction, modelVersion, bigMoneyBuy };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else {
    root.DOM_AI = api;
    if (root.DOM_MODEL) loadNet(root.DOM_MODEL);
  }
})(typeof window !== 'undefined' ? window : globalThis);
