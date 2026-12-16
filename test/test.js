// よりみちクリーン サーバーテスト（依存ゼロ）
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
  for (const k of ['DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET', 'TURSO_DATABASE_URL',
    'TURSO_AUTH_TOKEN', 'SESSION_SECRET', 'AUTH_RELAY_URL', 'COIN_SYNC_SECRET',
    'CLEAN_WALLET_STORE', 'CLEAN_GAUGE_START', 'CLEAN_START_MATERIALS',
    'CLEAN_DURATION_SCALE', 'CLEAN_SPEED_MULT', 'CLEAN_REQUEST_INTERVAL_MS',
    'CLEAN_REQUEST_RANK', 'CLEAN_TICK_MS', 'CLEAN_MAINTENANCE',
    'CLEAN_MAINTENANCE_MESSAGE', 'CLEAN_ADMIN_KEY', 'CLEAN_APP_VERSION',
    'CLEAN_ROLE_COOLDOWN_MS', 'CLEAN_WANTED_DECAY_MS', 'CLEAN_JAIL_MS_PER_STAR',
    'CLEAN_JAIL_LABOR_MS', 'CLEAN_NPC_TICK_MS', 'CLEAN_POLICE_NPC_SPEED',
    'CLEAN_POLICE_NPC', 'CLEAN_POLICE_EVENT_INTERVAL_MS', 'CLEAN_PATROL_INTERVAL_MS',
    'CLEAN_PICKPOCKET_COOLDOWN_MS', 'CLEAN_RP_FORCE_SUCCESS', 'CLEAN_RP_FORCE_FAIL',
    'CLEAN_RP_FORCE_WITNESS', 'CLEAN_RP_FORCE_NO_WITNESS',
    'CLEAN_START_XP', 'CLEAN_START_COINS', 'CLEAN_DELIVERY_RECIPIENT_ID',
    'CLEAN_ADMIN_DISCORD_ID']) delete env[k];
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
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data, headers: res.headers };
}
async function moveTo(base, p, x, z) {
  await sleep(320); // 速度検証を通るだけ待つ（CLEAN_SPEED_MULT前提）
  return call(base, '/api/move', { body: { id: p.id, token: p.token, x, z, ry: 0, moving: true, running: true } });
}
async function rpAction(base, p, action, targetId, txId, extra) {
  const started = await call(base, '/api/rp/start', {
    body: { id: p.id, token: p.token, action, targetId },
  });
  if (started.status !== 200) return { started, done: null };
  await sleep(Math.ceil((started.data.durationMs || 0) * 0.9) + 40);
  const done = await call(base, '/api/rp/complete', {
    body: { id: p.id, token: p.token, action, targetId, txId, ...(extra || {}) },
  });
  return { started, done };
}
async function rpState(base, p) {
  return call(base, '/api/rp/state', { body: { id: p.id, token: p.token } });
}
async function doJob(base, p, job, txId) {
  await moveTo(base, p, job.x, job.z);
  const started = await call(base, '/api/job/start', { body: { id: p.id, token: p.token, jobId: job.id } });
  if (started.status !== 200) return { started, done: null };
  await sleep(Math.ceil(started.data.durationMs * 0.9) + 30);
  const done = await call(base, '/api/job/complete', { body: { id: p.id, token: p.token, jobId: job.id, txId } });
  return { started, done };
}

