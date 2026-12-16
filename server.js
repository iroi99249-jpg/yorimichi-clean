// よりみちクリーン - 3D清掃・修理ゲーム（依存ゼロNode.js >=18）
// 静的配信 + SSEマルチ + POST受信。Discordログイン設定済み環境では
// ログイン必須（名前はDiscord表示名固定）、未設定環境ではゲスト入室可。
// コイン残高の正本はDiscord Bot側 economy。ここではTursoに
// 「確定残高＋未同期台帳」を持ち、Botが /api/coin-sync/* で同期する。
// 道具強化はコインでは買えず、仕事で得る特殊素材（ねじ／きらめき）のみ。
// コインの使い道は衣装・見た目アイテムだけ。秘密情報はログ・応答に出さない。
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const RP = require('./rp');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const WORLD_RADIUS = 110;
const MAX_SPEED = 14; // ダッシュ上限 u/s
const JOB_TARGET_PER_DISTRICT = 7;
const REQUEST_MAX = 3;
const GAUGE_MAX = 100;
const GAUGE_BONUS_COINS = 200;
const COLORS = ['#55D6F5', '#FF8FAB', '#FFD166', '#8CE99A', '#B197FC', '#FFA94D', '#F1F3F5', '#63E6BE'];
// デプロイのたびに上げる。開いている古いページは heartbeat / health の
// version と比べて「アップデートしました。再読み込みしてください」を出す。
const APP_VERSION = process.env.CLEAN_APP_VERSION || '2026.12.16-4';
// 役職任命できる管理者（Discord ID）。環境変数で差し替え可（テスト用）。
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

// テスト・開発用の調整環境変数（本番では通常未設定）
function envNum(name, def) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : def;
}
const DURATION_SCALE = envNum('CLEAN_DURATION_SCALE', 1);
const SPEED_MULT = envNum('CLEAN_SPEED_MULT', 1);
const TICK_MS = envNum('CLEAN_TICK_MS', 5000);
// RP用の調整環境変数（テストで短縮する。本番では通常未設定）
const ROLE_COOLDOWN_MS = envNum('CLEAN_ROLE_COOLDOWN_MS', RP.ROLE_CHANGE_COOLDOWN_MS);
const WANTED_DECAY_MS = envNum('CLEAN_WANTED_DECAY_MS', RP.WANTED.decayMsPerStar);
const JAIL_MS_PER_STAR = envNum('CLEAN_JAIL_MS_PER_STAR', RP.WANTED.jailMsPerStar);
const JAIL_LABOR_MS = envNum('CLEAN_JAIL_LABOR_MS', 15000);
const NPC_TICK_MS = envNum('CLEAN_NPC_TICK_MS', 500);
const POLICE_NPC_SPEED = envNum('CLEAN_POLICE_NPC_SPEED', 11.5);
const POLICE_NPC_ON = !/^(0|off|false)$/i.test((process.env.CLEAN_POLICE_NPC || '').trim());
const POLICE_EVENT_INTERVAL_MS = envNum('CLEAN_POLICE_EVENT_INTERVAL_MS', 0);
const PATROL_INTERVAL_MS = envNum('CLEAN_PATROL_INTERVAL_MS', RP.POLICE.patrolIntervalMs);
const PICKPOCKET_COOLDOWN_MS = envNum('CLEAN_PICKPOCKET_COOLDOWN_MS', RP.CRIMES.pickpocket.cooldownMs);
function rpForceSuccess() { return /^(1|true|on)$/i.test((process.env.CLEAN_RP_FORCE_SUCCESS || '').trim()); }
function rpForceFail() { return /^(1|true|on)$/i.test((process.env.CLEAN_RP_FORCE_FAIL || '').trim()); }
function rpRoll(rate) {
  if (rpForceSuccess()) return true;
  if (rpForceFail()) return false;
  return Math.random() < rate;
}
function rpWitnessRoll(rate) {
  if (/^(1|true|on)$/i.test((process.env.CLEAN_RP_FORCE_WITNESS || '').trim())) return true;
  if (/^(1|true|on)$/i.test((process.env.CLEAN_RP_FORCE_NO_WITNESS || '').trim())) return false;
  if (rpForceFail()) return true;
  return Math.random() < rate;
}

// ================= カタログ =================
// 区画: 住宅街（北西）・商店街（北東）・公園（南西）・駅前（南東）。北は -z。
const DISTRICTS = [
  { id: 'residential', name: '住宅街', x: -55, z: -55, radius: 42, color: '#8CE99A' },
  { id: 'shopping', name: '商店街', x: 55, z: -55, radius: 42, color: '#FFD166' },
  { id: 'park', name: '公園', x: -55, z: 55, radius: 42, color: '#63E6BE' },
  { id: 'station', name: '駅前', x: 55, z: 55, radius: 42, color: '#55D6F5' },
];

// 仕事: category clean=清掃系（きらめき多め）/ repair=修理系（ねじ多め）。
// toolReq は「そのランクを作業できる最低の道具」表示用。実際の判定は
// 同カテゴリ道具の unlockRank 最大値 >= rank かどうか。
// 報酬はランク出現率（1:40% 2:30% 3:18% 4:9% 5:3%）込みで平均約60コイン。
const JOB_TYPES = [
  { type: 'trash', label: 'ゴミ拾い', icon: '🗑️', category: 'clean', rank: 1, rewardMin: 15, rewardMax: 35, durationSec: 6, mini: 'tap', toolReq: 'broom', levelReq: 1, xp: 5, gauge: 2, districts: ['residential', 'shopping', 'park', 'station'] },
  { type: 'weed', label: '草むしり', icon: '🌿', category: 'clean', rank: 1, rewardMin: 18, rewardMax: 38, durationSec: 7, mini: 'hold', toolReq: 'broom', levelReq: 1, xp: 5, gauge: 2, districts: ['residential', 'park'] },
  { type: 'bike', label: '自転車修理', icon: '🚲', category: 'repair', rank: 1, rewardMin: 20, rewardMax: 40, durationSec: 7, mini: 'timing', toolReq: 'screwdriver', levelReq: 1, xp: 6, gauge: 2, districts: ['residential', 'shopping', 'park', 'station'] },
  { type: 'fence', label: 'フェンス修理', icon: '🪵', category: 'repair', rank: 1, rewardMin: 18, rewardMax: 36, durationSec: 7, mini: 'hold', toolReq: 'screwdriver', levelReq: 1, xp: 5, gauge: 2, districts: ['residential', 'park'] },
  { type: 'window', label: '窓拭き', icon: '🪟', category: 'clean', rank: 2, rewardMin: 35, rewardMax: 65, durationSec: 9, mini: 'timing', toolReq: 'broom', levelReq: 1, xp: 9, gauge: 2, districts: ['residential', 'shopping', 'station'] },
  { type: 'drain', label: '側溝掃除', icon: '🌊', category: 'clean', rank: 2, rewardMin: 40, rewardMax: 70, durationSec: 10, mini: 'hold', toolReq: 'broom', levelReq: 1, xp: 10, gauge: 3, districts: ['residential', 'shopping', 'park', 'station'] },
  { type: 'bench', label: 'ベンチ修理', icon: '🪑', category: 'repair', rank: 2, rewardMin: 35, rewardMax: 65, durationSec: 9, mini: 'timing', toolReq: 'screwdriver', levelReq: 1, xp: 9, gauge: 2, districts: ['residential', 'shopping', 'park', 'station'] },
  { type: 'sign', label: '看板修理', icon: '🪧', category: 'repair', rank: 2, rewardMin: 40, rewardMax: 75, durationSec: 10, mini: 'timing', toolReq: 'screwdriver', levelReq: 1, xp: 11, gauge: 2, districts: ['shopping', 'station'] },
  { type: 'graffiti', label: '落書き消し', icon: '🎨', category: 'clean', rank: 3, rewardMin: 60, rewardMax: 105, durationSec: 12, mini: 'timing', toolReq: 'vacuum', levelReq: 3, xp: 15, gauge: 3, districts: ['shopping', 'station'] },
  { type: 'fountain', label: '噴水掃除', icon: '⛲', category: 'clean', rank: 3, rewardMin: 65, rewardMax: 110, durationSec: 13, mini: 'hold', toolReq: 'vacuum', levelReq: 3, xp: 16, gauge: 4, districts: ['park', 'station'] },
  { type: 'snow', label: '雪かき', icon: '❄️', category: 'clean', rank: 3, rewardMin: 55, rewardMax: 100, durationSec: 12, mini: 'tap', toolReq: 'vacuum', levelReq: 3, xp: 14, gauge: 3, districts: ['residential', 'station'] },
  { type: 'lamp', label: '街灯交換', icon: '💡', category: 'repair', rank: 3, rewardMin: 70, rewardMax: 120, durationSec: 12, mini: 'timing', toolReq: 'powertool', levelReq: 3, xp: 17, gauge: 3, districts: ['residential', 'shopping', 'park', 'station'] },
  { type: 'busstop', label: 'バス停修理', icon: '🚏', category: 'repair', rank: 3, rewardMin: 65, rewardMax: 115, durationSec: 13, mini: 'timing', toolReq: 'powertool', levelReq: 3, xp: 16, gauge: 3, districts: ['residential', 'station'] },
  { type: 'wallwash', label: '外壁洗浄', icon: '🏢', category: 'clean', rank: 4, rewardMin: 100, rewardMax: 170, durationSec: 15, mini: 'hold', toolReq: 'vacuum', levelReq: 5, xp: 24, gauge: 4, districts: ['shopping', 'station'] },
  { type: 'pipe', label: '水道管修理', icon: '🔧', category: 'repair', rank: 4, rewardMin: 110, rewardMax: 190, durationSec: 16, mini: 'timing', toolReq: 'powertool', levelReq: 5, xp: 28, gauge: 4, districts: ['residential', 'shopping', 'park', 'station'] },
  { type: 'highwindow', label: '高所窓拭き', icon: '🏙️', category: 'clean', rank: 5, rewardMin: 220, rewardMax: 420, durationSec: 18, mini: 'timing', toolReq: 'pressure', levelReq: 7, xp: 40, gauge: 4, districts: ['shopping', 'station'] },
  { type: 'elevator', label: 'エレベーター点検', icon: '🛗', category: 'repair', rank: 5, rewardMin: 260, rewardMax: 500, durationSec: 20, mini: 'timing', toolReq: 'protool', levelReq: 7, xp: 48, gauge: 4, districts: ['station'] },
];
const JOB_TYPE_MAP = new Map(JOB_TYPES.map((j) => [j.type, j]));
const RANK_WEIGHTS = [40, 30, 18, 9, 3]; // rank1..5

// 道具: price はコインではなく特殊素材コスト {screw: ねじ, sparkle: きらめき}。
// 初期道具は price 0/0 で最初から所有。speedPct はカテゴリ内最良品のみ加算。
const TOOLS = [
  { id: 'broom', name: 'ほうき', icon: '🧹', category: 'clean', price: { screw: 0, sparkle: 0 }, desc: '清掃の基本。ランク2まで作業できる', speedPct: 0, unlockRank: 2 },
  { id: 'vacuum', name: '掃除機', icon: '🌀', category: 'clean', price: { screw: 12, sparkle: 20 }, desc: '清掃ランク4まで解放・作業15%速い', speedPct: 15, unlockRank: 4 },
  { id: 'pressure', name: '高圧洗浄機', icon: '💦', category: 'clean', price: { screw: 30, sparkle: 60 }, desc: '清掃ランク5まで解放・作業30%速い', speedPct: 30, unlockRank: 5 },
  { id: 'screwdriver', name: 'ドライバー', icon: '🪛', category: 'repair', price: { screw: 0, sparkle: 0 }, desc: '修理の基本。ランク2まで作業できる', speedPct: 0, unlockRank: 2 },
  { id: 'powertool', name: '電動工具', icon: '🔩', category: 'repair', price: { screw: 25, sparkle: 8 }, desc: '修理ランク4まで解放・作業15%速い', speedPct: 15, unlockRank: 4 },
  { id: 'protool', name: 'プロ工具セット', icon: '🧰', category: 'repair', price: { screw: 70, sparkle: 25 }, desc: '修理ランク5まで解放・作業30%速い', speedPct: 30, unlockRank: 5 },
  { id: 'gloves', name: '手袋', icon: '🧤', category: 'gear', price: { screw: 0, sparkle: 0 }, desc: '作業の基本装備', speedPct: 0, unlockRank: 1 },
  { id: 'workwear', name: '作業服', icon: '🦺', category: 'gear', price: { screw: 8, sparkle: 12 }, desc: '全作業が10%速くなる', speedPct: 10, unlockRank: 1 },
  { id: 'progear', name: 'プロ装備', icon: '⛑️', category: 'gear', price: { screw: 25, sparkle: 40 }, desc: '全作業が20%速くなる', speedPct: 20, unlockRank: 1 },
];
const TOOL_MAP = new Map(TOOLS.map((t) => [t.id, t]));
const INITIAL_TOOLS = TOOLS.filter((t) => t.price.screw === 0 && t.price.sparkle === 0).map((t) => t.id);

