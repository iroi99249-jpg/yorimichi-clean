// よりみちダーツ サーバーテスト（依存ゼロ）
// node test/test.js で全PASSすること。
// 実HTTPで検証し、着弾は CLEAN_DARTS_SIGMA=0（スワイプ軌跡通り）、
// CPU遅延・投擲間隔は環境変数で短縮する。
'use strict';
const { spawn } = require('child_process');
const crypto = require('crypto');
const path = require('path');

const root = path.join(__dirname, '..');
let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS ' + name); }
  else { failed++; console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cleanEnv(extra) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(DISCORD_|TURSO_|SESSION_SECRET|AUTH_RELAY_URL|COIN_SYNC_SECRET|CLEAN_)/.test(k)) delete env[k];
  }
  return { ...env, ...extra };
}
async function startServer(port, env) {
  const proc = spawn('node', ['server.js'], {
    cwd: root, env: { ...env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  proc.stderr.on('data', (d) => { err += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(base + '/api/health');
      if (res.ok) return { proc, base };
    } catch (_) { /* 起動待ち */ }
    await sleep(100);
  }
  proc.kill();
  throw new Error('server did not start on ' + port + ': ' + err.slice(0, 400));
}
async function call(base, pathname, opts) {
  const o = opts || {};
  const res = await fetch(base + pathname, {
    method: o.method || (o.body ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json', ...(o.headers || {}) },
    body: o.body ? JSON.stringify(o.body) : undefined,
    redirect: o.redirect || 'follow',
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch (_) { data = { _text: text }; }
  return { status: res.status, data, headers: res.headers, text };
}
const authOf = (p) => ({ id: p.id, token: p.token });
async function stateOf(base, p) {
  return call(base, '/api/state', { body: authOf(p) });
}
async function balanceOf(base, p) {
  const st = await stateOf(base, p);
  return st.data.balance;
}

const srv = require('../server.js');
const aimFor = srv.aimFor;
const T20 = [0, 0.6245];
const BULL = [0, 0];
const MISS = [0, 1.2];
const aim = (number, mult) => {
  const a = aimFor(number, mult);
  return [a.x, a.y];
};
// ボード座標 xy へ着弾するスワイプ軌跡へ逆算して投げる（sigma=0前提）
// x=(startX*.35+endX*.65)*1.75+drift*.07 / y=(speed-1.9)*1.05
async function throwDart(base, p, xy, swipe) {
  const f = swipe || {};
  const drift = f.drift === undefined ? 0 : f.drift;
  const posX = (xy[0] - drift * 0.07) / 1.75;
  return call(base, '/api/match/throw', {
    body: {
      ...authOf(p),
      swipeStartX: posX, swipeEndX: posX,
      swipeSpeed: f.speed === undefined ? srv.SWIPE_CENTER_SPEED + xy[1] / 1.05 : f.speed,
      swipeDrift: drift,
    },
  });
}
async function throwTurn(base, p, aims) {
  let res = null;
  for (const xy of aims) res = await throwDart(base, p, xy);
  return res;
}
const mpOf = (match, key) => match.players.find((mp) => mp.key === key);

async function main() {
  const PORT = 3400 + (process.pid % 300);

  // ============ ユニット: 得点計算・旧セーブ互換 ============
  console.log('[unit]');
  const sd = srv.scoreDart;
  check('インブル50点', sd(0, 0).score === 50 && sd(0, 0).number === 25 && sd(0, 0).mult === 2);
  check('アウターブル25点', sd(0, 0.06).score === 25 && sd(0, 0.06).mult === 1);
  check('トリプル20=60', sd(0, 0.6245).score === 60 && sd(0, 0.6245).label === 'T20');
  check('ダブル20=40', sd(0, 0.976).score === 40 && sd(0, 0.976).label === 'D20');
  check('シングル20=20', sd(0, 0.8).score === 20 && sd(0, 0.8).mult === 1);
  check('ボード外はミス0点', sd(0, 1.05).score === 0 && sd(0, 1.05).number === 0);
  check('右は6・下は3・左は11',
    sd(0.8, 0).number === 6 && sd(0, -0.8).number === 3 && sd(-0.8, 0).number === 11,
    JSON.stringify([sd(0.8, 0), sd(0, -0.8), sd(-0.8, 0)]));
  const atAngle = (deg, r) => {
    const rad = deg * Math.PI / 180;
    return sd(r * Math.sin(rad), r * Math.cos(rad));
  };
  check('セグメント境界: 上から時計回り（+8度=20, +10度=1, -10度=5）',
    atAngle(8, 0.8).number === 20 && atAngle(10, 0.8).number === 1
    && atAngle(-10, 0.8).number === 5,
    JSON.stringify([atAngle(8, 0.8), atAngle(10, 0.8), atAngle(-10, 0.8)]));
  check('環の境界: トリプル0.606〜0.653 / ダブル0.953〜1.0',
    sd(0, 0.606).mult === 3 && sd(0, 0.653).mult === 3 && sd(0, 0.6).mult === 1
    && sd(0, 0.953).mult === 2 && sd(0, 1.0).mult === 2 && sd(0, 0.95).mult === 1);
  check('ブル境界: 0.0374以内インブル / 0.0935以内アウター',
    sd(0, 0.0374).score === 50 && sd(0, 0.04).score === 25
    && sd(0, 0.0935).score === 25 && sd(0, 0.1).number === 20);

  // スワイプ着弾（照準なし）: 真ん中から中心速度でブル付近、速いと高く・
  // 弱いと低く、開始/終了位置と横ずれで左右が決まる
  const swipeMean = (swipe) => {
    let sx = 0; let sy = 0; const n = 400;
    for (let i = 0; i < n; i++) {
      const d = srv.swipeLanding(swipe);
      sx += d.x; sy += d.y;
    }
    return { x: sx / n, y: sy / n };
  };
  const centerMean = swipeMean({ startX: 0, endX: 0, speed: srv.SWIPE_CENTER_SPEED, drift: 0 });
  const fastMean = swipeMean({ startX: 0, endX: 0, speed: 2.6, drift: 0 });
  const slowMean = swipeMean({ startX: 0, endX: 0, speed: 1.0, drift: 0 });
  const rightMean = swipeMean({ startX: 0.3, endX: 0.3, speed: srv.SWIPE_CENTER_SPEED, drift: 0 });
  const leftMean = swipeMean({ startX: -0.3, endX: -0.3, speed: srv.SWIPE_CENTER_SPEED, drift: 0 });
  const driftMean = swipeMean({ startX: 0, endX: 0, speed: srv.SWIPE_CENTER_SPEED, drift: 1.2 });
  check('スワイプ: 真ん中から中心速度はブル付近に集まる',
    Math.abs(centerMean.x) < 0.02 && Math.abs(centerMean.y) < 0.02,
    JSON.stringify(centerMean));
  check('スワイプ: 速いと高く・弱いと低く着弾する',
    fastMean.y > 0.6 && slowMean.y < -0.8,
    JSON.stringify({ fastMean, slowMean }));
  check('スワイプ: 開始/終了位置の横ずれで左右が決まる',
    rightMean.x > 0.4 && leftMean.x < -0.4,
    JSON.stringify({ rightMean, leftMean }));
  check('スワイプ: 横速度はその方向へ寄る',
    driftMean.x > 0.05, JSON.stringify(driftMean));
  check('スワイプ: 最低速度は0.85（弱すぎはサーバーで拒否）',
    srv.SWIPE_MIN_SPEED === 0.85);

  const oldSave = {
    level: 5, xp: 560, totalJobs: 42, totalEarned: 3000,
    tools: ['broom', 'vacuum'], materials: { screw: 33, sparkle: 21 },
    color: '#FF8FAB', cosmetics: ['hat_cap'], hat: 'cap',
    role: 'police', wanted: 3, classId: 'mage', bestFloor: 7,
  };
  const migrated = srv.normalizeProfile(JSON.parse(JSON.stringify(oldSave)));
  check('旧セーブ: level/materials/衣装/旧キーを保持',
    migrated.level === 5 && migrated.materials.screw === 33
    && migrated.materials.sparkle === 21 && migrated.materials.gem === 0
    && migrated.hat === 'cap' && migrated.cosmetics.includes('hat_cap')
    && migrated.totalEarned === 3000 && migrated.role === 'police'
    && migrated.classId === 'mage' && migrated.bestFloor === 7,
    JSON.stringify(migrated));
  check('旧セーブ: dartsキーをデフォルトで補完',
    migrated.darts.skin === 'default' && migrated.darts.flight === 'default'
    && migrated.darts.board === 'classic'
    && migrated.darts.ownedSkins.includes('default')
    && migrated.darts.bestCountUp === 0 && migrated.darts.best501 === null,
    JSON.stringify(migrated.darts));
  const partial = srv.normalizeProfile({
    darts: { skin: 'gold', ownedSkins: ['sakura'], wins: 3, best501: 12 },
  });
  check('darts部分セーブ: 所有・装備の不整合を安全に補正',
    partial.darts.skin === 'default' // 未所有の装備は戻す
    && partial.darts.ownedSkins.includes('default')
    && partial.darts.ownedSkins.includes('sakura')
    && partial.darts.wins === 3 && partial.darts.best501 === 12,
    JSON.stringify(partial.darts));
  check('カタログ: skin/flight/board各4〜6種・価格300〜5000（初期品除く）・CPU3段階',
    [srv.CATALOG.skins, srv.CATALOG.flights, srv.CATALOG.boards]
      .every((list) => list.length >= 4 && list.length <= 6
        && list.filter((i) => i.price > 0).every((i) => i.price >= 300 && i.price <= 5000))
    && srv.CATALOG.cpuLevels.length === 3
    && srv.CATALOG.boards.every((b) => b.colors && b.colors.bull));

  // ============ ゲスト環境: 試合・ショップ・報酬 ============
  console.log('[guest server]');
  const guest = await startServer(PORT, cleanEnv({
    CLEAN_WALLET_STORE: 'memory',
    COIN_SYNC_SECRET: 'test-secret',
    CLEAN_START_COINS: '1000',
    CLEAN_DARTS_SIGMA: '0',
    CLEAN_CPU_DELAY_MS: '10',
    CLEAN_THROW_INTERVAL_MS: '0',
  }));
  try {
    const base = guest.base;
    const health = await call(base, '/api/health');
    check('health ok・versionはdarts3', health.data.ok === true
      && health.data.version === '2026.12.17-darts3', JSON.stringify(health.data));
    const index = await call(base, '/');
    check('index配信・version差し込み済み（プレースホルダ残りなし）',
      index.status === 200 && !index.text.includes('__CLEAN_APP_VERSION__'));
    check('index: 照準なし・ダーツをスワイプする操作',
      !index.text.includes('id="reticle"') && index.text.includes('ダーツをスワイプして投げる')
      && index.text.includes('swipeStartX'));
    const me = await call(base, '/api/me');
    check('me: 未設定環境は configured=false, user=null',
      me.data.configured === false && me.data.user === null);

    const noName = await call(base, '/api/join', { body: {} });
    check('ゲストは名前必須', noName.status === 400);
    const joinA = await call(base, '/api/join', { body: { name: 'あきら', color: '#55D6F5' } });
    const A = joinA.data;
    check('ゲストA入室・player/profile/balance/catalog/match',
      joinA.status === 200 && A.player.name === 'あきら' && A.player.level >= 1
      && A.balance === 1000 && A.match === null
      && A.catalog.skins.length >= 4 && A.catalog.flights.length >= 4
      && A.catalog.boards.length >= 4 && A.catalog.cpuLevels.length === 3
      && A.profile.darts.skin === 'default',
      JSON.stringify(A).slice(0, 300));
    const joinB = await call(base, '/api/join', { body: { name: 'ゆき' } });
    const B = joinB.data;
    check('ゲストB入室・Aが見える', joinB.status === 200 && B.players.some((p) => p.id === A.id));
    const keyA = 'guest:あきら';
    const keyB = 'guest:ゆき';

    // SSE init
    const sseCtrl = new AbortController();
    const sseRes = await fetch(`${base}/api/events?id=${A.id}&token=${A.token}`, { signal: sseCtrl.signal });
    const reader = sseRes.body.getReader();
    let sseText = '';
    while (!sseText.includes('\n\n')) {
      const { value, done } = await reader.read();
      if (done) break;
      sseText += new TextDecoder().decode(value);
    }
    sseCtrl.abort();
    check('SSE init に players/match/version/maintenance/serverTime',
      sseText.includes('event: init') && sseText.includes('"players"')
      && sseText.includes('"match"') && sseText.includes('"version"')
      && sseText.includes('"maintenance"') && sseText.includes('"serverTime"'));

    const chat1 = await call(base, '/api/chat', { body: { ...authOf(A), text: 'ダーツしよう！' } });
    const chat2 = await call(base, '/api/chat', { body: { ...authOf(A), text: '連投' } });
    check('チャット可・連投は429', chat1.status === 200 && chat2.status === 429);

    // ---- ショップ・装備 ----
    const buySkin = await call(base, '/api/shop/buy', {
      body: { ...authOf(A), itemId: 'sakura', txId: 'shop-tx-0001' },
    });
    check('矢の色を購入・装備される',
      buySkin.status === 200 && buySkin.data.balance === 700
      && buySkin.data.profile.darts.ownedSkins.includes('sakura')
      && buySkin.data.profile.darts.skin === 'sakura',
      JSON.stringify(buySkin.data).slice(0, 300));
    const buyDup = await call(base, '/api/shop/buy', {
      body: { ...authOf(A), itemId: 'sakura', txId: 'shop-tx-0001' },
    });
    check('購入txId再送は冪等（二重課金なし）',
      buyDup.data.duplicate === true && buyDup.data.balance === 700);
    const equipDefault = await call(base, '/api/darts/equip', {
      body: { ...authOf(A), kind: 'skin', itemId: 'default' },
    });
    check('所有済みへ装備切替（課金なし）',
      equipDefault.status === 200 && equipDefault.data.profile.darts.skin === 'default');
    const buyOwned = await call(base, '/api/shop/buy', {
      body: { ...authOf(A), itemId: 'sakura', txId: 'shop-tx-0002' },
    });
    check('所有済み購入は装備切替として扱い課金なし',
      buyOwned.status === 200 && buyOwned.data.owned === true
      && buyOwned.data.balance === 700
      && buyOwned.data.profile.darts.skin === 'sakura');
    const equipNotOwned = await call(base, '/api/darts/equip', {
      body: { ...authOf(A), kind: 'skin', itemId: 'gold' },
    });
    check('未所有アイテムの装備は409', equipNotOwned.status === 409);
    const buyFlight = await call(base, '/api/shop/buy', {
      body: { ...authOf(A), itemId: 'sky', txId: 'shop-tx-0003' },
    });
    check('フライトを購入', buyFlight.status === 200 && buyFlight.data.balance === 400
      && buyFlight.data.profile.darts.flight === 'sky');
    const buyBoardPoor = await call(base, '/api/shop/buy', {
      body: { ...authOf(A), itemId: 'nexus', txId: 'shop-tx-0004' },
    });
    check('コイン不足の購入は400', buyBoardPoor.status === 400);

    // ---- カウントアップ単独（8ラウンド・報酬上限700） ----
    const soloCreate = await call(base, '/api/match/create', {
      body: { ...authOf(A), mode: 'countup', cpuLevel: 0 },
    });
    check('カウントアップ単独は即開始（playing・maxRounds8）',
      soloCreate.status === 200 && soloCreate.data.match.status === 'playing'
      && soloCreate.data.match.maxRounds === 8
      && soloCreate.data.match.turnKey === keyA
      && /^[A-Z0-9]{6}$/.test(soloCreate.data.match.code),
      JSON.stringify(soloCreate.data).slice(0, 300));
    let soloRes = null;
    for (let i = 0; i < 24; i++) soloRes = await throwDart(base, A, T20);
    check('カウントアップ8ラウンド終了・合計1440・報酬700（上限）',
      soloRes.data.match.status === 'finished'
      && mpOf(soloRes.data.match, keyA).score === 1440
      && soloRes.data.match.winnerKey === keyA
      && soloRes.data.match.rewards[keyA] === 700,
      JSON.stringify(soloRes.data.match).slice(0, 400));
    check('単独報酬が残高に反映（400+700）', (await balanceOf(base, A)) === 1100);
    const soloState = await stateOf(base, A);
    check('記録更新: bestCountUp/oneEighties/games/dartsThrown',
      soloState.data.profile.darts.bestCountUp === 1440
      && soloState.data.profile.darts.oneEighties === 8
      && soloState.data.profile.darts.games === 1
      && soloState.data.profile.darts.dartsThrown === 24,
      JSON.stringify(soloState.data.profile.darts));
    const leaveAfterFinish = await call(base, '/api/match/leave', { body: authOf(A) });
    check('終了後のleaveで報酬は二重付与されない',
      leaveAfterFinish.status === 200 && (await balanceOf(base, A)) === 1100);

    // ---- 招待コード・最大4人 ----
    const lobbyCreate = await call(base, '/api/match/create', {
      body: { ...authOf(A), mode: '501', doubleOut: true, cpuLevel: 0 },
    });
    check('501友達対戦はロビーで待機（code付き）',
      lobbyCreate.data.match.status === 'lobby' && !!lobbyCreate.data.match.code);
    const lobbyCode = lobbyCreate.data.match.code;
    const joinBad = await call(base, '/api/match/join', { body: { ...authOf(B), code: 'XXXXXX' } });
    check('間違った招待コードは404', joinBad.status === 404);
    const C = (await call(base, '/api/join', { body: { name: 'そら' } })).data;
    const D = (await call(base, '/api/join', { body: { name: 'うみ' } })).data;
    const E = (await call(base, '/api/join', { body: { name: 'ほし' } })).data;
    await call(base, '/api/match/join', { body: { ...authOf(B), code: lobbyCode } });
    await call(base, '/api/match/join', { body: { ...authOf(C), code: lobbyCode } });
    const joinD = await call(base, '/api/match/join', { body: { ...authOf(D), code: lobbyCode } });
    check('招待コードで4人まで合流', joinD.data.match.players.length === 4);
    const joinE = await call(base, '/api/match/join', { body: { ...authOf(E), code: lobbyCode } });
    check('5人目は409（最大4人）', joinE.status === 409);
    for (const p of [B, C, D, A]) await call(base, '/api/match/leave', { body: authOf(p) });
    const afterLobby = await stateOf(base, A);
    check('ロビーを全員抜けると試合なしに戻る', afterLobby.data.match === null);

    // ---- 501友達対戦（ダブルアウトで勝利・報酬400/100） ----
    const balA0 = await balanceOf(base, A);
    const balB0 = await balanceOf(base, B);
    const m501 = await call(base, '/api/match/create', {
      body: { ...authOf(A), mode: '501', doubleOut: true, cpuLevel: 0 },
    });
    await call(base, '/api/match/join', { body: { ...authOf(B), code: m501.data.match.code } });
    const startByGuest = await call(base, '/api/match/start', { body: authOf(B) });
    check('ホスト以外は開始できない', startByGuest.status === 403);
    const start501 = await call(base, '/api/match/start', { body: authOf(A) });
    check('501開始・残り501・Aのターン',
      start501.data.match.status === 'playing'
      && mpOf(start501.data.match, keyA).remaining === 501
      && start501.data.match.turnKey === keyA
      && start501.data.match.maxRounds === null);
    const wrongTurn = await throwDart(base, B, T20);
    check('相手のターンの投擲は409', wrongTurn.status === 409);
    const weakSwipe = await throwDart(base, A, T20, { speed: 0.5, drift: 0 });
    check('弱すぎるスワイプは400で投げ直し（ターンは進まない）',
      weakSwipe.status === 400
      && mpOf((await stateOf(base, A)).data.match, keyA).dartsThrown === 0,
      JSON.stringify(weakSwipe.data));
    const noSwipe = await call(base, '/api/match/throw', {
      body: { ...authOf(A), aimX: 0, aimY: 0.6 },
    });
    check('スワイプ軌跡なし（旧aim申告）の投擲は400', noSwipe.status === 400);
    let r = await throwTurn(base, A, [T20, T20, T20]);
    check('180で残り321・ターン交代・lastTurn記録',
      mpOf(r.data.match, keyA).remaining === 321
      && r.data.match.turnKey === keyB
      && mpOf(r.data.match, keyA).lastTurn.length === 3
      && mpOf(r.data.match, keyA).turnDarts.length === 0);
    await throwTurn(base, B, [MISS, MISS, MISS]);
    await throwTurn(base, A, [T20, T20, T20]); // 残り141
    await throwTurn(base, B, [MISS, MISS, MISS]);
    r = await throwTurn(base, A, [T20, aim(19, 3), aim(12, 2)]); // 60+57+24=141 D12で上がり
    check('501ダブルアウトで勝利・報酬400/100',
      r.data.match.status === 'finished' && r.data.match.winnerKey === keyA
      && mpOf(r.data.match, keyA).remaining === 0
      && r.data.match.rewards[keyA] === 400 && r.data.match.rewards[keyB] === 100,
      JSON.stringify(r.data.match).slice(0, 400));
    check('501報酬が両者の残高に反映',
      (await balanceOf(base, A)) === balA0 + 400
      && (await balanceOf(base, B)) === balB0 + 100);
    const st501 = await stateOf(base, A);
    check('記録更新: wins/best501（9投）',
      st501.data.profile.darts.wins === 1 && st501.data.profile.darts.best501 === 9,
      JSON.stringify(st501.data.profile.darts));

    // ---- 501バスト（=1 / ダブル以外で0）とダブルアウト ----
    const mBust = await call(base, '/api/match/create', {
      body: { ...authOf(A), mode: '501', doubleOut: true, cpuLevel: 0 },
    });
    await call(base, '/api/match/join', { body: { ...authOf(B), code: mBust.data.match.code } });
    await call(base, '/api/match/start', { body: authOf(A) });
    await throwTurn(base, A, [T20, T20, T20]);
    await throwTurn(base, B, [MISS, MISS, MISS]);
    await throwTurn(base, A, [T20, T20, T20]); // 残り141
    await throwTurn(base, B, [MISS, MISS, MISS]);
    r = await throwTurn(base, A, [T20, T20, aim(1, 1)]); // 残り20
    check('チェックアウト圏（残り20）まで進む', mpOf(r.data.match, keyA).remaining === 20);
    await throwTurn(base, B, [MISS, MISS, MISS]);
    r = await throwDart(base, A, aim(19, 1)); // 残り1 → バスト
    check('残り1になる投擲はバスト・残り復元・ターン終了',
      r.data.bust === true && mpOf(r.data.match, keyA).remaining === 20
      && r.data.match.turnKey === keyB
      && mpOf(r.data.match, keyA).lastTurn.length === 1,
      JSON.stringify(r.data).slice(0, 300));
    await throwTurn(base, B, [MISS, MISS, MISS]);
    r = await throwDart(base, A, aim(20, 1)); // シングルで0 → doubleOutではバスト
    check('doubleOut時にダブル以外で0はバスト',
      r.data.bust === true && mpOf(r.data.match, keyA).remaining === 20
      && r.data.match.status === 'playing');
    await throwTurn(base, B, [MISS, MISS, MISS]);
    r = await throwDart(base, A, aim(10, 2)); // D10で上がり
    check('バスト後はダブルで上がれる',
      r.data.match.status === 'finished' && r.data.match.winnerKey === keyA);
    // 残りマイナスのバストは別試合で確認（141から180狙い）
    const mBust2 = await call(base, '/api/match/create', {
      body: { ...authOf(A), mode: '501', doubleOut: false, cpuLevel: 0 },
    });
    await call(base, '/api/match/join', { body: { ...authOf(B), code: mBust2.data.match.code } });
    await call(base, '/api/match/start', { body: authOf(A) });
    await throwTurn(base, A, [T20, T20, T20]);
    await throwTurn(base, B, [MISS, MISS, MISS]);
    await throwTurn(base, A, [T20, T20, T20]); // 残り141
    await throwTurn(base, B, [MISS, MISS, MISS]);
    await throwDart(base, A, T20); // 81
    await throwDart(base, A, T20); // 21
    r = await throwDart(base, A, T20); // -39 バスト
    check('残りマイナスはバスト・ターン開始時の残り（141）に復元',
      r.data.bust === true && mpOf(r.data.match, keyA).remaining === 141
      && r.data.match.turnKey === keyB);
    await call(base, '/api/match/leave', { body: authOf(B) });
    const afterLeaveWin = await stateOf(base, A);
    check('対戦中離脱で残り1人が勝利終了', afterLeaveWin.data.match === null);

    // ---- クリケット（マーク・超過得点・勝利） ----
    const mCricket = await call(base, '/api/match/create', {
      body: { ...authOf(A), mode: 'cricket', cpuLevel: 0 },
    });
    await call(base, '/api/match/join', { body: { ...authOf(B), code: mCricket.data.match.code } });
    await call(base, '/api/match/start', { body: authOf(A) });
    r = await throwDart(base, A, T20);
    check('クリケット: T20で20が3マーク（クローズ）',
      mpOf(r.data.match, keyA).marks['20'] === 3);
    r = await throwDart(base, A, T20);
    check('クリケット: クローズ後の超過マークは得点（相手未クローズ）',
      mpOf(r.data.match, keyA).points === 60,
      JSON.stringify(mpOf(r.data.match, keyA)));
    await throwDart(base, A, aim(19, 3));
    r = await throwTurn(base, B, [T20, MISS, MISS]); // Bも20クローズ
    check('クリケット: 相手のクローズでマークが付く',
      mpOf(r.data.match, keyB).marks['20'] === 3);
    await throwTurn(base, A, [aim(18, 3), aim(17, 3), aim(16, 3)]);
    await throwTurn(base, B, [MISS, MISS, MISS]);
    await throwDart(base, A, aim(15, 3));
    r = await throwDart(base, A, BULL);
    check('クリケット: インブルでブル2マーク',
      mpOf(r.data.match, keyA).marks['25'] === 2 && r.data.dart.score === 50);
    r = await throwDart(base, A, BULL); // 超過1マーク=25点、全クローズで勝利
    check('クリケット: 全クローズ＋得点リードで勝利（85点）',
      r.data.match.status === 'finished' && r.data.match.winnerKey === keyA
      && mpOf(r.data.match, keyA).points === 85
      && r.data.match.rewards[keyA] === 400 && r.data.match.rewards[keyB] === 100,
      JSON.stringify(r.data.match).slice(0, 400));
    const stCricket = await stateOf(base, A);
    check('記録更新: bulls/hatTricks（ブル3本ターンなし）',
      stCricket.data.profile.darts.bulls >= 2);

    // ---- カウントアップ対戦（途中合流・順位報酬） ----
    const balA1 = await balanceOf(base, A);
    const balB1 = await balanceOf(base, B);
    const mCount = await call(base, '/api/match/create', {
      body: { ...authOf(A), mode: 'countup', cpuLevel: 0 },
    });
    const joinMid = await call(base, '/api/match/join', {
      body: { ...authOf(B), code: mCount.data.match.code },
    });
    check('対戦中の試合へ途中合流（初期状態で末尾追加）',
      joinMid.status === 200 && joinMid.data.match.players.length === 2
      && mpOf(joinMid.data.match, keyB).score === 0
      && joinMid.data.match.status === 'playing');
    let countRes = null;
    for (let round = 0; round < 8; round++) {
      await throwTurn(base, A, [T20, T20, T20]);
      countRes = await throwTurn(base, B, [BULL, BULL, BULL]);
    }
    check('カウントアップ対戦終了・順位報酬400/200',
      countRes.data.match.status === 'finished'
      && mpOf(countRes.data.match, keyA).score === 1440
      && mpOf(countRes.data.match, keyB).score === 1200
      && countRes.data.match.rewards[keyA] === 400
      && countRes.data.match.rewards[keyB] === 200,
      JSON.stringify(countRes.data.match).slice(0, 400));
    check('カウントアップ対戦報酬が残高に反映',
      (await balanceOf(base, A)) === balA1 + 400
      && (await balanceOf(base, B)) === balB1 + 200);
    const stHat = await stateOf(base, B);
    check('ハットトリック記録（ブル3本×8ターン）',
      stHat.data.profile.darts.hatTricks === 8,
      JSON.stringify(stHat.data.profile.darts));

    // ---- CPU対戦（カウントアップ・進行と報酬） ----
    const balA2 = await balanceOf(base, A);
    const mCpu = await call(base, '/api/match/create', {
      body: { ...authOf(A), mode: 'countup', cpuLevel: 1 },
    });
    check('CPU対戦は即開始（CPUが2人目）',
      mCpu.data.match.status === 'playing' && mCpu.data.match.players.length === 2
      && mCpu.data.match.players[1].isCpu === true
      && mCpu.data.match.players[1].cpuLevel === 1);
    await throwTurn(base, A, [T20, T20, T20]);
    let cpuState = null;
    for (let i = 0; i < 50; i++) {
      await sleep(50);
      cpuState = await stateOf(base, A);
      const m = cpuState.data.match;
      if (m && m.turnKey === keyA && m.round === 2) break;
    }
    check('CPUが1ターン3投して人間のターンに戻る',
      cpuState.data.match && cpuState.data.match.turnKey === keyA
      && cpuState.data.match.round === 2
      && cpuState.data.match.players[1].dartsThrown === 3
      && cpuState.data.match.players[1].lastTurn.length === 3,
      JSON.stringify(cpuState.data.match && cpuState.data.match.players[1]));
    let cpuRes = null;
    for (let round = 2; round <= 8; round++) {
      await throwTurn(base, A, [T20, T20, T20]);
      for (let i = 0; i < 60; i++) {
        await sleep(50);
        const st = await stateOf(base, A);
        if (!st.data.match) break; // 終了
        if (st.data.match.turnKey === keyA) break;
      }
    }
    cpuRes = await stateOf(base, A);
    check('CPUカウントアップ終了・人間1位報酬400・CPUに報酬なし',
      cpuRes.data.match === null && (await balanceOf(base, A)) === balA2 + 400,
      JSON.stringify({ balance: await balanceOf(base, A), expect: balA2 + 400 }));

    // ---- CPU戦離脱は報酬なし ----
    const balA3 = await balanceOf(base, A);
    const lossesBefore = (await stateOf(base, A)).data.profile.darts.losses;
    await call(base, '/api/match/create', {
      body: { ...authOf(A), mode: '501', doubleOut: false, cpuLevel: 2 },
    });
    const cpuLeave = await call(base, '/api/match/leave', { body: authOf(A) });
    const afterCpuLeave = await stateOf(base, A);
    check('CPU戦離脱は敗北扱い・報酬なし',
      cpuLeave.status === 200 && afterCpuLeave.data.match === null
      && afterCpuLeave.data.balance === balA3
      && afterCpuLeave.data.profile.darts.losses === lossesBefore + 1);

    // ---- 極端なスワイプのクランプ ----
    const mClamp = await call(base, '/api/match/create', {
      body: { ...authOf(A), mode: 'countup', cpuLevel: 0 },
    });
    const clampThrow = await throwDart(base, A, [0, 5]);
    check('極端なスワイプは半径1.45にクランプされてミスになる',
      clampThrow.status === 200 && clampThrow.data.dart.score === 0
      && Math.hypot(clampThrow.data.dart.x, clampThrow.data.dart.y) <= 1.4501,
      JSON.stringify(clampThrow.data.dart));
    await call(base, '/api/match/leave', { body: authOf(A) });

    // ---- coin-sync 認証 ----
    const syncNoAuth = await call(base, '/api/coin-sync/pending');
    check('coin-sync は認証なし401', syncNoAuth.status === 401);
    const syncOk = await call(base, '/api/coin-sync/pending', {
      headers: { 'x-coin-sync-secret': 'test-secret' },
    });
    check('coin-sync は正しい秘密で200', syncOk.status === 200 && syncOk.data.ok === true);

    // ---- 再入室でセーブ引き継ぎ ----
    const balBeforeRejoin = await balanceOf(base, A);
    const rejoin = await call(base, '/api/join', { body: { name: 'あきら' } });
    check('再入室で記録・残高・所有アイテムを引き継ぐ',
      rejoin.status === 200 && rejoin.data.balance === balBeforeRejoin
      && rejoin.data.profile.darts.bestCountUp === 1440
      && rejoin.data.profile.darts.ownedSkins.includes('sakura')
      && rejoin.data.match === null);
  } finally {
    guest.proc.kill();
  }

  // ============ ログイン必須・コイン台帳・メンテ ============
  console.log('[auth server]');
  const sessionSecret = 'test-session-secret';
  const authSrv = await startServer(PORT + 1, cleanEnv({
    CLEAN_WALLET_STORE: 'memory',
    DISCORD_CLIENT_ID: '123456789012345678',
    DISCORD_CLIENT_SECRET: 'dummy-secret-for-test',
    TURSO_DATABASE_URL: 'https://example.invalid',
    TURSO_AUTH_TOKEN: 'dummy-token-for-test',
    SESSION_SECRET: sessionSecret,
    COIN_SYNC_SECRET: 'test-secret',
    CLEAN_DARTS_SIGMA: '0',
    CLEAN_CPU_DELAY_MS: '10',
    CLEAN_THROW_INTERVAL_MS: '50',
  }));
  try {
    const base = authSrv.base;
    const me = await call(base, '/api/me');
    check('ログイン設定済み環境: configured=true, user=null',
      me.data.configured === true && me.data.user === null);
    const joinNoAuth = await call(base, '/api/join', { body: { name: 'なりすまし' } });
    check('ログイン必須: 未ログイン入室は401', joinNoAuth.status === 401);
    // 正規セッションクッキーを作って入室（名前はDiscord表示名固定）
    const payload = Buffer.from(JSON.stringify({
      id: '1113729501692698644', name: 'tomo', exp: Date.now() + 3600 * 1000,
    })).toString('base64url');
    const sig = crypto.createHmac('sha256', sessionSecret).update(payload).digest('base64url');
    const cookie = `clean_session=${payload}.${sig}`;
    const join = await call(base, '/api/join', {
      body: { name: '偽名' }, headers: { Cookie: cookie },
    });
    check('Discordログイン入室・名前は表示名固定',
      join.status === 200 && join.data.player.name === 'tomo'
      && join.data.player.discordId === '1113729501692698644',
      JSON.stringify(join.data).slice(0, 300));
    const P = join.data;
    const keyP = '1113729501692698644';

    // 単独カウントアップ完走 → 報酬が未同期台帳に入る（投擲間隔も確認）
    await call(base, '/api/match/create', {
      body: { ...authOf(P), mode: 'countup', cpuLevel: 0 },
    });
    const firstThrow = await throwDart(base, P, T20);
    const fastThrow = await throwDart(base, P, T20);
    check('投擲間隔レート制限（短すぎると429）',
      firstThrow.status === 200 && fastThrow.status === 429);
    let lastRes = firstThrow;
    for (let i = 1; i < 24; i++) {
      await sleep(60);
      lastRes = await throwDart(base, P, T20);
    }
    check('Discordユーザーの単独報酬700が試合終了時に確定',
      lastRes.data.match.status === 'finished'
      && lastRes.data.match.rewards[keyP] === 700,
      JSON.stringify(lastRes.data.match && lastRes.data.match.rewards));
    const stP = await stateOf(base, P);
    check('報酬は未同期台帳として残高に反映（pendingDelta700）',
      stP.data.balance === 700 && stP.data.pendingDelta === 700,
      JSON.stringify({ balance: stP.data.balance, pending: stP.data.pendingDelta }));
    const pending = await call(base, '/api/coin-sync/pending', {
      headers: { 'x-coin-sync-secret': 'test-secret' },
    });
    const rewardEntries = pending.data.entries.filter((e) => e.kind === 'darts_reward');
    check('coin-sync pending に darts_reward が1件だけ（冪等）',
      rewardEntries.length === 1 && rewardEntries[0].delta === 700
      && rewardEntries[0].txId.endsWith(':' + keyP),
      JSON.stringify(rewardEntries));
    const confirm = await call(base, '/api/coin-sync/confirm', {
      method: 'POST',
      headers: { 'x-coin-sync-secret': 'test-secret' },
      body: {
        users: [{ id: keyP, name: 'tomo', balance: 700 }],
        ackTxIds: [rewardEntries[0].txId],
      },
    });
    check('coin-sync confirm で同期完了', confirm.status === 200 && confirm.data.acked === 1);
    const pending2 = await call(base, '/api/coin-sync/pending', {
      headers: { 'x-coin-sync-secret': 'test-secret' },
    });
    check('同期後は pending から消える',
      !pending2.data.entries.some((e) => e.txId === rewardEntries[0].txId));

    // メンテナンスON/OFF
    const maintOn = await call(base, '/api/admin/maintenance', {
      method: 'POST', headers: { 'x-coin-sync-secret': 'test-secret' },
      body: { on: true, message: 'テスト中' },
    });
    check('管理APIでメンテON', maintOn.status === 200 && maintOn.data.maintenance.on === true);
    const joinMaint = await call(base, '/api/join', { body: {}, headers: { Cookie: cookie } });
    check('メンテ中は入室503', joinMaint.status === 503 && joinMaint.data.maintenance.on === true);
    const heartbeatMaint = await call(base, '/api/heartbeat', { body: authOf(P) });
    check('メンテ中もheartbeatは通る', heartbeatMaint.status === 200);
    const createMaint = await call(base, '/api/match/create', {
      body: { ...authOf(P), mode: 'countup', cpuLevel: 0 },
    });
    check('メンテ中は試合作成503', createMaint.status === 503);
    const maintOff = await call(base, '/api/admin/maintenance', {
      method: 'POST', headers: { 'x-coin-sync-secret': 'test-secret' },
      body: { on: false },
    });
    check('管理APIでメンテOFF', maintOff.status === 200 && maintOff.data.maintenance.on === false);
    const maintNoAuth = await call(base, '/api/admin/maintenance', {
      method: 'POST', body: { on: true },
    });
    check('メンテ管理は認証必須', maintNoAuth.status === 401);
  } finally {
    authSrv.proc.kill();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
