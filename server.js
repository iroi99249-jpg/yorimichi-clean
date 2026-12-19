// よりみちダーツ - 3Dダーツゲーム（依存ゼロNode.js >=18）
// 静的配信 + SSEマルチ + POST受信。Discordログイン設定済み環境では
// ログイン必須（名前はDiscord表示名固定）、未設定環境ではゲスト入室可。
// コイン残高の正本はDiscord Bot側 economy。ここではTursoに
// 「確定残高＋未同期台帳」を持ち、Botが /api/coin-sync/* で同期する。
// 着弾・得点・勝敗・報酬はすべてサーバー権威。照準はなく、
// クライアントはダーツをスワイプした軌跡（開始・終了位置の横ずれ、
// 上向き速度、横速度）だけを送り、着弾はサーバーが再計算する
// （誤差もサーバー側で入れる）。
// 旧「よりみちクリーン／ダンジョン」のセーブ（コイン・素材・レベル・
// 衣装・旧キー）はそのまま読み込める（dartsキーを追加するだけ）。
// 秘密情報はログ・応答に出さない。
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const COLORS = ['#55D6F5', '#FF8FAB', '#FFD166', '#8CE99A', '#B197FC', '#FFA94D', '#F1F3F5', '#63E6BE'];
// デプロイのたびに上げる。開いている古いページは heartbeat / health の
// version と比べて「アップデートしました。再読み込みしてください」を出す。
const APP_VERSION = process.env.CLEAN_APP_VERSION || '2026.12.17-darts3';
const ADMIN_DISCORD_ID = (process.env.CLEAN_ADMIN_DISCORD_ID || '1113729501692698644').trim();
const isAdminPlayer = (p) => !!(p && p.discordId && String(p.discordId) === ADMIN_DISCORD_ID);
// メンテナンス状態。環境変数で初期ON、管理APIで実行中にON/OFFできる。
const maintenance = {
  on: /^(1|true|on)$/i.test((process.env.CLEAN_MAINTENANCE || '').trim()),
  message: sanitizeText(process.env.CLEAN_MAINTENANCE_MESSAGE || '', 120),
};
function maintenanceView() {
  return { on: maintenance.on, message: maintenance.message || '' };
}

// テスト・開発用の調整環境変数（本番では通常未設定）。0も有効なものがある。
function envNumAllowZero(name, def) {
  if (process.env[name] === undefined || String(process.env[name]).trim() === '') return def;
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : def;
}
// 着弾のばらつき上書き（テスト用。0で狙い通り）。未設定なら通常計算。
const SIGMA_OVERRIDE = (process.env.CLEAN_DARTS_SIGMA === undefined
  || String(process.env.CLEAN_DARTS_SIGMA).trim() === '')
  ? null : envNumAllowZero('CLEAN_DARTS_SIGMA', null);
const CPU_DELAY_MS = envNumAllowZero('CLEAN_CPU_DELAY_MS', 900);
const THROW_INTERVAL_MS = envNumAllowZero('CLEAN_THROW_INTERVAL_MS',
  envNumAllowZero('CLEAN_DARTS_THROW_INTERVAL_MS', 400));
const MATCH_MAX = 4;
const COUNTUP_ROUNDS = 8;

// ================= カタログ（カスタマイズ販売） =================
// skin=矢の色 / flight=フライト / board=ボードデザイン。
// default/classic は初期所有（price 0）。他はコインで購入→装備。
const SKINS = [
  { id: 'default', name: 'スタンダード', icon: '🎯', price: 0, color: '#55D6F5', desc: '最初から使える水色の矢' },
  { id: 'sakura', name: 'さくらピンク', icon: '🌸', price: 300, color: '#FF8FAB', desc: 'やさしいピンクの矢' },
  { id: 'mint', name: 'ミント', icon: '🌿', price: 300, color: '#63E6BE', desc: '爽やかなミントグリーン' },
  { id: 'sunset', name: 'サンセット', icon: '🌇', price: 800, color: '#FFA94D', desc: '夕焼けオレンジ' },
  { id: 'violet', name: 'バイオレット', icon: '🔮', price: 1500, color: '#845EF7', desc: '深い紫の矢' },
  { id: 'gold', name: 'ゴールド', icon: '✨', price: 5000, color: '#FFD166', desc: 'きらめく金の矢' },
];
const FLIGHTS = [
  { id: 'default', name: 'スタンダード', icon: '🪶', price: 0, color: '#EAF6F8', desc: '白い標準フライト' },
  { id: 'sky', name: 'スカイブルー', icon: '☁️', price: 300, color: '#55D6F5', desc: '空色のフライト' },
  { id: 'rose', name: 'ローズ', icon: '🌹', price: 600, color: '#FF6B9D', desc: 'バラ色のフライト' },
  { id: 'lime', name: 'ライム', icon: '🍋', price: 800, color: '#A9E34B', desc: '鮮やかなライム色' },
  { id: 'midnight', name: 'ミッドナイト', icon: '🌙', price: 2000, color: '#364FC7', desc: '夜空の濃紺フライト' },
  { id: 'rainbow', name: 'レインボー', icon: '🌈', price: 5000, color: '#FF8FAB', desc: '虹色に輝くフライト' },
];
const BOARDS = [
  {
    id: 'classic', name: 'クラシック', icon: '🎯', price: 0, desc: '定番の黒・白・赤・緑',
    colors: {
      light: '#E8DCC0', dark: '#1A1A1A', singleLight: '#E8DCC0', singleDark: '#1A1A1A',
      red: '#C92A2A', green: '#2B8A3E', doubleTripleA: '#C92A2A', doubleTripleB: '#2B8A3E',
      bull: '#C92A2A', outerBull: '#2B8A3E', ring: '#11151C', background: '#191F29', number: '#EAF6F8',
    },
  },
  {
    id: 'nexus', name: 'NEXUSブルー', icon: '💠', price: 1000, desc: '水色×濃紺のNEXUSカラー',
    colors: {
      light: '#EAF6F8', dark: '#11151C', singleLight: '#EAF6F8', singleDark: '#11151C',
      red: '#55D6F5', green: '#7778F5', doubleTripleA: '#55D6F5', doubleTripleB: '#7778F5',
      bull: '#55D6F5', outerBull: '#7778F5', ring: '#0B0F16', background: '#11151C', number: '#EAF6F8',
    },
  },
  {
    id: 'board_sakura', name: 'さくら', icon: '🌸', price: 1500, desc: '桜色と若草色のボード',
    colors: {
      light: '#FFF0F3', dark: '#5C3D4E', singleLight: '#FFF0F3', singleDark: '#5C3D4E',
      red: '#FF8FAB', green: '#8CE99A', doubleTripleA: '#FF8FAB', doubleTripleB: '#8CE99A',
      bull: '#FF6B9D', outerBull: '#69DB7C', ring: '#3D2C35', background: '#2A1E26', number: '#FFF0F3',
    },
  },
  {
    id: 'neon', name: 'ネオン', icon: '🪩', price: 3000, desc: '暗闇に光るネオンカラー',
    colors: {
      light: '#212529', dark: '#0B0F16', singleLight: '#212529', singleDark: '#0B0F16',
      red: '#FF2E88', green: '#00E5A0', doubleTripleA: '#FF2E88', doubleTripleB: '#00E5A0',
      bull: '#FF2E88', outerBull: '#00E5A0', ring: '#05070B', background: '#05070B', number: '#55D6F5',
    },
  },
  {
    id: 'board_gold', name: 'ゴールド', icon: '👑', price: 5000, desc: '金と黒の高級ボード',
    colors: {
      light: '#F5E7C1', dark: '#1C1A12', singleLight: '#F5E7C1', singleDark: '#1C1A12',
      red: '#E8B33D', green: '#8A6D2F', doubleTripleA: '#E8B33D', doubleTripleB: '#8A6D2F',
      bull: '#FFD166', outerBull: '#C9A227', ring: '#100E08', background: '#171410', number: '#FFD166',
    },
  },
];
const CPU_LEVELS = [
  { level: 1, name: 'よわい', desc: 'はじめての人向け。よく外れる' },
  { level: 2, name: 'ふつう', desc: 'そこそこ狙ってくる' },
  { level: 3, name: 'つよい', desc: 'かなり正確。手ごわい相手' },
];
const CPU_SIGMA = { 1: 0.16, 2: 0.10, 3: 0.055 };
const CATALOG = { skins: SKINS, flights: FLIGHTS, boards: BOARDS, cpuLevels: CPU_LEVELS };
// ショップ商品の統合索引: itemId -> {kind, item}
const SHOP_ITEMS = new Map();
for (const item of SKINS) SHOP_ITEMS.set(item.id === 'default' ? 'skin:default' : item.id, { kind: 'skin', item });
for (const item of FLIGHTS) SHOP_ITEMS.set(item.id === 'default' ? 'flight:default' : item.id, { kind: 'flight', item });
for (const item of BOARDS) SHOP_ITEMS.set(item.id, { kind: 'board', item });
// skin/flight の default は id が衝突するので、購入・装備では kind 付きでも受ける。
function findShopItem(itemId, kindHint) {
  if (typeof itemId !== 'string') return null;
  if (kindHint && (itemId === 'default' || itemId === 'classic')) {
    const list = kindHint === 'skin' ? SKINS : kindHint === 'flight' ? FLIGHTS : BOARDS;
    const item = list.find((i) => i.id === itemId);
    return item ? { kind: kindHint, item } : null;
  }
  const direct = SHOP_ITEMS.get(itemId);
  if (direct) return direct;
  // 'skin:default' 形式や、default 単体（skinとして扱う）
  const m = /^(skin|flight|board):(.+)$/.exec(itemId);
  if (m) return findShopItem(m[2], m[1]);
  if (itemId === 'default') return { kind: 'skin', item: SKINS[0] };
  return null;
}
// 旧衣装ID（旧セーブの cosmetics 保持用。販売はしない）
const OLD_COSMETIC_IDS = new Set([
  'color_mint', 'color_pink', 'color_gold', 'color_abyss',
  'hat_straw', 'hat_cap', 'hat_crown',
]);