async function main() {
  const PORT = 3400 + (process.pid % 400);

  // ============ ゲスト環境 ============
  console.log('[guest server]');
  const guest = await startServer(PORT, cleanEnv({
    CLEAN_WALLET_STORE: 'memory',
    COIN_SYNC_SECRET: 'test-secret',
    CLEAN_GAUGE_START: '97',
    CLEAN_START_MATERIALS: '30,30',
    CLEAN_DURATION_SCALE: '0.15',
    CLEAN_SPEED_MULT: '30',
    CLEAN_REQUEST_INTERVAL_MS: '600',
    CLEAN_REQUEST_RANK: '2',
    CLEAN_TICK_MS: '300',
  }));
  try {
    const base = guest.base;
    const health = await call(base, '/api/health');
    check('health ok', health.data.ok === true);
    const me = await call(base, '/api/me');
    check('me: 未設定環境は configured=false, user=null',
      me.data.configured === false && me.data.user === null, JSON.stringify(me.data));

    const noName = await call(base, '/api/join', { body: {} });
    check('ゲストは名前必須', noName.status === 400, JSON.stringify(noName.data));

    const joinA = await call(base, '/api/join', { body: { name: 'あきら', color: '#55D6F5' } });
    const A = joinA.data;
    check('ゲストA入室', joinA.status === 200 && !!A.id && !!A.token, JSON.stringify(joinA.data).slice(0, 200));
    check('catalog: 仕事12種以上・道具8種以上・区画4つ・衣装あり',
      A.catalog.jobTypes.length >= 12 && A.catalog.tools.length >= 8
      && A.catalog.districts.length === 4 && A.catalog.cosmetics.length >= 1,
      JSON.stringify({ j: A.catalog.jobTypes.length, t: A.catalog.tools.length }));
    check('道具の price は素材コスト {screw,sparkle}',
      A.catalog.tools.every((t) => t.price && Number.isFinite(t.price.screw) && Number.isFinite(t.price.sparkle)));
    check('ジョブ常時28件程度＋依頼1件以上',
      A.jobs.filter((j) => !j.isRequest).length >= 24 && A.requests.length >= 1,
      JSON.stringify({ jobs: A.jobs.length, requests: A.requests.length }));
    check('区画ごとにジョブ分散',
      A.catalog.districts.every((d) => A.jobs.some((j) => !j.isRequest && j.district === d.id)));
    check('ゲージ初期値 CLEAN_GAUGE_START=97', A.gauge === 97, String(A.gauge));
    check('プロフィールに素材と初期道具',
      A.profile.materials.screw === 30 && A.profile.materials.sparkle === 30
      && A.profile.tools.includes('broom') && A.profile.level === 1,
      JSON.stringify(A.profile));
    check('serverTime あり', Number.isFinite(A.serverTime));

    const joinB = await call(base, '/api/join', { body: { name: 'ゆき' } });
    const B = joinB.data;
    check('ゲストB入室・Aが見える', joinB.status === 200
      && B.players.some((p) => p.id === A.id), JSON.stringify(B.players));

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
    check('SSE init に players/jobs/gauge/requests',
      sseText.includes('event: init') && sseText.includes('"gauge":97')
      && sseText.includes('"jobs"') && sseText.includes('"requests"'),
      sseText.slice(0, 200));

    // 移動の速度検証（瞬間移動はクランプされる）
    const spawnPos = { x: A.player.x, z: A.player.z };
    const teleport = await call(base, '/api/move', {
      body: { id: A.id, token: A.token, x: 100, z: 100, ry: 0, moving: true, running: true },
    });
    const movedDist = Math.hypot(teleport.data.x - spawnPos.x, teleport.data.z - spawnPos.z);
    check('瞬間移動は速度上限でクランプ', teleport.status === 200 && movedDist < 60,
      JSON.stringify({ ...teleport.data, movedDist }));

    // チャットと連投制限
    const chat1 = await call(base, '/api/chat', { body: { id: A.id, token: A.token, text: 'おはよう' } });
    const chat2 = await call(base, '/api/chat', { body: { id: A.id, token: A.token, text: '連投' } });
    check('チャット可・400ms連投は429', chat1.status === 200 && chat2.status === 429,
      JSON.stringify([chat1.status, chat2.status]));

    const hb = await call(base, '/api/heartbeat', { body: { id: A.id, token: A.token } });
    check('heartbeat に両プレイヤー', hb.data.ok === true
      && hb.data.playerIds.includes(A.id) && hb.data.playerIds.includes(B.id));

    // 仕事: 遠距離start拒否 → 近距離start → 早すぎるcomplete拒否 → 正常complete
    const rank1 = A.jobs.find((j) => !j.isRequest && j.rank === 1);
    check('ランク1ジョブが存在', !!rank1);
    await moveTo(base, A, 0, 0);
    const farStart = await call(base, '/api/job/start', { body: { id: A.id, token: A.token, jobId: rank1.id } });
    check('遠距離の job/start は拒否', farStart.status === 400, JSON.stringify(farStart.data));

    await moveTo(base, A, rank1.x, rank1.z);
    const started = await call(base, '/api/job/start', { body: { id: A.id, token: A.token, jobId: rank1.id } });
    check('近距離の job/start 成功（durationMs/mini）',
      started.status === 200 && started.data.durationMs > 0
      && ['tap', 'timing', 'hold'].includes(started.data.mini),
      JSON.stringify(started.data));
    const rival = await call(base, '/api/job/start', { body: { id: B.id, token: B.token, jobId: rank1.id } });
    check('作業中ジョブは他者が開始不可', rival.status === 409, JSON.stringify(rival.data));
    const early = await call(base, '/api/job/complete', {
      body: { id: A.id, token: A.token, jobId: rank1.id, txId: 'job-tx-0001' },
    });
    check('早すぎる complete は拒否', early.status === 400, JSON.stringify(early.data));
    await sleep(Math.ceil(started.data.durationMs * 0.9) + 30);
    const done1 = await call(base, '/api/job/complete', {
      body: { id: A.id, token: A.token, jobId: rank1.id, txId: 'job-tx-0001' },
    });
    check('complete で報酬・素材・ゲージ上昇',
      done1.status === 200 && done1.data.reward === rank1.reward
      && (done1.data.materials.screw + done1.data.materials.sparkle) >= 1
      && done1.data.gauge === 99 && done1.data.balance === rank1.reward,
      JSON.stringify(done1.data));
    const matAfterJob = { ...done1.data.profile.materials };
    check('素材がプロフィールに加算',
      matAfterJob.screw === 30 + done1.data.materials.screw
      && matAfterJob.sparkle === 30 + done1.data.materials.sparkle,
      JSON.stringify(matAfterJob));
    const dup1 = await call(base, '/api/job/complete', {
      body: { id: A.id, token: A.token, jobId: rank1.id, txId: 'job-tx-0001' },
    });
    check('complete の txId 再送は冪等（報酬二重なし）',
      dup1.status === 200 && dup1.data.duplicate === true
      && dup1.data.balance === done1.data.balance, JSON.stringify(dup1.data));

    // 道具強化は素材のみ（コイン残高不変・素材不足拒否・冪等）
    const balanceBeforeTool = done1.data.balance;
    const toolShort = await call(base, '/api/tool/buy', {
      body: { id: A.id, token: A.token, toolId: 'protool', txId: 'tool-tx-short' },
    });
    check('素材不足の道具強化は拒否', toolShort.status === 400
      && toolShort.data.profile.materials.screw === matAfterJob.screw,
      JSON.stringify(toolShort.data));
    const vacuum = A.catalog.tools.find((t) => t.id === 'vacuum');
    const toolBuy = await call(base, '/api/tool/buy', {
      body: { id: A.id, token: A.token, toolId: 'vacuum', txId: 'tool-tx-0001' },
    });
    check('素材で道具強化成功・コイン残高は不変',
      toolBuy.status === 200 && toolBuy.data.profile.tools.includes('vacuum')
      && toolBuy.data.profile.materials.screw === matAfterJob.screw - vacuum.price.screw
      && toolBuy.data.profile.materials.sparkle === matAfterJob.sparkle - vacuum.price.sparkle
      && toolBuy.data.balance === balanceBeforeTool,
      JSON.stringify(toolBuy.data));
    const toolDup = await call(base, '/api/tool/buy', {
      body: { id: A.id, token: A.token, toolId: 'vacuum', txId: 'tool-tx-0001' },
    });
    check('道具購入の txId 再送は冪等（素材二重消費なし）',
      toolDup.status === 200 && toolDup.data.duplicate === true
      && toolDup.data.profile.materials.screw === toolBuy.data.profile.materials.screw,
      JSON.stringify(toolDup.data));

    // 依頼: 受注の競合 → 作業 → 報酬+ボーナス・素材多め・ゲージ満タンボーナス
    const req = A.requests[0];
    const acceptA = await call(base, '/api/request/accept', {
      body: { id: A.id, token: A.token, requestId: req.id },
    });
    check('依頼を受注できる', acceptA.status === 200
      && acceptA.data.request.acceptedBy === A.id, JSON.stringify(acceptA.data));
    const acceptB = await call(base, '/api/request/accept', {
      body: { id: B.id, token: B.token, requestId: req.id },
    });
    check('受注済み依頼は他者が取れない', acceptB.status === 409, JSON.stringify(acceptB.data));
    const matBeforeReq = { ...toolBuy.data.profile.materials };
    const reqWork = await doJob(base, A, req, 'job-tx-req1');
    check('依頼 complete で reward+bonus＋ゲージ満タン',
      reqWork.done && reqWork.done.status === 200
      && reqWork.done.data.reward === req.reward + req.bonus
      && reqWork.done.data.gaugeBonus === true && reqWork.done.data.gauge === 0,
      JSON.stringify(reqWork.done && reqWork.done.data));
    check('依頼は素材が多め（2倍ドロップ）',
      reqWork.done && (reqWork.done.data.materials.screw + reqWork.done.data.materials.sparkle) >= 4,
      JSON.stringify(reqWork.done && reqWork.done.data.materials));
    check('ゲージ満タンで本人残高に+200ボーナス込み',
      reqWork.done && reqWork.done.data.balance === balanceBeforeTool + req.reward + req.bonus + 200,
      JSON.stringify(reqWork.done && reqWork.done.data.balance));
    // Bにもボーナス（所有済み道具の購入応答で残高確認）
    const bView = await call(base, '/api/tool/buy', {
      body: { id: B.id, token: B.token, toolId: 'gloves', txId: 'tool-tx-bview' },
    });
    check('ゲージ満タンでオンライン全員に200コイン',
      bView.data.balance === 200, JSON.stringify(bView.data));
    check('ボーナスで素材も少し配布',
      bView.data.profile.materials.screw === 32 && bView.data.profile.materials.sparkle === 32,
      JSON.stringify(bView.data.profile.materials));
    void matBeforeReq;

    // 衣装はコイン（残高不足拒否）
    const crown = await call(base, '/api/cosmetic/buy', {
      body: { id: A.id, token: A.token, cosmeticId: 'hat_crown', txId: 'cos-tx-crown' },
    });
    check('衣装はコイン不足で拒否', crown.status === 400, JSON.stringify(crown.data));

    // coin-sync: 認証なし401、ゲスト分は台帳に載らない
    const pendingNoAuth = await call(base, '/api/coin-sync/pending');
    check('coin-sync は共有秘密なしで401', pendingNoAuth.status === 401);
    const pending = await call(base, '/api/coin-sync/pending', {
      headers: { 'x-coin-sync-secret': 'test-secret' },
    });
    check('ゲストの取引は台帳に載らない（素材購入も記録なし）',
      pending.status === 200 && pending.data.entries.length === 0,
      JSON.stringify(pending.data));
    const confirm = await call(base, '/api/coin-sync/confirm', {
      headers: { 'x-coin-sync-secret': 'test-secret' },
      body: { users: [], ackTxIds: [] },
    });
    check('coin-sync confirm 受付', confirm.status === 200 && confirm.data.ok === true);

    const leaveB = await call(base, '/api/leave', { body: { id: B.id, token: B.token } });
    const hb2 = await call(base, '/api/heartbeat', { body: { id: A.id, token: A.token } });
    check('leave 後は playerIds から消える',
      leaveB.data.ok === true && !hb2.data.playerIds.includes(B.id));
  } finally {
    guest.proc.kill();
  }

  // ============ coin-sync 未設定は503 ============
  console.log('[coin-sync unconfigured]');
  const noSync = await startServer(PORT + 1, cleanEnv({ CLEAN_WALLET_STORE: 'memory' }));
  try {
    const pending = await call(noSync.base, '/api/coin-sync/pending', {
      headers: { 'x-coin-sync-secret': 'whatever' },
    });
    check('COIN_SYNC_SECRET 未設定で503', pending.status === 503, JSON.stringify(pending.data));
  } finally {
    noSync.proc.kill();
  }

  // ============ ログイン設定済み環境 ============
  console.log('[configured server]');
  const configured = await startServer(PORT + 2, cleanEnv({
    DISCORD_CLIENT_ID: '123456789012345678',
    DISCORD_CLIENT_SECRET: 'dummy-client-secret',
    TURSO_DATABASE_URL: 'https://dummy.turso.io',
    TURSO_AUTH_TOKEN: 'dummy-token',
    SESSION_SECRET: 'test-session-secret',
    CLEAN_WALLET_STORE: 'memory',
    COIN_SYNC_SECRET: 'test-secret',
    CLEAN_DURATION_SCALE: '0.15',
    CLEAN_SPEED_MULT: '30',
    CLEAN_REQUEST_INTERVAL_MS: '60000',
    CLEAN_TICK_MS: '300',
    CLEAN_ADMIN_DISCORD_ID: '111111111111111111',
  }));
  try {
    const base = configured.base;
    const meAnon = await call(base, '/api/me');
    check('設定済み環境: me configured=true, user=null',
      meAnon.data.configured === true && meAnon.data.user === null, JSON.stringify(meAnon.data));
    const joinAnon = await call(base, '/api/join', { body: { name: 'なりすまし' } });
    check('設定済み環境: 未ログイン join は401', joinAnon.status === 401, JSON.stringify(joinAnon.data));

    const authRedirect = await fetch(base + '/auth/discord', { redirect: 'manual' });
    const location = authRedirect.headers.get('location') || '';
    const setCookie = authRedirect.headers.get('set-cookie') || '';
    check('/auth/discord はDiscordへ302＋stateクッキー',
      authRedirect.status === 302 && location.startsWith('https://discord.com/oauth2/authorize')
      && setCookie.includes('clean_oauth_state='),
      JSON.stringify({ status: authRedirect.status, location: location.slice(0, 80) }));

    // テスト用セッションクッキーを自作（SESSION_SECRETを知っているテストだけが可能）
    const userId = '111111111111111111';
    const payload = Buffer.from(JSON.stringify({
      id: userId, name: 'テスター', exp: Date.now() + 900000,
    })).toString('base64url');
    const sig = crypto.createHmac('sha256', 'test-session-secret')
      .update(payload).digest().toString('base64url');
    const cookie = { Cookie: `clean_session=${payload}.${sig}` };

    const me = await call(base, '/api/me', { headers: cookie });
    check('me: ログイン済みは user/profile/balance',
      me.data.user && me.data.user.id === userId && me.data.profile.materials.screw === 0
      && me.data.balance === 0, JSON.stringify(me.data));
    const join = await call(base, '/api/join', { headers: cookie, body: { name: '申告名' } });
    const P = join.data;
    check('名前はDiscord表示名固定・discordId付き',
      join.status === 200 && P.player.name === 'テスター' && P.player.discordId === userId,
      JSON.stringify(P.player));

    const rank1 = P.jobs.find((j) => !j.isRequest && j.rank === 1);
    const work = await doJob(base, P, rank1, 'job-tx-discord1');
    check('Discordユーザーの complete で報酬が未同期台帳へ',
      work.done && work.done.status === 200
      && work.done.data.balance === rank1.reward
      && work.done.data.pendingDelta === rank1.reward
      && (work.done.data.materials.screw + work.done.data.materials.sparkle) >= 1,
      JSON.stringify(work.done && work.done.data));

    const syncHeaders = { 'x-coin-sync-secret': 'test-secret' };
    const pending = await call(base, '/api/coin-sync/pending', { headers: syncHeaders });
    const entry = pending.data.entries.find((e) => e.txId === 'job-tx-discord1');
    check('coin-sync pending に台帳＋財布一覧',
      !!entry && entry.discordId === userId && entry.delta === rank1.reward
      && pending.data.wallets.some((w) => w.id === userId),
      JSON.stringify(pending.data));
    const confirm = await call(base, '/api/coin-sync/confirm', {
      headers: syncHeaders,
      body: {
        users: [{ id: userId, name: 'テスター', balance: 1000 }],
        ackTxIds: pending.data.entries.map((e) => e.txId),
      },
    });
    const meAfter = await call(base, '/api/me', { headers: cookie });
    check('confirm で確定残高1000・未同期0・synced',
      confirm.status === 200 && meAfter.data.balance === 1000
      && meAfter.data.pendingDelta === 0 && meAfter.data.synced === true,
      JSON.stringify(meAfter.data));

    // コインでは道具を買えない（素材不足のまま・残高不変）
    const toolByCoin = await call(base, '/api/tool/buy', {
      body: { id: P.id, token: P.token, toolId: 'vacuum', txId: 'tool-tx-coin' },
    });
    check('コインがあっても素材不足では道具強化不可・残高不変',
      toolByCoin.status === 400 && toolByCoin.data.balance === 1000,
      JSON.stringify(toolByCoin.data));

    // 衣装はコインで買える＋冪等＋台帳記録
    const cos = await call(base, '/api/cosmetic/buy', {
      body: { id: P.id, token: P.token, cosmeticId: 'color_mint', txId: 'cos-tx-mint' },
    });
    check('衣装をコインで購入（1000→700）',
      cos.status === 200 && cos.data.balance === 700
      && cos.data.profile.cosmetics.includes('color_mint')
      && cos.data.profile.color === '#63E6BE', JSON.stringify(cos.data));
    const cosDup = await call(base, '/api/cosmetic/buy', {
      body: { id: P.id, token: P.token, cosmeticId: 'color_mint', txId: 'cos-tx-mint' },
    });
    check('衣装購入の txId 再送は冪等',
      cosDup.status === 200 && cosDup.data.duplicate === true && cosDup.data.balance === 700,
      JSON.stringify(cosDup.data));
    const pending2 = await call(base, '/api/coin-sync/pending', { headers: syncHeaders });
    check('衣装購入が台帳に -300 で載る',
      pending2.data.entries.some((e) => e.txId === 'cos-tx-mint' && e.delta === -300),
      JSON.stringify(pending2.data.entries));


    // 管理者の役職任命（クールダウン無視・非管理者は403・他者任命）
    check('任命: 管理者は join で isAdmin=true', P.isAdmin === true, JSON.stringify({ isAdmin: P.isAdmin }));
    await call(base, '/api/role/set', { body: { id: P.id, token: P.token, role: 'cleaner' } });
    const appointSelf = await call(base, '/api/admin/appoint-role', {
      body: { id: P.id, token: P.token, targetId: P.id, role: 'police' },
    });
    check('任命: 管理者が自分を即・警察官に任命（クールダウン無視）',
      appointSelf.status === 200 && appointSelf.data.player.role === 'police'
      && appointSelf.data.profile.role === 'police', JSON.stringify(appointSelf.data));
    const user2Id = '222222222222222222';
    const payload2 = Buffer.from(JSON.stringify({
      id: user2Id, name: '一般人', exp: Date.now() + 900000,
    })).toString('base64url');
    const sig2 = crypto.createHmac('sha256', 'test-session-secret')
      .update(payload2).digest().toString('base64url');
    const join2 = await call(base, '/api/join', {
      headers: { Cookie: `clean_session=${payload2}.${sig2}` }, body: {},
    });
    const Q = join2.data;
    check('任命: 非管理者は isAdmin=false', join2.status === 200 && Q.isAdmin === false,
      JSON.stringify({ isAdmin: Q.isAdmin }));
    const appointByNonAdmin = await call(base, '/api/admin/appoint-role', {
      body: { id: Q.id, token: Q.token, targetId: Q.id, role: 'police' },
    });
    check('任命: 非管理者の任命は403', appointByNonAdmin.status === 403,
      JSON.stringify(appointByNonAdmin.data));
    const appointOther = await call(base, '/api/admin/appoint-role', {
      body: { id: P.id, token: P.token, targetId: Q.id, role: 'cafe' },
    });
    const qState = await call(base, '/api/rp/state', { body: { id: Q.id, token: Q.token } });
    check('任命: 管理者が他者をカフェ店員に任命・即時反映',
      appointOther.status === 200 && appointOther.data.player.role === 'cafe'
      && qState.data.profile.role === 'cafe', JSON.stringify(appointOther.data));
    const appointOffline = await call(base, '/api/admin/appoint-role', {
      body: { id: P.id, token: P.token, targetId: 'no-such-player', role: 'police' },
    });
    check('任命: オフライン/不在の人は404', appointOffline.status === 404);
    const appointBadRole = await call(base, '/api/admin/appoint-role', {
      body: { id: P.id, token: P.token, targetId: Q.id, role: 'king' },
    });
    check('任命: ない役職は400', appointBadRole.status === 400);

    const logout = await call(base, '/auth/logout', { headers: cookie, body: {} });
    check('logout ok', logout.status === 200 && logout.data.ok === true);
  } finally {
    configured.proc.kill();
  }

  // ============ メンテナンス・バージョン・作業チケット ============
  console.log('[maintenance server]');
  const maint = await startServer(PORT + 2, cleanEnv({
    CLEAN_WALLET_STORE: 'memory',
    CLEAN_ADMIN_KEY: 'maint-test-key',
    CLEAN_DURATION_SCALE: '0.15',
    CLEAN_SPEED_MULT: '30',
    CLEAN_TICK_MS: '300',
  }));
  try {
    const base = maint.base;
    const health = await call(base, '/api/health');
    check('health に version と maintenance(off)',
      typeof health.data.version === 'string' && health.data.version.length > 0
      && health.data.maintenance && health.data.maintenance.on === false,
      JSON.stringify(health.data));
    const indexRes = await fetch(base + '/');
    const indexHtml = await indexRes.text();
    check('index にバージョン注入・プレースホルダなし・メンテ画面あり',
      indexHtml.includes("const CLIENT_VERSION = '" + health.data.version + "'")
      && !indexHtml.includes('__CLEAN_APP_VERSION__')
      && indexHtml.includes('maintWrap') && indexHtml.includes('メンテナンス中です'));
    check('index に画質モードと自動画質の高速化',
      indexHtml.includes('QUALITY_MODES') && indexHtml.includes('cleanQuality')
      && indexHtml.includes('fps < 50'));
    const noKey = await call(base, '/api/admin/maintenance', { body: { on: true } });
    check('管理キーなしのメンテ切替は401', noKey.status === 401, JSON.stringify(noKey.data));

    const join = await call(base, '/api/join', { body: { name: 'メンテ太郎' } });
    const P = join.data;
    check('join に version/maintenance', join.status === 200
      && P.version === health.data.version && P.maintenance.on === false);
    const job = P.jobs.find((j) => !j.isRequest && j.rank === 1);
    await moveTo(base, P, job.x, job.z);
    const started = await call(base, '/api/job/start', {
      body: { id: P.id, token: P.token, jobId: job.id },
    });
    check('job/start で署名チケット発行',
      started.status === 200 && typeof started.data.ticket === 'string'
      && started.data.ticket.includes('.'), JSON.stringify(started.data).slice(0, 200));
    await sleep(Math.ceil(started.data.durationMs * 0.9) + 30);

    const adminHeaders = { 'x-admin-key': 'maint-test-key' };
    const on = await call(base, '/api/admin/maintenance', {
      headers: adminHeaders, body: { on: true, message: 'テスト中' },
    });
    check('メンテON切替', on.status === 200 && on.data.maintenance.on === true
      && on.data.maintenance.message === 'テスト中', JSON.stringify(on.data));
    const joinBlocked = await call(base, '/api/join', { body: { name: '新規さん' } });
    check('メンテ中は入室503＋maintenance情報',
      joinBlocked.status === 503 && joinBlocked.data.maintenance.on === true
      && joinBlocked.data.version === health.data.version, JSON.stringify(joinBlocked.data));
    const completeBlocked = await call(base, '/api/job/complete', {
      body: { id: P.id, token: P.token, jobId: job.id, txId: 'maint-tx-1', ticket: started.data.ticket },
    });
    check('メンテ中は完了送信503（保留して再送できる）',
      completeBlocked.status === 503 && completeBlocked.data.maintenance.on === true);
    const hb = await call(base, '/api/heartbeat', { body: { id: P.id, token: P.token } });
    check('メンテ中も heartbeat は200で状態を返す',
      hb.status === 200 && hb.data.maintenance.on === true && hb.data.version === health.data.version);
    const healthOn = await call(base, '/api/health');
    check('health はメンテ中も200で on を返す',
      healthOn.status === 200 && healthOn.data.maintenance.on === true);

    const off = await call(base, '/api/admin/maintenance', {
      headers: adminHeaders, body: { on: false },
    });
    check('メンテOFF切替', off.status === 200 && off.data.maintenance.on === false);

    // 再入室（デプロイ再起動でロックが消えた想定）→チケットで完了を確定
    const rejoin = await call(base, '/api/join', { body: { name: 'メンテ太郎' } });
    const P2 = rejoin.data;
    const done = await call(base, '/api/job/complete', {
      body: { id: P2.id, token: P2.token, jobId: job.id, txId: 'maint-tx-1', ticket: started.data.ticket },
    });
    check('再入室後もチケット＋同じtxIdで完了が確定する',
      done.status === 200 && done.data.reward === job.reward && done.data.balance === job.reward,
      JSON.stringify(done.data));
    const doneDup = await call(base, '/api/job/complete', {
      body: { id: P2.id, token: P2.token, jobId: job.id, txId: 'maint-tx-1', ticket: started.data.ticket },
    });
    check('完了の再送は冪等（二重入金なし）',
      doneDup.status === 200 && doneDup.data.duplicate === true
      && doneDup.data.balance === job.reward, JSON.stringify(doneDup.data));
    const badTicket = await call(base, '/api/job/complete', {
      body: { id: P2.id, token: P2.token, jobId: job.id, txId: 'maint-tx-2', ticket: 'aaa.bbb' },
    });
    check('偽チケットは409', badTicket.status === 409, JSON.stringify(badTicket.data));
  } finally {
    maint.proc.kill();
  }


  // ============ 街RP Phase1+2（成功固定） ============
  console.log('[rp server]');
  const rp = await startServer(PORT + 3, cleanEnv({
    CLEAN_WALLET_STORE: 'memory',
    CLEAN_DURATION_SCALE: '0.1',
    CLEAN_SPEED_MULT: '30',
    CLEAN_TICK_MS: '300',
    CLEAN_NPC_TICK_MS: '100',
    CLEAN_ROLE_COOLDOWN_MS: '1000',
    CLEAN_START_XP: '250',
    CLEAN_START_COINS: '10000',
    CLEAN_RP_FORCE_SUCCESS: '1',
    CLEAN_RP_FORCE_NO_WITNESS: '1',
    CLEAN_POLICE_EVENT_INTERVAL_MS: '700',
    CLEAN_DELIVERY_RECIPIENT_ID: 'rec1',
    CLEAN_JAIL_MS_PER_STAR: '5000',
    CLEAN_PATROL_INTERVAL_MS: '2500',
    CLEAN_PICKPOCKET_COOLDOWN_MS: '800',
    CLEAN_POLICE_NPC: 'off',
    CLEAN_REQUEST_INTERVAL_MS: '60000',
  }));
  try {
    const base = rp.base;
    const joinA = await call(base, '/api/join', { body: { name: 'RPあきら' } });
    const A = joinA.data;
    const joinB = await call(base, '/api/join', { body: { name: 'RPゆき' } });
    const B = joinB.data;
    check('RP: 役職7種・NPC・初期状態',
      A.catalog.roles.length === 7 && A.npcs.length >= 19
      && A.profile.role === 'none' && A.profile.wanted === 0
      && A.balance === 10000 && A.profile.level === 3,
      JSON.stringify({ roles: A.catalog.roles.length, npcs: A.npcs.length }));
    check('RP: カタログにカフェメニューとスポット',
      A.catalog.cafeMenu.length === 5 && !!A.catalog.rpSpots.cafe
      && A.catalog.rpSpots.recipients.length === 8
      && A.catalog.rpSpots.burglaryHouses.length === 4);

    // 清掃員ボーナス
    let r = await call(base, '/api/role/set', { body: { id: A.id, token: A.token, role: 'cleaner' } });
    check('RP: 清掃員になれる', r.status === 200 && r.data.profile.role === 'cleaner');
    r = await call(base, '/api/role/set', { body: { id: A.id, token: A.token, role: 'cafe' } });
    check('RP: 転職クールダウン中は拒否', r.status === 409, JSON.stringify(r.data));
    const cleanJob = A.jobs.find((j) => !j.isRequest && j.rank === 1
      && A.catalog.jobTypes.find((t) => t.type === j.type).category === 'clean');
    const cleanWork = await doJob(base, A, cleanJob, 'rp-job-clean1');
    check('RP: 清掃員×清掃仕事は報酬+20%・素材+1',
      cleanWork.done && cleanWork.done.status === 200
      && cleanWork.done.data.reward === Math.round(cleanJob.reward * 1.2)
      && cleanWork.done.data.roleBonus > 0
      && cleanWork.done.data.materials.sparkle >= 2,
      JSON.stringify(cleanWork.done && cleanWork.done.data));

    // カフェ店員
    await sleep(1100);
    r = await call(base, '/api/role/set', { body: { id: A.id, token: A.token, role: 'cafe' } });
    check('RP: クールダウン後はカフェ店員になれる', r.status === 200 && r.data.profile.role === 'cafe');
    const cafeWrongRole = await call(base, '/api/rp/start', {
      body: { id: B.id, token: B.token, action: 'cafe', targetId: 'cafe2' },
    });
    check('RP: カフェ店員以外は注文を受けられない', cafeWrongRole.status === 409);
    await moveTo(base, A, 50, -48.5);
    const cafeStart = await call(base, '/api/rp/start', {
      body: { id: A.id, token: A.token, action: 'cafe', targetId: 'cafe1' },
    });
    check('RP: カフェ注文を受けられる',
      cafeStart.status === 200 && cafeStart.data.order.length >= 1,
      JSON.stringify(cafeStart.data));
    const cafeEarly = await call(base, '/api/rp/complete', {
      body: { id: A.id, token: A.token, action: 'cafe', targetId: 'cafe1', txId: 'rp-cafe-1', madeIds: [] },
    });
    check('RP: 早すぎるカフェ完了は拒否', cafeEarly.status === 400);
    await sleep(Math.ceil(cafeStart.data.durationMs * 0.9) + 40);
    const cafeDone = await call(base, '/api/rp/complete', {
      body: {
        id: A.id, token: A.token, action: 'cafe', targetId: 'cafe1', txId: 'rp-cafe-1',
        madeIds: cafeStart.data.order.map((o) => o.id),
      },
    });
    check('RP: カフェ注文を正確に出すと報酬',
      cafeDone.status === 200 && cafeDone.data.perfect === true && cafeDone.data.reward > 0,
      JSON.stringify(cafeDone.data));
    const cafeDup = await call(base, '/api/rp/complete', {
      body: { id: A.id, token: A.token, action: 'cafe', targetId: 'cafe1', txId: 'rp-cafe-1', madeIds: [] },
    });
    check('RP: カフェ完了のtxId再送は冪等',
      cafeDup.status === 200 && cafeDup.data.duplicate === true
      && cafeDup.data.balance === cafeDone.data.balance);

    // 配達員
    await sleep(1100);
    await call(base, '/api/role/set', { body: { id: A.id, token: A.token, role: 'delivery' } });
    const noParcel = await call(base, '/api/rp/complete', {
      body: { id: A.id, token: A.token, action: 'delivery', txId: 'rp-del-none' },
    });
    check('RP: 荷物なしの配達完了は拒否', noParcel.status === 409);
    await moveTo(base, A, -10, 13);
    const pickup = await call(base, '/api/rp/start', {
      body: { id: A.id, token: A.token, action: 'delivery_pickup' },
    });
    check('RP: 配達の荷物を受け取れる（宛先は区画名）',
      pickup.status === 200 && pickup.data.districtName === '住宅街'
      && pickup.data.delivery.recipientId === 'rec1',
      JSON.stringify(pickup.data));
    await moveTo(base, A, -60.2, -49.8);
    const delivered = await call(base, '/api/rp/complete', {
      body: { id: A.id, token: A.token, action: 'delivery', txId: 'rp-del-1' },
    });
    check('RP: 配達完了で報酬（速さボーナス込み）',
      delivered.status === 200 && delivered.data.reward >= 25 && delivered.data.reward <= 100,
      JSON.stringify(delivered.data));

    // 警察: 犯罪不可・巡回給料・事件対応
    await sleep(1100);
    const policeSince = Date.now();
    r = await call(base, '/api/role/set', { body: { id: A.id, token: A.token, role: 'police' } });
    check('RP: 警察になれる', r.status === 200 && r.data.profile.role === 'police');
    const balanceBeforePatrol = (await rpState(base, A)).data.balance;
    await moveTo(base, A, 46.5, -57);
    const policeRobbery = await call(base, '/api/rp/start', {
      body: { id: A.id, token: A.token, action: 'robbery', targetId: 'shop1' },
    });
    check('RP: 警察在職中は犯罪不可', policeRobbery.status === 409, JSON.stringify(policeRobbery.data));
    await moveTo(base, A, -55, -55);
    await moveTo(base, A, 55, -55);
    await moveTo(base, A, -55, 55);
    const patrolWait = 3200 - (Date.now() - policeSince);
    if (patrolWait > 0) await sleep(patrolWait);
    const afterPatrol = await rpState(base, A);
    check('RP: 警察の巡回給料（3区画で300）',
      afterPatrol.data.balance === balanceBeforePatrol + 300,
      JSON.stringify({ before: balanceBeforePatrol, after: afterPatrol.data.balance }));
    let event = null;
    for (let i = 0; i < 30 && !event; i++) {
      event = (await rpState(base, A)).data.policeEvent;
      if (!event) await sleep(300);
    }
    check('RP: NPC犯罪イベントが発生する', !!event, JSON.stringify(event));
    await moveTo(base, A, event.x, event.z);
    const eventWork = await rpAction(base, A, 'police_event', event.id, 'rp-event-1');
    check('RP: 警察の事件対応で報酬',
      eventWork.done && eventWork.done.status === 200
      && eventWork.done.data.reward >= 150 && eventWork.done.data.reward <= 280,
      JSON.stringify(eventWork.done && eventWork.done.data));

    // 犯罪: 空き巣→闇取引
    await sleep(1100);
    await call(base, '/api/role/set', { body: { id: A.id, token: A.token, role: 'none' } });
    await moveTo(base, A, -64.5, -57);
    const burg = await rpAction(base, A, 'burglary', 'house1', 'rp-burg-1');
    check('RP: 空き巣で盗品ゲット（目撃なしで★なし）',
      burg.done && burg.done.status === 200 && burg.done.data.success === true
      && burg.done.data.item && burg.done.data.item.value >= 200
      && burg.done.data.stars === 0,
      JSON.stringify(burg.done && burg.done.data));
    await moveTo(base, A, 72, -42);
    const fence = await rpAction(base, A, 'fence', '', 'rp-fence-1');
    check('RP: 闇取引で盗品を70%で売却',
      fence.done && fence.done.status === 200
      && fence.done.data.reward === Math.round(burg.done.data.item.value * 0.7)
      && fence.done.data.rp.stolenCount === 0,
      JSON.stringify(fence.done && fence.done.data));

    // 犯罪: スリ（NPC・プレイヤー・被害者保護）
    const folk = (await rpState(base, A)).data.npcs.find((n) => n.kind === 'townsfolk');
    await moveTo(base, A, folk.x, folk.z);
    const stealNpc = await rpAction(base, A, 'pickpocket', folk.id, 'rp-steal-npc1');
    check('RP: NPCへのスリ成功で30〜120',
      stealNpc.done && stealNpc.done.status === 200 && stealNpc.done.data.success === true
      && stealNpc.done.data.reward >= 30 && stealNpc.done.data.reward <= 120,
      JSON.stringify(stealNpc.done && stealNpc.done.data));
    const stealCooldown = await call(base, '/api/rp/start', {
      body: { id: A.id, token: A.token, action: 'pickpocket', targetId: folk.id },
    });
    check('RP: スリのクールダウン中は拒否', stealCooldown.status === 409);
    await sleep(900);
    const aPos = (await rpState(base, A)).data.player;
    await moveTo(base, B, aPos.x, aPos.z);
    const bBalanceBefore = (await rpState(base, B)).data.balance;
    const stealPlayer = await rpAction(base, A, 'pickpocket', B.id, 'rp-steal-p1');
    check('RP: プレイヤーへのスリは上限120以内',
      stealPlayer.done && stealPlayer.done.status === 200
      && stealPlayer.done.data.reward >= 1 && stealPlayer.done.data.reward <= 120,
      JSON.stringify(stealPlayer.done && stealPlayer.done.data));
    const bBalanceAfter = (await rpState(base, B)).data.balance;
    check('RP: スリ被害者の残高が減る',
      bBalanceAfter === bBalanceBefore - stealPlayer.done.data.reward,
      JSON.stringify({ before: bBalanceBefore, after: bBalanceAfter }));
    await sleep(900);
    const stealAgain = await call(base, '/api/rp/start', {
      body: { id: A.id, token: A.token, action: 'pickpocket', targetId: B.id },
    });
    check('RP: 同じ人への再スリは1時間不可（被害者保護）', stealAgain.status === 409);
    await call(base, '/api/rp/settings', { body: { id: B.id, token: B.token, noSteal: true } });
    const bState = await rpState(base, B);
    check('RP: スリ対象外設定を保存できる', bState.data.profile.noSteal === true);
    await call(base, '/api/rp/settings', { body: { id: A.id, token: A.token, noSteal: true } });
    const stealBlocked = await call(base, '/api/rp/start', {
      body: { id: A.id, token: A.token, action: 'pickpocket', targetId: folk.id },
    });
    check('RP: スリ対象外設定中は自分もスリ不可', stealBlocked.status === 409);
    await call(base, '/api/rp/settings', { body: { id: A.id, token: A.token, noSteal: false } });
    await call(base, '/api/rp/settings', { body: { id: B.id, token: B.token, noSteal: false } });

    // 強盗→指名手配→逮捕→罰金→刑務所→清掃で出所
    await moveTo(base, A, 46.5, -57);
    const robbery = await rpAction(base, A, 'robbery', 'shop1', 'rp-rob-1');
    check('RP: 強盗成功で800〜1600・★+3',
      robbery.done && robbery.done.status === 200 && robbery.done.data.success === true
      && robbery.done.data.reward >= 800 && robbery.done.data.reward <= 1600
      && robbery.done.data.stars === 3,
      JSON.stringify(robbery.done && robbery.done.data));
    const aBalanceBeforeArrest = (await rpState(base, A)).data.balance;
    await call(base, '/api/role/set', { body: { id: B.id, token: B.token, role: 'police' } });
    await moveTo(base, B, 46.5, -57);
    const arrest = await rpAction(base, B, 'arrest', A.id, 'rp-arrest-1');
    check('RP: 警察プレイヤーの逮捕報酬は200+★×150',
      arrest.done && arrest.done.status === 200 && arrest.done.data.reward === 650
      && arrest.done.data.fine === 900,
      JSON.stringify(arrest.done && arrest.done.data));
    const aJailed = await rpState(base, A);
    check('RP: 逮捕で罰金★×300・刑務所・★リセット',
      aJailed.data.rp.jailed === true && aJailed.data.rp.wanted === 0
      && aJailed.data.balance === aBalanceBeforeArrest - 900
      && aJailed.data.player.x === 40 && aJailed.data.player.z === 62,
      JSON.stringify(aJailed.data.rp));
    const jailedJob = await call(base, '/api/job/start', {
      body: { id: A.id, token: A.token, jobId: A.jobs[0].id },
    });
    check('RP: 収監中は仕事不可', jailedJob.status === 409);
    const jailedRole = await call(base, '/api/role/set', {
      body: { id: A.id, token: A.token, role: 'cleaner' },
    });
    check('RP: 収監中は転職不可', jailedRole.status === 409);
    await sleep(320);
    const escape = await call(base, '/api/move', {
      body: { id: A.id, token: A.token, x: 0, z: 0, ry: 0, moving: true, running: true },
    });
    check('RP: 収監中は刑務所から出られない（移動制限）',
      Math.hypot(escape.data.x - 40, escape.data.z - 62) <= 6.1,
      JSON.stringify(escape.data));
    await moveTo(base, A, 40, 62);
    const labor = await rpAction(base, A, 'jail_labor', '', 'rp-labor-1');
    check('RP: 刑務所の清掃作業で刑期短縮・出所',
      labor.done && labor.done.status === 200 && labor.done.data.remainingMs === 0,
      JSON.stringify(labor.done && labor.done.data));
    const aFree = await rpState(base, A);
    check('RP: 出所後は自由', aFree.data.rp.jailed === false);
    const arrestInnocent = await call(base, '/api/rp/start', {
      body: { id: B.id, token: B.token, action: 'arrest', targetId: A.id },
    });
    check('RP: 指名手配されていない人は逮捕不可', arrestInnocent.status === 409);

    // 医者は役職だけ
    await sleep(1100);
    const doctor = await call(base, '/api/role/set', {
      body: { id: A.id, token: A.token, role: 'doctor' },
    });
    check('RP: 医者は役職として選べる', doctor.status === 200 && doctor.data.profile.role === 'doctor');
  } finally {
    rp.proc.kill();
  }

  // ============ 街RP 犯罪失敗・★減衰・警察NPC逮捕・刑期終了 ============
  console.log('[rp fail server]');
  const rpFail = await startServer(PORT + 4, cleanEnv({
    CLEAN_WALLET_STORE: 'memory',
    CLEAN_DURATION_SCALE: '0.1',
    CLEAN_SPEED_MULT: '30',
    CLEAN_TICK_MS: '300',
    CLEAN_NPC_TICK_MS: '100',
    CLEAN_ROLE_COOLDOWN_MS: '100',
    CLEAN_START_COINS: '10000',
    CLEAN_RP_FORCE_FAIL: '1',
    CLEAN_JAIL_MS_PER_STAR: '3000',
    CLEAN_WANTED_DECAY_MS: '1500',
    CLEAN_POLICE_NPC_SPEED: '60',
    CLEAN_POLICE_EVENT_INTERVAL_MS: '60000',
    CLEAN_REQUEST_INTERVAL_MS: '60000',
  }));
  try {
    const base = rpFail.base;
    const D = (await call(base, '/api/join', { body: { name: 'RPわる' } })).data;
    const E = (await call(base, '/api/join', { body: { name: 'RP新人' } })).data;
    check('RP失敗系: 初期Lv1', D.profile.level === 1 && E.profile.level === 1);
    await moveTo(base, E, D.player.x, D.player.z);
    const stealNewbie = await call(base, '/api/rp/start', {
      body: { id: D.id, token: D.token, action: 'pickpocket', targetId: E.id },
    });
    check('RP: Lv3未満はスリ対象外（被害者保護）', stealNewbie.status === 409);
    await moveTo(base, D, -64.5, -57);
    const burgFail = await rpAction(base, D, 'burglary', 'house1', 'rpf-burg-1');
    check('RP: 空き巣失敗＋警報で★+2・盗品なし',
      burgFail.done && burgFail.done.status === 200 && burgFail.done.data.success === false
      && burgFail.done.data.stars === 2 && burgFail.done.data.rp.stolenCount === 0,
      JSON.stringify(burgFail.done && burgFail.done.data));
    await sleep(3600);
    const decayed = await rpState(base, D);
    check('RP: 指名手配★は時間で減衰する', decayed.data.rp.wanted === 0,
      JSON.stringify(decayed.data.rp));
    await moveTo(base, D, 46.5, -57);
    const robFail = await rpAction(base, D, 'robbery', 'shop1', 'rpf-rob-1');
    check('RP: 強盗失敗でも★+3',
      robFail.done && robFail.done.status === 200 && robFail.done.data.success === false
      && robFail.done.data.reward === 0 && robFail.done.data.stars === 3,
      JSON.stringify(robFail.done && robFail.done.data));
    let jailedState = null;
    for (let i = 0; i < 50; i++) {
      const st = await rpState(base, D);
      if (st.data.rp.jailed) { jailedState = st.data; break; }
      await sleep(200);
    }
    check('RP: ★3以上で警察NPCに逮捕・罰金900',
      !!jailedState && jailedState.balance === 9100 && jailedState.rp.wanted === 0,
      JSON.stringify(jailedState && { balance: jailedState.balance, rp: jailedState.rp }));
    let freeState = null;
    for (let i = 0; i < 60; i++) {
      const st = await rpState(base, D);
      if (!st.data.rp.jailed) { freeState = st.data; break; }
      await sleep(250);
    }
    check('RP: 刑期（★×1分換算）が終わると出所する',
      !!freeState && freeState.player.x === 45 && freeState.player.z === 57,
      JSON.stringify(freeState && freeState.player));
  } finally {
    rpFail.proc.kill();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('test crashed:', err);
  process.exit(1);
});
