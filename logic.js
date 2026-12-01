// 拓荒牌庫 — 規則引擎（瀏覽器與 Node 皆可使用）
//
// 一局 = setup（人數、名字、亂數種子、王國牌）+ 依序套用的動作。給定相同的 setup 與動作，
// 重放的結果完全相同，所以伺服器只要保存這兩樣就能還原整局。
//
// 卡牌效果寫成 generator：需要玩家做決定時 yield 一個「決定」（g.pending），
// 收到回答後從原處繼續。
(function (root) {
  'use strict';

  // ---------------- 卡牌 ----------------
  const CARDS = {};
  const BASIC = ['coin1', 'coin2', 'coin3', 'vp1', 'vp3', 'vp6', 'debt'];
  const KINGDOM = [];
  function def(id, o) {
    CARDS[id] = Object.assign({ id, coin: 0, vp: 0, ai: {} }, o);
    if (!BASIC.includes(id)) KINGDOM.push(id);
  }
  const is = (id, t) => CARDS[id].types.includes(t);
  const cname = (id) => `「${CARDS[id].name}」`;

  def('coin1', { name: '銅錢', cost: 0, types: ['treasure'], coin: 1, text: '' });
  def('coin2', { name: '銀錠', cost: 3, types: ['treasure'], coin: 2, text: '' });
  def('coin3', { name: '金條', cost: 6, types: ['treasure'], coin: 3, text: '' });
  def('vp1', { name: '農田', cost: 2, types: ['victory'], vp: 1, text: '' });
  def('vp3', { name: '莊園', cost: 5, types: ['victory'], vp: 3, text: '' });
  def('vp6', { name: '城池', cost: 8, types: ['victory'], vp: 6, text: '這一疊拿完時遊戲結束。' });
  def('debt', { name: '債務', cost: 0, types: ['curse'], vp: -1, text: '' });

  // ---- 王國牌（每局隨機選 10 種）----
  // ai: 給電腦打牌順序參考：a = 給幾個行動、d = 抽幾張、pri = 終端牌的優先度
  def('scout', { name: '斥候', cost: 2, types: ['action'], ai: { a: 1, d: 1 },
    text: '+1 張牌、+1 行動。\n看你牌庫頂的牌，可以棄掉它。',
    *play(g, p) {
      plus(g, p, { cards: 1, actions: 1 });
      const c = peek(g, p);
      if (c === null) return;
      const yes = yield* yesNo(g, p, { prompt: `牌庫頂是${cname(c)}，要棄掉嗎？`, card: c, act: 'topdiscard', src: 'scout',
        wait: '正在看牌庫頂' });
      const P = g.players[p];
      if (yes) { P.deck.pop(); P.discard.push(c); log(g, `${nm(g, p)} 棄掉牌庫頂的${cname(c)}`); }
      else log(g, `${nm(g, p)} 把牌放回牌庫頂`);
    } });
  def('pilgrim', { name: '苦行僧', cost: 2, types: ['action'], ai: { a: 0, pri: 30 },
    text: '從手牌移除至多 2 張牌（移出遊戲）。',
    *play(g, p) {
      const pick = yield* chooseHand(g, p, { min: 0, max: 2, act: 'trash', src: 'pilgrim',
        prompt: '選擇至多 2 張手牌移除', wait: '正在選擇要移除的牌' });
      trashHand(g, p, pick);
    } });
  def('well', { name: '水井', cost: 2, types: ['action'], ai: { a: 1 },
    text: '+1 行動、+1 購買、+$1。',
    *play(g, p) { plus(g, p, { actions: 1, buys: 1, coins: 1 }); } });
  def('watchman', { name: '守望者', cost: 3, types: ['action', 'reaction'], ai: { a: 1, d: 1 },
    text: '+1 張牌、+1 行動。\n反應：別人打出攻擊牌時，這張在你手上就不受影響。',
    *play(g, p) { plus(g, p, { cards: 1, actions: 1 }); } });
  def('village', { name: '聚落', cost: 3, types: ['action'], ai: { a: 2, d: 1 },
    text: '+1 張牌、+2 行動。',
    *play(g, p) { plus(g, p, { cards: 1, actions: 2 }); } });
  def('tavern', { name: '酒館', cost: 3, types: ['action'], ai: { a: 2 },
    text: '+2 行動、+$1。',
    *play(g, p) { plus(g, p, { actions: 2, coins: 1 }); } });
  def('lumberyard', { name: '伐木場', cost: 3, types: ['action'], ai: { a: 0, pri: 40 },
    text: '+1 購買、+$2。',
    *play(g, p) { plus(g, p, { buys: 1, coins: 2 }); } });
  def('courier', { name: '信差', cost: 3, types: ['action'], ai: { a: 1, d: 2 },
    text: '+2 張牌、+1 行動。\n棄掉 1 張手牌。',
    *play(g, p) {
      plus(g, p, { cards: 2, actions: 1 });
      const pick = yield* chooseHand(g, p, { min: 1, max: 1, act: 'discard', src: 'courier',
        prompt: '選擇 1 張手牌棄掉', wait: '正在選擇要棄掉的牌' });
      discardHand(g, p, pick);
    } });
  def('workshop', { name: '工坊', cost: 3, types: ['action'], ai: { a: 0, pri: 35 },
    text: '獲得一張費用至多 $4 的牌。',
    *play(g, p) {
      const id = yield* chooseGain(g, p, { maxCost: 4, src: 'workshop', prompt: '獲得一張費用至多 $4 的牌' });
      if (id) gain(g, p, id);
    } });
  def('forge', { name: '鍛造坊', cost: 4, types: ['action'], ai: { a: 0, d: 3, pri: 60 },
    text: '+3 張牌。',
    *play(g, p) { plus(g, p, { cards: 3 }); } });
  def('caravan', { name: '商隊', cost: 4, types: ['action'], ai: { a: 1, d: 1 },
    text: '+1 張牌、+1 行動、+$1。',
    *play(g, p) { plus(g, p, { cards: 1, actions: 1, coins: 1 }); } });
  def('renovate', { name: '改建', cost: 4, types: ['action'], ai: { a: 0, pri: 38 },
    text: '從手牌移除 1 張牌，獲得一張費用至多比它多 $2 的牌。',
    *play(g, p) {
      const pick = yield* chooseHand(g, p, { min: 1, max: 1, act: 'trash', src: 'renovate',
        prompt: '選擇 1 張手牌移除（之後獲得費用至多多 $2 的牌）', wait: '正在選擇要移除的牌' });
      if (!pick.length) return;
      const c = g.players[p].hand[pick[0]];
      trashHand(g, p, pick);
      const max = CARDS[c].cost + 2;
      const id = yield* chooseGain(g, p, { maxCost: max, src: 'renovate', prompt: `獲得一張費用至多 $${max} 的牌` });
      if (id) gain(g, p, id);
    } });
  def('mercenary', { name: '傭兵', cost: 4, types: ['action', 'attack'], ai: { a: 0, pri: 55 },
    text: '+$2。\n攻擊：其他玩家把手牌棄到剩 4 張。',
    *play(g, p) {
      plus(g, p, { coins: 2 });
      yield* attack(g, p, function* (q) {
        const k = g.players[q].hand.length - 4;
        if (k <= 0) return;
        const pick = yield* chooseHand(g, q, { min: k, max: k, act: 'discard', src: 'mercenary',
          prompt: `${nm(g, p)} 的傭兵：棄掉 ${k} 張手牌`, wait: '正在選擇要棄掉的牌' });
        discardHand(g, q, pick);
      });
    } });
  def('granary', { name: '糧倉', cost: 4, types: ['victory'], ai: {},
    text: '你每有 4 張財寶牌（無條件捨去），這張值 1 分。' });
  def('raider', { name: '盜匪', cost: 5, types: ['action', 'attack'], ai: { a: 0, pri: 50 },
    text: '獲得一張銀錠。\n攻擊：其他玩家翻開牌庫頂 2 張，移除其中最便宜的一張銅錢以外的財寶，其餘棄掉。',
    *play(g, p) {
      gain(g, p, 'coin2');
      yield* attack(g, p, function* (q) {
        const rev = [];
        for (let i = 0; i < 2; i++) { const c = drawOne(g, q); if (c !== null) rev.push(c); }
        if (!rev.length) return;
        log(g, `${nm(g, q)} 翻開 ${rev.map(cname).join('')}`);
        let t = -1;
        rev.forEach((c, i) => {
          if (is(c, 'treasure') && c !== 'coin1' && (t < 0 || CARDS[c].cost < CARDS[rev[t]].cost)) t = i;
        });
        if (t >= 0) { g.trash.push(rev[t]); log(g, `${nm(g, q)} 的${cname(rev[t])}被移除`); rev.splice(t, 1); }
        g.players[q].discard.push(...rev);
      });
    } });
  def('academy', { name: '書院', cost: 5, types: ['action'], ai: { a: 1, d: 2 },
    text: '+2 張牌、+1 行動。',
    *play(g, p) { plus(g, p, { cards: 2, actions: 1 }); } });
  def('harbor', { name: '港口', cost: 5, types: ['action'], ai: { a: 2, d: 1 },
    text: '+1 張牌、+2 行動、+1 購買。',
    *play(g, p) { plus(g, p, { cards: 1, actions: 2, buys: 1 }); } });
  def('archive', { name: '藏書閣', cost: 5, types: ['action'], ai: { a: 0, d: 3, pri: 58 },
    text: '抽牌直到手上有 6 張牌。',
    *play(g, p) {
      const P = g.players[p], before = P.hand.length;
      while (P.hand.length < 6) { const c = drawOne(g, p); if (c === null) break; P.hand.push(c); }
      if (P.hand.length > before) log(g, `${nm(g, p)} 抽了 ${P.hand.length - before} 張牌`);
    } });
  def('fair', { name: '廟會', cost: 5, types: ['action'], ai: { a: 2 },
    text: '+2 行動、+$2。',
    *play(g, p) { plus(g, p, { actions: 2, coins: 2 }); } });
  def('smelter', { name: '熔爐', cost: 5, types: ['action'], ai: { a: 1 },
    text: '+1 行動。\n可以從手牌移除 1 張財寶，獲得一張費用至多比它多 $3 的財寶，放在牌庫頂。',
    *play(g, p) {
      plus(g, p, { actions: 1 });
      const P = g.players[p];
      const allowed = P.hand.map((c, i) => (is(c, 'treasure') ? i : -1)).filter((i) => i >= 0);
      const pick = yield* chooseHand(g, p, { min: 0, max: 1, allowed, act: 'trash', src: 'smelter',
        prompt: '可以選 1 張財寶移除（獲得費用至多多 $3 的財寶放在牌庫頂）', wait: '正在選擇要熔掉的財寶' });
      if (!pick.length) return;
      const c = P.hand[pick[0]];
      trashHand(g, p, pick);
      const max = CARDS[c].cost + 3;
      const id = yield* chooseGain(g, p, { maxCost: max, type: 'treasure', src: 'smelter',
        prompt: `獲得一張費用至多 $${max} 的財寶，放在牌庫頂` });
      if (id) gain(g, p, id, 'deck');
    } });
  def('creditor', { name: '債主', cost: 5, types: ['action', 'attack'], ai: { a: 0, pri: 62 },
    text: '+$2。\n攻擊：其他玩家各獲得一張債務。',
    *play(g, p) {
      plus(g, p, { coins: 2 });
      yield* attack(g, p, function* (q) { gain(g, q, 'debt'); });
    } });
  def('guildhall', { name: '商會', cost: 6, types: ['action'], ai: { a: 1, d: 1 },
    text: '+1 張牌、+1 行動、+$2。',
    *play(g, p) { plus(g, p, { cards: 1, actions: 1, coins: 2 }); } });

  const ALL = BASIC.concat(KINGDOM);
  const INDEX = Object.fromEntries(ALL.map((id, i) => [id, i]));
  // 第一次玩建議的王國牌
  const STARTER = ['scout', 'well', 'village', 'workshop', 'courier', 'forge', 'caravan', 'mercenary', 'academy', 'fair'];
  const MAX_TURNS = 60; // 每人最多回合數（避免永遠下不完）

  // ---------------- 亂數（可重現）----------------
  function rand(g) { // mulberry32
    let t = (g.rng = (g.rng + 0x6D2B79F5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function shuffle(g, a) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rand(g) * (i + 1));
      const t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
  }

  // ---------------- 基本操作 ----------------
  const nm = (g, p) => g.names[p];
  function log(g, m, to) {
    if (g.quiet) return;
    g.log.push(to == null ? { m } : { m, to });
  }
  // 抽一張（牌庫空了就洗棄牌堆）；沒牌可抽回傳 null。牌庫頂 = 陣列尾端
  function drawOne(g, p) {
    const P = g.players[p];
    if (!P.deck.length) {
      if (!P.discard.length) return null;
      P.deck = P.discard; P.discard = [];
      shuffle(g, P.deck);
      log(g, `${nm(g, p)} 洗牌`);
    }
    return P.deck.pop();
  }
  function draw(g, p, n) {
    let k = 0;
    for (; k < n; k++) { const c = drawOne(g, p); if (c === null) break; g.players[p].hand.push(c); }
    return k;
  }
  function peek(g, p) {
    const P = g.players[p];
    if (!P.deck.length) {
      if (!P.discard.length) return null;
      P.deck = P.discard; P.discard = [];
      shuffle(g, P.deck);
      log(g, `${nm(g, p)} 洗牌`);
    }
    return P.deck[P.deck.length - 1];
  }
  function plus(g, p, o) {
    const parts = [];
    if (o.cards) { const k = draw(g, p, o.cards); parts.push(`抽 ${k} 張牌`); }
    if (o.actions) { g.actions += o.actions; parts.push(`+${o.actions} 行動`); }
    if (o.buys) { g.buys += o.buys; parts.push(`+${o.buys} 購買`); }
    if (o.coins) { g.coins += o.coins; parts.push(`+$${o.coins}`); }
    if (parts.length) log(g, `　${parts.join('、')}`);
  }
  function gain(g, p, id, to = 'discard') {
    if (!(g.supply[id] > 0)) return false;
    g.supply[id]--;
    g.players[p][to].push(id);
    log(g, `${nm(g, p)} 獲得${cname(id)}${to === 'deck' ? '（放在牌庫頂）' : ''}`);
    return true;
  }
  function removeFromHand(g, p, idxs) {
    const P = g.players[p], out = [];
    for (const i of idxs.slice().sort((a, b) => b - a)) out.push(P.hand.splice(i, 1)[0]);
    return out.reverse();
  }
  function trashHand(g, p, idxs) {
    if (!idxs.length) return;
    const cs = removeFromHand(g, p, idxs);
    g.trash.push(...cs);
    log(g, `${nm(g, p)} 移除 ${cs.map(cname).join('')}`);
  }
  function discardHand(g, p, idxs) {
    if (!idxs.length) return;
    const cs = removeFromHand(g, p, idxs);
    g.players[p].discard.push(...cs);
    log(g, `${nm(g, p)} 棄掉 ${cs.map(cname).join('')}`);
  }
  function* attack(g, p, fn) {
    for (let k = 1; k < g.n; k++) {
      const q = (p + k) % g.n;
      const r = g.players[q].hand.find((c) => is(c, 'reaction'));
      if (r) { log(g, `${nm(g, q)} 亮出${cname(r)}，不受攻擊`); continue; }
      yield* fn(q);
    }
  }

  // ---------------- 決定 ----------------
  function* chooseHand(g, p, o) {
    const P = g.players[p];
    const allowed = o.allowed || P.hand.map((_, i) => i);
    const max = Math.min(o.max, allowed.length), min = Math.min(o.min, max);
    if (max === 0) return [];
    if (min === allowed.length) return allowed.slice(); // 沒得選
    const a = yield { type: 'cards', player: p, min, max, allowed, prompt: o.prompt, act: o.act, src: o.src, wait: o.wait };
    return a.pick;
  }
  function gainOptions(g, maxCost, type) {
    return g.order.filter((id) => g.supply[id] > 0 && CARDS[id].cost <= maxCost && (!type || is(id, type)));
  }
  function* chooseGain(g, p, o) {
    const options = gainOptions(g, o.maxCost, o.type);
    if (!options.length) return null;
    if (options.length === 1 && !o.optional) return options[0];
    const a = yield { type: 'gain', player: p, options, optional: !!o.optional, prompt: o.prompt, act: 'gain', src: o.src,
      wait: '正在選擇要獲得的牌' };
    return a.id;
  }
  function* yesNo(g, p, o) {
    const a = yield { type: 'yesno', player: p, prompt: o.prompt, card: o.card, act: o.act, src: o.src, wait: o.wait };
    return a.yes;
  }

  // ---------------- 建立一局 ----------------
  // opts: { n: 2..4, names?: [...], seed?: 整數, kingdom?: 'random' | 'starter' | [10 個 id] }
  function newGame(opts) {
    const n = Math.max(2, Math.min(4, opts.n | 0 || 2));
    const seed = opts.seed == null ? Math.floor(Math.random() * 2 ** 31) : opts.seed | 0;
    let kingdom;
    if (Array.isArray(opts.kingdom)) {
      kingdom = [...new Set(opts.kingdom.filter((id) => KINGDOM.includes(id)))];
      if (kingdom.length !== 10) throw new Error('王國牌需為 10 種不同的牌');
    } else if (opts.kingdom === 'starter') kingdom = STARTER.slice();
    else kingdom = shuffle({ rng: seed ^ 0x5bd1e995 }, KINGDOM.slice()).slice(0, 10);
    kingdom.sort((a, b) => CARDS[a].cost - CARDS[b].cost || KINGDOM.indexOf(a) - KINGDOM.indexOf(b));
    const names = [];
    for (let i = 0; i < n; i++) names.push((opts.names && opts.names[i]) || `玩家${i + 1}`);

    const vpPile = n === 2 ? 8 : 12;
    const supply = {};
    for (const id of kingdom) supply[id] = is(id, 'victory') ? vpPile : 10;
    Object.assign(supply, { coin1: 60 - 7 * n, coin2: 40, coin3: 30, vp1: vpPile, vp3: vpPile, vp6: vpPile, debt: 10 * (n - 1) });

    const g = {
      setup: { n, names, seed, kingdom: kingdom.slice() },
      n, names, kingdom, order: kingdom.concat(BASIC), supply, initSupply: { ...supply },
      rng: seed, trash: [], players: [], cur: 0, phase: 'action', actions: 1, buys: 1, coins: 0, bought: false,
      pending: null, over: false, result: null, log: [], seq: 0, quiet: !!opts.quiet,
    };
    for (let i = 0; i < n; i++) {
      const P = { deck: [], hand: [], discard: [], play: [], turns: 0 };
      for (let k = 0; k < 7; k++) P.deck.push('coin1');
      for (let k = 0; k < 3; k++) P.deck.push('vp1');
      shuffle(g, P.deck);
      g.players.push(P);
      draw(g, i, 5);
    }
    g.cur = Math.floor(rand(g) * n);
    log(g, `王國牌：${kingdom.map(cname).join('')}`);
    log(g, `${nm(g, g.cur)} 先開始`);
    startTurn(g);
    return g;
  }

  function startTurn(g) {
    g.phase = 'action'; g.actions = 1; g.buys = 1; g.coins = 0; g.bought = false;
    const P = g.players[g.cur];
    P.turns++;
    log(g, `—— ${nm(g, g.cur)} 的第 ${P.turns} 回合 ——`);
    autoPhase(g);
  }
  // 行動階段沒有可以打的牌就直接進入購買階段
  function autoPhase(g) {
    if (g.over || g.pending || g.phase !== 'action') return;
    if (g.actions <= 0 || !g.players[g.cur].hand.some((c) => is(c, 'action'))) g.phase = 'buy';
  }

  const ownedCards = (P) => P.deck.concat(P.hand, P.discard, P.play);
  function vpOfCards(cards) {
    let vp = 0, tr = 0, gr = 0;
    for (const c of cards) {
      vp += CARDS[c].vp;
      if (is(c, 'treasure')) tr++;
      if (c === 'granary') gr++;
    }
    return vp + gr * Math.floor(tr / 4);
  }
  const vpOf = (P) => vpOfCards(ownedCards(P));
  const emptyPiles = (g) => g.order.filter((id) => g.supply[id] === 0).length;
  function gameEnded(g) {
    return g.supply.vp6 === 0 || emptyPiles(g) >= 3 || g.players[g.cur].turns >= MAX_TURNS;
  }

  function cleanup(g) {
    const p = g.cur, P = g.players[p];
    P.discard.push(...P.play, ...P.hand);
    P.play = []; P.hand = [];
    draw(g, p, 5);
    if (gameEnded(g)) { finish(g, g.supply.vp6 === 0 ? 'vp6' : emptyPiles(g) >= 3 ? 'piles' : 'turns'); return; }
    g.cur = (p + 1) % g.n;
    startTurn(g);
  }

  const REASON = { vp6: '城池拿完了', piles: '三疊供應牌拿完了', turns: '回合數到達上限', resign: '有人認輸' };
  function finish(g, reason, resigned = -1) {
    g.over = true; g.phase = 'over'; g.pending = null;
    gens.delete(g);
    const vp = g.players.map(vpOf), turns = g.players.map((P) => P.turns);
    const key = (i) => [i === resigned ? 1 : 0, -vp[i], turns[i]];
    const less = (a, b) => { const x = key(a), y = key(b); for (let k = 0; k < 3; k++) if (x[k] !== y[k]) return x[k] - y[k]; return 0; };
    const rank = g.players.map((_, i) => 1 + g.players.filter((__, j) => less(j, i) < 0).length);
    const decks = g.players.map((P) => {
      const o = {};
      for (const c of ownedCards(P)) o[c] = (o[c] || 0) + 1;
      return o;
    });
    g.result = { reason, vp, turns, rank, winners: rank.map((r, i) => (r === 1 ? i : -1)).filter((i) => i >= 0), decks, resigned };
    log(g, `遊戲結束（${REASON[reason]}）`);
    for (const i of g.players.map((_, i) => i).sort((a, b) => rank[a] - rank[b]))
      log(g, `第 ${rank[i]} 名 ${nm(g, i)}：${vp[i]} 分（${turns[i]} 回合）`);
  }

  // ---------------- 套用動作 ----------------
  const gens = new WeakMap(); // g -> 正在執行、等待回答的卡牌效果
  function runGen(g, gen, input) {
    let r = gen.next(input);
    if (r.done) { g.pending = null; gens.delete(g); return; }
    g.pending = r.value;
    gens.set(g, gen);
  }

  const actor = (g) => (g.over ? -1 : g.pending ? g.pending.player : g.cur);
  const isInt = (x) => Number.isInteger(x);

  function checkAnswer(d, a) {
    if (d.type === 'cards') {
      if (!Array.isArray(a.pick) || !a.pick.every(isInt)) return '格式錯誤';
      if (new Set(a.pick).size !== a.pick.length) return '不能重複選同一張';
      if (!a.pick.every((i) => d.allowed.includes(i))) return '不能選這張牌';
      if (a.pick.length < d.min || a.pick.length > d.max) return d.min === d.max ? `要選 ${d.min} 張` : `要選 ${d.min}～${d.max} 張`;
      return { pick: a.pick.slice() };
    }
    if (d.type === 'gain') {
      if (a.id == null) return d.optional ? { id: null } : '一定要選一張';
      if (!d.options.includes(a.id)) return '不能選這張牌';
      return { id: a.id };
    }
    if (d.type === 'yesno') {
      if (typeof a.yes !== 'boolean') return '格式錯誤';
      return { yes: a.yes };
    }
    return '格式錯誤';
  }

  function playTreasure(g, p, i) {
    const P = g.players[p], c = P.hand.splice(i, 1)[0];
    P.play.push(c);
    g.coins += CARDS[c].coin;
    g.phase = 'buy';
  }
  function playAllTreasures(g, p) {
    const P = g.players[p], played = {};
    for (let i = P.hand.length - 1; i >= 0; i--) {
      if (!is(P.hand[i], 'treasure')) continue;
      played[P.hand[i]] = (played[P.hand[i]] || 0) + 1;
      playTreasure(g, p, i);
    }
    const parts = Object.entries(played).map(([c, k]) => `${k} 張${cname(c)}`);
    if (parts.length) log(g, `${nm(g, p)} 打出 ${parts.join('、')}（共 $${g.coins}）`);
    g.phase = 'buy';
  }

  // 套用玩家 p 的動作 a；成功回傳 null，否則回傳錯誤訊息（狀態不變）。
  // 動作：
  //   { t: 'play', i }         行動階段打出手牌第 i 張行動牌
  //   { t: 'treasure', i }     打出第 i 張財寶（進入購買階段）
  //   { t: 'treasures' }       打出所有財寶
  //   { t: 'buy', id }         購買（還沒打出的財寶會自動打出）
  //   { t: 'endActions' }      結束行動階段
  //   { t: 'end' }             結束回合
  //   { t: 'pick', pick: [i] } / { t: 'gain', id } / { t: 'yesno', yes }   回答決定
  function apply(g, p, a) {
    if (g.over) return '對局已經結束';
    if (!a || typeof a !== 'object') return '格式錯誤';
    if (p !== actor(g)) return '還沒輪到你';
    const P = g.players[p];
    if (g.pending) {
      const ans = checkAnswer(g.pending, a);
      if (typeof ans === 'string') return ans;
      runGen(g, gens.get(g), ans);
    } else {
      switch (a.t) {
        case 'play': {
          if (g.phase !== 'action') return '現在不是行動階段';
          if (g.actions <= 0) return '沒有行動次數了';
          const c = P.hand[a.i];
          if (!isInt(a.i) || !c || !is(c, 'action')) return '不能打出這張牌';
          g.actions--;
          P.hand.splice(a.i, 1);
          P.play.push(c);
          log(g, `${nm(g, p)} 打出${cname(c)}`);
          runGen(g, CARDS[c].play(g, p));
          break;
        }
        case 'treasure': {
          const c = P.hand[a.i];
          if (!isInt(a.i) || !c || !is(c, 'treasure')) return '不能打出這張牌';
          if (g.bought) return '買過東西後不能再打出財寶';
          playTreasure(g, p, a.i);
          log(g, `${nm(g, p)} 打出${cname(c)}（共 $${g.coins}）`);
          break;
        }
        case 'treasures':
          if (g.bought) return '買過東西後不能再打出財寶';
          playAllTreasures(g, p);
          break;
        case 'buy': {
          if (!CARDS[a.id] || !(a.id in g.supply)) return '沒有這張牌';
          if (g.buys <= 0) return '沒有購買次數了';
          if (!(g.supply[a.id] > 0)) return '這疊已經拿完了';
          const hand = P.hand.reduce((s, c) => s + CARDS[c].coin, 0);
          if (CARDS[a.id].cost > g.coins + (g.bought ? 0 : hand)) return '錢不夠';
          if (!g.bought && CARDS[a.id].cost > g.coins) playAllTreasures(g, p);
          g.phase = 'buy';
          g.coins -= CARDS[a.id].cost;
          g.buys--;
          g.bought = true;
          g.supply[a.id]--;
          P.discard.push(a.id);
          log(g, `${nm(g, p)} 購買${cname(a.id)}`);
          break;
        }
        case 'endActions':
          if (g.phase !== 'action') return '現在不是行動階段';
          g.phase = 'buy';
          break;
        case 'end':
          cleanup(g);
          break;
        default:
          return '不認得的動作';
      }
    }
    g.seq++;
    autoPhase(g);
    return null;
  }

  // 認輸：兩人局對手獲勝；多人局認輸者排最後，其餘依分數排名
  function resign(g, p) {
    if (g.over) return '對局已經結束';
    log(g, `${nm(g, p)} 認輸`);
    g.seq++;
    finish(g, 'resign', p);
    return null;
  }

  // 由 setup 與動作紀錄重建；actions = [{ p, a }]（p = -1 的 a 為 { t: 'resign', p }）
  function replay(setup, actions, quiet) {
    const g = newGame({ ...setup, quiet });
    actions.forEach((x, k) => {
      const err = x.a && x.a.t === 'resign' ? resign(g, x.a.p) : apply(g, x.p, x.a);
      if (err) throw new Error(`第 ${k + 1} 個動作不合法：${err}`);
    });
    return g;
  }

  // 給座位 seat 看的畫面（seat = -1 為觀戰者，看不到任何人的手牌）
  function view(g, seat) {
    const me = isInt(seat) && seat >= 0 && seat < g.n ? seat : -1;
    let pending = null;
    if (g.pending) {
      pending = g.pending.player === me ? { ...g.pending }
        : { type: 'wait', player: g.pending.player, prompt: g.pending.wait || '正在做決定', src: g.pending.src };
    }
    return {
      seq: g.seq, n: g.n, names: g.names, kingdom: g.kingdom, order: g.order, supply: { ...g.supply },
      initSupply: g.initSupply, trash: g.trash.slice(), cur: g.cur, phase: g.phase,
      actions: g.actions, buys: g.buys, coins: g.coins, bought: g.bought,
      players: g.players.map((P, i) => ({
        hand: i === me || g.over ? P.hand.slice() : null, handCount: P.hand.length, deckCount: P.deck.length,
        discardCount: P.discard.length, discardTop: P.discard.length ? P.discard[P.discard.length - 1] : null,
        play: P.play.slice(), vp: vpOf(P), turns: P.turns, total: ownedCards(P).length,
      })),
      me, pending, over: g.over, result: g.result,
      log: g.log.filter((e) => e.to == null || e.to === me).slice(-200).map((e) => e.m),
    };
  }

  const api = {
    CARDS, BASIC, KINGDOM, ALL, INDEX, STARTER, MAX_TURNS, REASON,
    is, newGame, apply, resign, replay, view, actor, vpOf, vpOfCards, ownedCards, emptyPiles, gainOptions,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DOM = api;
})(typeof window !== 'undefined' ? window : globalThis);
