// よりみちダンジョン サーバーテスト（依存ゼロ）
// node test/test.js で全PASSすること。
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
async function moveTo(base, p, x, z) {
  let res = null;
  for (let i = 0; i < 3; i++) {
    await sleep(160);
    res = await call(base, '/api/move', {
      body: { ...authOf(p), x, z, ry: 0, moving: true, running: true },
    });
    if (res.data && Math.hypot(res.data.x - x, res.data.z - z) < 1.5) break;
  }
  return res;
}
async function stateOf(base, p) {
  return call(base, '/api/state', { body: authOf(p) });
}

async function main() {
  const PORT = 3400 + (process.pid % 300);

  // ============ ユニット: 旧セーブ互換・階層生成 ============
  console.log('[unit]');
  const srv = require('../server.js');
  const oldSave = {
    level: 5, xp: 560, totalJobs: 42, totalEarned: 3000,
    tools: ['broom', 'vacuum'], materials: { screw: 33, sparkle: 21 },
    color: '#FF8FAB', cosmetics: ['hat_cap'], hat: 'cap',
    role: 'police', wanted: 3, jailedUntil: 0, stolenItems: [],
  };
  const migrated = srv.normalizeProfile(JSON.parse(JSON.stringify(oldSave)));
  check('旧セーブ: 素材・レベル・衣装を引き継ぐ',
    migrated.materials.screw === 33 && migrated.materials.sparkle === 21
    && migrated.materials.gem === 0 && migrated.level === 5
    && migrated.hat === 'cap' && migrated.cosmetics.includes('hat_cap'),
    JSON.stringify(migrated));
  check('旧セーブ: RPキーを壊さずダンジョンキーを追加',
    migrated.role === 'police' && migrated.wanted === 3
    && migrated.classId === 'warrior' && migrated.gear.weapon === 0
    && migrated.collection && migrated.bestFloor === 0
    && migrated.consumables.potion === 2,
    JSON.stringify(migrated));
  // 階層生成: 全階層で入口→階段・ポータル・宝箱が到達可能
  let allConnected = true;
  for (let floor = 1; floor <= 10; floor++) {
    for (const seed of [1, 42, 987654]) {
      const f = srv.generateFloor(floor, seed * 1000 + floor, 2);
      const seen = new Set();
      const startTx = Math.floor(f.spawn.x / 2.2 + 17);
      const startTy = Math.floor(f.spawn.z / 2.2 + 17);
      const queue = [[startTx, startTy]];
      seen.add(startTx + ',' + startTy);
      while (queue.length) {
        const [x, y] = queue.pop();
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= 34 || ny >= 34) continue;
          if (f.rows[ny][nx] !== '.' || seen.has(nx + ',' + ny)) continue;
          seen.add(nx + ',' + ny);
          queue.push([nx, ny]);
        }
      }
      const reachable = (pos) => seen.has(
        Math.floor(pos.x / 2.2 + 17) + ',' + Math.floor(pos.z / 2.2 + 17));
      if (!reachable(f.stairs) || !reachable(f.portal)
        || !f.chests.every((c) => reachable(c))) allConnected = false;
      const bossCount = f.enemies.filter((e) => e.kind === 'boss').length;
      if ((floor === 5 || floor === 10) !== (bossCount === 1)) allConnected = false;
      if (f.enemies.length > 19) allConnected = false;
    }
  }
  check('階層生成: 1〜10階とも階段/ポータル/宝箱へ到達可能・ボス階のみボス・敵上限内', allConnected);
  check('装備コストは素材のみ（コイン項目なし）',
    [1, 5, 10].every((lv) => {
      const c = srv.gearCost(lv);
      return c.screw > 0 && c.sparkle > 0 && !('coin' in c) && !('price' in c);
    }));

  // ============ ゲスト環境: パーティ・戦闘・帰還 ============
  console.log('[guest server]');
  const guest = await startServer(PORT, cleanEnv({
    CLEAN_WALLET_STORE: 'memory',
    COIN_SYNC_SECRET: 'test-secret',
    CLEAN_START_MATERIALS: '100,100',
    CLEAN_START_COINS: '1000',
    CLEAN_SPEED_MULT: '30',
  }));
  try {
    const base = guest.base;
    const health = await call(base, '/api/health');
    check('health ok・versionあり', health.data.ok === true && !!health.data.version);
    const index = await call(base, '/');
    check('タイトルは「よりみちダンジョン」・version差し込み済み',
      index.text.includes('<title>よりみちダンジョン</title>')
      && index.text.includes(health.data.version)
      && !index.text.includes('__CLEAN_APP_VERSION__'));
    const me = await call(base, '/api/me');
    check('me: 未設定環境は configured=false, user=null',
      me.data.configured === false && me.data.user === null);

    const noName = await call(base, '/api/join', { body: {} });
    check('ゲストは名前必須', noName.status === 400);
    const joinA = await call(base, '/api/join', { body: { name: 'あきら', color: '#55D6F5' } });
    const A = joinA.data;
    check('ゲストA入室・街から開始', joinA.status === 200 && A.player.zone === 'town');
    check('catalog: 職業4種・敵に近接/遠距離/高速/ボス・財宝図鑑・消耗品',
      A.catalog.classes.length === 4
      && ['melee', 'ranged', 'fast', 'boss'].every((k) => A.catalog.enemies.some((e) => e.kind === k))
      && A.catalog.treasures.length >= 10 && A.catalog.consumables.length >= 3
      && A.catalog.maxFloor === 10 && A.catalog.partyMax === 4);
    check('初期プロフィール: 素材・職業・ポーション・残高',
      A.profile.materials.screw === 100 && A.profile.classId === 'warrior'
      && A.profile.consumables.potion === 2 && A.balance === 1000);
    const joinB = await call(base, '/api/join', { body: { name: 'ゆき' } });
    const B = joinB.data;
    check('ゲストB入室・Aが見える', joinB.status === 200 && B.players.some((p) => p.id === A.id));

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
    check('SSE init に players/party/version',
      sseText.includes('event: init') && sseText.includes('"players"') && sseText.includes('"party"'));

    // 移動クランプ・チャット連投
    const spawnPos = { x: A.player.x, z: A.player.z };
    const teleport = await call(base, '/api/move', {
      body: { ...authOf(A), x: 100, z: 100, ry: 0, moving: true, running: true },
    });
    check('瞬間移動は速度上限でクランプ（街半径内）',
      teleport.status === 200 && Math.hypot(teleport.data.x, teleport.data.z) <= 58.01
      && Math.hypot(teleport.data.x - spawnPos.x, teleport.data.z - spawnPos.z) < 80);
    const chat1 = await call(base, '/api/chat', { body: { ...authOf(A), text: '潜ろう！' } });
    const chat2 = await call(base, '/api/chat', { body: { ...authOf(A), text: '連投' } });
    check('チャット可・連投は429', chat1.status === 200 && chat2.status === 429);

    // 職業変更
    const classSet = await call(base, '/api/class/set', { body: { ...authOf(B), classId: 'healer' } });
    check('職業変更（回復役）', classSet.status === 200 && classSet.data.profile.classId === 'healer');
    const classBad = await call(base, '/api/class/set', { body: { ...authOf(B), classId: 'ninja' } });
    check('存在しない職業は拒否', classBad.status === 400);

    // 装備強化は素材のみ
    const gearBuy = await call(base, '/api/gear/upgrade', {
      body: { ...authOf(A), gearId: 'weapon', txId: 'gear-tx-0001' },
    });
    check('素材で武器強化・コイン残高不変',
      gearBuy.status === 200 && gearBuy.data.gearLv === 1
      && gearBuy.data.profile.materials.screw === 100 - gearBuy.data.cost.screw
      && gearBuy.data.balance === 1000, JSON.stringify(gearBuy.data).slice(0, 300));
    const gearDup = await call(base, '/api/gear/upgrade', {
      body: { ...authOf(A), gearId: 'weapon', txId: 'gear-tx-0001' },
    });
    check('強化txId再送は冪等（素材二重消費なし）',
      gearDup.status === 200 && gearDup.data.duplicate === true
      && gearDup.data.profile.materials.screw === gearBuy.data.profile.materials.screw);

    // ショップ（コイン）
    const shopBuy = await call(base, '/api/shop/buy', {
      body: { ...authOf(A), itemId: 'potion', txId: 'shop-tx-0001' },
    });
    check('消耗品をコインで購入',
      shopBuy.status === 200 && shopBuy.data.balance === 880
      && shopBuy.data.profile.consumables.potion === 3);
    const shopDup = await call(base, '/api/shop/buy', {
      body: { ...authOf(A), itemId: 'potion', txId: 'shop-tx-0001' },
    });
    check('購入txId再送は冪等', shopDup.data.duplicate === true && shopDup.data.balance === 880);

    // パーティ作成・合流
    const partyCreate = await call(base, '/api/party/create', { body: authOf(A) });
    check('パーティ作成・招待コード6文字',
      partyCreate.status === 200 && /^[A-Z0-9]{6}$/.test(partyCreate.data.party.code));
    const code = partyCreate.data.party.code;
    const partyJoinBad = await call(base, '/api/party/join', { body: { ...authOf(B), code: 'XXXXXX' } });
    check('間違った招待コードは404', partyJoinBad.status === 404);
    const partyJoin = await call(base, '/api/party/join', { body: { ...authOf(B), code } });
    check('招待コードでパーティ合流（2人）',
      partyJoin.status === 200 && partyJoin.data.party.members.length === 2);

    // 入口から離れていると出発不可 → 入口へ移動して出発（パーティ全員）
    await moveTo(base, A, 0, 20);
    const startFar = await call(base, '/api/dungeon/start', { body: authOf(A) });
    check('入口から遠いと出発不可', startFar.status === 400);
    await moveTo(base, A, 0, -30);
    await moveTo(base, B, 2, -30);
    const start = await call(base, '/api/dungeon/start', { body: authOf(A) });
    check('パーティでダンジョン出発（地下1階・敵と宝箱とポータル）',
      start.status === 200 && start.data.dungeon.floor === 1
      && start.data.dungeon.enemies.length >= 5
      && start.data.dungeon.chests.length === 3
      && !!start.data.dungeon.portal && !!start.data.dungeon.stairs
      && start.data.player.zone === 'dungeon',
      JSON.stringify(start.data).slice(0, 300));
    const bState = await stateOf(base, B);
    check('パーティメンバーも一緒に潜っている',
      bState.data.player.zone === 'dungeon' && bState.data.dungeon.floor === 1);

    // 宝箱（個人ルート: 両者に入る）
    const chest = start.data.dungeon.chests[0];
    await moveTo(base, A, chest.x, chest.z);
    const chestOpen = await call(base, '/api/dungeon/chest', {
      body: { ...authOf(A), chestId: chest.id },
    });
    check('宝箱を開けて未換金財宝が増える',
      chestOpen.status === 200 && chestOpen.data.loot.coins > 0,
      JSON.stringify(chestOpen.data).slice(0, 300));
    const bState2 = await stateOf(base, B);
    check('宝箱はパーティ全員に個人ルート', bState2.data.loot.coins > 0);
    const chestAgain = await call(base, '/api/dungeon/chest', {
      body: { ...authOf(A), chestId: chest.id },
    });
    check('開いた宝箱は再開不可', chestAgain.status === 409);

    // 戦闘: 敵に近づいて通常攻撃（ダメージはサーバー計算）
    const enemy = start.data.dungeon.enemies[0];
    await moveTo(base, A, enemy.x, enemy.z);
    const atk = await call(base, '/api/dungeon/action', { body: { ...authOf(A), action: 'attack' } });
    check('通常攻撃が当たる（サーバー計算ダメージ）',
      atk.status === 200 && atk.data.hits.length === 1 && atk.data.hits[0].damage > 0,
      JSON.stringify(atk.data).slice(0, 300));
    const atkFast = await call(base, '/api/dungeon/action', { body: { ...authOf(A), action: 'attack' } });
    check('攻撃連打はCDで429', atkFast.status === 429);
    // スキル（戦士の回転斬り）
    const skill = await call(base, '/api/dungeon/action', { body: { ...authOf(A), action: 'skill1' } });
    check('スキル1が発動する', skill.status === 200 && skill.data.skill === 'cleave');
    const skillCd = await call(base, '/api/dungeon/action', { body: { ...authOf(A), action: 'skill1' } });
    check('スキルCD中は429', skillCd.status === 429);
    // 回復役スキル
    await moveTo(base, B, enemy.x + 1, enemy.z);
    const heal = await call(base, '/api/dungeon/action', { body: { ...authOf(B), action: 'skill1' } });
    check('回復役のヒールが発動する', heal.status === 200 && heal.data.skill === 'heal');

    // 壁抜け防止: 壁タイルへ移動しても床に留まる
    const rows = start.data.dungeon.rows;
    let wallPos = null;
    outer: for (let y = 0; y < 34; y++) {
      for (let x = 0; x < 34; x++) {
        if (rows[y][x] === '#') { wallPos = { x: (x - 17 + 0.5) * 2.2, z: (y - 17 + 0.5) * 2.2 }; break outer; }
      }
    }
    const wallMove = await moveTo(base, A, wallPos.x, wallPos.z);
    const wtx = Math.floor(wallMove.data.x / 2.2 + 17);
    const wty = Math.floor(wallMove.data.z / 2.2 + 17);
    check('壁の中へは移動できない', rows[wty] && rows[wty][wtx] === '.',
      JSON.stringify({ wallMove: wallMove.data, wtx, wty }));

    // 階段で地下2階へ
    const stairs = start.data.dungeon.stairs;
    await moveTo(base, A, stairs.x, stairs.z);
    const descend = await call(base, '/api/dungeon/descend', { body: authOf(A) });
    check('階段で地下2階へ（パーティ全員移動）',
      descend.status === 200 && descend.data.dungeon.floor === 2);
    const bState3 = await stateOf(base, B);
    check('仲間も地下2階にいる', bState3.data.dungeon.floor === 2);
    check('到達階層記録が更新される', descend.data.profile.bestFloor >= 2);

    // 帰還ポータルで換金（txId冪等）
    const beforeReturn = await stateOf(base, A);
    const lootBefore = beforeReturn.data.loot.coins;
    const balanceBefore = beforeReturn.data.balance;
    const portal = descend.data.dungeon.portal;
    await moveTo(base, A, portal.x, portal.z);
    const ret = await call(base, '/api/dungeon/return', {
      body: { ...authOf(A), txId: 'return-tx-0001' },
    });
    check('帰還で財宝を換金（残高に反映・街へ戻る）',
      ret.status === 200 && ret.data.banked === lootBefore && lootBefore > 0
      && ret.data.balance === balanceBefore + lootBefore
      && ret.data.player.zone === 'town',
      JSON.stringify(ret.data).slice(0, 300));
    const retDup = await call(base, '/api/dungeon/return', {
      body: { ...authOf(A), txId: 'return-tx-0001' },
    });
    check('帰還txId再送は冪等（二重換金なし）',
      retDup.status === 200 && retDup.data.duplicate === true
      && retDup.data.balance === ret.data.balance);
    const bState4 = await stateOf(base, B);
    check('1人が帰還しても仲間は潜り続けられる',
      bState4.data.player.zone === 'dungeon' && bState4.data.dungeon.floor === 2);

    // 途中合流
    const rejoinDungeon = await call(base, '/api/dungeon/join', { body: authOf(A) });
    check('進行中パーティへ途中合流できる',
      rejoinDungeon.status === 200 && rejoinDungeon.data.dungeon.floor === 2
      && rejoinDungeon.data.player.zone === 'dungeon');
    // 煙玉帰還（どこからでも）
    const smokeBuyState = await stateOf(base, A);
    check('合流直後の未換金は0', smokeBuyState.data.loot.coins === 0);
    const chest2 = rejoinDungeon.data.dungeon.chests.find((c) => !c.opened);
    if (chest2) {
      await moveTo(base, A, chest2.x, chest2.z);
      await call(base, '/api/dungeon/chest', { body: { ...authOf(A), chestId: chest2.id } });
    }
    // 煙玉を持っていないと使えない
    const smokeFail = await call(base, '/api/dungeon/return', {
      body: { ...authOf(A), txId: 'return-tx-smoke0', useSmoke: true },
    });
    check('煙玉なしの煙玉帰還は拒否', smokeFail.status === 409);
    // ポータルから遠い通常帰還は拒否
    const farReturn = await call(base, '/api/dungeon/return', {
      body: { ...authOf(A), txId: 'return-tx-far01' },
    });
    check('ポータルから遠い帰還は拒否', farReturn.status === 400);

    // coin-sync 認証
    const syncNoAuth = await call(base, '/api/coin-sync/pending');
    check('coin-sync は認証なし401', syncNoAuth.status === 401);
    const syncOk = await call(base, '/api/coin-sync/pending', {
      headers: { 'x-coin-sync-secret': 'test-secret' },
    });
    check('coin-sync は正しい秘密で200', syncOk.status === 200 && syncOk.data.ok === true);
  } finally {
    guest.proc.kill();
  }

  // ============ 全滅没収 ============
  console.log('[wipe server]');
  const wipe = await startServer(PORT + 1, cleanEnv({
    CLEAN_WALLET_STORE: 'memory',
    CLEAN_SPEED_MULT: '30',
    CLEAN_ENEMY_DMG_MULT: '200',
    CLEAN_ENEMY_TICK_MS: '120',
  }));
  try {
    const base = wipe.base;
    const join = await call(base, '/api/join', { body: { name: 'むぼう' } });
    const P = join.data;
    await moveTo(base, P, 0, -30);
    const start = await call(base, '/api/dungeon/start', { body: authOf(P) });
    const chest = start.data.dungeon.chests[0];
    await moveTo(base, P, chest.x, chest.z);
    const opened = await call(base, '/api/dungeon/chest', { body: { ...authOf(P), chestId: chest.id } });
    check('全滅前: 未換金財宝あり', opened.data.loot.coins > 0);
    const enemy = start.data.dungeon.enemies[0];
    await moveTo(base, P, enemy.x, enemy.z);
    let wiped = null;
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      const st = await stateOf(base, P);
      if (st.data.player.zone === 'town') { wiped = st.data; break; }
    }
    check('全滅すると街に戻る', !!wiped, JSON.stringify(wiped && wiped.player));
    check('全滅で未換金財宝は没収・残高は増えない・死亡記録',
      wiped && wiped.balance === 0 && wiped.loot === null
      && wiped.profile.deaths >= 1 && wiped.profile.totalBanked === 0,
      JSON.stringify(wiped && { balance: wiped.balance, deaths: wiped.profile.deaths }));
    check('全滅後も装備・職業は残る',
      wiped && wiped.profile.classId === 'warrior' && wiped.profile.gear !== undefined);
  } finally {
    wipe.proc.kill();
  }

  // ============ ボス・制覇（与ダメ倍率テスト用） ============
  console.log('[boss server]');
  const boss = await startServer(PORT + 2, cleanEnv({
    CLEAN_WALLET_STORE: 'memory',
    CLEAN_SPEED_MULT: '30',
    CLEAN_DMG_MULT: '1000',
    CLEAN_START_COINS: '500',
  }));
  try {
    const base = boss.base;
    const join = await call(base, '/api/join', { body: { name: 'ゆうしゃ' } });
    const P = join.data;
    await moveTo(base, P, 0, -30);
    let cur = await call(base, '/api/dungeon/start', { body: authOf(P) });
    check('ソロでも潜れる', cur.status === 200 && cur.data.dungeon.floor === 1);
    // 地下5階まで降りる
    for (let floor = 1; floor < 5; floor++) {
      const s = cur.data.dungeon.stairs;
      await moveTo(base, P, s.x, s.z);
      cur = await call(base, '/api/dungeon/descend', { body: authOf(P) });
      if (cur.status !== 200) break;
    }
    check('地下5階に到達・ボスがいる',
      cur.data.dungeon.floor === 5 && cur.data.dungeon.isBoss === true
      && cur.data.dungeon.bossAlive === true
      && cur.data.dungeon.enemies.some((e) => e.kind === 'boss'));
    // ボスを倒す前は降りられない
    const s5 = cur.data.dungeon.stairs;
    await moveTo(base, P, s5.x, s5.z);
    const blocked = await call(base, '/api/dungeon/descend', { body: authOf(P) });
    check('ボス撃破前は階段が開かない', blocked.status === 409);
    const bossEnemy = cur.data.dungeon.enemies.find((e) => e.kind === 'boss');
    await moveTo(base, P, bossEnemy.x, bossEnemy.z);
    let kill = null;
    for (let i = 0; i < 12; i++) {
      kill = await call(base, '/api/dungeon/action', { body: { ...authOf(P), action: 'attack' } });
      const st = await stateOf(base, P);
      if (!st.data.dungeon.bossAlive) break;
      const b = st.data.dungeon.enemies.find((e) => e.kind === 'boss');
      if (b) await moveTo(base, P, b.x, b.z);
      await sleep(700);
    }
    check('ボスを倒せる', kill.status === 200 && kill.data.hits[0].killed === true,
      JSON.stringify(kill.data).slice(0, 300));
    const afterBoss = await stateOf(base, P);
    check('ボス撃破で財宝と記録が増える',
      afterBoss.data.dungeon.bossAlive === false
      && afterBoss.data.loot.coins >= 300
      && afterBoss.data.profile.bossKills === 1,
      JSON.stringify({ loot: afterBoss.data.loot, bossKills: afterBoss.data.profile.bossKills }));
    // 地下10階まで
    cur = afterBoss;
    for (let floor = 5; floor < 10; floor++) {
      const s = cur.data.dungeon.stairs;
      await moveTo(base, P, s.x, s.z);
      cur = await call(base, '/api/dungeon/descend', { body: authOf(P) });
      if (cur.status !== 200) break;
    }
    check('地下10階（最深部・ボス）に到達',
      cur.data.dungeon.floor === 10 && cur.data.dungeon.bossAlive === true,
      JSON.stringify(cur.data.dungeon && cur.data.dungeon.floor));
    const boss10 = cur.data.dungeon.enemies.find((e) => e.kind === 'boss');
    await moveTo(base, P, boss10.x, boss10.z);
    for (let i = 0; i < 12; i++) {
      await call(base, '/api/dungeon/action', { body: { ...authOf(P), action: 'attack' } });
      const st = await stateOf(base, P);
      if (!st.data.dungeon.bossAlive) break;
      const b = st.data.dungeon.enemies.find((e) => e.kind === 'boss');
      if (b) await moveTo(base, P, b.x, b.z);
      await sleep(700);
    }
    const clearedState = await stateOf(base, P);
    const portal = clearedState.data.dungeon.portal;
    await moveTo(base, P, portal.x, portal.z);
    const ret = await call(base, '/api/dungeon/return', {
      body: { ...authOf(P), txId: 'return-tx-clear1' },
    });
    check('地下10階制覇して帰還・換金・制覇記録',
      ret.status === 200 && ret.data.cleared === true && ret.data.banked > 1000
      && ret.data.profile.dungeonClears === 1
      && ret.data.profile.bestFloor === 10,
      JSON.stringify(ret.data).slice(0, 400));
    check('図鑑・素材が持ち帰りで確定する',
      ret.data.profile.materials.screw + ret.data.profile.materials.sparkle > 0);
  } finally {
    boss.proc.kill();
  }

  // ============ ログイン必須・コイン台帳・メンテ ============
  console.log('[auth server]');
  const sessionSecret = 'test-session-secret';
  const authSrv = await startServer(PORT + 3, cleanEnv({
    CLEAN_WALLET_STORE: 'memory',
    DISCORD_CLIENT_ID: '123456789012345678',
    DISCORD_CLIENT_SECRET: 'dummy-secret-for-test',
    TURSO_DATABASE_URL: 'https://example.invalid',
    TURSO_AUTH_TOKEN: 'dummy-token-for-test',
    SESSION_SECRET: sessionSecret,
    COIN_SYNC_SECRET: 'test-secret',
    CLEAN_SPEED_MULT: '30',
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
    // ダンジョンで換金 → 台帳に未同期として残る
    await moveTo(base, P, 0, -30);
    const start = await call(base, '/api/dungeon/start', { body: authOf(P) });
    const chest = start.data.dungeon.chests[0];
    await moveTo(base, P, chest.x, chest.z);
    await call(base, '/api/dungeon/chest', { body: { ...authOf(P), chestId: chest.id } });
    const portal = start.data.dungeon.portal;
    await moveTo(base, P, portal.x, portal.z);
    const ret = await call(base, '/api/dungeon/return', {
      body: { ...authOf(P), txId: 'return-tx-auth01' },
    });
    check('Discordユーザーの換金は未同期台帳に入る',
      ret.status === 200 && ret.data.banked > 0 && ret.data.pendingDelta === ret.data.banked,
      JSON.stringify(ret.data).slice(0, 300));
    const pending = await call(base, '/api/coin-sync/pending', {
      headers: { 'x-coin-sync-secret': 'test-secret' },
    });
    const entry = pending.data.entries.find((e) => e.txId === 'return-tx-auth01');
    check('coin-sync pending に換金エントリ',
      !!entry && entry.delta === ret.data.banked && entry.kind === 'dungeon_return');
    const confirm = await call(base, '/api/coin-sync/confirm', {
      method: 'POST',
      headers: { 'x-coin-sync-secret': 'test-secret' },
      body: {
        users: [{ id: '1113729501692698644', name: 'tomo', balance: ret.data.banked }],
        ackTxIds: ['return-tx-auth01'],
      },
    });
    check('coin-sync confirm で同期完了', confirm.status === 200 && confirm.data.acked === 1);
    const pending2 = await call(base, '/api/coin-sync/pending', {
      headers: { 'x-coin-sync-secret': 'test-secret' },
    });
    check('同期後は pending から消える',
      !pending2.data.entries.some((e) => e.txId === 'return-tx-auth01'));
    // メンテナンスON/OFF
    const maintOn = await call(base, '/api/admin/maintenance', {
      method: 'POST', headers: { 'x-coin-sync-secret': 'test-secret' },
      body: { on: true, message: 'テスト中' },
    });
    check('管理APIでメンテON', maintOn.status === 200 && maintOn.data.maintenance.on === true);
    const joinMaint = await call(base, '/api/join', { body: {}, headers: { Cookie: cookie } });
    check('メンテ中は入室503', joinMaint.status === 503 && joinMaint.data.maintenance.on === true);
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