// 衣装・見た目: こちらだけコインで買える（強化には使えない）。
const COSMETICS = [
  { id: 'color_mint', name: 'ミントカラー', icon: '🎨', price: 300, desc: '服の色をミントに変える', color: '#63E6BE' },
  { id: 'color_pink', name: 'さくらピンク', icon: '🌸', price: 300, desc: '服の色をさくらピンクに変える', color: '#FF8FAB' },
  { id: 'color_gold', name: 'ゴールド', icon: '✨', price: 1500, desc: '服の色をゴールドに変える', color: '#FFD166' },
  { id: 'hat_straw', name: '麦わら帽子', icon: '👒', price: 600, desc: '麦わら帽子をかぶる', hat: 'straw' },
  { id: 'hat_cap', name: 'キャップ', icon: '🧢', price: 800, desc: 'キャップをかぶる', hat: 'cap' },
  { id: 'hat_crown', name: '王冠', icon: '👑', price: 5000, desc: '王冠をかぶる', hat: 'crown' },
];
const COSMETIC_MAP = new Map(COSMETICS.map((c) => [c.id, c]));

// ================= 街RPスポット =================
// 実物の建物・人物として置く場所（マーカーなし）。クライアントは
// カタログの rpSpots を使って同じ場所にプロップを建てる。
const RP_SPOTS = {
  cafe: { x: 55, z: -45.5, district: 'shopping' },
  cafeTables: [
    { id: 'cafe1', x: 50, z: -48.5 }, { id: 'cafe2', x: 53, z: -42.5 },
    { id: 'cafe3', x: 57, z: -42.5 }, { id: 'cafe4', x: 60, z: -48.5 },
  ],
  depot: { x: -10, z: 13 },
  recipients: [
    { id: 'rec1', district: 'residential', houseX: -63, houseZ: -47, x: -60.2, z: -49.8, roof: '#C65D4E', color: '#C65D4E' },
    { id: 'rec2', district: 'residential', houseX: -47, houseZ: -63, x: -49.8, z: -60.2, roof: '#4E6B8A', color: '#4E6B8A' },
    { id: 'rec3', district: 'shopping', houseX: 40, houseZ: -46, x: 43, z: -48.5, roof: '#FF8FAB', color: '#FF8FAB' },
    { id: 'rec4', district: 'shopping', houseX: 70, houseZ: -46, x: 67, z: -48.5, roof: '#E8B93E', color: '#E8B93E' },
    { id: 'rec5', district: 'park', houseX: -63, houseZ: 47, x: -60.2, z: 49.8, roof: '#5C7A4E', color: '#5C7A4E' },
    { id: 'rec6', district: 'park', houseX: -47, houseZ: 63, x: -49.8, z: 60.2, roof: '#7A5A8C', color: '#7A5A8C' },
    { id: 'rec7', district: 'station', houseX: 63, houseZ: 47, x: 60.2, z: 49.8, roof: '#FFA94D', color: '#FFA94D' },
    { id: 'rec8', district: 'station', houseX: 47, houseZ: 63, x: 49.8, z: 60.2, roof: '#2A9D8F', color: '#2A9D8F' },
  ],
  burglaryHouses: [
    { id: 'house1', district: 'residential', houseX: -68, houseZ: -58, x: -64.5, z: -57 },
    { id: 'house2', district: 'residential', houseX: -58, houseZ: -68, x: -57, z: -64.5 },
    { id: 'house3', district: 'residential', houseX: -42, houseZ: -58, x: -45.5, z: -57 },
    { id: 'house4', district: 'residential', houseX: -58, houseZ: -42, x: -57, z: -45.5 },
  ],
  robberyShops: [
    { id: 'shop1', district: 'shopping', houseX: 43, houseZ: -58, x: 46.5, z: -57, sign: '🍞 パン屋' },
    { id: 'shop2', district: 'shopping', houseX: 55, houseZ: -68, x: 55, z: -64.5, sign: '🍰 ケーキ屋' },
    { id: 'shop3', district: 'shopping', houseX: 67, houseZ: -58, x: 63.5, z: -57, sign: '🍜 ラーメン' },
  ],
  fence: { x: 72, z: -42, district: 'shopping' },
  jail: { x: 40, z: 62, buildingX: 35, buildingZ: 67, releaseX: 45, releaseZ: 57, district: 'station' },
};
const RECIPIENT_MAP = new Map(RP_SPOTS.recipients.map((r) => [r.id, r]));
const BURGLARY_MAP = new Map(RP_SPOTS.burglaryHouses.map((r) => [r.id, r]));
const ROBBERY_MAP = new Map(RP_SPOTS.robberyShops.map((r) => [r.id, r]));
function districtById(id) { return DISTRICTS.find((d) => d.id === id) || DISTRICTS[0]; }

const CATALOG = {
  jobTypes: JOB_TYPES, tools: TOOLS, districts: DISTRICTS, cosmetics: COSMETICS,
  roles: RP.ROLES, cafeMenu: RP.CAFE_MENU, rpSpots: RP_SPOTS,
  crimes: {
    pickpocket: { label: RP.CRIMES.pickpocket.label, icon: RP.CRIMES.pickpocket.icon },
    burglary: { label: RP.CRIMES.burglary.label, icon: RP.CRIMES.burglary.icon },
    robbery: { label: RP.CRIMES.robbery.label, icon: RP.CRIMES.robbery.icon },
    fence: { label: RP.CRIMES.fence.label, icon: RP.CRIMES.fence.icon },
  },
};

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
function randInt(min, max) { return min + Math.floor(Math.random() * (max - min + 1)); }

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
  return m ? { screw: Number(m[1]), sparkle: Number(m[2]) } : { screw: 0, sparkle: 0 };
}
function defaultProfile(color) {
  // CLEAN_START_XP はテスト用（新規プロフィールのみ）
  const startXp = Math.max(0, Math.floor(Number(process.env.CLEAN_START_XP) || 0));
  return {
    level: levelFromXp(startXp), xp: startXp, totalJobs: 0, totalEarned: 0,
    tools: [...INITIAL_TOOLS], materials: startMaterials(),
    color: color || COLORS[0], cosmetics: [], hat: null,
    ...RP.rpProfileDefaults(),
  };
}
function normalizeProfile(raw, color) {
  const p = { ...defaultProfile(color), ...(raw && typeof raw === 'object' ? raw : {}) };
  p.xp = Math.max(0, Math.floor(Number(p.xp) || 0));
  p.level = levelFromXp(p.xp);
  p.totalJobs = Math.max(0, Math.floor(Number(p.totalJobs) || 0));
  p.totalEarned = Math.max(0, Math.floor(Number(p.totalEarned) || 0));
  p.tools = [...new Set([...INITIAL_TOOLS, ...(Array.isArray(p.tools) ? p.tools.filter((t) => TOOL_MAP.has(t)) : [])])];
  const mat = (p.materials && typeof p.materials === 'object') ? p.materials : {};
  p.materials = {
    screw: Math.max(0, Math.floor(Number(mat.screw) || 0)),
    sparkle: Math.max(0, Math.floor(Number(mat.sparkle) || 0)),
  };
  p.cosmetics = Array.isArray(p.cosmetics) ? p.cosmetics.filter((c) => COSMETIC_MAP.has(c)) : [];
  if (!/^#[0-9a-fA-F]{6}$/.test(p.color || '')) p.color = color || COLORS[0];
  if (!['straw', 'cap', 'crown'].includes(p.hat)) p.hat = null;
  RP.normalizeRpProfile(p); // 旧セーブ互換: RP追加キーはここで吸収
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
        `SELECT discord_id, name, confirmed_balance, last_sync_at
         FROM clean_wallets WHERE discord_id = ?`, [user.id]);
      const r = out.rows[0];
      return { discord_id: r[0], name: r[1], confirmed_balance: r[2], last_sync_at: r[3] };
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
          `INSERT INTO clean_wallets (discord_id, name, confirmed_balance, last_sync_at, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(discord_id) DO UPDATE SET
             name = COALESCE(excluded.name, clean_wallets.name),
             confirmed_balance = excluded.confirmed_balance,
             last_sync_at = excluded.last_sync_at, updated_at = excluded.updated_at`,
          [u.id, u.name || null, u.balance, now, now]);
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
const jobs = new Map(); // id -> job（依頼も isRequest:true で含む）
let gauge = Math.max(0, Math.min(GAUGE_MAX - 1, Math.floor(Number(process.env.CLEAN_GAUGE_START) || 0)));

function isJailed(p) { return !!(p && p.profile && p.profile.jailedUntil > Date.now()); }
function uniformColor(p) {
  const role = RP.ROLE_MAP.get(p.profile.role);
  return (role && role.uniform) || p.color;
}
function publicPlayer(p) {
  return {
    id: p.id, discordId: p.discordId, name: p.name, color: uniformColor(p), hat: p.profile.hat,
    x: p.x, z: p.z, ry: p.ry, moving: p.moving, running: p.running,
    level: p.profile.level,
    role: p.profile.role, wanted: p.profile.wanted, jailed: isJailed(p),
  };
}
function publicJob(j) {
  const t = JOB_TYPE_MAP.get(j.type);
  return {
    id: j.id, type: j.type, label: t.label, icon: t.icon, mini: t.mini,
    district: j.district, x: j.x, z: j.z, reward: j.reward, bonus: j.bonus || 0,
    rank: j.rank, expiresAt: j.expiresAt, claimedBy: j.claimedBy,
    isRequest: !!j.isRequest, acceptedBy: j.acceptedBy || null,
  };
}
function requestList() {
  return [...jobs.values()].filter((j) => j.isRequest).map(publicJob);
}
function jobList() { return [...jobs.values()].map(publicJob); }
function broadcast(event, data, exceptId) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) {
    if (exceptId && c.playerId === exceptId) continue;
    try { c.res.write(payload); } catch (_) { /* 切断済み */ }
  }
}
function feed(text) { broadcast('feed', { text }); }


// ================= 街RP: NPC・指名手配・逮捕 =================
const npcs = new Map(); // id -> npc（街の人・客・住人・買い取り屋・警察NPC・事件）
const houseCooldowns = new Map(); // burglary houseId -> until
const shopCooldowns = new Map(); // robbery shopId -> until
let policeEvent = null; // {id,x,z,district,reward,expiresAt,claimedBy,npcId}
let nextPoliceEventAt = Date.now() + (POLICE_EVENT_INTERVAL_MS || 60000);