// ================= 基本ユーティリティ =================
function sanitizeText(s, maxLen) {
  return String(s || '').replace(/[<>&"']/g, '').trim().slice(0, maxLen || 32);
}
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve) => {
    let buf = '';
    req.on('data', (chunk) => { buf += chunk; if (buf.length > (limit || 16384)) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(buf || '{}')); } catch (_) { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
async function fetchWithTimeout(url, options, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 5000);
  try { return await fetch(url, { ...options, signal: ctrl.signal }); }
  finally { clearTimeout(timer); }
}
function validTxId(v) {
  return (typeof v === 'string' && /^[A-Za-z0-9:_-]{8,80}$/.test(v)) ? v : null;
}

// レベル: 累計XPしきい値 60*(n-1)+20*(n-1)^2（Lv2=80, Lv3=200, Lv5=560, Lv7=1080）
function levelFromXp(xp) {
  let lv = 1;
  while (60 * lv + 20 * lv * lv <= xp) lv++;
  return lv;
}

// ================= Discordログイン =================
const SESSION_COOKIE = 'clean_session';
const STATE_COOKIE = 'clean_oauth_state';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function authConfig() {
  const clientId = (process.env.DISCORD_CLIENT_ID || '').trim();
  const clientSecret = (process.env.DISCORD_CLIENT_SECRET || '').trim();
  const tursoUrl = (process.env.TURSO_DATABASE_URL || '').trim()
    .replace(/^libsql:\/\//, 'https://').replace(/\/+$/, '');
  const tursoToken = (process.env.TURSO_AUTH_TOKEN || '').trim();
  const sessionSecret = process.env.SESSION_SECRET
    || (clientSecret ? crypto.createHash('sha256').update('clean-session:' + clientSecret).digest('hex') : '');
  // Discordへの通信をCloudflare Worker（auth-relay）経由にする場合のURL（429回避）
  const relayUrl = (process.env.AUTH_RELAY_URL || '').trim().replace(/\/+$/, '');
  const relayKey = clientSecret
    ? crypto.createHash('sha256').update(clientSecret).digest('hex') : '';
  return {
    clientId, clientSecret, tursoUrl, tursoToken, sessionSecret, relayUrl, relayKey,
    configured: !!(clientId && clientSecret && tursoUrl && tursoToken),
  };
}
function requestOrigin(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()
    || (req.socket && req.socket.encrypted ? 'https' : 'http');
  const host = req.headers.host || 'localhost';
  return { origin: `${proto}://${host}`, secure: proto === 'https' };
}
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    try { out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim()); } catch (_) { /* ignore */ }
  }
  return out;
}
function cookieHeader(name, value, maxAgeSec, secure) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}
function b64url(buf) { return Buffer.from(buf).toString('base64url'); }
// セッションクッキー: base64url(JSON) + '.' + base64url(HMAC-SHA256)
function signSession(user, secret) {
  const payload = b64url(JSON.stringify({ id: user.id, name: user.name, exp: Date.now() + SESSION_TTL_MS }));
  const sig = crypto.createHmac('sha256', secret).update(payload).digest();
  return `${payload}.${b64url(sig)}`;
}
function verifySession(token, secret) {
  if (!token || !secret || typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const expect = b64url(crypto.createHmac('sha256', secret).update(payload).digest());
  const a = Buffer.from(token.slice(dot + 1));
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data || typeof data.id !== 'string' || !/^\d{5,25}$/.test(data.id)) return null;
    if (!Number.isFinite(data.exp) || data.exp <= Date.now()) return null;
    return { id: data.id, name: sanitizeText(data.name, 32) || 'ゲスト' };
  } catch (_) { return null; }
}
function sessionUser(req) {
  const cfg = authConfig();
  if (!cfg.configured) return null;
  return verifySession(parseCookies(req)[SESSION_COOKIE], cfg.sessionSecret);
}

// ================= Turso (libSQL) HTTP pipeline =================
function tursoArg(v) {
  if (v === null || v === undefined) return { type: 'null' };
  if (typeof v === 'number') {
    return Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v };
  }
  return { type: 'text', value: String(v) };
}
function tursoValue(cell) {
  if (!cell || cell.type === 'null') return null;
  if (cell.type === 'integer' || cell.type === 'float') return Number(cell.value);
  if (cell.type === 'blob') return null;
  return cell.value;
}
async function tursoExec(cfg, sql, args) {
  const res = await fetchWithTimeout(cfg.tursoUrl + '/v2/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + cfg.tursoToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requests: [
        { type: 'execute', stmt: { sql, args: (args || []).map(tursoArg) } },
        { type: 'close' },
      ],
    }),
  }, 5000);
  if (!res.ok) throw new Error('db http ' + res.status);
  const data = await res.json();
  const r = data && data.results && data.results[0];
  if (!r || r.type !== 'ok' || !r.response || r.response.type !== 'execute') {
    const msg = r && r.error && r.error.message ? String(r.error.message).slice(0, 80) : '';
    throw new Error('db sql ' + msg);
  }
  const result = r.response.result || {};
  return {
    cols: (result.cols || []).map((c) => c.name),
    rows: (result.rows || []).map((row) => row.map(tursoValue)),
  };
}
let tablesReady = null;
function ensureTables(cfg) {
  if (!tablesReady) {
    tablesReady = (async () => {
      await tursoExec(cfg,
        `CREATE TABLE IF NOT EXISTS clean_accounts (
           discord_id TEXT PRIMARY KEY, name TEXT, save_json TEXT, updated_at INTEGER
         )`, []);
      await tursoExec(cfg,
        `CREATE TABLE IF NOT EXISTS clean_wallets (
           discord_id TEXT PRIMARY KEY, name TEXT,
           confirmed_balance INTEGER, last_sync_at INTEGER, updated_at INTEGER
         )`, []);
      try {
        await tursoExec(cfg,
          'ALTER TABLE clean_wallets ADD COLUMN balance_text TEXT', []);
      } catch (_) { /* column already exists */ }
      await tursoExec(cfg,
        `CREATE TABLE IF NOT EXISTS clean_ledger (
           tx_id TEXT PRIMARY KEY, discord_id TEXT, delta INTEGER,
           kind TEXT, detail TEXT, created_at INTEGER,
           synced_at INTEGER, result_json TEXT
         )`, []);
    })().catch((err) => { tablesReady = null; throw err; });
  }
  return tablesReady;
}


// ================= ストア（プロフィール・財布・台帳） =================
// CLEAN_WALLET_STORE=memory はテスト専用（プロフィールもメモリ）。
// ログイン未設定環境（ゲスト）もメモリのみで、再起動で消える。
function storeKind(cfg) {
  if ((process.env.CLEAN_WALLET_STORE || '').trim() === 'memory') return 'memory';
  return cfg.configured ? 'turso' : 'memory';
}
const mem = {
  profiles: new Map(), // accountKey -> profile
  guestCoins: new Map(), // accountKey -> number（ゲスト用ローカル残高）
  wallets: new Map(), // discord_id -> row
  ledger: new Map(), // tx_id -> entry
};

function startMaterials() {
  // テスト・開発用: CLEAN_START_MATERIALS="ねじ,きらめき"（新規プロフィールのみ）
  const m = /^(\d+),(\d+)$/.exec((process.env.CLEAN_START_MATERIALS || '').trim());
  return m ? { screw: Number(m[1]), sparkle: Number(m[2]), gem: 0 } : { screw: 0, sparkle: 0, gem: 0 };
}

function dartsDefaults() {
  return {
    skin: 'default', flight: 'default', board: 'classic',
    ownedSkins: ['default'], ownedFlights: ['default'], ownedBoards: ['classic'],
    bestCountUp: 0, bulls: 0, dartsThrown: 0,
    wins: 0, losses: 0, games: 0,
    hatTricks: 0, oneEighties: 0, best501: null,
  };
}
function normalizeDarts(raw) {
  const d = { ...dartsDefaults(), ...(raw && typeof raw === 'object' ? raw : {}) };
  const owned = (list, catalog, fallback) => {
    const ids = new Set(catalog.map((i) => i.id));
    const out = Array.isArray(list) ? [...new Set(list.filter((x) => ids.has(x)))] : [];
    if (!out.includes(fallback)) out.unshift(fallback);
    return out;
  };
  d.ownedSkins = owned(d.ownedSkins, SKINS, 'default');
  d.ownedFlights = owned(d.ownedFlights, FLIGHTS, 'default');
  d.ownedBoards = owned(d.ownedBoards, BOARDS, 'classic');
  if (!d.ownedSkins.includes(d.skin)) d.skin = 'default';
  if (!d.ownedFlights.includes(d.flight)) d.flight = 'default';
  if (!d.ownedBoards.includes(d.board)) d.board = 'classic';
  for (const k of ['bestCountUp', 'bulls', 'dartsThrown', 'wins', 'losses', 'games', 'hatTricks', 'oneEighties']) {
    d[k] = Math.max(0, Math.floor(Number(d[k]) || 0));
  }
  const b501 = Math.floor(Number(d.best501));
  d.best501 = Number.isFinite(b501) && b501 > 0 ? b501 : null;
  return d;
}