function makeCafeOrder() {
  const r = Math.random();
  const n = r < 0.5 ? 1 : r < 0.85 ? 2 : 3;
  const order = [];
  for (let i = 0; i < n; i++) order.push(RP.CAFE_MENU[Math.floor(Math.random() * RP.CAFE_MENU.length)].id);
  return order;
}
function publicNpc(n) {
  return {
    id: n.id, kind: n.kind, name: n.name, color: n.color,
    x: Math.round(n.x * 100) / 100, z: Math.round(n.z * 100) / 100,
    ry: n.ry || 0, moving: !!n.moving, district: n.district || null,
    recipientId: n.recipientId || null,
    available: n.kind === 'customer' ? (!n.claimedBy && !n.respawnAt) : true,
  };
}
function npcList() { return [...npcs.values()].map(publicNpc); }
function broadcastNpcs(list) {
  broadcast('npc', { npcs: (list || [...npcs.values()]).map(publicNpc) });
}
function addNpc(n) { npcs.set(n.id, n); return n; }
(function initNpcs() {
  const folkColors = ['#FFD166', '#8CE99A', '#B197FC', '#FF8FAB', '#F1F3F5', '#FFA94D'];
  const homes = [
    { x: 0, z: 0, district: null }, { x: -55, z: -55, district: 'residential' },
    { x: 55, z: -55, district: 'shopping' }, { x: -55, z: 55, district: 'park' },
    { x: 55, z: 55, district: 'station' }, { x: 0, z: 0, district: null },
  ];
  homes.forEach((h, i) => {
    addNpc({
      id: 'folk' + (i + 1), kind: 'townsfolk', name: '街の人', color: folkColors[i],
      x: h.x + (i % 3 - 1) * 6, z: h.z + (i % 2 ? 5 : -5), ry: 0, moving: false,
      homeX: h.x, homeZ: h.z, district: h.district,
      targetX: h.x, targetZ: h.z, pauseUntil: Date.now() + i * 1500,
    });
  });
  for (const t of RP_SPOTS.cafeTables) {
    addNpc({
      id: t.id, kind: 'customer', name: 'お客さん',
      color: folkColors[Math.floor(Math.random() * folkColors.length)],
      x: t.x, z: t.z, ry: Math.atan2(RP_SPOTS.cafe.x - t.x, RP_SPOTS.cafe.z - t.z),
      moving: false, district: 'shopping', order: makeCafeOrder(),
      claimedBy: null, claimExpiresAt: 0, respawnAt: 0,
    });
  }
  for (const r of RP_SPOTS.recipients) {
    addNpc({
      id: 'npc-' + r.id, kind: 'recipient', name: '住人', color: r.color,
      x: r.x, z: r.z, ry: Math.atan2(r.houseX - r.x, r.houseZ - r.z) + Math.PI,
      moving: false, district: r.district, recipientId: r.id,
    });
  }
  addNpc({
    id: 'fence-buyer', kind: 'fence', name: '買い取り屋', color: '#343A40',
    x: RP_SPOTS.fence.x, z: RP_SPOTS.fence.z, ry: -0.8, moving: false, district: 'shopping',
  });
})();

function rpState(p) {
  return {
    role: p.profile.role, wanted: p.profile.wanted,
    jailed: isJailed(p), jailedUntil: p.profile.jailedUntil || 0,
    delivery: p.profile.delivery || null,
    stolenCount: p.profile.stolenItems.length,
    stolenValue: p.profile.stolenItems.reduce((sum, i) => sum + (i.value || 0), 0),
    patrolDistricts: p.patrolDistricts ? [...p.patrolDistricts] : [],
    isAdmin: isAdminPlayer(p),
    serverTime: Date.now(),
  };
}
function publicPoliceEvent() {
  if (!policeEvent) return null;
  return {
    id: policeEvent.id, x: policeEvent.x, z: policeEvent.z,
    district: policeEvent.district, expiresAt: policeEvent.expiresAt,
    claimedBy: policeEvent.claimedBy,
  };
}
// ★の時間減衰（10分で1）。変わったら保存して全員へ知らせる。
function refreshWanted(p) {
  if (!p.profile.wanted) return false;
  const d = RP.decayWanted(p.profile.wanted, p.profile.wantedUpdatedAt, Date.now(), WANTED_DECAY_MS);
  if (d.stars === p.profile.wanted) return false;
  p.profile.wanted = d.stars;
  p.profile.wantedUpdatedAt = d.updatedAt;
  saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
  broadcast('join', { player: publicPlayer(p) });
  broadcast('rp', { kind: 'wanted', playerId: p.id, stars: d.stars, reason: 'decay' });
  return true;
}
function addStars(p, delta, reason) {
  refreshWanted(p);
  const before = p.profile.wanted;
  p.profile.wanted = RP.addWanted(p.profile.wanted, delta);
  p.profile.wantedUpdatedAt = Date.now();
  saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
  broadcast('join', { player: publicPlayer(p) });
  broadcast('rp', { kind: 'wanted', playerId: p.id, stars: p.profile.wanted, reason });
  return p.profile.wanted - before;
}
function spawnPoliceNpc(target, nearSpot) {
  if (!POLICE_NPC_ON) return null;
  const existing = [...npcs.values()].filter((n) => n.kind === 'police');
  if (existing.some((n) => n.targetPlayerId === target.id)) return null;
  if (existing.length >= 3) return null;
  const spot = nearSpot || { x: RP_SPOTS.jail.releaseX, z: RP_SPOTS.jail.releaseZ };
  const npc = addNpc({
    id: 'police-npc-' + crypto.randomBytes(4).toString('hex'),
    kind: 'police', name: '警察', color: '#4DABF7',
    x: spot.x, z: spot.z, ry: 0, moving: true, district: null,
    targetPlayerId: target.id,
  });
  broadcastNpcs([npc]);
  return npc;
}
// 逮捕の確定。呼び出し側でロックを取ること（コイン・罰金の競合防止）。
async function arrestPlayer(target, policePlayer, by) {
  refreshWanted(target);
  if (isJailed(target) || target.profile.wanted < 1) return null;
  const stars = target.profile.wanted;
  const before = await balanceView(target);
  const fine = RP.fineFor(stars, before.balance);
  const jailMs = RP.jailMsFor(stars, JAIL_MS_PER_STAR);
  const confiscated = target.profile.stolenItems.length;
  target.profile.stolenItems = [];
  target.profile.wanted = 0;
  target.profile.wantedUpdatedAt = Date.now();
  target.profile.jailedUntil = Date.now() + jailMs;
  target.profile.crimeStats.jailed += 1;
  target.profile.delivery = null;
  target.rpSession = null;
  target.currentJobId = null;
  target.x = RP_SPOTS.jail.x; target.z = RP_SPOTS.jail.z;
  target.moving = false; target.running = false;
  let reward = 0;
  if (fine > 0) {
    await applyCoins(target, -fine, 'fine', `罰金（★${stars}）`,
      'fine:' + Date.now() + ':' + crypto.randomBytes(4).toString('hex'), null, null);
  }
  if (policePlayer) {
    reward = RP.arrestReward(stars);
    policePlayer.profile.crimeStats.arrests += 1;
    policePlayer.profile.totalEarned += reward;
    policePlayer.profile.xp += 15;
    policePlayer.profile.level = levelFromXp(policePlayer.profile.xp);
    await applyCoins(policePlayer, reward, 'arrest', `逮捕（★${stars}）`,
      'arrest:' + Date.now() + ':' + crypto.randomBytes(4).toString('hex'), null, null);
    await saveProfile(policePlayer.accountKey, policePlayer.discordId, policePlayer.name, policePlayer.profile).catch(() => {});
  }
  await saveProfile(target.accountKey, target.discordId, target.name, target.profile).catch(() => {});
  // 追っていた警察NPCは引き上げる
  for (const n of [...npcs.values()]) {
    if (n.kind === 'police' && n.targetPlayerId === target.id) {
      npcs.delete(n.id);
      broadcast('npc', { remove: n.id });
    }
  }
  broadcast('join', { player: publicPlayer(target) });
  broadcast('rp', {
    kind: 'arrest', targetId: target.id, policeId: policePlayer ? policePlayer.id : null,
    by: by || (policePlayer ? 'player' : 'npc'),
    stars, fine, jailMs, confiscated, reward,
    x: target.x, z: target.z, jailedUntil: target.profile.jailedUntil,
  });
  feed(`🚔 ${target.name} が逮捕されたよ（★${stars}・罰金${fine}コイン）`);
  return { stars, fine, jailMs, confiscated, reward };
}
function releaseFromJail(p) {
  p.profile.jailedUntil = 0;
  p.x = RP_SPOTS.jail.releaseX; p.z = RP_SPOTS.jail.releaseZ;
  p.moving = false; p.running = false;
  saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
  broadcast('join', { player: publicPlayer(p) });
  broadcast('rp', { kind: 'release', playerId: p.id, x: p.x, z: p.z });
}
function spawnPoliceEvent() {
  if (policeEvent) return;
  const d = DISTRICTS[Math.floor(Math.random() * DISTRICTS.length)];
  const x = d.x + randInt(-8, 8), z = d.z + randInt(-8, 8);
  const npc = addNpc({
    id: 'thief-' + crypto.randomBytes(4).toString('hex'),
    kind: 'thief', name: '怪しい人', color: '#495057',
    x, z, ry: Math.random() * 6.28, moving: false, district: d.id,
  });
  policeEvent = {
    id: 'event-' + crypto.randomBytes(4).toString('hex'),
    x, z, district: d.id, npcId: npc.id,
    reward: randInt(RP.POLICE.npcEventRewardMin, RP.POLICE.npcEventRewardMax),
    expiresAt: Date.now() + 150 * 1000, claimedBy: null, claimExpiresAt: 0,
  };
  broadcastNpcs([npc]);
  broadcast('rp', { kind: 'policeEvent', event: publicPoliceEvent() });
  feed(`🚨 ${d.name}で事件発生！警察の人は駆けつけてね`);
}
function clearPoliceEvent() {
  if (!policeEvent) return;
  const npc = npcs.get(policeEvent.npcId);
  if (npc) { npcs.delete(npc.id); broadcast('npc', { remove: npc.id }); }
  policeEvent = null;
  nextPoliceEventAt = Date.now()
    + (POLICE_EVENT_INTERVAL_MS || randInt(210 * 1000, 270 * 1000));
  broadcast('rp', { kind: 'policeEvent', event: null });
}
// NPCの移動・警察NPCの追跡・客の補充・事件の湧き
let lastNpcTickAt = Date.now();
function npcTick() {
  const now = Date.now();
  const dt = Math.min(2, Math.max(0.05, (now - lastNpcTickAt) / 1000));
  lastNpcTickAt = now;
  const moved = [];
  for (const n of [...npcs.values()]) {
    if (n.kind === 'townsfolk') {
      if (now < n.pauseUntil) { if (n.moving) { n.moving = false; moved.push(n); } continue; }
      const dx = n.targetX - n.x, dz = n.targetZ - n.z;
      const dist = Math.hypot(dx, dz);
      if (dist < 0.6) {
        n.moving = false;
        n.pauseUntil = now + randInt(2000, 7000);
        const a = Math.random() * Math.PI * 2;
        const r = 4 + Math.random() * 16;
        n.targetX = Math.max(-104, Math.min(104, n.homeX + Math.cos(a) * r));
        n.targetZ = Math.max(-104, Math.min(104, n.homeZ + Math.sin(a) * r));
        moved.push(n);
      } else {
        const step = Math.min(dist, 2.4 * dt);
        n.x += dx / dist * step; n.z += dz / dist * step;
        n.ry = Math.atan2(dx, dz); n.moving = true;
        moved.push(n);
      }
    } else if (n.kind === 'customer') {
      if (n.claimedBy && n.claimExpiresAt && now > n.claimExpiresAt) {
        n.claimedBy = null; n.claimExpiresAt = 0; moved.push(n);
      }
      if (n.respawnAt && now >= n.respawnAt) {
        n.respawnAt = 0; n.order = makeCafeOrder(); moved.push(n);
      }
    } else if (n.kind === 'police') {
      const target = players.get(n.targetPlayerId);
      if (!target || isJailed(target) || target.profile.wanted < 3) {
        npcs.delete(n.id);
        broadcast('npc', { remove: n.id });
        continue;
      }
      const dx = target.x - n.x, dz = target.z - n.z;
      const dist = Math.hypot(dx, dz);
      if (dist <= 2.1) {
        withAccountLock('__rp_global__', () => arrestPlayer(target, null, 'npc')).catch(() => {});
        npcs.delete(n.id);
        broadcast('npc', { remove: n.id });
        continue;
      }
      const step = Math.min(dist, POLICE_NPC_SPEED * dt);
      n.x += dx / dist * step; n.z += dz / dist * step;
      n.ry = Math.atan2(dx, dz); n.moving = true;
      moved.push(n);
    }
  }
  // ★3以上のプレイヤーには警察NPCが向かう
  for (const p of players.values()) {
    if (p.profile.wanted >= 3 && !isJailed(p)) spawnPoliceNpc(p);
  }
  if (!policeEvent && now >= nextPoliceEventAt) spawnPoliceEvent();
  if (policeEvent) {
    if (policeEvent.claimedBy && policeEvent.claimExpiresAt && now > policeEvent.claimExpiresAt) {
      policeEvent.claimedBy = null; policeEvent.claimExpiresAt = 0;
      broadcast('rp', { kind: 'policeEvent', event: publicPoliceEvent() });
    }
    if (now > policeEvent.expiresAt && !policeEvent.claimedBy) clearPoliceEvent();
  }
  if (moved.length) broadcastNpcs(moved);
}
setInterval(npcTick, NPC_TICK_MS).unref();

function pickRank() {
  let r = Math.random() * RANK_WEIGHTS.reduce((a, b) => a + b, 0);
  for (let i = 0; i < RANK_WEIGHTS.length; i++) { r -= RANK_WEIGHTS[i]; if (r < 0) return i + 1; }
  return 1;
}
function pickJobType(districtId, minRank, exactRank) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const rank = exactRank || Math.max(minRank || 1, pickRank());
    const cands = JOB_TYPES.filter((t) => t.rank === rank && t.districts.includes(districtId));
    if (cands.length) return cands[Math.floor(Math.random() * cands.length)];
  }
  const cands = JOB_TYPES.filter((t) => t.districts.includes(districtId));
  return cands[Math.floor(Math.random() * cands.length)];
}
function spawnJob(district, isRequest) {
  // CLEAN_REQUEST_RANK はテスト用に依頼ランクを固定する
  const reqRank = isRequest ? Math.floor(Number(process.env.CLEAN_REQUEST_RANK) || 0) : 0;
  const t = pickJobType(district.id, isRequest ? 2 : 1, reqRank >= 1 && reqRank <= 5 ? reqRank : 0);
  const angle = Math.random() * Math.PI * 2;
  const dist = Math.sqrt(Math.random()) * (district.radius - 4);
  let x = district.x + Math.cos(angle) * dist;
  let z = district.z + Math.sin(angle) * dist;
  const r = Math.hypot(x, z);
  if (r > WORLD_RADIUS - 3) { x *= (WORLD_RADIUS - 3) / r; z *= (WORLD_RADIUS - 3) / r; }
  const base = randInt(t.rewardMin, t.rewardMax);
  const now = Date.now();
  const job = {
    id: crypto.randomBytes(6).toString('hex'),
    type: t.type, district: district.id,
    x: Math.round(x * 10) / 10, z: Math.round(z * 10) / 10,
    // 依頼は通常の約2.5倍（reward=2倍 + bonus=0.5倍）
    reward: isRequest ? base * 2 : base,
    bonus: isRequest ? Math.round(base * 0.5) : 0,
    rank: t.rank,
    expiresAt: now + (isRequest ? 10 * 60 * 1000 : randInt(8, 12) * 60 * 1000),
    claimedBy: null, claimExpiresAt: 0,
    isRequest: !!isRequest, acceptedBy: null, acceptExpiresAt: 0,
    createdAt: now,
  };
  jobs.set(job.id, job);
  broadcast('job', { action: 'spawn', job: publicJob(job) });
  if (isRequest) {
    broadcast('request', { action: 'spawn', request: publicJob(job) });
    feed(`📋 ${district.name}に高額依頼「${t.label}」が来たよ！（${job.reward + job.bonus}コイン）`);
  }
  return job;
}
function refillJobs() {
  for (const d of DISTRICTS) {
    let count = [...jobs.values()].filter((j) => !j.isRequest && j.district === d.id).length;
    while (count < JOB_TARGET_PER_DISTRICT) { spawnJob(d, false); count++; }
  }
}
function spawnRequest() {
  if (requestList().length >= REQUEST_MAX) return;
  const d = DISTRICTS[Math.floor(Math.random() * DISTRICTS.length)];
  spawnJob(d, true);
}
function removeJob(job, action, by) {
  jobs.delete(job.id);
  broadcast('job', { action, job: publicJob(job), by: by || null });
  if (job.isRequest) broadcast('request', { action, request: publicJob(job) });
}

// 素材ドロップ: 清掃系はきらめき多め、修理系はねじ多め。高ランク・依頼ほど多い。
function materialDrop(jobType, isRequest) {
  const rank = jobType.rank;
  const main = rank + randInt(0, rank);
  const sub = randInt(0, Math.ceil(rank / 2));
  let screw = jobType.category === 'repair' ? main : sub;
  let sparkle = jobType.category === 'clean' ? main : sub;
  if (isRequest) { screw *= 2; sparkle *= 2; }
  return { screw, sparkle };
}
function bestUnlockRank(profile, category) {
  let best = 0;
  for (const id of profile.tools) {
    const t = TOOL_MAP.get(id);
    if (t && t.category === category) best = Math.max(best, t.unlockRank);
  }
  return best;
}
function speedPct(profile) {
  let total = 0;
  for (const category of ['clean', 'repair', 'gear']) {
    let best = 0;
    for (const id of profile.tools) {
      const t = TOOL_MAP.get(id);
      if (t && t.category === category) best = Math.max(best, t.speedPct);
    }
    total += best;
  }
  return Math.min(50, total);
}
function jobDurationMs(jobType, profile) {
  const ms = jobType.durationSec * 1000 * (1 - speedPct(profile) / 100) * DURATION_SCALE;
  return Math.max(300, Math.round(ms));
}

// 作業チケット: 作業開始時に署名付きで発行し、完了送信がデプロイ再起動や
// メンテナンスで失敗しても、再入室後に同じtxIdで再送して確定できる。
// 秘密は既存の環境変数から派生させる（値は出さない）。
function ticketSecret() {
  const base = process.env.SESSION_SECRET || process.env.DISCORD_CLIENT_SECRET
    || process.env.COIN_SYNC_SECRET || '';
  if (base) return crypto.createHash('sha256').update('clean-work-ticket:' + base).digest('hex');
  if (!ticketSecret._boot) ticketSecret._boot = crypto.randomBytes(32).toString('hex');
  return ticketSecret._boot;
}
function signWorkTicket(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', ticketSecret()).update(body).digest('base64url');
  return body + '.' + sig;
}
function verifyWorkTicket(token) {
  if (!token || typeof token !== 'string' || token.length > 2000) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const expect = crypto.createHmac('sha256', ticketSecret()).update(body).digest('base64url');
  const a = Buffer.from(token.slice(dot + 1)); const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const d = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!d || d.v !== 1 || !JOB_TYPE_MAP.has(d.type)) return null;
    if (!Number.isFinite(d.reward) || d.reward < 0 || d.reward > 100000) return null;
    if (!Number.isFinite(d.exp) || d.exp <= Date.now()) return null;
    if (!Number.isFinite(d.startedAt) || !Number.isFinite(d.durationMs)) return null;
    return d;
  } catch (_) { return null; }
}

function removePlayer(id, reason) {
  const p = players.get(id);
  if (!p) return;
  players.delete(id);
  // 作業中ジョブのロックと受注中の依頼を解放
  for (const j of jobs.values()) {
    if (j.claimedBy === id) {
      j.claimedBy = null; j.claimExpiresAt = 0;
      broadcast('job', { action: 'claim', job: publicJob(j) });
    }
    if (j.isRequest && j.acceptedBy === id) {
      j.acceptedBy = null; j.acceptExpiresAt = 0;
      broadcast('request', { action: 'release', request: publicJob(j) });
    }
  }
  for (const n of npcs.values()) {
    if (n.claimedBy === id) { n.claimedBy = null; n.claimExpiresAt = 0; }
  }
  if (policeEvent && policeEvent.claimedBy === id) {
    policeEvent.claimedBy = null; policeEvent.claimExpiresAt = 0;
    broadcast('rp', { kind: 'policeEvent', event: publicPoliceEvent() });
  }
  broadcast('leave', { id, name: p.name, reason: reason || 'leave' });
}