// プロフィール: 旧セーブ互換。旧キー（level/xp/materials/color/cosmetics/
// hat/totalEarned、ダンジョン・RP要素など）はそのまま保持し、
// darts キーを追加・補完するだけ。旧キーは壊さない。
function defaultProfile(color) {
  // CLEAN_START_XP はテスト用（新規プロフィールのみ）
  const startXp = Math.max(0, Math.floor(Number(process.env.CLEAN_START_XP) || 0));
  return {
    level: levelFromXp(startXp), xp: startXp, totalJobs: 0, totalEarned: 0,
    tools: [], materials: startMaterials(),
    color: color || COLORS[0], cosmetics: [], hat: null,
    // 旧ダンジョン用キー（互換保持。新規はデフォルト値）
    classId: 'warrior',
    gear: { weapon: 0, armor: 0, lantern: 0 },
    consumables: { potion: 2, elixir: 0, smoke: 0 },
    collection: {}, bestFloor: 0, dungeonRuns: 0, dungeonClears: 0,
    bossKills: 0, totalBanked: 0, deaths: 0,
    darts: dartsDefaults(),
  };
}
function normalizeProfile(raw, color) {
  const p = { ...defaultProfile(color), ...(raw && typeof raw === 'object' ? raw : {}) };
  p.xp = Math.max(0, Math.floor(Number(p.xp) || 0));
  p.level = levelFromXp(p.xp);
  p.totalJobs = Math.max(0, Math.floor(Number(p.totalJobs) || 0));
  p.totalEarned = Math.max(0, Math.floor(Number(p.totalEarned) || 0));
  if (!Array.isArray(p.tools)) p.tools = [];
  const mat = (p.materials && typeof p.materials === 'object') ? p.materials : {};
  p.materials = {
    screw: Math.max(0, Math.floor(Number(mat.screw) || 0)),
    sparkle: Math.max(0, Math.floor(Number(mat.sparkle) || 0)),
    gem: Math.max(0, Math.floor(Number(mat.gem) || 0)),
  };
  p.cosmetics = Array.isArray(p.cosmetics) ? p.cosmetics.filter((c) => OLD_COSMETIC_IDS.has(c)) : [];
  if (!/^#[0-9a-fA-F]{6}$/.test(p.color || '')) p.color = color || COLORS[0];
  if (!['straw', 'cap', 'crown'].includes(p.hat)) p.hat = null;
  p.darts = normalizeDarts(p.darts);
  return p;
}
async function loadProfile(accountKey, discordId, color) {
  const cfg = authConfig();
  if (discordId && storeKind(cfg) === 'turso') {
    await ensureTables(cfg);
    const out = await tursoExec(cfg,
      'SELECT save_json FROM clean_accounts WHERE discord_id = ?', [discordId]);
    const row = out.rows[0];
    if (row && row[0]) {
      try { return normalizeProfile(JSON.parse(row[0]), color); } catch (_) { /* 壊れていたら初期化 */ }
    }
    return defaultProfile(color);
  }
  const rec = mem.profiles.get(accountKey);
  return rec ? normalizeProfile(JSON.parse(JSON.stringify(rec)), color) : defaultProfile(color);
}
async function saveProfile(accountKey, discordId, name, profile) {
  const cfg = authConfig();
  if (discordId && storeKind(cfg) === 'turso') {
    await ensureTables(cfg);
    await tursoExec(cfg,
      `INSERT INTO clean_accounts (discord_id, name, save_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(discord_id) DO UPDATE SET
         name = excluded.name, save_json = excluded.save_json,
         updated_at = excluded.updated_at`,
      [discordId, name || null, JSON.stringify(profile), Date.now()]);
    return;
  }
  mem.profiles.set(accountKey, JSON.parse(JSON.stringify(profile)));
}

// ---- 財布・台帳（Discordユーザーのみ。ゲストはローカル残高） ----
function coinSyncSecret() { return (process.env.COIN_SYNC_SECRET || '').trim(); }
function coinSyncAuth(req) {
  const secret = coinSyncSecret();
  if (!secret) return 'unconfigured';
  const given = String(req.headers['x-coin-sync-secret'] || '');
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return 'bad';
  return 'ok';
}

const walletStore = {
  async getWallet(user) {
    const cfg = authConfig();
    if (storeKind(cfg) === 'turso') {
      await ensureTables(cfg);
      await tursoExec(cfg,
        `INSERT INTO clean_wallets (discord_id, name, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(discord_id) DO UPDATE SET name = excluded.name`,
        [user.id, user.name, Date.now()]);
      const out = await tursoExec(cfg,
        `SELECT discord_id, name, confirmed_balance, last_sync_at, balance_text
         FROM clean_wallets WHERE discord_id = ?`, [user.id]);
      const r = out.rows[0];
      return { discord_id: r[0], name: r[1], confirmed_balance: r[2],
        last_sync_at: r[3], balance_text: r[4] || null };
    }
    let w = mem.wallets.get(user.id);
    if (!w) {
      w = { discord_id: user.id, name: user.name, confirmed_balance: null, last_sync_at: null };
      mem.wallets.set(user.id, w);
    } else if (user.name) w.name = user.name;
    return { ...w };
  },
  async pendingDelta(uid) {
    const cfg = authConfig();
    if (storeKind(cfg) === 'turso') {
      await ensureTables(cfg);
      const out = await tursoExec(cfg,
        `SELECT COALESCE(SUM(delta), 0) FROM clean_ledger
         WHERE discord_id = ? AND synced_at IS NULL`, [uid]);
      return Number(out.rows[0][0]) || 0;
    }
    let sum = 0;
    for (const e of mem.ledger.values()) if (e.discord_id === uid && !e.synced_at) sum += e.delta;
    return sum;
  },
  async getTx(txId) {
    const cfg = authConfig();
    if (storeKind(cfg) === 'turso') {
      await ensureTables(cfg);
      const out = await tursoExec(cfg,
        `SELECT tx_id, discord_id, delta, kind, detail, created_at, synced_at, result_json
         FROM clean_ledger WHERE tx_id = ?`, [txId]);
      const r = out.rows[0];
      if (!r) return null;
      return {
        tx_id: r[0], discord_id: r[1], delta: r[2], kind: r[3], detail: r[4],
        created_at: r[5], synced_at: r[6], result_json: r[7],
      };
    }
    const e = mem.ledger.get(txId);
    return e ? { ...e } : null;
  },
  async insertLedger(entry) {
    const cfg = authConfig();
    if (storeKind(cfg) === 'turso') {
      await ensureTables(cfg);
      if (await this.getTx(entry.tx_id)) return false;
      try {
        await tursoExec(cfg,
          `INSERT INTO clean_ledger
             (tx_id, discord_id, delta, kind, detail, created_at, result_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [entry.tx_id, entry.discord_id, entry.delta, entry.kind,
           entry.detail, entry.created_at, entry.result_json || null]);
      } catch (err) {
        if (await this.getTx(entry.tx_id).catch(() => null)) return false;
        throw err;
      }
      return true;
    }
    if (mem.ledger.has(entry.tx_id)) return false;
    mem.ledger.set(entry.tx_id, { ...entry });
    return true;
  },
  async syncPending(limit) {
    const cfg = authConfig();
    if (storeKind(cfg) === 'turso') {
      await ensureTables(cfg);
      const out = await tursoExec(cfg,
        `SELECT tx_id, discord_id, delta, kind, detail, created_at
         FROM clean_ledger WHERE synced_at IS NULL ORDER BY created_at ASC LIMIT ?`, [limit]);
      const wout = await tursoExec(cfg, 'SELECT discord_id, name FROM clean_wallets', []);
      return {
        entries: out.rows.map((r) => ({
          tx_id: r[0], discord_id: r[1], delta: r[2], kind: r[3], detail: r[4], created_at: r[5],
        })),
        wallets: wout.rows.map((r) => ({ id: r[0], name: r[1] })),
      };
    }
    return {
      entries: [...mem.ledger.values()]
        .filter((e) => !e.synced_at)
        .sort((a, b) => a.created_at - b.created_at)
        .slice(0, limit).map((e) => ({ ...e })),
      wallets: [...mem.wallets.values()].map((w) => ({ id: w.discord_id, name: w.name })),
    };
  },
  async syncConfirm(users, ackTxIds) {
    const cfg = authConfig();
    const now = Date.now();
    if (storeKind(cfg) === 'turso') {
      await ensureTables(cfg);
      for (const u of users) {
        await tursoExec(cfg,
          `INSERT INTO clean_wallets (discord_id, name, confirmed_balance, last_sync_at, updated_at, balance_text)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(discord_id) DO UPDATE SET
             name = COALESCE(excluded.name, clean_wallets.name),
             confirmed_balance = excluded.confirmed_balance,
             balance_text = excluded.balance_text,
             last_sync_at = excluded.last_sync_at, updated_at = excluded.updated_at`,
          [u.id, u.name || null, u.balance, now, now, u.balanceText || null]);
      }
      for (const txId of ackTxIds) {
        await tursoExec(cfg,
          'UPDATE clean_ledger SET synced_at = ? WHERE tx_id = ? AND synced_at IS NULL', [now, txId]);
      }
      return;
    }
    for (const u of users) {
      let w = mem.wallets.get(u.id);
      if (!w) {
        w = { discord_id: u.id, name: u.name || '', confirmed_balance: null, last_sync_at: null };
        mem.wallets.set(u.id, w);
      }
      if (u.name) w.name = u.name;
      w.confirmed_balance = u.balance;
      w.balance_text = u.balanceText || null;
      w.last_sync_at = now;
    }
    for (const txId of ackTxIds) {
      const e = mem.ledger.get(txId);
      if (e && !e.synced_at) e.synced_at = now;
    }
  },
};

// 同一アカウントの取引を直列化（残高・素材チェックと記録の競合防止）
const accountLocks = new Map();
function withAccountLock(key, fn) {
  const prev = accountLocks.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  accountLocks.set(key, run.catch(() => {}));
  return run;
}

// 取引IDの冪等性: 成功結果を覚えて再送時はそのまま返す（素材・コイン二重消費なし）。
// Discordユーザーは台帳 result_json にも残るので再起動後も判定できる。
const txResults = new Map(); // txId -> {accountKey, kind, fingerprint, result}
async function txReplay(txId, accountKey, discordId, kind, fingerprint) {
  if (!txId) return null;
  const rec = txResults.get(txId);
  if (rec) {
    if (rec.accountKey !== accountKey || rec.kind !== kind || rec.fingerprint !== fingerprint) {
      return { conflict: true };
    }
    return { dup: { ...rec.result, duplicate: true } };
  }
  if (discordId) {
    const tx = await walletStore.getTx(txId).catch(() => null);
    if (tx) {
      if (tx.discord_id !== discordId || tx.kind !== kind) return { conflict: true };
      if (tx.result_json) {
        try {
          const result = JSON.parse(tx.result_json);
          if (result._txFingerprint !== undefined && result._txFingerprint !== fingerprint) {
            return { conflict: true };
          }
          const { _txFingerprint, ...rest } = result;
          return { dup: { ...rest, duplicate: true } };
        } catch (_) { return { conflict: true }; }
      }
      return { conflict: true };
    }
  }
  return null;
}
function txConflict(res) {
  return sendJson(res, 409, { ok: false, error: 'その取引IDはもう使われているよ。もう一度試してね' });
}

// プレイヤーの残高表示。Discordは確定+未同期、ゲストはローカル残高。
async function balanceView(player) {
  if (player.discordId) {
    const w = await walletStore.getWallet({ id: player.discordId, name: player.name });
    const pendingDelta = await walletStore.pendingDelta(player.discordId);
    const confirmed = (w.confirmed_balance === null || w.confirmed_balance === undefined)
      ? null : Number(w.confirmed_balance);
    return {
      balance: (confirmed || 0) + pendingDelta,
      balanceText: w.balance_text || null,
      pendingDelta,
      synced: confirmed !== null && pendingDelta === 0,
    };
  }
  return { balance: mem.guestCoins.get(player.accountKey) || 0, pendingDelta: 0, synced: false };
}
// コイン増減を記録する。Discordは台帳へ（Botが後で同期）、ゲストはローカル残高。
// result は冪等再送時に返す応答（台帳 result_json にも保存）。
async function applyCoins(player, delta, kind, detail, txId, result, fingerprint) {
  if (player.discordId) {
    const inserted = await walletStore.insertLedger({
      tx_id: txId, discord_id: player.discordId, delta, kind, detail,
      created_at: Date.now(), synced_at: null,
      result_json: result ? JSON.stringify({ ...result, _txFingerprint: fingerprint }) : null,
    });
    if (!inserted) return false;
  } else {
    mem.guestCoins.set(player.accountKey, (mem.guestCoins.get(player.accountKey) || 0) + delta);
  }
  return true;
}


// ================= ゲーム状態 =================
const players = new Map(); // id -> player
const clients = new Set(); // {res, playerId}
const matches = new Map(); // matchId -> match
const matchByCode = new Map(); // code -> matchId
const matchByAccount = new Map(); // accountKey -> matchId（lobby/playing のみ）

function playerByAccount(accountKey) {
  for (const p of players.values()) if (p.accountKey === accountKey) return p;
  return null;
}
function publicPlayer(p) {
  return {
    id: p.id, key: p.accountKey, discordId: p.discordId,
    name: p.name, color: p.color,
    level: p.profile.level, hat: p.profile.hat,
  };
}
function sendTo(playerId, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) {
    if (c.playerId !== playerId) continue;
    try { c.res.write(payload); } catch (_) { /* 切断済み */ }
  }
}
function broadcast(event, data, exceptId) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) {
    if (exceptId && c.playerId === exceptId) continue;
    try { c.res.write(payload); } catch (_) { /* 切断済み */ }
  }
}
function feed(text) { broadcast('feed', { text }); }
function saveSoon(p) {
  if (p.saveTimer) return;
  p.saveTimer = setTimeout(() => {
    p.saveTimer = null;
    saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
  }, 1500);
  if (p.saveTimer.unref) p.saveTimer.unref();
}
function gainXp(p, amount) {
  if (!p || amount <= 0) return false;
  const before = p.profile.level;
  p.profile.xp += Math.round(amount);
  p.profile.level = levelFromXp(p.profile.xp);
  saveSoon(p);
  return p.profile.level > before;
}

// ================= ダーツ得点計算（サーバー権威） =================
// 座標: ボード中心(0,0)、ダブル外周半径=1、x右・y上。
// 順序は上(20)から時計回り。半径比は標準ボード（直径340mm基準の比）。
const BOARD_ORDER = [20, 1, 18, 4, 13, 6, 10, 15, 2, 17, 3, 19, 7, 16, 8, 11, 14, 9, 12, 5];
const R_INNER_BULL = 0.0374; // 50点
const R_OUTER_BULL = 0.0935; // 25点
const R_TRIPLE_IN = 0.606;
const R_TRIPLE_OUT = 0.653;
const R_DOUBLE_IN = 0.953;
const R_DOUBLE_OUT = 1.0;
const CRICKET_NUMBERS = [20, 19, 18, 17, 16, 15, 25];

function scoreDart(x, y) {
  const r = Math.hypot(x, y);
  const dart = {
    x: Math.round(x * 10000) / 10000,
    y: Math.round(y * 10000) / 10000,
    score: 0, label: 'ミス', number: 0, mult: 0,
  };
  if (r <= R_INNER_BULL) {
    return { ...dart, score: 50, label: 'インブル', number: 25, mult: 2 };
  }
  if (r <= R_OUTER_BULL) {
    return { ...dart, score: 25, label: 'アウターブル', number: 25, mult: 1 };
  }
  if (r > R_DOUBLE_OUT) return dart;
  // 角度: 上を0度・時計回り正
  let deg = Math.atan2(x, y) * 180 / Math.PI;
  if (deg < 0) deg += 360;
  const idx = Math.floor(((deg + 9) % 360) / 18);
  const number = BOARD_ORDER[idx];
  let mult = 1;
  if (r >= R_TRIPLE_IN && r <= R_TRIPLE_OUT) mult = 3;
  else if (r >= R_DOUBLE_IN && r <= R_DOUBLE_OUT) mult = 2;
  const label = mult === 3 ? 'T' + number : mult === 2 ? 'D' + number : String(number);
  return { ...dart, score: number * mult, label, number, mult };
}
// 狙い座標（CPU用）: number/mult から中心座標を作る
function aimFor(number, mult) {
  if (number === 25) return { x: 0, y: 0 };
  const idx = BOARD_ORDER.indexOf(number);
  const deg = idx * 18 * Math.PI / 180;
  const r = mult === 3 ? (R_TRIPLE_IN + R_TRIPLE_OUT) / 2
    : mult === 2 ? (R_DOUBLE_IN + R_DOUBLE_OUT) / 2 : 0.8;
  return { x: r * Math.sin(deg), y: r * Math.cos(deg) };
}
function gauss(sigma) {
  if (!sigma) return 0;
  let u = 0;
  let v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
function landing(aimX, aimY, sigma) {
  return scoreDart(aimX + gauss(sigma), aimY + gauss(sigma));
}
// スワイプ投擲（照準なし）: ダーツを掴んで上へスワイプした軌跡そのものが狙い。
// startX/endX=スワイプ開始・終了位置の画面中央からの横ずれ（画面幅比、右が正）、
// speed=上向きスワイプ速度（画面高さ/秒）、drift=横速度（画面高さ/秒、右が正）。
// 横位置と横ずれで着弾の左右が、速度で上下が決まる（速いと高く、弱いと低く）。
// ばらつき（手ブレ相当の誤差）はサーバー側で入れるので、必中申告はできない。
const SWIPE_CENTER_SPEED = 1.9; // この速度で真ん中（ブル付近）に着弾
const SWIPE_MIN_SPEED = 0.85;   // これ未満は弱すぎて投げられない
function swipeLanding(swipe) {
  const clampNum = (v, a, b) => Math.max(a, Math.min(b, v));
  const startX = clampNum(Number(swipe.startX) || 0, -0.6, 0.6);
  const endX = clampNum(Number(swipe.endX) || 0, -0.6, 0.6);
  const speed = clampNum(Number(swipe.speed) || 0, 0, 3.4);
  const drift = clampNum(Number(swipe.drift) || 0, -2.5, 2.5);
  // 離した位置を重めに、開始位置も少し効かせる。横速度の分だけさらに流れる
  let x = (startX * 0.35 + endX * 0.65) * 1.75 + drift * 0.07;
  let y = (speed - SWIPE_CENTER_SPEED) * 1.05;
  const r = Math.hypot(x, y);
  if (r > 1.45) { x *= 1.45 / r; y *= 1.45 / r; }
  const sigma = SIGMA_OVERRIDE !== null ? SIGMA_OVERRIDE
    : Math.min(0.3, 0.042 + Math.abs(drift) * 0.035
      + Math.max(0, speed - 2.7) * 0.06 + Math.max(0, 1.1 - speed) * 0.03);
  return landing(x, y, sigma);
}

// ================= 試合 =================
function emptyMarks() {
  return { '20': 0, '19': 0, '18': 0, '17': 0, '16': 0, '15': 0, '25': 0 };
}
function newMatchPlayer(p) {
  const d = p.profile.darts;
  return {
    key: p.accountKey, discordId: p.discordId, name: p.name, color: p.color,
    level: p.profile.level, isCpu: false, cpuLevel: 0,
    remaining: 501, score: 0, points: 0, marks: emptyMarks(),
    dartsThrown: 0, turnDarts: [], lastTurn: [],
    skin: d.skin, flight: d.flight, board: d.board,
    turnStartRemaining: 501, lastThrowAt: 0,
  };
}
function newCpuPlayer(level) {
  const meta = CPU_LEVELS.find((c) => c.level === level) || CPU_LEVELS[0];
  return {
    key: 'cpu:' + level, discordId: null, name: `CPU（${meta.name}）`,
    color: '#9AAAB8', level: 1, isCpu: true, cpuLevel: level,
    remaining: 501, score: 0, points: 0, marks: emptyMarks(),
    dartsThrown: 0, turnDarts: [], lastTurn: [],
    skin: 'default', flight: 'default', board: 'classic',
    turnStartRemaining: 501, lastThrowAt: 0,
  };
}
function matchPlayerView(mp) {
  return {
    key: mp.key, name: mp.name, color: mp.color, level: mp.level,
    isCpu: mp.isCpu, cpuLevel: mp.cpuLevel,
    remaining: mp.remaining, score: mp.score, points: mp.points,
    marks: { ...mp.marks }, dartsThrown: mp.dartsThrown,
    turnDarts: mp.turnDarts.map((d) => ({ ...d })),
    lastTurn: mp.lastTurn.map((d) => ({ ...d })),
    skin: mp.skin, flight: mp.flight, board: mp.board,
  };
}
function currentPlayer(match) {
  return match.status === 'playing' ? (match.players[match.turnIdx] || null) : null;
}
function matchView(match) {
  if (!match) return null;
  const cur = currentPlayer(match);
  return {
    id: match.id, code: match.code, mode: match.mode, doubleOut: match.doubleOut,
    status: match.status, hostKey: match.hostKey,
    turnKey: cur ? cur.key : null,
    round: match.round,
    maxRounds: match.mode === 'countup' ? COUNTUP_ROUNDS : null,
    players: match.players.map(matchPlayerView),
    winnerKey: match.winnerKey || null,
    rewards: { ...match.rewards },
    startedAt: match.startedAt || null,
    cpuLevel: match.cpuLevel,
    isSolo: match.players.length === 1 && !match.players[0].isCpu,
  };
}
function activeMatchOf(accountKey) {
  const id = matchByAccount.get(accountKey);
  const match = id ? matches.get(id) : null;
  return match && match.status !== 'finished' ? match : null;
}
function broadcastMatch(match, exceptId) {
  const view = matchView(match);
  for (const mp of match.players) {
    if (mp.isCpu) continue;
    const p = playerByAccount(mp.key);
    if (p && p.id !== exceptId) sendTo(p.id, 'match', { match: view });
  }
}
function broadcastDart(match, mp, dart, exceptId) {
  const view = matchView(match);
  for (const other of match.players) {
    if (other.isCpu) continue;
    const p = playerByAccount(other.key);
    if (p && p.id !== exceptId) {
      sendTo(p.id, 'dart', {
        match: view, throwerKey: mp.key, throwerName: mp.name,
        dart: { ...dart }, cpu: mp.isCpu,
      });
    }
  }
}
function makeMatchCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  do {
    code = Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  } while (matchByCode.has(code));
  return code;
}
function createMatch(host, mode, doubleOut, cpuLevel) {
  const match = {
    id: crypto.randomUUID(), code: makeMatchCode(),
    mode, doubleOut: !!doubleOut, cpuLevel,
    status: 'lobby', hostKey: host.accountKey,
    players: [newMatchPlayer(host)],
    turnIdx: 0, round: 1, winnerKey: null, rewards: {},
    startedAt: null, createdAt: Date.now(),
    cpuTimer: null, rewarded: false, finishReason: null,
  };
  if (cpuLevel > 0) match.players.push(newCpuPlayer(cpuLevel));
  matches.set(match.id, match);
  matchByCode.set(match.code, match.id);
  matchByAccount.set(host.accountKey, match.id);
  host.matchId = match.id;
  // CPU対戦・カウントアップ単独は即開始、それ以外はロビーで待機
  if (cpuLevel > 0 || mode === 'countup') startMatch(match);
  return match;
}
function startMatch(match) {
  match.status = 'playing';
  match.startedAt = Date.now();
  match.round = 1;
  match.turnIdx = 0;
  for (const mp of match.players) {
    mp.turnStartRemaining = mp.remaining;
    mp.turnDarts = [];
  }
  broadcastMatch(match);
  scheduleCpu(match);
}

// 1ターンの実績（180・ハットトリック）を人間のプロフィールへ
function recordTurnAchievements(mp) {
  if (mp.isCpu || !mp.turnDarts.length) return;
  const p = playerByAccount(mp.key);
  const apply = (profile) => {
    const total = mp.turnDarts.reduce((s, d) => s + d.score, 0);
    if (mp.turnDarts.length === 3 && total === 180) profile.darts.oneEighties++;
    if (mp.turnDarts.length === 3 && mp.turnDarts.every((d) => d.number === 25)) {
      profile.darts.hatTricks++;
    }
  };
  if (p) {
    apply(p.profile);
    saveSoon(p);
  } else {
    loadProfile(mp.key, mp.discordId).then((profile) => {
      apply(profile);
      return saveProfile(mp.key, mp.discordId, mp.name, profile);
    }).catch(() => {});
  }
  const total = mp.turnDarts.reduce((s, d) => s + d.score, 0);
  if (mp.turnDarts.length === 3 && total === 180) feed(`🎯 ${mp.name} が180を出した！`);
  else if (mp.turnDarts.length === 3 && mp.turnDarts.every((d) => d.number === 25)) {
    feed(`🎩 ${mp.name} がハットトリック！`);
  }
}
function recordDartStats(mp, dart) {
  if (mp.isCpu) return;
  const p = playerByAccount(mp.key);
  const apply = (profile) => {
    profile.darts.dartsThrown++;
    if (dart.number === 25) profile.darts.bulls++;
  };
  if (p) {
    apply(p.profile);
    saveSoon(p);
  } else {
    loadProfile(mp.key, mp.discordId).then((profile) => {
      apply(profile);
      return saveProfile(mp.key, mp.discordId, mp.name, profile);
    }).catch(() => {});
  }
}

// ターン終了: turnDarts を lastTurn へ移し、次の人へ回す。
// カウントアップで全員8ラウンド終わったら試合終了（finishMatchを呼ぶ）。
async function endTurn(match, mp) {
  recordTurnAchievements(mp);
  mp.lastTurn = mp.turnDarts;
  mp.turnDarts = [];
  match.turnIdx++;
  if (match.turnIdx >= match.players.length) {
    match.turnIdx = 0;
    match.round++;
    if (match.mode === 'countup' && match.round > COUNTUP_ROUNDS) {
      match.round = COUNTUP_ROUNDS;
      const winner = [...match.players].sort((a, b) => b.score - a.score)[0];
      await finishMatch(match, winner ? winner.key : null, 'complete');
      return;
    }
  }
  const next = match.players[match.turnIdx];
  if (next) next.turnStartRemaining = next.remaining;
  scheduleCpu(match);
}

// 1投を試合へ適用する。戻り値: {bust, finished}
async function applyDart(match, mp, dart) {
  mp.turnDarts.push(dart);
  mp.dartsThrown++;
  recordDartStats(mp, dart);

  if (match.mode === '501') {
    const next = mp.remaining - dart.score;
    const isDouble = dart.mult === 2; // ダブル環・インブル
    const bust = next < 0 || next === 1 || (next === 0 && match.doubleOut && !isDouble);
    if (bust) {
      mp.remaining = mp.turnStartRemaining;
      await endTurn(match, mp);
      return { bust: true, finished: match.status === 'finished' };
    }
    mp.remaining = next;
    if (next === 0) {
      recordTurnAchievements(mp);
      mp.lastTurn = mp.turnDarts;
      mp.turnDarts = [];
      await finishMatch(match, mp.key, 'complete');
      return { bust: false, finished: true };
    }
  } else if (match.mode === 'cricket') {
    if (CRICKET_NUMBERS.includes(dart.number)) {
      const key = String(dart.number);
      const before = mp.marks[key];
      const added = dart.mult; // シングル1/ダブル2/トリプル3、アウターブル1/インブル2
      const excess = Math.max(0, before + added - 3);
      const opponentOpen = match.players.some((o) => o !== mp && o.marks[key] < 3);
      if (excess > 0 && opponentOpen) mp.points += excess * dart.number;
      mp.marks[key] = Math.min(3, before + added);
      const allClosed = (o) => CRICKET_NUMBERS.every((n) => o.marks[String(n)] >= 3);
      if (allClosed(mp) && match.players.every((o) => mp.points >= o.points)) {
        recordTurnAchievements(mp);
        mp.lastTurn = mp.turnDarts;
        mp.turnDarts = [];
        await finishMatch(match, mp.key, 'complete');
        return { bust: false, finished: true };
      }
      if (match.players.every(allClosed)) {
        const winner = [...match.players].sort((a, b) => b.points - a.points)[0];
        recordTurnAchievements(mp);
        mp.lastTurn = mp.turnDarts;
        mp.turnDarts = [];
        await finishMatch(match, winner.key, 'complete');
        return { bust: false, finished: true };
      }
    }
  } else if (match.mode === 'countup') {
    mp.score += dart.score;
  }

  if (mp.turnDarts.length >= 3) {
    await endTurn(match, mp);
    return { bust: false, finished: match.status === 'finished' };
  }
  return { bust: false, finished: false };
}

// ================= 報酬・試合終了 =================
// 参加費なし・報酬のみ（負けてもコインは減らない）。
// 時給換算で約4,500〜4,800上限目安になるよう各報酬を設定。
function rewardFor(match, mp) {
  if (mp.isCpu) return 0;
  const humans = match.players.filter((o) => !o.isCpu);
  const hasCpu = match.players.some((o) => o.isCpu);
  if (match.mode === 'countup') {
    if (humans.length === 1 && !hasCpu) {
      return Math.min(700, Math.round(mp.score * 0.7)); // 単独
    }
    // 対戦は順位で（CPU含む順位。CPUには付与しない）
    const rank = 1 + match.players.filter((o) => o.score > mp.score).length;
    return [400, 200, 120, 80][Math.min(rank, 4) - 1];
  }
  const won = match.winnerKey === mp.key;
  if (hasCpu) {
    if (!won) return 80;
    return { 1: 200, 2: 350, 3: 550 }[match.cpuLevel] || 200;
  }
  return won ? 400 : 100; // 友達対戦
}
async function grantReward(match, mp, amount) {
  // txId は試合ID+accountKey で冪等（再送・再実行で二重付与なし）
  const txId = match.id + ':' + mp.key;
  const fingerprint = 'darts_reward:' + match.id;
  await withAccountLock(mp.key, async () => {
    const replay = await txReplay(txId, mp.key, mp.discordId, 'darts_reward', fingerprint)
      .catch(() => null);
    if (replay && (replay.dup || replay.conflict)) return;
    const online = playerByAccount(mp.key);
    const profile = online ? online.profile : await loadProfile(mp.key, mp.discordId);
    const won = match.winnerKey === mp.key;
    const solo = match.mode === 'countup'
      && match.players.filter((o) => !o.isCpu).length === 1
      && !match.players.some((o) => o.isCpu);
    profile.darts.games++;
    if (!solo) {
      if (won) profile.darts.wins++;
      else profile.darts.losses++;
    }
    if (match.mode === 'countup') {
      profile.darts.bestCountUp = Math.max(profile.darts.bestCountUp, mp.score);
    }
    if (match.mode === '501' && won) {
      profile.darts.best501 = profile.darts.best501 === null
        ? mp.dartsThrown : Math.min(profile.darts.best501, mp.dartsThrown);
    }
    profile.totalEarned += amount;
    const xpGain = solo
      ? Math.max(10, Math.min(80, Math.round(mp.score / 10)))
      : (won ? 60 : 25);
    profile.xp += xpGain;
    profile.level = levelFromXp(profile.xp);
    mp.level = profile.level;
    const result = { ok: true, reward: amount, matchId: match.id };
    const applied = await applyCoins(
      { accountKey: mp.key, discordId: mp.discordId },
      amount, 'darts_reward',
      `ダーツ${match.mode === '501' ? '501' : match.mode === 'cricket' ? 'クリケット' : 'カウントアップ'}報酬`,
      txId, result, fingerprint);
    if (applied) {
      txResults.set(txId, {
        accountKey: mp.key, kind: 'darts_reward', fingerprint, result,
      });
    }
    await saveProfile(mp.key, mp.discordId, mp.name, profile).catch(() => {});
    if (online) {
      const view = await balanceView(online).catch(() => ({}));
      sendTo(online.id, 'profile', { profile: online.profile, player: publicPlayer(online), ...view });
    }
  });
}
async function finishMatch(match, winnerKey, reason) {
  if (match.status === 'finished') return;
  match.status = 'finished';
  match.winnerKey = winnerKey || null;
  match.finishReason = reason || 'complete';
  if (match.cpuTimer) { clearTimeout(match.cpuTimer); match.cpuTimer = null; }
  const noReward = reason === 'cpu-leave' || reason === 'abandoned';
  if (!match.rewarded && !noReward) {
    match.rewarded = true;
    for (const mp of match.players) {
      if (mp.isCpu) continue;
      // 離脱で終了した場合は勝者だけに報酬（離脱者には付与しない）
      if (reason === 'leave' && mp.key !== winnerKey) continue;
      const amount = reason === 'leave' && match.mode === 'countup'
        ? 400 : rewardFor(match, mp);
      match.rewards[mp.key] = amount;
      await grantReward(match, mp, amount).catch(() => {});
    }
  }
  for (const mp of match.players) {
    // matchByAccount は再戦（/api/match/start）のために残す。
    // activeMatchOf は finished を除外するので新規作成・合流は妨げない。
    const p = playerByAccount(mp.key);
    if (p && p.matchId === match.id) p.matchId = null;
  }
  broadcastMatch(match);
  const winner = match.players.find((mp) => mp.key === winnerKey);
  if (winner && reason === 'complete' && match.players.length > 1) {
    feed(`🏆 ${winner.name} がダーツ${match.mode === '501' ? '501' : match.mode === 'cricket' ? 'クリケット' : 'カウントアップ'}で勝利！`);
  }
  // 終了した試合はしばらく残してから掃除（コード再利用防止のため少し置く）
  const timer = setTimeout(() => {
    matches.delete(match.id);
    if (matchByCode.get(match.code) === match.id) matchByCode.delete(match.code);
    for (const mp of match.players) {
      if (matchByAccount.get(mp.key) === match.id) matchByAccount.delete(mp.key);
    }
  }, 10 * 60 * 1000);
  if (timer.unref) timer.unref();
}

// ================= CPU =================
function cpuAim(match, mp) {
  if (match.mode === 'countup') return aimFor(20, 3);
  if (match.mode === 'cricket') {
    for (const n of CRICKET_NUMBERS) {
      if (mp.marks[String(n)] < 3) return n === 25 ? { x: 0, y: 0 } : aimFor(n, 3);
    }
    // 全クローズ済みで得点が足りない時は、相手が開いている一番大きい数字で稼ぐ
    for (const n of CRICKET_NUMBERS) {
      if (match.players.some((o) => o !== mp && o.marks[String(n)] < 3)) {
        return n === 25 ? { x: 0, y: 0 } : aimFor(n, 3);
      }
    }
    return aimFor(20, 3);
  }
  // 501: 基本T20、残りが小さい時はチェックアウト狙い（簡易）
  const rem = mp.remaining;
  if (rem === 50) return { x: 0, y: 0 }; // インブル
  if (rem <= 40 && rem % 2 === 0) return aimFor(rem / 2, 2); // ダブルで上がり
  if (rem < 40 && rem % 2 === 1) return aimFor(1, 1); // 偶数に寄せる
  if (rem > 40 && rem <= 60) return aimFor(rem - 40, 1); // D20を残す
  if (rem === 61) return aimFor(19, 3); // 57引いて4残し
  if (rem === 63) return aimFor(13, 3); // 39引いて24残し
  return aimFor(20, 3);
}
function scheduleCpu(match) {
  if (match.status !== 'playing' || match.cpuTimer) return;
  const cur = currentPlayer(match);
  if (!cur || !cur.isCpu) return;
  match.cpuTimer = setTimeout(() => {
    match.cpuTimer = null;
    cpuThrow(match).catch(() => {});
  }, CPU_DELAY_MS);
  if (match.cpuTimer.unref) match.cpuTimer.unref();
}
async function cpuThrow(match) {
  if (match.status !== 'playing') return;
  const mp = currentPlayer(match);
  if (!mp || !mp.isCpu) return;
  const aim = cpuAim(match, mp);
  const dart = landing(aim.x, aim.y, CPU_SIGMA[mp.cpuLevel] || 0.1);
  const result = await applyDart(match, mp, dart);
  broadcastDart(match, mp, dart);
  if (match.status === 'finished') return;
  if (result.bust || mp.turnDarts.length === 0) {
    // ターン交代済み。次もCPUなら続ける（通常は人間へ）
    scheduleCpu(match);
  } else {
    scheduleCpu(match); // 同じターンの次の1投
  }
}

// 放置プレイヤー掃除・古い試合の整理
function tick() {
  const now = Date.now();
  for (const p of [...players.values()]) {
    if (now - p.lastSeen > 45000) removePlayer(p.id, 'timeout');
  }
  for (const match of [...matches.values()]) {
    if (match.status === 'lobby' && now - match.createdAt > 2 * 60 * 60 * 1000) {
      for (const mp of match.players) {
        if (matchByAccount.get(mp.key) === match.id) matchByAccount.delete(mp.key);
      }
      matches.delete(match.id);
      if (matchByCode.get(match.code) === match.id) matchByCode.delete(match.code);
    }
  }
}
setInterval(tick, 5000).unref();

function removePlayer(id, reason) {
  const p = players.get(id);
  if (!p) return;
  players.delete(id);
  broadcast('leave', { id, name: p.name, reason: reason || 'leave' });
  // 試合の席は保持（再接続で復帰できる）
}


// ================= HTTP =================
function authPlayer(body) {
  const p = players.get(body && body.id);
  if (!p || p.token !== body.token) return null;
  p.lastSeen = Date.now();
  return p;
}
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  try {
    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true, players: players.size,
        version: APP_VERSION, maintenance: maintenanceView(),
      });
    }

    // ---- ログイン状態・プロフィール ----
    if (req.method === 'GET' && pathname === '/api/me') {
      const cfg = authConfig();
      const user = cfg.configured ? sessionUser(req) : null;
      if (!user) {
        return sendJson(res, 200, {
          ok: true, configured: cfg.configured, user: null,
          profile: null, balance: 0, pendingDelta: 0, synced: false,
          version: APP_VERSION, maintenance: maintenanceView(),
        });
      }
      const profile = await loadProfile(user.id, user.id);
      const view = await balanceView({ discordId: user.id, accountKey: user.id, name: user.name });
      return sendJson(res, 200, {
        ok: true, configured: true, user, profile, ...view,
        version: APP_VERSION, maintenance: maintenanceView(),
      });
    }
    if (req.method === 'GET' && pathname === '/auth/discord') {
      const cfg = authConfig();
      if (!cfg.configured) return sendJson(res, 503, { ok: false, error: 'Discordログインは未設定です' });
      const { origin, secure } = requestOrigin(req);
      const state = crypto.randomBytes(24).toString('hex');
      const params = new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: origin + '/auth/discord/callback',
        response_type: 'code', scope: 'identify', state,
      });
      res.writeHead(302, {
        Location: 'https://discord.com/oauth2/authorize?' + params.toString(),
        'Set-Cookie': cookieHeader(STATE_COOKIE, state, 600, secure),
        'Cache-Control': 'no-store',
      });
      return res.end();
    }
    if (req.method === 'GET' && pathname === '/auth/discord/callback') {
      const cfg = authConfig();
      const { origin, secure } = requestOrigin(req);
      const fail = (reason) => {
        console.error('discord auth failed:', reason || 'unknown');
        res.writeHead(302, {
          Location: '/?auth=error&reason=' + encodeURIComponent(reason || 'unknown'),
          'Set-Cookie': cookieHeader(STATE_COOKIE, '', 0, secure),
          'Cache-Control': 'no-store',
        });
        return res.end();
      };
      if (!cfg.configured) return fail('config');
      const code = url.searchParams.get('code') || '';
      const state = url.searchParams.get('state') || '';
      const cookieState = parseCookies(req)[STATE_COOKIE] || '';
      const stateOk = state && cookieState && state.length === cookieState.length
        && crypto.timingSafeEqual(Buffer.from(state), Buffer.from(cookieState));
      if (!code || !stateOk) return fail('state');
      try {
        const discordUA = 'DiscordBot (https://yorimichi-clean.onrender.com, 1.0)';
        const redirectUri = origin + '/auth/discord/callback';
        // AUTH_RELAY_URL設定時はCloudflare Worker経由（429回避）、未設定時は直接Discordへ
        const exchangeCode = () => (cfg.relayUrl
          ? fetchWithTimeout(cfg.relayUrl + '/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': discordUA, 'x-relay-key': cfg.relayKey },
            body: JSON.stringify({ code, redirect_uri: redirectUri }),
          })
          : fetchWithTimeout('https://discord.com/api/v10/oauth2/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': discordUA },
            body: new URLSearchParams({
              client_id: cfg.clientId, client_secret: cfg.clientSecret,
              grant_type: 'authorization_code', code, redirect_uri: redirectUri,
            }).toString(),
          }));
        let tokenRes = await exchangeCode();
        if (tokenRes.status === 429) {
          const wait = Math.min(5000, Math.max(500, (Number(tokenRes.headers.get('retry-after')) || 1) * 1000));
          await new Promise((r) => setTimeout(r, wait));
          tokenRes = await exchangeCode();
        }
        if (!tokenRes.ok) return fail('token' + tokenRes.status);
        const tokenData = await tokenRes.json().catch(() => null);
        if (!tokenData || !tokenData.access_token) return fail('token');
        const meRes = cfg.relayUrl
          ? await fetchWithTimeout(cfg.relayUrl + '/me', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': discordUA, 'x-relay-key': cfg.relayKey },
            body: JSON.stringify({ access_token: tokenData.access_token }),
          })
          : await fetchWithTimeout('https://discord.com/api/v10/users/@me', {
            headers: { Authorization: 'Bearer ' + tokenData.access_token, 'User-Agent': discordUA },
          });
        if (!meRes.ok) return fail('user' + meRes.status);
        const me = await meRes.json().catch(() => null);
        if (!me || !/^\d{5,25}$/.test(String(me.id || ''))) return fail('user');
        const user = {
          id: String(me.id),
          name: sanitizeText(me.global_name || me.username || '', 32) || 'ゲスト',
        };
        if (storeKind(cfg) === 'turso') {
          await ensureTables(cfg);
          await tursoExec(cfg,
            `INSERT INTO clean_accounts (discord_id, name, save_json, updated_at)
             VALUES (?, ?, NULL, 0)
             ON CONFLICT(discord_id) DO UPDATE SET name = excluded.name`,
            [user.id, user.name]);
        }
        res.writeHead(302, {
          Location: '/?auth=ok',
          'Set-Cookie': [
            cookieHeader(SESSION_COOKIE, signSession(user, cfg.sessionSecret),
              Math.floor(SESSION_TTL_MS / 1000), secure),
            cookieHeader(STATE_COOKIE, '', 0, secure),
          ],
          'Cache-Control': 'no-store',
        });
        return res.end();
      } catch (err) {
        const em = String((err && err.message) || '');
        const m = /db http (\d+)/.exec(em);
        if (m) return fail('db' + m[1]);
        return fail(em.startsWith('db sql') ? 'db-sql' : 'db');
      }
    }
    if (req.method === 'POST' && pathname === '/auth/logout') {
      const { secure } = requestOrigin(req);
      res.setHeader('Set-Cookie', cookieHeader(SESSION_COOKIE, '', 0, secure));
      return sendJson(res, 200, { ok: true });
    }

    // ---- 管理: メンテナンスON/OFF（既存の管理キー方式を流用） ----
    if (pathname === '/api/admin/maintenance') {
      const adminKey = (process.env.CLEAN_ADMIN_KEY || '').trim();
      let authed = false;
      if (adminKey) {
        const given = Buffer.from(String(req.headers['x-admin-key'] || ''));
        const expect = Buffer.from(adminKey);
        authed = given.length === expect.length && crypto.timingSafeEqual(given, expect);
      }
      if (!authed && coinSyncAuth(req) === 'ok') authed = true;
      if (!authed) {
        const unconfigured = !adminKey && coinSyncAuth(req) === 'unconfigured';
        return sendJson(res, unconfigured ? 503 : 401,
          { ok: false, error: unconfigured ? '管理キーは未設定です' : 'unauthorized' });
      }
      if (req.method === 'GET') {
        return sendJson(res, 200, { ok: true, version: APP_VERSION, maintenance: maintenanceView() });
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        maintenance.on = !!body.on;
        if (typeof body.message === 'string') maintenance.message = sanitizeText(body.message, 120);
        broadcast('maintenance', { maintenance: maintenanceView(), version: APP_VERSION });
        return sendJson(res, 200, { ok: true, version: APP_VERSION, maintenance: maintenanceView() });
      }
      return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    }

    // ---- Botコイン同期 ----
    if (pathname.startsWith('/api/coin-sync')) {
      const auth = coinSyncAuth(req);
      if (auth === 'unconfigured') return sendJson(res, 503, { ok: false, error: 'コイン同期は未設定です' });
      if (auth !== 'ok') return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      if (req.method === 'GET' && pathname === '/api/coin-sync/pending') {
        const { entries, wallets } = await walletStore.syncPending(500);
        return sendJson(res, 200, {
          ok: true,
          entries: entries.map((e) => ({
            txId: e.tx_id, discordId: e.discord_id, delta: e.delta,
            kind: e.kind, detail: e.detail, at: e.created_at,
          })),
          wallets,
        });
      }
      if (req.method === 'POST' && pathname === '/api/coin-sync/confirm') {
        const body = await readBody(req, 256 * 1024);
        const users = (Array.isArray(body.users) ? body.users : []).slice(0, 200)
          .filter((u) => u && /^\d{5,25}$/.test(String(u.id || '')) && Number.isFinite(Number(u.balance)))
          .map((u) => ({
            id: String(u.id), name: sanitizeText(u.name, 32) || null,
            balance: Math.max(0, Math.floor(Number(u.balance))),
            balanceText: sanitizeText(u.balanceText, 40) || null,
          }));
        const ackTxIds = (Array.isArray(body.ackTxIds) ? body.ackTxIds : []).slice(0, 1000)
          .filter((x) => typeof x === 'string' && x.length <= 80);
        await walletStore.syncConfirm(users, ackTxIds);
        return sendJson(res, 200, { ok: true, users: users.length, acked: ackTxIds.length });
      }
      return sendJson(res, 404, { ok: false, error: 'not found' });
    }

    // ---- SSE ----
    if (req.method === 'GET' && pathname === '/api/events') {
      const id = url.searchParams.get('id');
      const token = url.searchParams.get('token');
      const p = players.get(id);
      if (!p || p.token !== token) return sendJson(res, 401, { error: 'unauthorized' });
      p.lastSeen = Date.now();
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
      });
      const match = activeMatchOf(p.accountKey);
      res.write(`event: init\ndata: ${JSON.stringify({
        players: [...players.values()].map(publicPlayer),
        match: matchView(match),
        version: APP_VERSION, maintenance: maintenanceView(),
        serverTime: Date.now(),
      })}\n\n`);
      const client = { res, playerId: id };
      clients.add(client);
      const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) { /* 切断済み */ } }, 25000);
      req.on('close', () => { clearInterval(ping); clients.delete(client); });
      return;
    }

    if (req.method === 'POST' && pathname.startsWith('/api/')) {
      const body = await readBody(req);

      if (pathname === '/api/join') {
        if (maintenance.on) {
          return sendJson(res, 503, {
            ok: false, maintenance: maintenanceView(), version: APP_VERSION,
            error: 'メンテナンス中です。しばらく待ってね',
          });
        }
        const cfg = authConfig();
        const session = cfg.configured ? sessionUser(req) : null;
        if (cfg.configured && !session) {
          return sendJson(res, 401, { ok: false, error: 'Discordログインが必要です' });
        }
        let name;
        if (session) name = sanitizeText(session.name, 32) || 'ゲスト';
        else {
          name = sanitizeText(body.name, 16);
          if (!name) return sendJson(res, 400, { ok: false, error: '名前を入れてね' });
        }
        const discordId = session ? session.id : null;
        const accountKey = discordId || ('guest:' + name);
        const joinColor = /^#[0-9a-fA-F]{6}$/.test(body.color || '') ? body.color : null;
        const profile = await loadProfile(accountKey, discordId, joinColor || COLORS[0]);
        if (joinColor) profile.color = joinColor;
        // CLEAN_START_COINS はテスト用（ゲストの初期残高のみ）
        if (!discordId && !mem.guestCoins.has(accountKey)) {
          const startCoins = Math.max(0, Math.floor(Number(process.env.CLEAN_START_COINS) || 0));
          if (startCoins) mem.guestCoins.set(accountKey, startCoins);
        }
        // 同じアカウントの既存プレイヤーは置き換え（試合の席は引き継ぐ）
        let old = null;
        for (const o of [...players.values()]) {
          if (o.accountKey === accountKey) { old = o; players.delete(o.id); }
        }
        const p = {
          id: crypto.randomUUID(),
          token: crypto.randomBytes(16).toString('hex'),
          accountKey, discordId, name, color: profile.color, profile,
          matchId: old ? old.matchId : null,
          lastSeen: Date.now(), lastChatAt: 0, saveTimer: null,
        };
        const match = activeMatchOf(accountKey);
        p.matchId = match ? match.id : null;
        if (match) {
          const mp = match.players.find((o) => o.key === accountKey);
          if (mp) { mp.name = name; mp.color = p.color; mp.level = profile.level; }
        }
        players.set(p.id, p);
        await saveProfile(accountKey, discordId, name, profile).catch(() => {});
        const view = await balanceView(p);
        broadcast('join', { player: publicPlayer(p) }, p.id);
        return sendJson(res, 200, {
          ok: true, id: p.id, token: p.token, accountKey: p.accountKey, player: publicPlayer(p),
          players: [...players.values()].map(publicPlayer),
          profile, ...view, catalog: CATALOG,
          isAdmin: isAdminPlayer(p),
          version: APP_VERSION, maintenance: maintenanceView(),
          match: matchView(match),
        });
      }

      const p = authPlayer(body);
      if (!p) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      if (maintenance.on && pathname !== '/api/heartbeat' && pathname !== '/api/leave') {
        return sendJson(res, 503, {
          ok: false, maintenance: maintenanceView(), version: APP_VERSION,
          error: 'メンテナンス中です。しばらく待ってね',
        });
      }

      if (pathname === '/api/chat') {
        const text = sanitizeText(body.text, 120);
        if (!text) return sendJson(res, 400, { ok: false, error: 'empty' });
        const now = Date.now();
        if (now - p.lastChatAt < 400) return sendJson(res, 429, { ok: false, error: 'too fast' });
        p.lastChatAt = now;
        broadcast('chat', { id: p.id, name: p.name, color: p.color, text, ts: now });
        return sendJson(res, 200, { ok: true });
      }
      if (pathname === '/api/heartbeat') {
        return sendJson(res, 200, {
          ok: true, playerIds: [...players.values()].map((o) => o.id),
          serverTime: Date.now(),
          version: APP_VERSION, maintenance: maintenanceView(),
          player: publicPlayer(p),
          match: matchView(activeMatchOf(p.accountKey)),
        });
      }
      if (pathname === '/api/leave') {
        removePlayer(p.id, 'leave');
        return sendJson(res, 200, { ok: true });
      }
      if (pathname === '/api/state') {
        const view = await balanceView(p);
        return sendJson(res, 200, {
          ok: true, player: publicPlayer(p),
          players: [...players.values()].map(publicPlayer),
          profile: p.profile, ...view, catalog: CATALOG,
          isAdmin: isAdminPlayer(p),
          match: matchView(activeMatchOf(p.accountKey)),
          version: APP_VERSION, maintenance: maintenanceView(),
        });
      }

      // ---- 試合作成 ----
      if (pathname === '/api/match/create') {
        const mode = ['501', 'cricket', 'countup'].includes(body.mode) ? body.mode : null;
        if (!mode) return sendJson(res, 400, { ok: false, error: 'そのルールはないよ' });
        const cpuLevel = [0, 1, 2, 3].includes(Number(body.cpuLevel)) ? Number(body.cpuLevel) : 0;
        if (activeMatchOf(p.accountKey)) {
          return sendJson(res, 409, { ok: false, error: 'すでに試合に入っているよ。先に抜けてね' });
        }
        const match = createMatch(p, mode, !!body.doubleOut, cpuLevel);
        return sendJson(res, 200, { ok: true, match: matchView(match) });
      }
      // ---- 招待コードで合流（ロビー・対戦中どちらも可、最大4人） ----
      if (pathname === '/api/match/join') {
        const code = String(body.code || '').trim().toUpperCase();
        const match = matches.get(matchByCode.get(code));
        if (!match || match.status === 'finished') {
          return sendJson(res, 404, { ok: false, error: 'その招待コードの試合はないよ' });
        }
        if (match.players.some((mp) => mp.key === p.accountKey)) {
          return sendJson(res, 200, { ok: true, match: matchView(match) });
        }
        if (activeMatchOf(p.accountKey)) {
          return sendJson(res, 409, { ok: false, error: 'すでに別の試合に入っているよ。先に抜けてね' });
        }
        if (match.cpuLevel > 0) {
          return sendJson(res, 409, { ok: false, error: 'CPU対戦には合流できないよ' });
        }
        if (match.players.length >= MATCH_MAX) {
          return sendJson(res, 409, { ok: false, error: `試合は最大${MATCH_MAX}人までだよ` });
        }
        // 途中合流は初期状態で末尾に追加
        match.players.push(newMatchPlayer(p));
        matchByAccount.set(p.accountKey, match.id);
        p.matchId = match.id;
        broadcastMatch(match);
        feed(`🎉 ${p.name} がダーツの試合に合流した！`);
        return sendJson(res, 200, { ok: true, match: matchView(match) });
      }
      // ---- 試合開始（ホストのみ） ----
      if (pathname === '/api/match/start') {
        // 終了済み試合への start は再戦（同じ参加者・設定で新しい試合ID）
        const match = matches.get(matchByAccount.get(p.accountKey)) || null;
        if (!match) return sendJson(res, 409, { ok: false, error: '試合に入っていないよ' });
        if (match.hostKey !== p.accountKey) {
          return sendJson(res, 403, { ok: false, error: '開始できるのはホストだけだよ' });
        }
        if (match.status === 'playing') {
          return sendJson(res, 409, { ok: false, error: 'もう始まっているよ' });
        }
        if (match.status === 'finished') {
          // オンラインの人間＋CPUだけ残して状態をリセット
          match.players = match.players.filter((mp) => mp.isCpu || playerByAccount(mp.key));
          for (const mp of match.players) {
            const fresh = mp.isCpu ? newCpuPlayer(mp.cpuLevel)
              : newMatchPlayer(playerByAccount(mp.key));
            Object.assign(mp, fresh);
          }
          matches.delete(match.id);
          match.id = crypto.randomUUID();
          match.winnerKey = null;
          match.rewards = {};
          match.rewarded = false;
          match.finishReason = null;
          matches.set(match.id, match);
          for (const mp of match.players) {
            if (mp.isCpu) continue;
            matchByAccount.set(mp.key, match.id);
            const mpPlayer = playerByAccount(mp.key);
            if (mpPlayer) mpPlayer.matchId = match.id;
          }
        }
        const min = match.mode === 'countup' ? 1 : 2;
        if (match.players.length < min) {
          return sendJson(res, 409, { ok: false, error: `あと${min - match.players.length}人必要だよ` });
        }
        startMatch(match);
        return sendJson(res, 200, { ok: true, match: matchView(match) });
      }
      // ---- 試合から抜ける ----
      if (pathname === '/api/match/leave') {
        const match = activeMatchOf(p.accountKey);
        if (!match) return sendJson(res, 200, { ok: true });
        const idx = match.players.findIndex((mp) => mp.key === p.accountKey);
        if (matchByAccount.get(p.accountKey) === match.id) matchByAccount.delete(p.accountKey);
        p.matchId = null;
        const hasCpu = match.players.some((mp) => mp.isCpu);
        if (match.status === 'playing' && hasCpu) {
          // CPU戦離脱は敗北扱いで報酬なし終了
          p.profile.darts.games++;
          p.profile.darts.losses++;
          saveSoon(p);
          await finishMatch(match, match.players.find((mp) => mp.isCpu).key, 'cpu-leave');
          return sendJson(res, 200, { ok: true });
        }
        if (idx >= 0) match.players.splice(idx, 1);
        if (!match.players.length) {
          await finishMatch(match, null, 'abandoned');
          return sendJson(res, 200, { ok: true });
        }
        if (match.hostKey === p.accountKey) match.hostKey = match.players[0].key;
        if (match.status === 'playing') {
          // 対戦中離脱はその人を除外。残り1人ならその人の勝利で終了
          if (match.players.length === 1) {
            await finishMatch(match, match.players[0].key, 'leave');
            return sendJson(res, 200, { ok: true });
          }
          if (idx < match.turnIdx) match.turnIdx--;
          else if (idx === match.turnIdx && match.turnIdx >= match.players.length) {
            match.turnIdx = 0;
            match.round++;
            if (match.mode === 'countup' && match.round > COUNTUP_ROUNDS) {
              match.round = COUNTUP_ROUNDS;
              const winner = [...match.players].sort((a, b) => b.score - a.score)[0];
              await finishMatch(match, winner.key, 'complete');
              return sendJson(res, 200, { ok: true });
            }
          }
          const cur = currentPlayer(match);
          if (cur && idx === match.turnIdx) cur.turnStartRemaining = cur.remaining;
          scheduleCpu(match);
        }
        broadcastMatch(match);
        return sendJson(res, 200, { ok: true });
      }
      // ---- 投擲（着弾はサーバー再計算） ----
      if (pathname === '/api/match/throw') {
        const match = activeMatchOf(p.accountKey);
        if (!match || match.status !== 'playing') {
          return sendJson(res, 409, { ok: false, error: '対戦中じゃないよ' });
        }
        const mp = currentPlayer(match);
        if (!mp || mp.key !== p.accountKey) {
          return sendJson(res, 409, { ok: false, error: 'いまはあなたのターンじゃないよ' });
        }
        const swipe = {
          startX: Number(body.swipeStartX),
          endX: Number(body.swipeEndX),
          speed: Number(body.swipeSpeed),
          drift: Number(body.swipeDrift),
        };
        if (!Object.values(swipe).every(Number.isFinite)) {
          return sendJson(res, 400, { ok: false, error: 'スワイプの軌跡を送ってね' });
        }
        if (swipe.speed < SWIPE_MIN_SPEED) {
          return sendJson(res, 400, { ok: false, error: 'スワイプが弱すぎるよ。もっと勢いよく投げてね' });
        }
        const now = Date.now();
        if (now - mp.lastThrowAt < THROW_INTERVAL_MS) {
          return sendJson(res, 429, { ok: false, error: '投げる間隔が短すぎるよ' });
        }
        mp.lastThrowAt = now;
        const dart = swipeLanding(swipe);
        const result = await applyDart(match, mp, dart);
        broadcastDart(match, mp, dart, p.id);
        if (match.status === 'finished') broadcastMatch(match, p.id);
        return sendJson(res, 200, {
          ok: true, dart, bust: result.bust, match: matchView(match),
        });
      }

      // ---- カスタマイズ購入（コイン・txId冪等。所有済みは装備切替） ----
      if (pathname === '/api/shop/buy') {
        const found = findShopItem(body.itemId, body.kind);
        if (!found) return sendJson(res, 400, { ok: false, error: 'その商品はないよ' });
        const { kind, item } = found;
        const txId = validTxId(body.txId);
        if (!txId) return sendJson(res, 400, { ok: false, error: 'txId が必要だよ' });
        const ownedKey = kind === 'skin' ? 'ownedSkins'
          : kind === 'flight' ? 'ownedFlights' : 'ownedBoards';
        const fingerprint = 'darts_shop:' + kind + ':' + item.id;
        const out = await withAccountLock(p.accountKey, async () => {
          const replay = await txReplay(txId, p.accountKey, p.discordId, 'darts_shop', fingerprint);
          if (replay && replay.conflict) return { status: 409, data: { ok: false, error: 'その取引IDはもう使われているよ。もう一度試してね' } };
          if (replay && replay.dup) return { status: 200, data: replay.dup };
          if (p.profile.darts[ownedKey].includes(item.id)) {
            // 所有済みは装備切替として扱う（課金なし）
            p.profile.darts[kind] = item.id;
            await saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
            syncMatchCustom(p);
            const view = await balanceView(p);
            return {
              status: 200,
              data: { ok: true, owned: true, itemId: item.id, kind, profile: p.profile, ...view },
            };
          }
          const before = await balanceView(p);
          if (before.balance < item.price) {
            return {
              status: 400,
              data: { ok: false, error: `コインが足りないよ（${before.balance}/${item.price}）`, ...before },
            };
          }
          p.profile.darts[ownedKey].push(item.id);
          p.profile.darts[kind] = item.id;
          const result = {
            ok: true, itemId: item.id, kind, price: item.price,
            profile: JSON.parse(JSON.stringify(p.profile)),
            balance: before.balance - item.price,
            pendingDelta: before.pendingDelta - (p.discordId ? item.price : 0),
          };
          const applied = await applyCoins(p, -item.price, 'darts_shop',
            `${item.name}を購入`, txId, result, fingerprint);
          if (!applied) return { status: 409, data: { ok: false, error: 'その取引IDはもう使われているよ。もう一度試してね' } };
          txResults.set(txId, { accountKey: p.accountKey, kind: 'darts_shop', fingerprint, result });
          await saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
          syncMatchCustom(p);
          return { status: 200, data: result };
        });
        return sendJson(res, out.status, out.data);
      }
      // ---- 装備切替（所有済みのみ・課金なし） ----
      if (pathname === '/api/darts/equip') {
        const kind = ['skin', 'flight', 'board'].includes(body.kind) ? body.kind : null;
        if (!kind) return sendJson(res, 400, { ok: false, error: 'kind は skin/flight/board だよ' });
        const found = findShopItem(body.itemId, kind);
        if (!found || found.kind !== kind) {
          return sendJson(res, 400, { ok: false, error: 'そのアイテムはないよ' });
        }
        const ownedKey = kind === 'skin' ? 'ownedSkins'
          : kind === 'flight' ? 'ownedFlights' : 'ownedBoards';
        if (!p.profile.darts[ownedKey].includes(found.item.id)) {
          return sendJson(res, 409, { ok: false, error: 'まだ持っていないよ。ショップで買ってね' });
        }
        p.profile.darts[kind] = found.item.id;
        await saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
        syncMatchCustom(p);
        return sendJson(res, 200, { ok: true, profile: p.profile });
      }

      return sendJson(res, 404, { ok: false, error: 'not found' });
    }

    // ---- 静的配信 ----
    if (req.method === 'GET') {
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const file = path.join(PUBLIC, rel);
      if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
      return fs.readFile(file, (err, data) => {
        if (err) {
          if (rel === 'index.html') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end('<!DOCTYPE html><html lang="ja"><meta charset="utf-8"><title>よりみちダーツ</title><body style="font-family:sans-serif;text-align:center;padding:40px">🎯 よりみちダーツ 準備中…</body></html>');
          }
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('not found');
        }
        const isIndex = rel === 'index.html';
        const out = isIndex
          ? Buffer.from(data.toString('utf8').split('__CLEAN_APP_VERSION__').join(APP_VERSION))
          : data;
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
          'Cache-Control': 'no-cache',
          'Content-Length': out.length,
        });
        return res.end(out);
      });
    }
    res.writeHead(405);
    return res.end();
  } catch (err) {
    console.error('request error:', String((err && err.message) || err).slice(0, 200));
    if (!res.headersSent) return sendJson(res, 500, { ok: false, error: 'サーバーエラー' });
    return res.end();
  }
});

// 装備変更を試合中の表示へ反映
function syncMatchCustom(p) {
  const match = activeMatchOf(p.accountKey);
  if (!match) return;
  const mp = match.players.find((o) => o.key === p.accountKey);
  if (!mp) return;
  mp.skin = p.profile.darts.skin;
  mp.flight = p.profile.darts.flight;
  mp.board = p.profile.darts.board;
  broadcastMatch(match);
}

if (require.main === module) {
  server.listen(PORT, () => console.log(`yorimichi-darts listening on http://localhost:${PORT}`));
}
module.exports = {
  server, players, matches, CATALOG, APP_VERSION, maintenance,
  normalizeProfile, defaultProfile, scoreDart, aimFor, BOARD_ORDER,
  swipeLanding, SWIPE_CENTER_SPEED, SWIPE_MIN_SPEED,
};