// 定期処理: 期限切れ・ロック解放・補充・放置掃除
function tick() {
  const now = Date.now();
  for (const job of [...jobs.values()]) {
    if (job.claimedBy && job.claimExpiresAt && now > job.claimExpiresAt) {
      const worker = players.get(job.claimedBy);
      if (worker && worker.currentJobId === job.id) worker.currentJobId = null;
      job.claimedBy = null; job.claimExpiresAt = 0;
      broadcast('job', { action: 'claim', job: publicJob(job) });
    }
    if (job.isRequest && job.acceptedBy && job.acceptExpiresAt && now > job.acceptExpiresAt
        && job.claimedBy !== job.acceptedBy) {
      job.acceptedBy = null; job.acceptExpiresAt = 0;
      broadcast('request', { action: 'release', request: publicJob(job) });
    }
    if (now > job.expiresAt && !job.claimedBy) removeJob(job, 'expire');
  }
  refillJobs();
  for (const p of [...players.values()]) {
    if (now - p.lastSeen > 45000) { removePlayer(p.id, 'timeout'); continue; }
    refreshWanted(p);
    if (p.profile.jailedUntil && p.profile.jailedUntil <= now) releaseFromJail(p);
    // 警察の巡回給料: 期間内に3区画以上回っていたら支払う
    if (p.profile.role === 'police' && !isJailed(p)
        && p.patrolSince && now - p.patrolSince >= PATROL_INTERVAL_MS
        && p.patrolDistricts && p.patrolDistricts.size >= 3) {
      p.patrolDistricts.clear();
      p.patrolSince = now;
      p.profile.totalEarned += RP.POLICE.patrolPay;
      withAccountLock(p.accountKey, async () => {
        await applyCoins(p, RP.POLICE.patrolPay, 'patrol', '警察の巡回給料',
          'patrol:' + now + ':' + crypto.randomBytes(4).toString('hex'), null, null);
        await saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
        broadcast('rp', { kind: 'patrolPay', playerId: p.id, reward: RP.POLICE.patrolPay });
      }).catch(() => {});
    }
  }
}
setInterval(tick, TICK_MS).unref();
// 依頼掲示板: 3〜5分ごとに1件（最大3件）。起動時に1件置いておく。
(function requestLoop() {
  const interval = envNum('CLEAN_REQUEST_INTERVAL_MS', 0)
    || randInt(3 * 60 * 1000, 5 * 60 * 1000);
  setTimeout(() => { spawnRequest(); requestLoop(); }, interval).unref();
})();
refillJobs();
spawnRequest();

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
      res.write(`event: init\ndata: ${JSON.stringify({
        players: [...players.values()].map(publicPlayer),
        jobs: jobList(), gauge, requests: requestList(), serverTime: Date.now(),
        npcs: npcList(), policeEvent: publicPoliceEvent(),
        version: APP_VERSION, maintenance: maintenanceView(),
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
        // 刑期・配達の期限切れ整理、★減衰
        if (profile.jailedUntil && profile.jailedUntil <= Date.now()) profile.jailedUntil = 0;
        if (profile.delivery && Date.now() - profile.delivery.startedAt > 10 * 60 * 1000) {
          profile.delivery = null;
        }
        if (profile.wanted) {
          const d = RP.decayWanted(profile.wanted, profile.wantedUpdatedAt, Date.now(), WANTED_DECAY_MS);
          profile.wanted = d.stars; profile.wantedUpdatedAt = d.updatedAt;
        }
        // 同じアカウントの既存プレイヤーは置き換え（位置を引き継ぐ）
        let spawn = null;
        for (const old of [...players.values()]) {
          if (old.accountKey === accountKey) { spawn = { x: old.x, z: old.z }; removePlayer(old.id, 'rejoin'); }
        }
        const angle = Math.random() * Math.PI * 2;
        const p = {
          id: crypto.randomUUID(),
          token: crypto.randomBytes(16).toString('hex'),
          accountKey, discordId, name, color: profile.color, profile,
          x: profile.jailedUntil > Date.now() ? RP_SPOTS.jail.x
            : spawn ? spawn.x : Math.cos(angle) * 4,
          z: profile.jailedUntil > Date.now() ? RP_SPOTS.jail.z
            : spawn ? spawn.z : Math.sin(angle) * 4,
          ry: 0, moving: false, running: false,
          lastSeen: Date.now(), lastMoveAt: Date.now(), lastChatAt: 0,
          currentJobId: null, workStartedAt: 0, workDurationMs: 0,
          rpSession: null, lastPickpocketAt: 0, lastFenceAt: 0, lastJailLaborAt: 0,
          patrolDistricts: new Set(), patrolSince: Date.now(),
        };
        players.set(p.id, p);
        await saveProfile(accountKey, discordId, name, profile).catch(() => {});
        const view = await balanceView(p);
        broadcast('join', { player: publicPlayer(p) }, p.id);
        return sendJson(res, 200, {
          ok: true, id: p.id, token: p.token, player: publicPlayer(p),
          players: [...players.values()].map(publicPlayer),
          jobs: jobList(), gauge, requests: requestList(),
          profile, ...view, catalog: CATALOG, serverTime: Date.now(),
          rp: rpState(p), npcs: npcList(), policeEvent: publicPoliceEvent(),
          isAdmin: isAdminPlayer(p),
          version: APP_VERSION, maintenance: maintenanceView(),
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

      if (pathname === '/api/move') {
        const now = Date.now();
        const dt = Math.min(2, Math.max(0, (now - p.lastMoveAt) / 1000));
        // 荷物を持っている間は少し遅い（配達の速さボーナスと釣り合い）
        const speedCap = p.profile.delivery ? 9 : MAX_SPEED;
        const allowance = speedCap * SPEED_MULT * dt + 1.5;
        let nx = Number(body.x); let nz = Number(body.z);
        if (!Number.isFinite(nx)) nx = p.x;
        if (!Number.isFinite(nz)) nz = p.z;
        const dx = nx - p.x; const dz = nz - p.z;
        const dist = Math.hypot(dx, dz);
        if (dist > allowance && dist > 0) {
          nx = p.x + dx * (allowance / dist);
          nz = p.z + dz * (allowance / dist);
        }
        const r = Math.hypot(nx, nz);
        if (r > WORLD_RADIUS) { nx *= WORLD_RADIUS / r; nz *= WORLD_RADIUS / r; }
        // 収監中は刑務所の範囲から出られない
        if (isJailed(p)) {
          const jx = nx - RP_SPOTS.jail.x, jz = nz - RP_SPOTS.jail.z;
          const jd = Math.hypot(jx, jz);
          if (jd > 6) { nx = RP_SPOTS.jail.x + jx / jd * 6; nz = RP_SPOTS.jail.z + jz / jd * 6; }
        }
        p.x = Math.round(nx * 100) / 100;
        p.z = Math.round(nz * 100) / 100;
        // 警察の巡回: 入った区画を記録
        if (p.profile.role === 'police' && !isJailed(p)) {
          for (const d of DISTRICTS) {
            if (Math.hypot(p.x - d.x, p.z - d.z) <= d.radius) p.patrolDistricts.add(d.id);
          }
        }
        if (Number.isFinite(Number(body.ry))) p.ry = Number(body.ry);
        p.moving = !!body.moving;
        p.running = !!body.running;
        p.lastMoveAt = now;
        broadcast('move', { player: publicPlayer(p) }, p.id);
        return sendJson(res, 200, { ok: true, x: p.x, z: p.z });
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
        refreshWanted(p);
        if (p.profile.jailedUntil && p.profile.jailedUntil <= Date.now()) releaseFromJail(p);
        return sendJson(res, 200, {
          ok: true, playerIds: [...players.keys()], serverTime: Date.now(),
          version: APP_VERSION, maintenance: maintenanceView(),
          rp: rpState(p), player: publicPlayer(p),
        });
      }
      if (pathname === '/api/leave') {
        removePlayer(p.id, 'leave');
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/request/accept') {
        const job = jobs.get(body.requestId);
        if (!job || !job.isRequest) return sendJson(res, 404, { ok: false, error: 'その依頼はもうないよ' });
        if (job.acceptedBy && job.acceptedBy !== p.id) {
          return sendJson(res, 409, { ok: false, error: '他の人が受注中だよ' });
        }
        job.acceptedBy = p.id;
        job.acceptExpiresAt = Date.now() + 10 * 60 * 1000;
        job.expiresAt = Math.max(job.expiresAt, job.acceptExpiresAt);
        broadcast('request', { action: 'accept', request: publicJob(job) });
        return sendJson(res, 200, { ok: true, request: publicJob(job), job: publicJob(job) });
      }

      if (pathname === '/api/job/start') {
        if (isJailed(p)) {
          return sendJson(res, 409, { ok: false, error: '刑務所にいる間は仕事できないよ。清掃作業で刑期を短くしよう' });
        }
        const job = jobs.get(body.jobId);
        if (!job) return sendJson(res, 404, { ok: false, error: 'その仕事はもうないよ' });
        const t = JOB_TYPE_MAP.get(job.type);
        if (job.isRequest && job.acceptedBy !== p.id) {
          return sendJson(res, 409, { ok: false, error: '先に依頼を受注してね' });
        }
        if (job.claimedBy && job.claimedBy !== p.id) {
          return sendJson(res, 409, { ok: false, error: '他の人が作業中だよ' });
        }
        if (p.currentJobId && p.currentJobId !== job.id) {
          return sendJson(res, 409, { ok: false, error: 'いまの仕事を終えてからにしてね' });
        }
        if (Math.hypot(p.x - job.x, p.z - job.z) > 6) {
          return sendJson(res, 400, { ok: false, error: '仕事の場所まで近づいてね' });
        }
        if (p.profile.level < t.levelReq) {
          return sendJson(res, 409, { ok: false, error: `Lv${t.levelReq}から作業できるよ` });
        }
        if (bestUnlockRank(p.profile, t.category) < t.rank) {
          const need = TOOL_MAP.get(t.toolReq);
          return sendJson(res, 409, {
            ok: false,
            error: `ランク${t.rank}の仕事には「${need ? need.name : '上位の道具'}」級の道具がいるよ（素材で強化）`,
          });
        }
        job.claimedBy = p.id;
        job.claimExpiresAt = Date.now() + 90 * 1000;
        p.currentJobId = job.id;
        p.workStartedAt = Date.now();
        p.workDurationMs = jobDurationMs(t, p.profile);
        broadcast('job', { action: 'claim', job: publicJob(job), by: p.id });
        const ticket = signWorkTicket({
          v: 1, jobId: job.id, type: job.type, reward: job.reward, bonus: job.bonus || 0,
          isRequest: !!job.isRequest, district: job.district,
          accountKey: p.accountKey, discordId: p.discordId,
          startedAt: p.workStartedAt, durationMs: p.workDurationMs,
          exp: Date.now() + 30 * 60 * 1000,
        });
        return sendJson(res, 200, {
          ok: true, job: publicJob(job), durationMs: p.workDurationMs, mini: t.mini, ticket,
        });
      }

      if (pathname === '/api/job/complete') {
        const txId = validTxId(body.txId) || ('job:' + crypto.randomBytes(8).toString('hex'));
        const fingerprint = 'job:' + String(body.jobId || '');
        const out = await withAccountLock(p.accountKey, async () => {
          const replay = await txReplay(txId, p.accountKey, p.discordId, 'job', fingerprint);
          if (replay && replay.dup) return { status: 200, data: replay.dup };
          if (replay) return { status: 409, data: { ok: false, error: 'その取引IDはもう使われているよ。もう一度試してね' } };
          let job = jobs.get(body.jobId);
          const claimed = job && p.currentJobId === job.id && job.claimedBy === p.id;
          let ticket = null;
          if (!claimed) {
            // デプロイ再起動・再入室でロックが消えた場合の救済:
            // 作業開始時に発行した署名チケットがあれば完了を受け付ける。
            ticket = verifyWorkTicket(body.ticket);
            if (!ticket || ticket.jobId !== String(body.jobId || '')
                || ticket.accountKey !== p.accountKey
                || (ticket.discordId || null) !== (p.discordId || null)) {
              return { status: 409, data: { ok: false, error: '作業中の仕事じゃないよ' } };
            }
            if (Date.now() - ticket.startedAt < ticket.durationMs * 0.8) {
              return { status: 400, data: { ok: false, error: 'まだ作業が終わってないよ' } };
            }
            if (!job) {
              job = {
                id: ticket.jobId, type: ticket.type, district: ticket.district,
                x: p.x, z: p.z, reward: ticket.reward, bonus: ticket.bonus || 0,
                rank: JOB_TYPE_MAP.get(ticket.type).rank,
                expiresAt: ticket.exp, claimedBy: p.id,
                isRequest: !!ticket.isRequest, acceptedBy: p.id,
              };
            }
          }
          const t = JOB_TYPE_MAP.get(job.type);
          if (claimed) {
            const elapsed = Date.now() - p.workStartedAt;
            if (elapsed < p.workDurationMs * 0.8) {
              return { status: 400, data: { ok: false, error: 'まだ作業が終わってないよ' } };
            }
            if (Math.hypot(p.x - job.x, p.z - job.z) > 10) {
              return { status: 400, data: { ok: false, error: '仕事の場所から離れすぎだよ' } };
            }
          }
          const baseReward = job.reward + (job.bonus || 0);
          const reward = RP.applyRoleBonus(baseReward, p.profile, t);
          const roleBonus = reward - baseReward;
          const materials = materialDrop(t, job.isRequest);
          const matPlus = RP.roleJobBonus(p.profile, t).materialPlus;
          if (matPlus) {
            if (t.category === 'clean') materials.sparkle += matPlus;
            else materials.screw += matPlus;
          }
          const gaugeAfter = gauge + t.gauge;
          const gaugeFull = gaugeAfter >= GAUGE_MAX;
          const before = await balanceView(p);
          const newProfile = JSON.parse(JSON.stringify(p.profile));
          newProfile.materials.screw += materials.screw;
          newProfile.materials.sparkle += materials.sparkle;
          if (gaugeFull) { newProfile.materials.screw += 2; newProfile.materials.sparkle += 2; }
          newProfile.xp += t.xp;
          newProfile.level = levelFromXp(newProfile.xp);
          newProfile.totalJobs += 1;
          newProfile.totalEarned += reward + (gaugeFull ? GAUGE_BONUS_COINS : 0);
          const coinGain = reward + (gaugeFull ? GAUGE_BONUS_COINS : 0);
          const result = {
            ok: true, reward, roleBonus, xp: t.xp, xpGained: t.xp, totalXp: newProfile.xp,
            level: newProfile.level, levelUp: newProfile.level > p.profile.level,
            gauge: gaugeFull ? 0 : gaugeAfter, gaugeBonus: gaugeFull,
            materials, profile: newProfile,
            balance: before.balance + coinGain,
            pendingDelta: before.pendingDelta + (p.discordId ? coinGain : 0),
            synced: false, txId,
          };
          const detail = job.isRequest ? `依頼「${t.label}」` : t.label;
          const inserted = await applyCoins(p, reward, 'job', detail, txId, result, fingerprint);
          if (!inserted) return { status: 409, data: { ok: false, error: 'その取引IDはもう使われているよ。もう一度試してね' } };
          // 確定: プロフィール・ジョブ・ゲージ
          p.profile = newProfile;
          p.currentJobId = null;
          const wasRequest = job.isRequest;
          if (jobs.has(job.id)) removeJob(job, 'done', p.id);
          gauge = gaugeFull ? 0 : gaugeAfter;
          broadcast('gauge', gaugeFull ? { value: 0, bonus: GAUGE_BONUS_COINS } : { value: gauge });
          if (gaugeFull) {
            const bonusTx = 'gauge:' + Date.now() + ':';
            await applyCoins(p, GAUGE_BONUS_COINS, 'gauge_bonus', 'きれいさゲージ満タンボーナス',
              bonusTx + (p.discordId || p.accountKey), null, null);
            for (const other of [...players.values()]) {
              if (other.id === p.id) continue;
              await withAccountLock(other.accountKey, async () => {
                other.profile.materials.screw += 2;
                other.profile.materials.sparkle += 2;
                other.profile.totalEarned += GAUGE_BONUS_COINS;
                await applyCoins(other, GAUGE_BONUS_COINS, 'gauge_bonus', 'きれいさゲージ満タンボーナス',
                  bonusTx + (other.discordId || other.accountKey), null, null);
                await saveProfile(other.accountKey, other.discordId, other.name, other.profile).catch(() => {});
              });
            }
            feed(`✨ 街がピカピカ！オンライン全員に${GAUGE_BONUS_COINS}コイン＋素材ボーナス！`);
          }
          await saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
          txResults.set(txId, { accountKey: p.accountKey, kind: 'job', fingerprint, result });
          refillJobs();
          if (result.levelUp) feed(`🎉 ${p.name} が Lv${result.level} になったよ！`);
          else if (wasRequest || t.rank >= 4) feed(`🧹 ${p.name} が「${t.label}」を完了（${reward}コイン）`);
          return { status: 200, data: result };
        });
        return sendJson(res, out.status, out.data);
      }

      if (pathname === '/api/tool/buy') {
        // 道具強化は特殊素材のみ。コイン残高は一切減らさず、台帳にも記録しない。
        const txId = validTxId(body.txId) || ('tool:' + crypto.randomBytes(8).toString('hex'));
        const fingerprint = 'tool:' + String(body.toolId || '');
        const out = await withAccountLock(p.accountKey, async () => {
          const replay = await txReplay(txId, p.accountKey, p.discordId, 'tool', fingerprint);
          if (replay && replay.dup) return { status: 200, data: replay.dup };
          if (replay) return { status: 409, data: { ok: false, error: 'その取引IDはもう使われているよ。もう一度試してね' } };
          const tool = TOOL_MAP.get(body.toolId);
          if (!tool) return { status: 404, data: { ok: false, error: 'その道具はないよ' } };
          const view = await balanceView(p);
          if (p.profile.tools.includes(tool.id)) {
            const result = { ok: true, alreadyOwned: true, profile: p.profile, ...view, txId };
            txResults.set(txId, { accountKey: p.accountKey, kind: 'tool', fingerprint, result });
            return { status: 200, data: result };
          }
          const mat = p.profile.materials;
          if (mat.screw < tool.price.screw || mat.sparkle < tool.price.sparkle) {
            return {
              status: 400,
              data: {
                ok: false,
                error: `素材が足りないよ（ねじ ${mat.screw}/${tool.price.screw}・きらめき ${mat.sparkle}/${tool.price.sparkle}）`,
                profile: p.profile, ...view,
              },
            };
          }
          mat.screw -= tool.price.screw;
          mat.sparkle -= tool.price.sparkle;
          p.profile.tools.push(tool.id);
          await saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
          const result = { ok: true, profile: p.profile, ...view, txId };
          txResults.set(txId, { accountKey: p.accountKey, kind: 'tool', fingerprint, result });
          feed(`🛠️ ${p.name} が「${tool.name}」を手に入れたよ！`);
          return { status: 200, data: result };
        });
        return sendJson(res, out.status, out.data);
      }

      if (pathname === '/api/cosmetic/buy') {
        // 衣装・見た目はコインで買える（強化には使えない）。
        const txId = validTxId(body.txId) || ('cosmetic:' + crypto.randomBytes(8).toString('hex'));
        const fingerprint = 'cosmetic:' + String(body.cosmeticId || '');
        const out = await withAccountLock(p.accountKey, async () => {
          const replay = await txReplay(txId, p.accountKey, p.discordId, 'cosmetic', fingerprint);
          if (replay && replay.dup) return { status: 200, data: replay.dup };
          if (replay) return { status: 409, data: { ok: false, error: 'その取引IDはもう使われているよ。もう一度試してね' } };
          const item = COSMETIC_MAP.get(body.cosmeticId);
          if (!item) return { status: 404, data: { ok: false, error: 'そのアイテムはないよ' } };
          const before = await balanceView(p);
          const owned = p.profile.cosmetics.includes(item.id);
          if (!owned && before.balance < item.price) {
            return {
              status: 400,
              data: { ok: false, error: 'コインが足りないよ', profile: p.profile, ...before },
            };
          }
          const newProfile = JSON.parse(JSON.stringify(p.profile));
          if (!owned) newProfile.cosmetics.push(item.id);
          if (item.color) newProfile.color = item.color;
          if (item.hat) newProfile.hat = item.hat;
          const result = {
            ok: true, alreadyOwned: owned, profile: newProfile,
            balance: before.balance - (owned ? 0 : item.price),
            pendingDelta: before.pendingDelta - (owned || !p.discordId ? 0 : item.price),
            synced: false, txId,
          };
          if (!owned) {
            const inserted = await applyCoins(p, -item.price, 'cosmetic', item.name, txId, result, fingerprint);
            if (!inserted) return { status: 409, data: { ok: false, error: 'その取引IDはもう使われているよ。もう一度試してね' } };
          }
          p.profile = newProfile;
          p.color = newProfile.color;
          await saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
          txResults.set(txId, { accountKey: p.accountKey, kind: 'cosmetic', fingerprint, result });
          broadcast('move', { player: publicPlayer(p) });
          return { status: 200, data: result };
        });
        return sendJson(res, out.status, out.data);
      }


      // ================= 街RP: 役職・仕事・犯罪・逮捕 =================
      const rpErr = (status, error) => sendJson(res, status, { ok: false, error });
      const distTo = (x, z) => Math.hypot(p.x - x, p.z - z);
      const rpDur = (sec) => Math.max(300, Math.round(sec * 1000 * DURATION_SCALE));
      const remainMin = (ms) => Math.max(1, Math.ceil(ms / 60000));

      if (pathname === '/api/role/set') {
        const role = RP.ROLE_MAP.get(body.role);
        if (!role) return rpErr(400, 'その役職はないよ');
        if (isJailed(p)) return rpErr(409, '刑務所にいる間は転職できないよ');
        refreshWanted(p);
        if (p.profile.role === role.id) {
          return sendJson(res, 200, { ok: true, profile: p.profile, player: publicPlayer(p), rp: rpState(p) });
        }
        if (role.id === 'police' && p.profile.wanted > 0) {
          return rpErr(409, '指名手配中は警察になれないよ。★が消えるまで待ってね');
        }
        const chk = RP.canChangeRole(p.profile, Date.now(), ROLE_COOLDOWN_MS);
        if (!chk.ok) {
          return rpErr(409, `転職はあと${remainMin(chk.remainMs)}分待ってね（クールダウン）`);
        }
        p.profile.role = role.id;
        p.profile.roleChangedAt = Date.now();
        p.patrolDistricts = new Set();
        p.patrolSince = Date.now();
        p.rpSession = null;
        await saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
        broadcast('join', { player: publicPlayer(p) });
        return sendJson(res, 200, { ok: true, profile: p.profile, player: publicPlayer(p), rp: rpState(p) });
      }

      // 管理者の役職任命: オンライン中のプレイヤーを選んで即時任命。
      // 転職クールダウン無視。★持ちを警察に任命したら★は消す（恩赦）。
      if (pathname === '/api/admin/appoint-role') {
        if (!isAdminPlayer(p)) return rpErr(403, '管理者だけが任命できるよ');
        const role = RP.ROLE_MAP.get(body.role);
        if (!role) return rpErr(400, 'その役職はないよ');
        const target = players.get(String(body.targetId || ''));
        if (!target) return rpErr(404, 'その人は今オンラインじゃないよ');
        if (isJailed(target)) return rpErr(409, '刑務所にいる人は任命できないよ。出所してからね');
        refreshWanted(target);
        const clearedWanted = role.id === 'police' ? (target.profile.wanted || 0) : 0;
        if (clearedWanted > 0) {
          target.profile.wanted = 0;
          target.profile.wantedUpdatedAt = Date.now();
          for (const n of [...npcs.values()]) {
            if (n.kind === 'police' && n.targetPlayerId === target.id) {
              npcs.delete(n.id);
              broadcast('npc', { remove: n.id });
            }
          }
          broadcast('rp', { kind: 'wanted', playerId: target.id, stars: 0, reason: 'appointed' });
        }
        if (policeEvent && policeEvent.claimedBy === target.id && role.id !== 'police') {
          policeEvent.claimedBy = null; policeEvent.claimExpiresAt = 0;
          broadcast('rp', { kind: 'policeEvent', event: publicPoliceEvent() });
        }
        target.profile.role = role.id;
        target.profile.roleChangedAt = 0; // 任命直後でも本人が転職できるようクールダウンなし
        target.patrolDistricts = new Set();
        target.patrolSince = Date.now();
        target.rpSession = null;
        await saveProfile(target.accountKey, target.discordId, target.name, target.profile).catch(() => {});
        broadcast('join', { player: publicPlayer(target) });
        broadcast('rp', {
          kind: 'appointed', playerId: target.id, role: role.id,
          roleLabel: role.label, roleIcon: role.icon, byName: p.name,
          clearedWanted, player: publicPlayer(target),
        });
        feed(`${role.icon} ${target.name} が「${role.label}」に任命されたよ！`);
        return sendJson(res, 200, {
          ok: true, role: role.id, clearedWanted,
          player: publicPlayer(target),
          rp: target.id === p.id ? rpState(p) : undefined,
          profile: target.id === p.id ? p.profile : undefined,
        });
      }

      if (pathname === '/api/rp/settings') {
        p.profile.noSteal = !!body.noSteal;
        await saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
        return sendJson(res, 200, { ok: true, profile: p.profile, rp: rpState(p) });
      }

      if (pathname === '/api/rp/state') {
        refreshWanted(p);
        if (p.profile.jailedUntil && p.profile.jailedUntil <= Date.now()) releaseFromJail(p);
        const view = await balanceView(p);
        return sendJson(res, 200, {
          ok: true, profile: p.profile, ...view, rp: rpState(p),
          npcs: npcList(), policeEvent: publicPoliceEvent(), player: publicPlayer(p),
        });
      }

      if (pathname === '/api/rp/cancel') {
        const session = p.rpSession;
        if (session) {
          if (session.action === 'cafe') {
            const npc = npcs.get(session.targetId);
            if (npc && npc.claimedBy === p.id) {
              npc.claimedBy = null; npc.claimExpiresAt = 0;
              broadcastNpcs([npc]);
            }
          }
          if (session.action === 'police_event' && policeEvent
              && policeEvent.claimedBy === p.id) {
            policeEvent.claimedBy = null; policeEvent.claimExpiresAt = 0;
            broadcast('rp', { kind: 'policeEvent', event: publicPoliceEvent() });
          }
          p.rpSession = null;
        }
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/rp/start') {
        const action = String(body.action || '');
        const targetId = String(body.targetId || '');
        refreshWanted(p);
        if (isJailed(p) && action !== 'jail_labor') {
          return rpErr(409, '刑務所にいる間はできないよ。清掃作業で刑期を短くしよう');
        }
        if (p.rpSession && p.rpSession.expiresAt > Date.now()) {
          return rpErr(409, 'いまの作業を終えてからにしてね');
        }
        p.rpSession = null;
        const startSession = (durationMs, extra) => {
          p.rpSession = {
            action, targetId, startedAt: Date.now(), durationMs,
            expiresAt: Date.now() + 90 * 1000, ...(extra || {}),
          };
          return sendJson(res, 200, { ok: true, action, targetId, durationMs, ...(extra && extra.public ? extra.public : {}) });
        };
        const crimeGate = () => {
          if (p.profile.role === 'police') return '警察の間は犯罪できないよ';
          return null;
        };

        if (action === 'cafe') {
          if (p.profile.role !== 'cafe') return rpErr(409, 'カフェ店員の役職で注文を受けられるよ（🎭役職から変更）');
          const npc = npcs.get(targetId);
          if (!npc || npc.kind !== 'customer') return rpErr(404, 'そのお客さんはいないよ');
          if (npc.respawnAt) return rpErr(409, 'その席は空いているよ。次のお客さんを待ってね');
          if (npc.claimedBy && npc.claimedBy !== p.id) return rpErr(409, '他の店員が対応中だよ');
          if (distTo(npc.x, npc.z) > 5.5) return rpErr(400, 'お客さんの近くまで行ってね');
          npc.claimedBy = p.id;
          npc.claimExpiresAt = Date.now() + 90 * 1000;
          broadcastNpcs([npc]);
          const makeSec = npc.order.reduce((sum, id) => sum + (RP.CAFE_MENU_MAP.get(id) || {}).makeSec || 5, 0);
          return startSession(rpDur(16 + makeSec), {
            order: [...npc.order],
            public: {
              order: npc.order.map((id) => {
                const m = RP.CAFE_MENU_MAP.get(id);
                return { id, label: m.label, icon: m.icon };
              }),
              menu: RP.CAFE_MENU,
            },
          });
        }
        if (action === 'delivery_pickup') {
          if (p.profile.role !== 'delivery') return rpErr(409, '配達員の役職で荷物を受け取れるよ（🎭役職から変更）');
          if (p.profile.delivery) return rpErr(409, 'いまの荷物を届けてからにしてね');
          if (distTo(RP_SPOTS.depot.x, RP_SPOTS.depot.z) > 5.5) return rpErr(400, '配達ステーションの近くまで行ってね');
          const forced = RECIPIENT_MAP.get(process.env.CLEAN_DELIVERY_RECIPIENT_ID || '');
          const rec = forced || RP_SPOTS.recipients[Math.floor(Math.random() * RP_SPOTS.recipients.length)];
          const dist = Math.hypot(rec.x - RP_SPOTS.depot.x, rec.z - RP_SPOTS.depot.z);
          p.profile.delivery = {
            recipientId: rec.id, district: rec.district,
            startedAt: Date.now(), dist: Math.round(dist),
          };
          await saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
          return sendJson(res, 200, {
            ok: true, action, delivery: p.profile.delivery,
            district: rec.district, districtName: districtById(rec.district).name,
            rp: rpState(p), profile: p.profile,
          });
        }
        if (action === 'police_event') {
          if (p.profile.role !== 'police') return rpErr(409, '警察の役職で事件に対応できるよ');
          if (!policeEvent || policeEvent.id !== targetId) return rpErr(404, 'その事件はもう終わったよ');
          if (policeEvent.claimedBy && policeEvent.claimedBy !== p.id) return rpErr(409, '他の警察が対応中だよ');
          if (distTo(policeEvent.x, policeEvent.z) > 5.5) return rpErr(400, '事件現場の近くまで行ってね');
          policeEvent.claimedBy = p.id;
          policeEvent.claimExpiresAt = Date.now() + 60 * 1000;
          broadcast('rp', { kind: 'policeEvent', event: publicPoliceEvent() });
          return startSession(rpDur(8));
        }
        if (action === 'arrest') {
          if (p.profile.role !== 'police') return rpErr(409, '警察の役職で逮捕できるよ');
          const target = players.get(targetId);
          if (!target || target.id === p.id) return rpErr(404, 'その人はいないよ');
          refreshWanted(target);
          if (isJailed(target) || target.profile.wanted < 1) return rpErr(409, 'その人は指名手配されていないよ');
          if (distTo(target.x, target.z) > 4.5) return rpErr(400, '相手の近くまで行ってね');
          return startSession(rpDur(3.5));
        }
        if (action === 'pickpocket') {
          const gate = crimeGate();
          if (gate) return rpErr(409, gate);
          if (p.profile.noSteal) return rpErr(409, 'スリ対象外設定の間はスリできないよ（🎭役職で変更）');
          if (Date.now() - p.lastPickpocketAt < PICKPOCKET_COOLDOWN_MS) {
            return rpErr(409, '少し間を置いてね（スリのクールダウン）');
          }
          const npc = npcs.get(targetId);
          const target = players.get(targetId);
          if (npc && npc.kind === 'townsfolk') {
            if (distTo(npc.x, npc.z) > 4) return rpErr(400, '相手の近くまで行ってね');
            return startSession(rpDur(RP.CRIMES.pickpocket.durationSec), { targetKind: 'npc' });
          }
          if (target && target.id !== p.id) {
            if (isJailed(target)) return rpErr(409, 'その人からは取れなかったよ');
            if (distTo(target.x, target.z) > 4) return rpErr(400, '相手の近くまで行ってね');
            // 被害者保護: Lv3未満・対象外設定・1時間以内の再スリは不可
            const last = p.profile.stealCooldowns[target.accountKey] || 0;
            if (target.profile.level < 3 || target.profile.noSteal
                || Date.now() - last < RP.CRIMES.pickpocket.victimCooldownMs) {
              return rpErr(409, 'その人からは取れなかったよ');
            }
            const view = await balanceView(target);
            const cap = RP.pickpocketCap({
              level: target.profile.level, balance: view.balance, noSteal: target.profile.noSteal,
            });
            if (cap < 1) return rpErr(409, '取れそうなものがないよ');
            return startSession(rpDur(RP.CRIMES.pickpocket.durationSec), { targetKind: 'player' });
          }
          return rpErr(404, 'その人はいないよ');
        }
        if (action === 'burglary') {
          const gate = crimeGate();
          if (gate) return rpErr(409, gate);
          const house = BURGLARY_MAP.get(targetId);
          if (!house) return rpErr(404, 'その家はないよ');
          if (p.profile.stolenItems.length >= 20) return rpErr(409, '盗品を持ちきれないよ。先に売ってね');
          if (Date.now() - p.profile.lastBurglaryAt < RP.CRIMES.burglary.cooldownMs) {
            return rpErr(409, `空き巣はあと${remainMin(RP.CRIMES.burglary.cooldownMs - (Date.now() - p.profile.lastBurglaryAt))}分待ってね`);
          }
          if ((houseCooldowns.get(house.id) || 0) > Date.now()) {
            return rpErr(409, 'この家は様子を見られているみたい。別の家か、時間を置いてね');
          }
          if (distTo(house.x, house.z) > 5.5) return rpErr(400, '家の玄関の近くまで行ってね');
          return startSession(rpDur(RP.CRIMES.burglary.durationSec));
        }
        if (action === 'robbery') {
          const gate = crimeGate();
          if (gate) return rpErr(409, gate);
          const shop = ROBBERY_MAP.get(targetId);
          if (!shop) return rpErr(404, 'その店はないよ');
          if (Date.now() - p.profile.lastRobberyAt < RP.CRIMES.robbery.cooldownMs) {
            return rpErr(409, `強盗はあと${remainMin(RP.CRIMES.robbery.cooldownMs - (Date.now() - p.profile.lastRobberyAt))}分待ってね`);
          }
          if ((shopCooldowns.get(shop.id) || 0) > Date.now()) {
            return rpErr(409, 'この店は警戒されているみたい。別の店か、時間を置いてね');
          }
          if (distTo(shop.x, shop.z) > 5.5) return rpErr(400, '店の入り口の近くまで行ってね');
          return startSession(rpDur(RP.CRIMES.robbery.durationSec));
        }
        if (action === 'fence') {
          const gate = crimeGate();
          if (gate) return rpErr(409, gate);
          if (!p.profile.stolenItems.length) return rpErr(409, '売れる盗品がないよ');
          if (Date.now() - p.lastFenceAt < RP.CRIMES.fence.cooldownMs) {
            return rpErr(409, '少し間を置いてね');
          }
          if (distTo(RP_SPOTS.fence.x, RP_SPOTS.fence.z) > 5.5) {
            return rpErr(400, '買い取り屋の近くまで行ってね');
          }
          return startSession(rpDur(RP.CRIMES.fence.durationSec));
        }
        if (action === 'jail_labor') {
          if (!isJailed(p)) return rpErr(409, '刑務所にいないよ');
          if (Date.now() - p.lastJailLaborAt < 20 * 1000) return rpErr(409, '少し休んでからにしてね');
          if (distTo(RP_SPOTS.jail.x, RP_SPOTS.jail.z) > 7) return rpErr(400, '刑務所の中に戻ってね');
          return startSession(rpDur(6));
        }
        return rpErr(400, 'そのアクションはないよ');
      }

      if (pathname === '/api/rp/complete') {
        const action = String(body.action || '');
        const txId = validTxId(body.txId) || ('rp:' + crypto.randomBytes(8).toString('hex'));
        const kindMap = {
          cafe: 'cafe', delivery: 'delivery', police_event: 'police_event',
          pickpocket: 'pickpocket', burglary: 'burglary', robbery: 'robbery',
          fence: 'fence', arrest: 'arrest', jail_labor: 'jail_labor',
        };
        const kind = kindMap[action];
        if (!kind) return rpErr(400, 'そのアクションはないよ');
        const session = p.rpSession;
        const targetId = String(body.targetId || (session && session.targetId) || '');
        const fingerprint = 'rp:' + action + ':' + targetId;
        const lockKey = (action === 'pickpocket' || action === 'arrest')
          ? '__rp_global__' : p.accountKey;
        const out = await withAccountLock(lockKey, async () => {
          const replay = await txReplay(txId, p.accountKey, p.discordId, kind, fingerprint);
          if (replay && replay.dup) return { status: 200, data: replay.dup };
          if (replay) return { status: 409, data: { ok: false, error: 'その取引IDはもう使われているよ。もう一度試してね' } };
          const fail = (status, error, keepSession) => {
            if (!keepSession) p.rpSession = null;
            return { status, data: { ok: false, error } };
          };
          if (action !== 'delivery') {
            if (!session || session.action !== action || session.expiresAt <= Date.now()) {
              return fail(409, '作業中のアクションじゃないよ');
            }
            if (Date.now() - session.startedAt < session.durationMs * 0.8) {
              return fail(400, 'まだ終わってないよ', true);
            }
          }
          const before = await balanceView(p);
          // 共通の確定処理（コイン・XP・プロフィール・冪等）
          const finish = async (delta, detail, extra, opts) => {
            const o = opts || {};
            if (o.xp) {
              p.profile.xp += o.xp;
              p.profile.level = levelFromXp(p.profile.xp);
              if (o.roleXp) p.profile.roleXp[o.roleXp] = (p.profile.roleXp[o.roleXp] || 0) + o.xp;
            }
            if (o.countJob) p.profile.totalJobs += 1;
            if (delta > 0) p.profile.totalEarned += delta;
            const result = {
              ok: true, action, reward: delta, xp: o.xp || 0,
              success: o.success !== false, message: o.message || '',
              stars: p.profile.wanted, wanted: p.profile.wanted,
              profile: p.profile, rp: rpState(p),
              balance: before.balance + delta,
              pendingDelta: before.pendingDelta + (p.discordId ? delta : 0),
              synced: false, txId, ...(extra || {}),
            };
            if (delta !== 0 && !o.alreadyPaid) {
              const inserted = await applyCoins(p, delta, kind, detail, txId, result, fingerprint);
              if (!inserted) return { status: 409, data: { ok: false, error: 'その取引IDはもう使われているよ。もう一度試してね' } };
            }
            txResults.set(txId, { accountKey: p.accountKey, kind, fingerprint, result });
            p.rpSession = null;
            await saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
            broadcast('join', { player: publicPlayer(p) });
            return { status: 200, data: result };
          };

          if (action === 'cafe') {
            const npc = npcs.get(session.targetId);
            if (!npc || npc.kind !== 'customer' || npc.claimedBy !== p.id) {
              return fail(409, 'そのお客さんはもういないよ');
            }
            if (distTo(npc.x, npc.z) > 7) return fail(400, 'お客さんから離れすぎだよ');
            const madeIds = (Array.isArray(body.madeIds) ? body.madeIds : [])
              .filter((id) => RP.CAFE_MENU_MAP.has(id)).slice(0, 6);
            const r = RP.cafeReward(session.order || npc.order, madeIds);
            npc.claimedBy = null; npc.claimExpiresAt = 0;
            npc.respawnAt = Date.now() + randInt(20, 40) * 1000;
            broadcastNpcs([npc]);
            return finish(r.reward, 'カフェの注文', { perfect: r.perfect, miss: r.miss }, {
              xp: 8, countJob: true, roleXp: 'cafe',
              message: r.perfect ? '完璧な注文対応！お客さん大喜び' : '注文を出したよ',
            });
          }
          if (action === 'delivery') {
            const del = p.profile.delivery;
            if (!del) return fail(409, '配達中の荷物がないよ');
            const rec = RECIPIENT_MAP.get(del.recipientId);
            if (!rec) { p.profile.delivery = null; return fail(409, '宛先が分からなくなったよ'); }
            if (distTo(rec.x, rec.z) > 4.5) return fail(400, '宛先の人の近くまで行ってね', true);
            const elapsedSec = (Date.now() - del.startedAt) / 1000;
            const reward = RP.deliveryReward(del.dist, elapsedSec);
            p.profile.delivery = null;
            return finish(reward, '荷物の配達', { elapsedSec: Math.round(elapsedSec) }, {
              xp: 10, countJob: true, roleXp: 'delivery',
              message: '荷物を届けたよ！',
            });
          }
          if (action === 'police_event') {
            if (!policeEvent || policeEvent.id !== session.targetId
                || policeEvent.claimedBy !== p.id) {
              return fail(409, 'その事件はもう終わったよ');
            }
            if (distTo(policeEvent.x, policeEvent.z) > 7) return fail(400, '事件現場から離れすぎだよ');
            const reward = policeEvent.reward;
            clearPoliceEvent();
            return finish(reward, '事件対応', {}, {
              xp: 12, countJob: true, roleXp: 'police', message: '事件を制圧したよ！',
            });
          }
          if (action === 'arrest') {
            const target = players.get(session.targetId);
            if (!target) return fail(404, 'その人はいないよ');
            if (distTo(target.x, target.z) > 7) return fail(400, '相手に逃げられた…近くでもう一度逮捕してね');
            const r = await arrestPlayer(target, p, 'player');
            if (!r) return fail(409, 'その人は指名手配されていないよ');
            return finish(r.reward, '逮捕', { ...r, targetName: target.name }, {
              xp: 0, countJob: true, alreadyPaid: true,
              message: `${target.name} を逮捕したよ！`,
            });
          }
          if (action === 'pickpocket') {
            p.lastPickpocketAt = Date.now();
            p.profile.crimeStats.pickpocket += 1;
            const success = rpRoll(RP.CRIMES.pickpocket.successRate);
            if (session.targetKind === 'player') {
              const target = players.get(session.targetId);
              if (!target) return fail(404, 'その人はいないよ');
              if (distTo(target.x, target.z) > 6) return fail(400, '相手から離れすぎだよ');
              p.profile.stealCooldowns[target.accountKey] = Date.now();
              // 古いクールダウン記録を掃除
              for (const k of Object.keys(p.profile.stealCooldowns)) {
                if (Date.now() - p.profile.stealCooldowns[k] > RP.CRIMES.pickpocket.victimCooldownMs) {
                  delete p.profile.stealCooldowns[k];
                }
              }
              if (!success) {
                addStars(p, RP.CRIMES.pickpocket.starsOnFail, 'pickpocket-fail');
                broadcast('rp', { kind: 'pickpocketVictim', playerId: target.id, success: false, amount: 0 });
                return finish(0, 'スリ失敗', {}, { success: false, message: 'スリに失敗して気づかれた！★+1' });
              }
              const view = await balanceView(target);
              const cap = RP.pickpocketCap({
                level: target.profile.level, balance: view.balance, noSteal: target.profile.noSteal,
              });
              const gain = Math.min(randInt(RP.CRIMES.pickpocket.gainMin, RP.CRIMES.pickpocket.gainMax), cap);
              if (gain < 1) return finish(0, 'スリ', {}, { success: false, message: '取れそうなものがなかったよ' });
              await applyCoins(target, -gain, 'pickpocket_loss', 'スリ被害',
                'steal-loss:' + txId, null, null);
              broadcast('rp', { kind: 'pickpocketVictim', playerId: target.id, success: true, amount: gain });
              const witnessed = rpWitnessRoll(RP.CRIMES.pickpocket.witnessRate);
              if (witnessed) addStars(p, RP.CRIMES.pickpocket.starsOnWitness, 'pickpocket-witness');
              return finish(gain, 'スリ', { witnessed }, {
                xp: 5, message: witnessed ? 'スリ成功…でも目撃された！★+1' : 'スリ成功！気づかれていないみたい',
              });
            }
            const npc = npcs.get(session.targetId);
            if (!npc) return fail(404, 'その人はいないよ');
            if (distTo(npc.x, npc.z) > 6) return fail(400, '相手から離れすぎだよ');
            if (!success) {
              addStars(p, RP.CRIMES.pickpocket.starsOnFail, 'pickpocket-fail');
              return finish(0, 'スリ失敗', {}, { success: false, message: 'スリに失敗して気づかれた！★+1' });
            }
            const gain = randInt(RP.CRIMES.pickpocket.gainMin, RP.CRIMES.pickpocket.gainMax);
            const witnessed = rpWitnessRoll(RP.CRIMES.pickpocket.witnessRate);
            if (witnessed) addStars(p, RP.CRIMES.pickpocket.starsOnWitness, 'pickpocket-witness');
            return finish(gain, 'スリ', { witnessed }, {
              xp: 5, message: witnessed ? 'スリ成功…でも目撃された！★+1' : 'スリ成功！気づかれていないみたい',
            });
          }
          if (action === 'burglary') {
            const house = BURGLARY_MAP.get(session.targetId);
            if (!house) return fail(404, 'その家はないよ');
            if (distTo(house.x, house.z) > 7) return fail(400, '家から離れすぎだよ');
            p.profile.lastBurglaryAt = Date.now();
            p.profile.crimeStats.burglary += 1;
            houseCooldowns.set(house.id, Date.now() + RP.CRIMES.burglary.houseCooldownMs);
            const success = rpRoll(RP.CRIMES.burglary.successRate);
            const alarm = rpWitnessRoll(RP.CRIMES.burglary.alarmRate);
            if (alarm) addStars(p, RP.CRIMES.burglary.starsOnAlarm, 'burglary-alarm');
            if (!success) {
              return finish(0, '空き巣失敗', { alarm }, {
                success: false,
                message: alarm ? '空き巣に失敗して警報が鳴った！★+2' : '空き巣に失敗…何も取れなかった',
              });
            }
            const item = {
              id: crypto.randomBytes(4).toString('hex'),
              label: RP.STOLEN_LABELS[Math.floor(Math.random() * RP.STOLEN_LABELS.length)],
              value: randInt(RP.CRIMES.burglary.gainMin, RP.CRIMES.burglary.gainMax),
            };
            p.profile.stolenItems.push(item);
            return finish(0, '空き巣', { alarm, item }, {
              xp: 5,
              message: alarm
                ? `「${item.label}」を盗んだ…でも警報が鳴った！★+2`
                : `「${item.label}」を盗んだよ。裏路地の買い取り屋で売ろう`,
            });
          }
          if (action === 'robbery') {
            const shop = ROBBERY_MAP.get(session.targetId);
            if (!shop) return fail(404, 'その店はないよ');
            if (distTo(shop.x, shop.z) > 7) return fail(400, '店から離れすぎだよ');
            p.profile.lastRobberyAt = Date.now();
            p.profile.crimeStats.robbery += 1;
            shopCooldowns.set(shop.id, Date.now() + RP.CRIMES.robbery.shopCooldownMs);
            const success = rpRoll(RP.CRIMES.robbery.successRate);
            addStars(p, RP.CRIMES.robbery.stars, 'robbery');
            spawnPoliceNpc(p, { x: 55, z: -55 });
            feed(`🚨 ${districtById(shop.district).name}で強盗発生！犯人は指名手配★${p.profile.wanted}`);
            if (!success) {
              return finish(0, '強盗失敗', {}, {
                success: false, message: '強盗に失敗…でも指名手配★+3。警察が来る、逃げて！',
              });
            }
            const gain = randInt(RP.CRIMES.robbery.gainMin, RP.CRIMES.robbery.gainMax);
            return finish(gain, '強盗', {}, {
              xp: 5, message: '強盗成功！指名手配★+3。警察が来る、逃げて！',
            });
          }
          if (action === 'fence') {
            if (distTo(RP_SPOTS.fence.x, RP_SPOTS.fence.z) > 7) return fail(400, '買い取り屋から離れすぎだよ');
            if (!p.profile.stolenItems.length) return fail(409, '売れる盗品がないよ');
            p.lastFenceAt = Date.now();
            const total = p.profile.stolenItems.reduce((sum, i) => sum + (i.value || 0), 0);
            const count = p.profile.stolenItems.length;
            p.profile.stolenItems = [];
            const reward = RP.fenceValue(total);
            const witnessed = rpWitnessRoll(RP.CRIMES.fence.witnessRate);
            if (witnessed) addStars(p, RP.CRIMES.fence.starsOnWitness, 'fence-witness');
            return finish(reward, '闇取引', { witnessed, count, totalValue: total }, {
              xp: 3,
              message: witnessed ? '盗品を売った…でも目撃された！★+1' : '盗品を売ったよ',
            });
          }
          if (action === 'jail_labor') {
            if (!isJailed(p)) return fail(409, '刑務所にいないよ');
            p.lastJailLaborAt = Date.now();
            p.profile.jailedUntil -= JAIL_LABOR_MS;
            const remainingMs = Math.max(0, p.profile.jailedUntil - Date.now());
            const r = await finish(0, '刑務所の清掃作業', { remainingMs }, {
              message: remainingMs > 0
                ? `清掃作業で刑期が短くなったよ（残り約${Math.ceil(remainingMs / 1000)}秒）`
                : '清掃作業で刑期が終わったよ！',
            });
            if (remainingMs <= 0) releaseFromJail(p);
            return r;
          }
          return fail(400, 'そのアクションはないよ');
        });
        return sendJson(res, out.status, out.data);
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
            return res.end('<!DOCTYPE html><html lang="ja"><meta charset="utf-8"><title>よりみちクリーン</title><body style="font-family:sans-serif;text-align:center;padding:40px">🧹 よりみちクリーン 準備中…</body></html>');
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

if (require.main === module) {
  server.listen(PORT, () => console.log(`yorimichi-clean listening on http://localhost:${PORT}`));
}
module.exports = { server, players, jobs, npcs, CATALOG, APP_VERSION, maintenance };
