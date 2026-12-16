// よりみちダンジョン - 3Dダンジョン＋パーティゲーム（依存ゼロNode.js >=18）
// 静的配信 + SSEマルチ + POST受信。Discordログイン設定済み環境では
// ログイン必須（名前はDiscord表示名固定）、未設定環境ではゲスト入室可。
// コイン残高の正本はDiscord Bot側 economy。ここではTursoに
// 「確定残高＋未同期台帳」を持ち、Botが /api/coin-sync/* で同期する。
// 戦闘・ドロップ・換金はすべてサーバー権威。クライアント申告の
// ダメージやドロップは受け付けない。武器・防具・ランタンの強化は
// ゲーム内素材のみ（コイン不可）。コインの使い道は衣装・消耗品。
// 旧「よりみちクリーン」のセーブ（コイン・素材・レベル・衣装・旧RPキー）
// はそのまま読み込める（state追加キーのみ、旧キーは壊さない）。
// 秘密情報はログ・応答に出さない。
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const TOWN_RADIUS = 58;
const MAX_SPEED = 13; // ダッシュ上限 u/s
const COLORS = ['#55D6F5', '#FF8FAB', '#FFD166', '#8CE99A', '#B197FC', '#FFA94D', '#F1F3F5', '#63E6BE'];
// デプロイのたびに上げる。開いている古いページは heartbeat / health の
// version と比べて「アップデートしました。再読み込みしてください」を出す。
const APP_VERSION = process.env.CLEAN_APP_VERSION || '2026.12.16-dungeon1';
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
const SPEED_MULT = envNum('CLEAN_SPEED_MULT', 1);
const DMG_MULT = envNum('CLEAN_DMG_MULT', 1); // プレイヤー与ダメ倍率（テスト用）
const ENEMY_DMG_MULT = envNum('CLEAN_ENEMY_DMG_MULT', 1); // 敵与ダメ倍率（テスト用）
const ENEMY_TICK_MS = envNum('CLEAN_ENEMY_TICK_MS', 250);
const MAX_FLOOR = 10;
const PARTY_MAX = 4;
const GRID_W = 34;
const GRID_H = 34;
const TILE = 2.2;

// ================= カタログ =================
// 職業: いつでも変更可。skill1/skill2 はサーバー側で効果・CD・MPを検証する。
const CLASSES = [
  {
    id: 'warrior', name: '戦士', icon: '⚔️', color: '#FF8FAB',
    desc: '前線で敵を引きつける壁役。HPと防御が高く、範囲斬りが得意',
    hp: 190, atk: 16, range: 3.4, atkCdMs: 650, speed: 8.2,
    skills: [
      { id: 'cleave', name: '回転斬り', icon: '🌀', mp: 18, cdMs: 6000, desc: '周囲の敵全員に大ダメージ' },
      { id: 'taunt', name: '挑発＋鉄壁', icon: '🛡️', mp: 14, cdMs: 12000, desc: '敵の狙いを集め、8秒間ダメージ半減' },
    ],
  },
  {
    id: 'mage', name: '魔法使い', icon: '🔮', color: '#B197FC',
    desc: '遠距離から高火力。HPは低いので立ち位置が大事',
    hp: 115, atk: 22, range: 13, atkCdMs: 900, speed: 8.0,
    skills: [
      { id: 'fireball', name: 'ファイアボール', icon: '🔥', mp: 22, cdMs: 7000, desc: '対象とその周囲を爆発させる' },
      { id: 'frost', name: 'フロストノヴァ', icon: '❄️', mp: 18, cdMs: 11000, desc: '周囲の敵を凍らせて遅くする' },
    ],
  },
  {
    id: 'healer', name: '回復役', icon: '🌿', color: '#8CE99A',
    desc: 'パーティの生命線。回復と蘇生で全滅を防ぐ',
    hp: 135, atk: 13, range: 11, atkCdMs: 850, speed: 8.4,
    skills: [
      { id: 'heal', name: 'ヒール', icon: '💚', mp: 20, cdMs: 6000, desc: 'パーティ全員を回復する' },
      { id: 'revive', name: 'リバイブ', icon: '✨', mp: 35, cdMs: 20000, desc: '倒れた仲間をその場で起こす（いなければ大回復）' },
    ],
  },
  {
    id: 'thief', name: '盗賊', icon: '🗡️', color: '#FFD166',
    desc: '足が速く会心が高い。宝箱の罠を外し、財宝を多く見つける',
    hp: 140, atk: 17, range: 3.2, atkCdMs: 480, speed: 9.4,
    skills: [
      { id: 'backstab', name: '急所突き', icon: '🎯', mp: 16, cdMs: 7000, desc: '単体に特大ダメージ（会心確定級）' },
      { id: 'smoke', name: '煙幕', icon: '💨', mp: 14, cdMs: 14000, desc: '6秒間、敵に狙われなくなる' },
    ],
  },
];
const CLASS_MAP = new Map(CLASSES.map((c) => [c.id, c]));

// 敵: kind melee=近接 / ranged=遠距離 / fast=高速 / tank=硬い / boss
const ENEMY_TYPES = [
  { id: 'slime', name: 'スライム', icon: '🟢', kind: 'melee', hp: 42, atk: 7, speed: 3.2, range: 2.2, atkCdMs: 1300, xp: 9, color: '#51CF66', scale: 0.9, minFloor: 1 },
  { id: 'bat', name: 'ダンジョンバット', icon: '🦇', kind: 'fast', hp: 30, atk: 6, speed: 6.4, range: 2.0, atkCdMs: 900, xp: 10, color: '#845EF7', scale: 0.75, minFloor: 1 },
  { id: 'skeleton', name: 'スケルトン', icon: '💀', kind: 'ranged', hp: 40, atk: 9, speed: 3.6, range: 11, atkCdMs: 2100, xp: 13, color: '#E9ECEF', scale: 1.0, minFloor: 2 },
  { id: 'goblin', name: 'ゴブリン', icon: '👺', kind: 'melee', hp: 58, atk: 10, speed: 4.6, range: 2.2, atkCdMs: 1100, xp: 14, color: '#94D82D', scale: 0.95, minFloor: 2 },
  { id: 'ghost', name: 'さまよう霊', icon: '👻', kind: 'ranged', hp: 52, atk: 12, speed: 4.2, range: 10, atkCdMs: 1900, xp: 18, color: '#A5D8FF', scale: 1.0, minFloor: 4 },
  { id: 'golem', name: 'ストーンゴーレム', icon: '🗿', kind: 'tank', hp: 170, atk: 16, speed: 2.4, range: 2.8, atkCdMs: 1800, xp: 30, color: '#868E96', scale: 1.5, minFloor: 4 },
  { id: 'darkmage', name: '闇の魔術師', icon: '🧙', kind: 'ranged', hp: 76, atk: 17, speed: 3.8, range: 12, atkCdMs: 2000, xp: 34, color: '#5F3DC4', scale: 1.05, minFloor: 6 },
  { id: 'knight', name: '亡霊騎士', icon: '♞', kind: 'melee', hp: 150, atk: 20, speed: 4.4, range: 2.6, atkCdMs: 1200, xp: 42, color: '#495057', scale: 1.25, minFloor: 7 },
  { id: 'boss5', name: '地下の守護者ガルド', icon: '👹', kind: 'boss', hp: 950, atk: 24, speed: 3.4, range: 3.4, atkCdMs: 1500, xp: 260, color: '#E8590C', scale: 2.3, minFloor: 5 },
  { id: 'boss10', name: '深淵の王ヴェルム', icon: '👑', kind: 'boss', hp: 2100, atk: 34, speed: 3.8, range: 3.8, atkCdMs: 1400, xp: 650, color: '#862E9C', scale: 2.8, minFloor: 10 },
];
const ENEMY_MAP = new Map(ENEMY_TYPES.map((e) => [e.id, e]));

// 装備強化: 素材のみ（コイン不可）。旧素材 screw/sparkle を引き継ぎ、
// 深層素材 gem を追加。cost は次レベルへの素材コスト。
const GEAR = [
  { id: 'weapon', name: '武器', icon: '⚔️', desc: '攻撃力が上がる', maxLv: 10 },
  { id: 'armor', name: '防具', icon: '🛡️', desc: '最大HPと防御が上がる', maxLv: 10 },
  { id: 'lantern', name: 'ランタン', icon: '🏮', desc: 'ダンジョンの明かりが広がり、財宝を見つけやすくなる', maxLv: 10 },
];
const GEAR_MAP = new Map(GEAR.map((g) => [g.id, g]));
function gearCost(nextLv) {
  return {
    screw: 6 + nextLv * 9,
    sparkle: 5 + nextLv * 7,
    gem: nextLv >= 6 ? (nextLv - 5) * 2 : 0,
  };
}
const MATERIALS = [
  { id: 'screw', name: '鉄のかけら', icon: '🔩' },
  { id: 'sparkle', name: 'きらめき石', icon: '✨' },
  { id: 'gem', name: '深層の宝石', icon: '💎' },
];

// 消耗品: コインで買える（強化ではない）。
const CONSUMABLES = [
  { id: 'potion', name: '回復ポーション', icon: '🧪', price: 120, desc: 'HPを45%回復する' },
  { id: 'elixir', name: 'エリクサー', icon: '🍶', price: 300, desc: 'HPとMPを全回復する' },
  { id: 'smoke', name: '帰還の煙玉', icon: '🎆', price: 500, desc: 'ダンジョンのどこからでも財宝を持って帰還できる' },
];
const CONSUMABLE_MAP = new Map(CONSUMABLES.map((c) => [c.id, c]));

// 衣装・見た目: コインで買える（旧カタログを引き継ぎ＋冒険者風を追加）。
const COSMETICS = [
  { id: 'color_mint', name: 'ミントカラー', icon: '🎨', price: 300, desc: '服の色をミントに変える', color: '#63E6BE' },
  { id: 'color_pink', name: 'さくらピンク', icon: '🌸', price: 300, desc: '服の色をさくらピンクに変える', color: '#FF8FAB' },
  { id: 'color_gold', name: 'ゴールド', icon: '✨', price: 1500, desc: '服の色をゴールドに変える', color: '#FFD166' },
  { id: 'color_abyss', name: '深淵パープル', icon: '🌌', price: 2500, desc: '服の色を深淵パープルに変える', color: '#845EF7' },
  { id: 'hat_straw', name: '麦わら帽子', icon: '👒', price: 600, desc: '麦わら帽子をかぶる', hat: 'straw' },
  { id: 'hat_cap', name: 'キャップ', icon: '🧢', price: 800, desc: 'キャップをかぶる', hat: 'cap' },
  { id: 'hat_crown', name: '王冠', icon: '👑', price: 5000, desc: '王冠をかぶる', hat: 'crown' },
];
const COSMETIC_MAP = new Map(COSMETICS.map((c) => [c.id, c]));

// レアドロップ／財宝図鑑: 持ち帰ると図鑑に登録され、換金価値も付く。
const TREASURES = [
  { id: 'copper_coin', name: '古い銅貨', icon: '🪙', rarity: 'common', value: 40, minFloor: 1 },
  { id: 'silver_spoon', name: '銀のスプーン', icon: '🥄', rarity: 'common', value: 70, minFloor: 1 },
  { id: 'amber', name: '琥珀のかけら', icon: '🟠', rarity: 'common', value: 90, minFloor: 1 },
  { id: 'jade', name: '翡翠の勾玉', icon: '🟢', rarity: 'rare', value: 180, minFloor: 2 },
  { id: 'pearl', name: '大粒の真珠', icon: '🦪', rarity: 'rare', value: 240, minFloor: 3 },
  { id: 'gold_chalice', name: '金の聖杯', icon: '🏆', rarity: 'rare', value: 360, minFloor: 4 },
  { id: 'ruby', name: '真紅のルビー', icon: '♦️', rarity: 'epic', value: 650, minFloor: 5 },
  { id: 'sapphire', name: '蒼穹のサファイア', icon: '🔷', rarity: 'epic', value: 800, minFloor: 6 },
  { id: 'moonstone', name: '月長石の首飾り', icon: '🌙', rarity: 'epic', value: 1000, minFloor: 7 },
  { id: 'dragon_scale', name: '竜の鱗', icon: '🐉', rarity: 'legend', value: 1800, minFloor: 8 },
  { id: 'star_fragment', name: '星のかけら', icon: '⭐', rarity: 'legend', value: 2600, minFloor: 9 },
  { id: 'abyss_crown', name: '深淵の王冠', icon: '👑', rarity: 'legend', value: 5000, minFloor: 10 },
];
const TREASURE_MAP = new Map(TREASURES.map((t) => [t.id, t]));
const RARITY_WEIGHT = { common: 55, rare: 28, epic: 12, legend: 5 };

// 拠点の街（縮小版）。入口ポータルは北側。
const TOWN = {
  radius: TOWN_RADIUS,
  entrance: { x: 0, z: -34 },
  spawn: { x: 0, z: 6 },
};

const CATALOG = {
  classes: CLASSES, enemies: ENEMY_TYPES, gear: GEAR, materials: MATERIALS,
  consumables: CONSUMABLES, cosmetics: COSMETICS, treasures: TREASURES,
  town: TOWN, maxFloor: MAX_FLOOR, partyMax: PARTY_MAX,
  gearCosts: Array.from({ length: 10 }, (_, i) => gearCost(i + 1)),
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
  return m ? { screw: Number(m[1]), sparkle: Number(m[2]), gem: 0 } : { screw: 0, sparkle: 0, gem: 0 };
}

// プロフィール: 旧セーブ互換。旧キー（tools/role/wanted等のRP要素）は
// そのまま保持し、ダンジョン用キーを追加するだけ。コイン・素材・
// レベル・衣装は引き継ぐ。
function dungeonDefaults() {
  return {
    classId: 'warrior',
    gear: { weapon: 0, armor: 0, lantern: 0 },
    consumables: { potion: 2, elixir: 0, smoke: 0 },
    collection: {}, // treasureId -> 個数（持ち帰った分）
    bestFloor: 0, dungeonRuns: 0, dungeonClears: 0, bossKills: 0,
    totalBanked: 0, deaths: 0,
  };
}
function defaultProfile(color) {
  // CLEAN_START_XP はテスト用（新規プロフィールのみ）
  const startXp = Math.max(0, Math.floor(Number(process.env.CLEAN_START_XP) || 0));
  return {
    level: levelFromXp(startXp), xp: startXp, totalJobs: 0, totalEarned: 0,
    tools: [], materials: startMaterials(),
    color: color || COLORS[0], cosmetics: [], hat: null,
    ...dungeonDefaults(),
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
  p.cosmetics = Array.isArray(p.cosmetics) ? p.cosmetics.filter((c) => COSMETIC_MAP.has(c)) : [];
  if (!/^#[0-9a-fA-F]{6}$/.test(p.color || '')) p.color = color || COLORS[0];
  if (!['straw', 'cap', 'crown'].includes(p.hat)) p.hat = null;
  // ダンジョン追加キー（旧セーブには無いのでデフォルトで吸収）
  if (!CLASS_MAP.has(p.classId)) p.classId = 'warrior';
  const gear = (p.gear && typeof p.gear === 'object') ? p.gear : {};
  p.gear = {};
  for (const g of GEAR) {
    p.gear[g.id] = Math.max(0, Math.min(g.maxLv, Math.floor(Number(gear[g.id]) || 0)));
  }
  const cons = (p.consumables && typeof p.consumables === 'object') ? p.consumables : {};
  const defCons = dungeonDefaults().consumables;
  p.consumables = {};
  for (const c of CONSUMABLES) {
    p.consumables[c.id] = cons[c.id] === undefined
      ? defCons[c.id]
      : Math.max(0, Math.min(99, Math.floor(Number(cons[c.id]) || 0)));
  }
  const col = (p.collection && typeof p.collection === 'object') ? p.collection : {};
  p.collection = {};
  for (const t of TREASURES) {
    const n = Math.max(0, Math.floor(Number(col[t.id]) || 0));
    if (n > 0) p.collection[t.id] = n;
  }
  for (const k of ['bestFloor', 'dungeonRuns', 'dungeonClears', 'bossKills', 'totalBanked', 'deaths']) {
    p[k] = Math.max(0, Math.floor(Number(p[k]) || 0));
  }
  p.bestFloor = Math.min(MAX_FLOOR, p.bestFloor);
  return p;
}
function classOf(p) { return CLASS_MAP.get(p.profile.classId) || CLASSES[0]; }
function statsOf(p) {
  const c = classOf(p);
  const lv = p.profile.level;
  const gear = p.profile.gear;
  return {
    maxHp: Math.round(c.hp + (lv - 1) * 9 + gear.armor * 14),
    maxMp: 100,
    atk: c.atk + (lv - 1) * 2.2 + gear.weapon * 4.5,
    def: gear.armor * 1.6 + (c.id === 'warrior' ? 3 : 0),
    range: c.range, atkCdMs: c.atkCdMs, speed: c.speed,
    crit: c.id === 'thief' ? 0.28 : 0.1,
    lantern: 13 + gear.lantern * 1.6,
  };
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
const parties = new Map(); // partyId -> {id, code, leaderKey, members:Set<accountKey>}
const partyByCode = new Map(); // code -> partyId
const instances = new Map(); // instanceId -> dungeon instance
const instanceByAccount = new Map(); // accountKey -> instanceId（切断猶予中も保持）

function playerByAccount(accountKey) {
  for (const p of players.values()) if (p.accountKey === accountKey) return p;
  return null;
}
function partyOf(p) {
  if (!p || !p.partyId) return null;
  return parties.get(p.partyId) || null;
}
function partyView(party) {
  if (!party) return null;
  const members = [];
  for (const key of party.members) {
    const mp = playerByAccount(key);
    if (mp) {
      members.push({
        id: mp.id, name: mp.name, color: mp.color, classId: mp.profile.classId,
        level: mp.profile.level, hp: Math.ceil(mp.hp), maxHp: mp.maxHp,
        zone: mp.zone, floor: mp.floor || 0, downed: !!mp.downed,
        leader: key === party.leaderKey,
      });
    } else {
      members.push({ id: null, name: '（切断中）', offline: true, leader: key === party.leaderKey });
    }
  }
  const inst = [...instances.values()].find((i) => i.partyId === party.id);
  return {
    id: party.id, code: party.code, leaderKey: party.leaderKey,
    members, max: PARTY_MAX,
    activeFloor: inst ? inst.floor : 0,
  };
}
function publicPlayer(p) {
  return {
    id: p.id, discordId: p.discordId, name: p.name, color: p.color,
    hat: p.profile.hat, x: p.x, z: p.z, ry: p.ry,
    moving: p.moving, running: p.running,
    level: p.profile.level, classId: p.profile.classId,
    hp: Math.ceil(p.hp), maxHp: p.maxHp, mp: Math.floor(p.mp), maxMp: 100,
    zone: p.zone, floor: p.floor || 0, downed: !!p.downed,
    partyId: p.partyId || null,
  };
}
function visiblePlayers(p) {
  return [...players.values()]
    .filter((o) => (p.zone === 'town'
      ? o.zone === 'town'
      : o.zone === 'dungeon' && o.instanceId === p.instanceId))
    .map(publicPlayer);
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
// 同じ場所（街 or 同じダンジョン）にいる人だけへ
function broadcastScope(p, event, data, exceptId) {
  for (const o of players.values()) {
    if (exceptId && o.id === exceptId) continue;
    const same = p.zone === 'town'
      ? o.zone === 'town'
      : o.zone === 'dungeon' && o.instanceId === p.instanceId;
    if (same) sendTo(o.id, event, data);
  }
}
function broadcastInstance(inst, event, data) {
  for (const key of inst.members.keys()) {
    const mp = playerByAccount(key);
    if (mp && mp.instanceId === inst.id) sendTo(mp.id, event, data);
  }
}
function broadcastParty(party, event, data) {
  if (!party) return;
  for (const key of party.members) {
    const mp = playerByAccount(key);
    if (mp) sendTo(mp.id, event, data);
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
  if (amount <= 0) return false;
  const before = p.profile.level;
  p.profile.xp += Math.round(amount);
  p.profile.level = levelFromXp(p.profile.xp);
  if (p.profile.level > before) {
    const st = statsOf(p);
    p.maxHp = st.maxHp;
    p.hp = Math.min(p.maxHp, p.hp + Math.round(p.maxHp * 0.4));
    p.mp = 100;
    broadcastScope(p, 'levelup', { playerId: p.id, name: p.name, level: p.profile.level });
    sendTo(p.id, 'profile', { profile: p.profile, player: publicPlayer(p) });
  }
  saveSoon(p);
  return p.profile.level > before;
}

// ================= ダンジョン生成 =================
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function tileToWorld(tx, ty) {
  return { x: (tx - GRID_W / 2 + 0.5) * TILE, z: (ty - GRID_H / 2 + 0.5) * TILE };
}
function worldToTile(x, z) {
  return {
    tx: Math.floor(x / TILE + GRID_W / 2),
    ty: Math.floor(z / TILE + GRID_H / 2),
  };
}
function generateFloor(floor, seed, partySize) {
  const rng = mulberry32(seed);
  const grid = new Uint8Array(GRID_W * GRID_H); // 0=壁 1=床
  const rooms = [];
  const wantRooms = 7 + Math.floor(rng() * 3);
  let guard = 0;
  while (rooms.length < wantRooms && guard++ < 300) {
    const w = 4 + Math.floor(rng() * 5);
    const h = 4 + Math.floor(rng() * 5);
    const x = 1 + Math.floor(rng() * (GRID_W - w - 2));
    const y = 1 + Math.floor(rng() * (GRID_H - h - 2));
    if (rooms.some((r) => x < r.x + r.w + 1 && x + w + 1 > r.x && y < r.y + r.h + 1 && y + h + 1 > r.y)) continue;
    rooms.push({ x, y, w, h, cx: x + Math.floor(w / 2), cy: y + Math.floor(h / 2) });
  }
  for (const r of rooms) {
    for (let y = r.y; y < r.y + r.h; y++) {
      for (let x = r.x; x < r.x + r.w; x++) grid[y * GRID_W + x] = 1;
    }
  }
  // 部屋を順につなぐ通路（L字・幅1〜2）
  const carve = (x, y) => {
    if (x > 0 && y > 0 && x < GRID_W - 1 && y < GRID_H - 1) grid[y * GRID_W + x] = 1;
  };
  const corridor = (a, b) => {
    let { cx: x, cy: y } = a;
    const wide = rng() < 0.4;
    while (x !== b.cx) { carve(x, y); if (wide) carve(x, y + 1); x += Math.sign(b.cx - x); }
    while (y !== b.cy) { carve(x, y); if (wide) carve(x + 1, y); y += Math.sign(b.cy - y); }
    carve(x, y);
  };
  for (let i = 1; i < rooms.length; i++) corridor(rooms[i - 1], rooms[i]);
  if (rooms.length > 3) corridor(rooms[rooms.length - 1], rooms[1]); // ループを作る

  const spawnRoom = rooms[0];
  let stairRoom = rooms[0];
  let bestDist = -1;
  for (const r of rooms) {
    const d = Math.hypot(r.cx - spawnRoom.cx, r.cy - spawnRoom.cy);
    if (d > bestDist) { bestDist = d; stairRoom = r; }
  }
  const spawn = tileToWorld(spawnRoom.cx, spawnRoom.cy);
  const stairs = tileToWorld(stairRoom.cx, stairRoom.cy);
  const portal = tileToWorld(spawnRoom.cx, Math.max(spawnRoom.y, spawnRoom.cy - 2));

  const floorTiles = [];
  for (let y = 0; y < GRID_H; y++) {
    for (let x = 0; x < GRID_W; x++) if (grid[y * GRID_W + x]) floorTiles.push({ tx: x, ty: y });
  }
  const farTiles = floorTiles.filter((t) => {
    const wpos = tileToWorld(t.tx, t.ty);
    return Math.hypot(wpos.x - spawn.x, wpos.z - spawn.z) > 14;
  });
  const pickTile = () => farTiles[Math.floor(rng() * farTiles.length)] || floorTiles[0];

  // 宝箱: 部屋の隅寄りに3つ（ボス階は2つ＋ボス撃破ボーナス）
  const isBoss = floor === 5 || floor === 10;
  const chests = [];
  const chestRooms = rooms.filter((r) => r !== spawnRoom);
  for (let i = 0; i < (isBoss ? 2 : 3) && chestRooms.length; i++) {
    const r = chestRooms.splice(Math.floor(rng() * chestRooms.length), 1)[0];
    const pos = tileToWorld(r.x + Math.floor(rng() * r.w), r.y + Math.floor(rng() * r.h));
    chests.push({ id: 'chest-' + i + '-' + Math.floor(rng() * 1e9), x: pos.x, z: pos.z, opened: false });
  }

  // 敵: 階層で強さ・種類が増える。上限18体（ラグ対策）。
  const enemies = [];
  const hpScale = (1 + (floor - 1) * 0.42) * (1 + 0.35 * Math.max(0, partySize - 1));
  const atkScale = 1 + (floor - 1) * 0.3;
  const pool = ENEMY_TYPES.filter((e) => e.kind !== 'boss' && e.minFloor <= floor);
  const count = Math.min(18, (isBoss ? 6 : 8) + floor);
  for (let i = 0; i < count; i++) {
    const t = pool[Math.floor(rng() * pool.length)];
    const tile = pickTile();
    const pos = tileToWorld(tile.tx, tile.ty);
    enemies.push(makeEnemy(t, pos.x, pos.z, floor, hpScale, atkScale, rng));
  }
  if (isBoss) {
    const bossType = ENEMY_MAP.get(floor === 10 ? 'boss10' : 'boss5');
    enemies.push(makeEnemy(bossType, stairs.x, stairs.z, floor,
      (1 + 0.45 * Math.max(0, partySize - 1)), 1, rng));
  }

  const rows = [];
  for (let y = 0; y < GRID_H; y++) {
    let row = '';
    for (let x = 0; x < GRID_W; x++) row += grid[y * GRID_W + x] ? '.' : '#';
    rows.push(row);
  }
  return {
    floor, seed, grid, rows, rooms, spawn, stairs, portal,
    chests, enemies, isBoss, bossAlive: isBoss,
  };
}
let enemySeq = 0;
function makeEnemy(t, x, z, floor, hpScale, atkScale, rng) {
  const hp = Math.round(t.hp * hpScale * (0.9 + (rng ? rng() * 0.2 : 0.1)));
  return {
    id: 'e' + (++enemySeq), type: t.id, name: t.name, icon: t.icon, kind: t.kind,
    x, z, hp, maxHp: hp,
    atk: t.atk * atkScale, speed: t.speed, range: t.range,
    atkCdMs: t.atkCdMs, xp: Math.round(t.xp * (1 + (floor - 1) * 0.35)),
    color: t.color, scale: t.scale, floor,
    lastAtkAt: 0, slowUntil: 0, tauntKey: null, tauntUntil: 0,
    dead: false, ry: 0,
  };
}
function publicEnemy(e) {
  return {
    id: e.id, type: e.type, name: e.name, icon: e.icon, kind: e.kind,
    x: Math.round(e.x * 100) / 100, z: Math.round(e.z * 100) / 100,
    hp: Math.max(0, Math.ceil(e.hp)), maxHp: e.maxHp,
    color: e.color, scale: e.scale, ry: e.ry,
  };
}
function floorView(inst) {
  const f = inst.current;
  return {
    instanceId: inst.id, floor: inst.floor, seed: f.seed,
    gridW: GRID_W, gridH: GRID_H, tile: TILE, rows: f.rows,
    spawn: f.spawn, stairs: f.stairs, portal: f.portal,
    chests: f.chests.map((c) => ({ id: c.id, x: c.x, z: c.z, opened: c.opened })),
    enemies: f.enemies.filter((e) => !e.dead).map(publicEnemy),
    isBoss: f.isBoss, bossAlive: f.bossAlive,
    startedAt: inst.startedAt,
  };
}
function lootView(member) {
  if (!member) return { coins: 0, materials: { screw: 0, sparkle: 0, gem: 0 }, treasures: [] };
  return {
    coins: member.loot.coins,
    materials: { ...member.loot.materials },
    treasures: member.loot.treasures.map((t) => ({ id: t.id, name: t.name, icon: t.icon, rarity: t.rarity, value: t.value })),
  };
}
function emptyLoot() {
  return { coins: 0, materials: { screw: 0, sparkle: 0, gem: 0 }, treasures: [] };
}
function isWalkable(inst, x, z) {
  const { tx, ty } = worldToTile(x, z);
  if (tx < 0 || ty < 0 || tx >= GRID_W || ty >= GRID_H) return false;
  return inst.current.grid[ty * GRID_W + tx] === 1;
}
function hasLineOfSight(inst, x1, z1, x2, z2) {
  const dist = Math.hypot(x2 - x1, z2 - z1);
  const steps = Math.max(1, Math.ceil(dist / 1.1));
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    if (!isWalkable(inst, x1 + (x2 - x1) * t, z1 + (z2 - z1) * t)) return false;
  }
  return true;
}

// ================= ドロップ・報酬（サーバー権威） =================
// 稼ぎ水準（期待値計算）: 宝箱 平均(18+15*階)コイン×3個＋敵ドロップ＋
// レア財宝換金で、地下1〜5階（ボス含む）約2,100コイン／周。
// 1周約25分＋全滅没収リスク込みで時給約4,500〜4,800（既存と同程度）。
// 地下1〜10階制覇は約7,000コイン／周で深層・ボス分だけ上振れする。
function rollTreasure(floor, bonusLuck) {
  const pool = TREASURES.filter((t) => t.minFloor <= floor);
  if (!pool.length) return null;
  let total = 0;
  const weights = pool.map((t) => {
    let w = RARITY_WEIGHT[t.rarity];
    if (t.rarity === 'epic' || t.rarity === 'legend') w *= 1 + (bonusLuck || 0);
    total += w;
    return w;
  });
  let r = Math.random() * total;
  for (let i = 0; i < pool.length; i++) {
    r -= weights[i];
    if (r <= 0) return pool[i];
  }
  return pool[0];
}
function grantLootToMember(member, floor, opts) {
  // opts: {coinBase, matChance, treasureChance, luck}
  const loot = member.loot;
  const coins = Math.max(0, Math.round(opts.coinBase * (0.7 + Math.random() * 0.7)));
  loot.coins += coins;
  const mats = { screw: 0, sparkle: 0, gem: 0 };
  if (Math.random() < opts.matChance) {
    const n = 1 + Math.floor(Math.random() * (1 + Math.floor(floor / 3)));
    for (let i = 0; i < n; i++) {
      const kind = floor >= 6 && Math.random() < 0.18 ? 'gem'
        : (Math.random() < 0.55 ? 'screw' : 'sparkle');
      mats[kind]++;
      loot.materials[kind]++;
    }
  }
  let treasure = null;
  if (Math.random() < opts.treasureChance) {
    treasure = rollTreasure(floor, opts.luck || 0);
    if (treasure) {
      loot.treasures.push(treasure);
      loot.coins += treasure.value;
    }
  }
  return { coins, mats, treasure };
}
function aliveMembers(inst) {
  const out = [];
  for (const [key, member] of inst.members) {
    const mp = playerByAccount(key);
    if (mp && mp.instanceId === inst.id && !mp.downed && mp.hp > 0) out.push({ key, member, player: mp });
  }
  return out;
}
function onEnemyKilled(inst, enemy, killer) {
  const floor = inst.floor;
  const isBoss = enemy.kind === 'boss';
  if (isBoss) inst.current.bossAlive = false;
  const events = [];
  for (const { member, player: mp } of aliveMembers(inst)) {
    const isKiller = killer && mp.id === killer.id;
    gainXp(mp, enemy.xp * (isKiller ? 1 : 0.7));
    const luck = (mp.profile.classId === 'thief' ? 0.5 : 0) + mp.profile.gear.lantern * 0.04;
    let got = null;
    if (isBoss) {
      got = grantLootToMember(member, floor, {
        coinBase: floor === 10 ? 1150 : 550, matChance: 1, treasureChance: 0.7, luck,
      });
      mp.profile.bossKills++;
      saveSoon(mp);
    } else if (Math.random() < 0.38) {
      got = grantLootToMember(member, floor, {
        coinBase: 5 + floor * 3, matChance: 0.55, treasureChance: 0.02, luck,
      });
    } else if (Math.random() < 0.35) {
      got = grantLootToMember(member, floor, {
        coinBase: 0, matChance: 1, treasureChance: 0, luck,
      });
    }
    if (got && (got.coins > 0 || got.treasure)) {
      sendTo(mp.id, 'loot', {
        source: isBoss ? 'boss' : 'enemy', enemyName: enemy.name,
        coins: got.coins, mats: got.mats,
        treasure: got.treasure ? { id: got.treasure.id, name: got.treasure.name, icon: got.treasure.icon, rarity: got.treasure.rarity, value: got.treasure.value } : null,
        loot: lootView(member), profile: mp.profile,
      });
    }
    events.push(mp.id);
  }
  broadcastInstance(inst, 'enemyDead', {
    enemyId: enemy.id, name: enemy.name, icon: enemy.icon, kind: enemy.kind,
    x: enemy.x, z: enemy.z, bossAlive: inst.current.bossAlive,
  });
  if (isBoss) {
    feed(`👑 ${killer ? killer.name : '冒険者'}たちが地下${floor}階のボス「${enemy.name}」を倒した！`);
  }
}
function damagePlayer(inst, p, rawDamage, sourceName) {
  if (p.downed || p.hp <= 0) return;
  const st = statsOf(p);
  let dmg = Math.max(1, rawDamage - st.def);
  if (p.shieldUntil && p.shieldUntil > Date.now()) dmg *= 0.5;
  dmg = Math.round(dmg * ENEMY_DMG_MULT * (0.85 + Math.random() * 0.3));
  p.hp -= dmg;
  sendTo(p.id, 'hurt', {
    damage: dmg, hp: Math.max(0, Math.ceil(p.hp)), maxHp: p.maxHp, source: sourceName,
  });
  broadcastInstance(inst, 'playerHp', { player: publicPlayer(p) });
  if (p.hp <= 0) onPlayerDown(inst, p);
}
function onPlayerDown(inst, p) {
  p.hp = 0;
  p.downed = true;
  p.profile.deaths++;
  saveSoon(p);
  const member = inst.members.get(p.accountKey);
  broadcastInstance(inst, 'playerDown', {
    player: publicPlayer(p), name: p.name,
    lootAtRisk: member ? member.loot.coins : 0,
  });
  const alive = aliveMembers(inst);
  if (alive.length === 0) {
    // 全滅: 持ち帰れなかった財宝・素材は没収。装備と既存コインは残る。
    const lost = [];
    for (const [key, m] of inst.members) {
      const mp = playerByAccount(key);
      lost.push({ name: mp ? mp.name : '', coins: m.loot.coins, treasures: m.loot.treasures.length });
      if (mp && mp.instanceId === inst.id) {
        sendTo(mp.id, 'wipe', { lostCoins: m.loot.coins, lostTreasures: m.loot.treasures.length, floor: inst.floor });
        respawnToTown(mp);
      }
    }
    destroyInstance(inst);
  }
}
function respawnToTown(p) {
  p.zone = 'town';
  p.instanceId = null;
  p.floor = 0;
  p.downed = false;
  p.maxHp = statsOf(p).maxHp;
  p.hp = p.maxHp;
  p.mp = 100;
  p.x = TOWN.spawn.x + (Math.random() * 4 - 2);
  p.z = TOWN.spawn.z + (Math.random() * 4 - 2);
  p.shieldUntil = 0;
  p.smokeUntil = 0;
  broadcastScope(p, 'join', { player: publicPlayer(p) }, p.id);
}
function destroyInstance(inst) {
  for (const key of inst.members.keys()) {
    if (instanceByAccount.get(key) === inst.id) instanceByAccount.delete(key);
  }
  instances.delete(inst.id);
  const party = inst.partyId ? parties.get(inst.partyId) : null;
  if (party) broadcastParty(party, 'party', { party: partyView(party) });
}
function startInstance(members, partyId) {
  // members: player[]
  const inst = {
    id: crypto.randomUUID(),
    partyId: partyId || null,
    floor: 1,
    startedAt: Date.now(),
    members: new Map(), // accountKey -> {loot, joinedAt, lastSeenAt}
    current: null,
  };
  inst.current = generateFloor(1, Math.floor(Math.random() * 1e9), members.length);
  instances.set(inst.id, inst);
  for (const p of members) {
    inst.members.set(p.accountKey, { loot: emptyLoot(), joinedAt: Date.now(), lastSeenAt: Date.now() });
    instanceByAccount.set(p.accountKey, inst.id);
    enterFloor(p, inst, true);
    p.profile.dungeonRuns++;
    p.profile.bestFloor = Math.max(p.profile.bestFloor, 1);
    saveSoon(p);
  }
  return inst;
}
function enterFloor(p, inst, fullHeal) {
  const f = inst.current;
  p.zone = 'dungeon';
  p.instanceId = inst.id;
  p.floor = inst.floor;
  p.downed = false;
  p.maxHp = statsOf(p).maxHp;
  if (fullHeal) { p.hp = p.maxHp; p.mp = 100; }
  else {
    p.hp = Math.min(p.maxHp, Math.max(1, p.hp) + Math.round(p.maxHp * 0.15));
    p.mp = Math.min(100, p.mp + 30);
  }
  const idx = [...inst.members.keys()].indexOf(p.accountKey);
  p.x = f.spawn.x + (idx % 2) * 1.6 - 0.8;
  p.z = f.spawn.z + Math.floor(idx / 2) * 1.6 - 0.8;
  if (!isWalkable(inst, p.x, p.z)) { p.x = f.spawn.x; p.z = f.spawn.z; }
  p.lastMoveAt = Date.now();
}
function descendInstance(inst) {
  inst.floor++;
  inst.current = generateFloor(inst.floor, Math.floor(Math.random() * 1e9), inst.members.size);
  for (const key of inst.members.keys()) {
    const mp = playerByAccount(key);
    if (!mp || mp.instanceId !== inst.id) continue;
    const wasDowned = mp.downed;
    enterFloor(mp, inst, false);
    if (wasDowned) mp.hp = Math.round(mp.maxHp * 0.3);
    mp.profile.bestFloor = Math.max(mp.profile.bestFloor, inst.floor);
    saveSoon(mp);
    sendTo(mp.id, 'floor', {
      dungeon: floorView(inst), player: publicPlayer(mp),
      players: visiblePlayers(mp), profile: mp.profile,
      loot: lootView(inst.members.get(key)),
    });
  }
  const party = inst.partyId ? parties.get(inst.partyId) : null;
  if (party) broadcastParty(party, 'party', { party: partyView(party) });
}

// ================= 敵AI（サーバー権威） =================
function enemyTick() {
  const now = Date.now();
  for (const inst of [...instances.values()]) {
    const alive = aliveMembers(inst);
    // 誰もいない（全員切断）インスタンスは5分で破棄＝財宝没収
    const anyOnline = [...inst.members.keys()].some((k) => {
      const mp = playerByAccount(k);
      return mp && mp.instanceId === inst.id;
    });
    if (!anyOnline) {
      if (!inst.emptySince) inst.emptySince = now;
      if (now - inst.emptySince > 5 * 60 * 1000) destroyInstance(inst);
      continue;
    }
    inst.emptySince = 0;
    // MP自然回復
    for (const { player: mp } of alive) {
      mp.mp = Math.min(100, mp.mp + 1.6);
    }
    let moved = false;
    for (const e of inst.current.enemies) {
      if (e.dead || alive.length === 0) continue;
      // ターゲット: 挑発優先、煙幕中は狙わない、それ以外は最寄り
      let target = null;
      if (e.tauntKey && e.tauntUntil > now) {
        const tp = playerByAccount(e.tauntKey);
        if (tp && tp.instanceId === inst.id && !tp.downed) target = tp;
      }
      if (!target) {
        let best = 1e9;
        for (const { player: mp } of alive) {
          if (mp.smokeUntil && mp.smokeUntil > now) continue;
          const d = Math.hypot(mp.x - e.x, mp.z - e.z);
          if (d < best) { best = d; target = mp; }
        }
        if (best > 17 && e.kind !== 'boss') target = null; // 索敵範囲外は待機
      }
      if (!target) continue;
      const dx = target.x - e.x;
      const dz = target.z - e.z;
      const dist = Math.hypot(dx, dz) || 0.001;
      e.ry = Math.atan2(dx, dz);
      const wantRange = e.kind === 'ranged' ? Math.max(6, e.range - 2.5) : e.range * 0.85;
      if (dist > wantRange) {
        const slow = e.slowUntil > now ? 0.45 : 1;
        const step = e.speed * slow * (ENEMY_TICK_MS / 1000);
        const nx = e.x + (dx / dist) * Math.min(step, dist - wantRange + 0.4);
        const nz = e.z + (dz / dist) * Math.min(step, dist - wantRange + 0.4);
        if (isWalkable(inst, nx, nz)) { e.x = nx; e.z = nz; moved = true; }
        else if (isWalkable(inst, nx, e.z)) { e.x = nx; moved = true; }
        else if (isWalkable(inst, e.x, nz)) { e.z = nz; moved = true; }
      } else if (e.kind === 'ranged' && dist < 4) {
        // 遠距離敵は距離を取る
        const step = e.speed * 0.8 * (ENEMY_TICK_MS / 1000);
        const nx = e.x - (dx / dist) * step;
        const nz = e.z - (dz / dist) * step;
        if (isWalkable(inst, nx, nz)) { e.x = nx; e.z = nz; moved = true; }
      }
      // 攻撃
      if (dist <= e.range + 0.6 && now - e.lastAtkAt >= e.atkCdMs) {
        if (e.kind === 'ranged' && !hasLineOfSight(inst, e.x, e.z, target.x, target.z)) {
          // 壁越しは撃たない
        } else {
          e.lastAtkAt = now;
          broadcastInstance(inst, 'enemyAttack', {
            enemyId: e.id, kind: e.kind, x: e.x, z: e.z,
            targetId: target.id, tx: target.x, tz: target.z,
          });
          damagePlayer(inst, target, e.atk, e.name);
        }
      }
    }
    if (moved || alive.length) {
      broadcastInstance(inst, 'enemies', {
        enemies: inst.current.enemies.filter((e) => !e.dead).map(publicEnemy),
        players: alive.map(({ player: mp }) => publicPlayer(mp)),
      });
    }
  }
}
setInterval(enemyTick, ENEMY_TICK_MS).unref();

// 放置プレイヤー掃除・パーティ整理
function tick() {
  const now = Date.now();
  for (const p of [...players.values()]) {
    if (now - p.lastSeen > 45000) removePlayer(p.id, 'timeout');
  }
  for (const party of [...parties.values()]) {
    for (const key of [...party.members]) {
      if (!playerByAccount(key)) {
        // 切断メンバーは残す（再接続で復帰）。全員いなければ解散。
      }
    }
    const anyOnline = [...party.members].some((k) => playerByAccount(k));
    if (!anyOnline) {
      if (!party.emptySince) party.emptySince = now;
      if (now - party.emptySince > 5 * 60 * 1000) {
        partyByCode.delete(party.code);
        parties.delete(party.id);
      }
    } else party.emptySince = 0;
  }
}
setInterval(tick, 5000).unref();

function removePlayer(id, reason) {
  const p = players.get(id);
  if (!p) return;
  players.delete(id);
  broadcastScope(p, 'leave', { id, name: p.name, reason: reason || 'leave' });
  // ダンジョンの席と財宝は切断猶予中保持（再接続で復帰、5分で没収）
  const party = partyOf(p);
  if (party) broadcastParty(party, 'party', { party: partyView(party) });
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
      const inst = p.instanceId ? instances.get(p.instanceId) : null;
      res.write(`event: init\ndata: ${JSON.stringify({
        players: visiblePlayers(p), serverTime: Date.now(),
        party: partyView(partyOf(p)),
        dungeon: inst ? floorView(inst) : null,
        loot: inst ? lootView(inst.members.get(p.accountKey)) : null,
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
        // 同じアカウントの既存プレイヤーは置き換え（場所・パーティ・ダンジョン席を引き継ぐ）
        let old = null;
        for (const o of [...players.values()]) {
          if (o.accountKey === accountKey) { old = o; players.delete(o.id); }
        }
        const p = {
          id: crypto.randomUUID(),
          token: crypto.randomBytes(16).toString('hex'),
          accountKey, discordId, name, color: profile.color, profile,
          x: TOWN.spawn.x, z: TOWN.spawn.z, ry: 0,
          moving: false, running: false,
          zone: 'town', instanceId: null, floor: 0, downed: false,
          hp: 1, maxHp: 1, mp: 100,
          partyId: old ? old.partyId : null,
          lastSeen: Date.now(), lastMoveAt: Date.now(), lastChatAt: 0,
          lastAtkAt: 0, skillAt: {}, shieldUntil: 0, smokeUntil: 0,
          saveTimer: null,
        };
        p.maxHp = statsOf(p).maxHp;
        p.hp = p.maxHp;
        // パーティ復帰
        if (p.partyId && !parties.has(p.partyId)) p.partyId = null;
        if (!p.partyId) {
          for (const party of parties.values()) {
            if (party.members.has(accountKey)) { p.partyId = party.id; break; }
          }
        }
        players.set(p.id, p);
        // ダンジョン席への復帰（切断猶予中）
        const instId = instanceByAccount.get(accountKey);
        const inst = instId ? instances.get(instId) : null;
        let restored = false;
        if (inst && inst.members.has(accountKey)) {
          if (old && old.instanceId === inst.id) {
            p.zone = 'dungeon'; p.instanceId = inst.id; p.floor = inst.floor;
            p.x = old.x; p.z = old.z; p.hp = Math.max(1, old.hp);
            p.mp = old.mp; p.downed = old.downed;
            restored = true;
          } else {
            enterFloor(p, inst, false);
            restored = true;
          }
          inst.members.get(accountKey).lastSeenAt = Date.now();
        } else if (old && old.zone === 'town') {
          p.x = old.x; p.z = old.z;
        }
        await saveProfile(accountKey, discordId, name, profile).catch(() => {});
        const view = await balanceView(p);
        broadcastScope(p, 'join', { player: publicPlayer(p) }, p.id);
        const party = partyOf(p);
        if (party) broadcastParty(party, 'party', { party: partyView(party) });
        return sendJson(res, 200, {
          ok: true, id: p.id, token: p.token, player: publicPlayer(p),
          players: visiblePlayers(p),
          profile, ...view, catalog: CATALOG, serverTime: Date.now(),
          party: partyView(party),
          dungeon: restored && inst ? floorView(inst) : null,
          loot: restored && inst ? lootView(inst.members.get(accountKey)) : null,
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
      const myInst = () => (p.instanceId ? instances.get(p.instanceId) : null);

      if (pathname === '/api/move') {
        if (p.downed) return sendJson(res, 200, { ok: true, x: p.x, z: p.z, downed: true });
        const now = Date.now();
        const dt = Math.min(2, Math.max(0, (now - p.lastMoveAt) / 1000));
        const speedCap = p.running ? MAX_SPEED : Math.max(9, statsOf(p).speed + 1.5);
        const allowance = speedCap * SPEED_MULT * dt + 1.2;
        let nx = Number(body.x); let nz = Number(body.z);
        if (!Number.isFinite(nx)) nx = p.x;
        if (!Number.isFinite(nz)) nz = p.z;
        const dx = nx - p.x; const dz = nz - p.z;
        const dist = Math.hypot(dx, dz);
        if (dist > allowance && dist > 0) {
          nx = p.x + dx * (allowance / dist);
          nz = p.z + dz * (allowance / dist);
        }
        if (p.zone === 'town') {
          const r = Math.hypot(nx, nz);
          if (r > TOWN_RADIUS) { nx *= TOWN_RADIUS / r; nz *= TOWN_RADIUS / r; }
        } else {
          const inst = myInst();
          if (!inst) { respawnToTown(p); return sendJson(res, 200, { ok: true, x: p.x, z: p.z, zone: 'town' }); }
          // 壁抜け防止: 目標が壁なら軸ごとに滑らせる
          if (!isWalkable(inst, nx, nz)) {
            if (isWalkable(inst, nx, p.z)) nz = p.z;
            else if (isWalkable(inst, p.x, nz)) nx = p.x;
            else { nx = p.x; nz = p.z; }
          }
        }
        p.x = Math.round(nx * 100) / 100;
        p.z = Math.round(nz * 100) / 100;
        if (Number.isFinite(Number(body.ry))) p.ry = Number(body.ry);
        p.moving = !!body.moving;
        p.running = !!body.running;
        p.lastMoveAt = now;
        broadcastScope(p, 'move', { player: publicPlayer(p) }, p.id);
        return sendJson(res, 200, { ok: true, x: p.x, z: p.z });
      }
      if (pathname === '/api/chat') {
        const text = sanitizeText(body.text, 120);
        if (!text) return sendJson(res, 400, { ok: false, error: 'empty' });
        const now = Date.now();
        if (now - p.lastChatAt < 400) return sendJson(res, 429, { ok: false, error: 'too fast' });
        p.lastChatAt = now;
        broadcastScope(p, 'chat', { id: p.id, name: p.name, color: p.color, text, ts: now });
        return sendJson(res, 200, { ok: true });
      }
      if (pathname === '/api/heartbeat') {
        const inst = myInst();
        return sendJson(res, 200, {
          ok: true, playerIds: visiblePlayers(p).map((o) => o.id),
          serverTime: Date.now(),
          version: APP_VERSION, maintenance: maintenanceView(),
          player: publicPlayer(p), party: partyView(partyOf(p)),
          loot: inst ? lootView(inst.members.get(p.accountKey)) : null,
        });
      }
      if (pathname === '/api/leave') {
        removePlayer(p.id, 'leave');
        return sendJson(res, 200, { ok: true });
      }
      if (pathname === '/api/state') {
        const inst = myInst();
        const view = await balanceView(p);
        return sendJson(res, 200, {
          ok: true, player: publicPlayer(p), players: visiblePlayers(p),
          profile: p.profile, ...view, party: partyView(partyOf(p)),
          dungeon: inst ? floorView(inst) : null,
          loot: inst ? lootView(inst.members.get(p.accountKey)) : null,
          version: APP_VERSION, maintenance: maintenanceView(),
        });
      }

      // ---- 職業変更（いつでも可） ----
      if (pathname === '/api/class/set') {
        const cls = CLASS_MAP.get(body.classId);
        if (!cls) return sendJson(res, 400, { ok: false, error: 'その職業はないよ' });
        const ratio = p.maxHp > 0 ? p.hp / p.maxHp : 1;
        p.profile.classId = cls.id;
        p.maxHp = statsOf(p).maxHp;
        p.hp = Math.max(1, Math.round(p.maxHp * ratio));
        if (p.downed) p.hp = 0;
        await saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
        broadcastScope(p, 'playerHp', { player: publicPlayer(p) });
        const party = partyOf(p);
        if (party) broadcastParty(party, 'party', { party: partyView(party) });
        return sendJson(res, 200, { ok: true, profile: p.profile, player: publicPlayer(p) });
      }

      // ---- パーティ ----
      if (pathname === '/api/party/create') {
        if (partyOf(p)) return sendJson(res, 409, { ok: false, error: 'すでにパーティに入っているよ' });
        let code = '';
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        do {
          code = Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
        } while (partyByCode.has(code));
        const party = {
          id: crypto.randomUUID(), code, leaderKey: p.accountKey,
          members: new Set([p.accountKey]), emptySince: 0,
        };
        parties.set(party.id, party);
        partyByCode.set(code, party.id);
        p.partyId = party.id;
        return sendJson(res, 200, { ok: true, party: partyView(party) });
      }
      if (pathname === '/api/party/join') {
        if (partyOf(p)) return sendJson(res, 409, { ok: false, error: 'すでにパーティに入っているよ。先に抜けてね' });
        const code = String(body.code || '').trim().toUpperCase();
        const party = parties.get(partyByCode.get(code));
        if (!party) return sendJson(res, 404, { ok: false, error: 'その招待コードのパーティはないよ' });
        if (party.members.size >= PARTY_MAX) {
          return sendJson(res, 409, { ok: false, error: `パーティは最大${PARTY_MAX}人までだよ` });
        }
        party.members.add(p.accountKey);
        p.partyId = party.id;
        broadcastParty(party, 'party', { party: partyView(party) });
        broadcastParty(party, 'feed', { text: `🎉 ${p.name} がパーティに合流した！` });
        // 進行中ダンジョンがあれば合流できることを知らせる
        return sendJson(res, 200, { ok: true, party: partyView(party) });
      }
      if (pathname === '/api/party/leave') {
        const party = partyOf(p);
        if (!party) return sendJson(res, 409, { ok: false, error: 'パーティに入っていないよ' });
        if (p.zone === 'dungeon') {
          return sendJson(res, 409, { ok: false, error: 'ダンジョンの中では抜けられないよ。帰還してからね' });
        }
        party.members.delete(p.accountKey);
        p.partyId = null;
        if (party.leaderKey === p.accountKey && party.members.size) {
          party.leaderKey = [...party.members][0];
        }
        if (!party.members.size) {
          partyByCode.delete(party.code);
          parties.delete(party.id);
        } else {
          broadcastParty(party, 'party', { party: partyView(party) });
        }
        return sendJson(res, 200, { ok: true, party: null });
      }

      // ---- ダンジョン出発・合流 ----
      if (pathname === '/api/dungeon/start') {
        if (p.zone === 'dungeon') return sendJson(res, 409, { ok: false, error: 'すでにダンジョンの中だよ' });
        if (Math.hypot(p.x - TOWN.entrance.x, p.z - TOWN.entrance.z) > 9) {
          return sendJson(res, 400, { ok: false, error: 'ダンジョン入口（北のポータル）まで近づいてね' });
        }
        const party = partyOf(p);
        let members = [p];
        if (party) {
          const active = [...instances.values()].find((i) => i.partyId === party.id);
          if (active) {
            return sendJson(res, 409, {
              ok: false, error: 'パーティはすでに潜っているよ。「合流」から入ってね',
              party: partyView(party),
            });
          }
          // 街にいるパーティメンバー全員で出発（切断中・別場所は置いていく＝後から合流可）
          members = [...party.members]
            .map((k) => playerByAccount(k))
            .filter((mp) => mp && mp.zone === 'town');
          if (!members.includes(p)) members.push(p);
        }
        const inst = startInstance(members, party ? party.id : null);
        for (const mp of members) {
          if (mp.id !== p.id) {
            sendTo(mp.id, 'floor', {
              dungeon: floorView(inst), player: publicPlayer(mp),
              players: visiblePlayers(mp), profile: mp.profile,
              loot: lootView(inst.members.get(mp.accountKey)),
              started: true,
            });
          }
        }
        if (party) broadcastParty(party, 'party', { party: partyView(party) });
        return sendJson(res, 200, {
          ok: true, dungeon: floorView(inst), player: publicPlayer(p),
          players: visiblePlayers(p), profile: p.profile,
          loot: lootView(inst.members.get(p.accountKey)),
          party: partyView(party),
        });
      }
      if (pathname === '/api/dungeon/join') {
        // 進行中パーティへの途中合流
        if (p.zone === 'dungeon') return sendJson(res, 409, { ok: false, error: 'すでにダンジョンの中だよ' });
        const party = partyOf(p);
        if (!party) return sendJson(res, 409, { ok: false, error: 'パーティに入ってから合流してね' });
        const inst = [...instances.values()].find((i) => i.partyId === party.id);
        if (!inst) return sendJson(res, 404, { ok: false, error: '進行中のダンジョンはないよ' });
        if (!inst.members.has(p.accountKey)) {
          if (inst.members.size >= PARTY_MAX) {
            return sendJson(res, 409, { ok: false, error: 'ダンジョンは満員だよ' });
          }
          inst.members.set(p.accountKey, { loot: emptyLoot(), joinedAt: Date.now(), lastSeenAt: Date.now() });
          p.profile.dungeonRuns++;
          p.profile.bestFloor = Math.max(p.profile.bestFloor, inst.floor);
          saveSoon(p);
        }
        instanceByAccount.set(p.accountKey, inst.id);
        enterFloor(p, inst, true);
        broadcastInstance(inst, 'join', { player: publicPlayer(p) });
        broadcastParty(party, 'party', { party: partyView(party) });
        return sendJson(res, 200, {
          ok: true, dungeon: floorView(inst), player: publicPlayer(p),
          players: visiblePlayers(p), profile: p.profile,
          loot: lootView(inst.members.get(p.accountKey)),
          party: partyView(party),
        });
      }
      if (pathname === '/api/dungeon/descend') {
        const inst = myInst();
        if (!inst || p.zone !== 'dungeon') return sendJson(res, 409, { ok: false, error: 'ダンジョンの中じゃないよ' });
        if (p.downed) return sendJson(res, 409, { ok: false, error: '倒れている間は降りられないよ' });
        if (inst.floor >= MAX_FLOOR) {
          return sendJson(res, 409, { ok: false, error: 'ここが最深部だよ。ポータルから帰還しよう' });
        }
        if (inst.current.bossAlive) {
          return sendJson(res, 409, { ok: false, error: 'ボスを倒すまで階段は開かないよ' });
        }
        const s = inst.current.stairs;
        if (Math.hypot(p.x - s.x, p.z - s.z) > 4.5) {
          return sendJson(res, 400, { ok: false, error: '階段まで近づいてね' });
        }
        descendInstance(inst);
        return sendJson(res, 200, {
          ok: true, dungeon: floorView(inst), player: publicPlayer(p),
          players: visiblePlayers(p), profile: p.profile,
          loot: lootView(inst.members.get(p.accountKey)),
        });
      }
      if (pathname === '/api/dungeon/return') {
        // 帰還して換金。txId冪等（再送しても二重換金しない）。
        const txId = validTxId(body.txId);
        if (!txId) return sendJson(res, 400, { ok: false, error: 'txId が必要だよ' });
        const useSmoke = !!body.useSmoke;
        const fingerprint = 'return:' + (useSmoke ? 'smoke' : 'portal');
        const out = await withAccountLock(p.accountKey, async () => {
          const replay = await txReplay(txId, p.accountKey, p.discordId, 'dungeon_return', fingerprint);
          if (replay && replay.conflict) return { status: 409, data: { ok: false, error: 'その取引IDはもう使われているよ。もう一度試してね' } };
          if (replay && replay.dup) return { status: 200, data: replay.dup };
          const inst = myInst();
          if (!inst || p.zone !== 'dungeon') {
            return { status: 409, data: { ok: false, error: 'ダンジョンの中じゃないよ' } };
          }
          if (p.downed) {
            return { status: 409, data: { ok: false, error: '倒れている間は帰還できないよ。仲間に起こしてもらってね' } };
          }
          if (useSmoke) {
            if ((p.profile.consumables.smoke || 0) < 1) {
              return { status: 409, data: { ok: false, error: '帰還の煙玉を持っていないよ' } };
            }
          } else {
            const portal = inst.current.portal;
            if (Math.hypot(p.x - portal.x, p.z - portal.z) > 5) {
              return { status: 400, data: { ok: false, error: '帰還ポータルまで近づいてね（煙玉ならどこからでも）' } };
            }
          }
          const member = inst.members.get(p.accountKey);
          const loot = member ? member.loot : emptyLoot();
          const banked = loot.coins;
          const cleared = inst.floor >= MAX_FLOOR && !inst.current.bossAlive;
          // 素材・図鑑をプロフィールへ確定
          for (const k of ['screw', 'sparkle', 'gem']) {
            p.profile.materials[k] += loot.materials[k] || 0;
          }
          const newTreasures = [];
          for (const t of loot.treasures) {
            if (!p.profile.collection[t.id]) newTreasures.push(t.id);
            p.profile.collection[t.id] = (p.profile.collection[t.id] || 0) + 1;
          }
          if (useSmoke) p.profile.consumables.smoke--;
          p.profile.totalBanked += banked;
          p.profile.totalEarned += banked;
          if (cleared) p.profile.dungeonClears++;
          const before = await balanceView(p);
          const result = {
            ok: true, banked, floor: inst.floor, cleared,
            materials: { ...loot.materials },
            treasures: loot.treasures.map((t) => ({ id: t.id, name: t.name, icon: t.icon, rarity: t.rarity, value: t.value })),
            newTreasures,
            profile: JSON.parse(JSON.stringify(p.profile)),
            balance: before.balance + banked,
            pendingDelta: before.pendingDelta + (p.discordId ? banked : 0),
          };
          const applied = await applyCoins(p, banked, 'dungeon_return',
            `ダンジョン地下${inst.floor}階から帰還・財宝換金`, txId, result, fingerprint);
          if (!applied) return { status: 409, data: { ok: false, error: 'その取引IDはもう使われているよ。もう一度試してね' } };
          txResults.set(txId, { accountKey: p.accountKey, kind: 'dungeon_return', fingerprint, result });
          await saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
          // インスタンスから離脱（残りの仲間は続行できる）
          inst.members.delete(p.accountKey);
          if (instanceByAccount.get(p.accountKey) === inst.id) instanceByAccount.delete(p.accountKey);
          const party = partyOf(p);
          respawnToTown(p);
          result.player = publicPlayer(p);
          result.players = visiblePlayers(p);
          result.party = partyView(party);
          if (inst.members.size === 0) destroyInstance(inst);
          else broadcastInstance(inst, 'leave', { id: p.id, name: p.name, reason: 'return' });
          if (party) broadcastParty(party, 'party', { party: partyView(party) });
          if (cleared) feed(`🏆 ${p.name} が地下10階を制覇して財宝 ${banked.toLocaleString('ja-JP')} コインを持ち帰った！`);
          return { status: 200, data: result };
        });
        return sendJson(res, out.status, out.data);
      }
      if (pathname === '/api/dungeon/chest') {
        const inst = myInst();
        if (!inst || p.zone !== 'dungeon') return sendJson(res, 409, { ok: false, error: 'ダンジョンの中じゃないよ' });
        if (p.downed) return sendJson(res, 409, { ok: false, error: '倒れている間は開けられないよ' });
        const chest = inst.current.chests.find((c) => c.id === body.chestId);
        if (!chest) return sendJson(res, 404, { ok: false, error: 'その宝箱はないよ' });
        if (chest.opened) return sendJson(res, 409, { ok: false, error: 'もう開いているよ' });
        if (Math.hypot(p.x - chest.x, p.z - chest.z) > 4) {
          return sendJson(res, 400, { ok: false, error: '宝箱まで近づいてね' });
        }
        chest.opened = true;
        const floor = inst.floor;
        // 罠: 盗賊は無効化。他は15%でダメージ（財宝はもらえる）
        let trap = 0;
        if (p.profile.classId !== 'thief' && Math.random() < 0.15) {
          trap = Math.round((8 + floor * 3) * ENEMY_DMG_MULT);
          p.hp = Math.max(1, p.hp - trap); // 罠では倒れない
        }
        // 個人ルート: 生存メンバー全員がそれぞれ財宝を得る
        for (const { member, player: mp } of aliveMembers(inst)) {
          const luck = (mp.profile.classId === 'thief' ? 0.6 : 0) + mp.profile.gear.lantern * 0.05;
          const thiefBonus = mp.profile.classId === 'thief' ? 1.25 : 1;
          const got = grantLootToMember(member, floor, {
            coinBase: (18 + floor * 15) * thiefBonus,
            matChance: 0.9, treasureChance: 0.12, luck,
          });
          sendTo(mp.id, 'loot', {
            source: 'chest', coins: got.coins, mats: got.mats,
            treasure: got.treasure ? { id: got.treasure.id, name: got.treasure.name, icon: got.treasure.icon, rarity: got.treasure.rarity, value: got.treasure.value } : null,
            loot: lootView(member), profile: mp.profile,
          });
        }
        broadcastInstance(inst, 'chest', { chestId: chest.id, openedBy: p.name, x: chest.x, z: chest.z });
        const member = inst.members.get(p.accountKey);
        return sendJson(res, 200, {
          ok: true, trap, player: publicPlayer(p),
          loot: lootView(member), profile: p.profile,
        });
      }

      // ---- 戦闘アクション（通常攻撃・スキル。ダメージはサーバー計算） ----
      if (pathname === '/api/dungeon/action') {
        const inst = myInst();
        if (!inst || p.zone !== 'dungeon') return sendJson(res, 409, { ok: false, error: 'ダンジョンの中じゃないよ' });
        if (p.downed) return sendJson(res, 409, { ok: false, error: '倒れているよ…仲間に起こしてもらってね' });
        const action = String(body.action || 'attack');
        const cls = classOf(p);
        const st = statsOf(p);
        const now = Date.now();
        const enemies = inst.current.enemies.filter((e) => !e.dead);
        const nearest = (maxRange) => {
          let best = null; let bestD = 1e9;
          for (const e of enemies) {
            const d = Math.hypot(e.x - p.x, e.z - p.z);
            if (d <= maxRange && d < bestD
              && (st.range <= 4 || hasLineOfSight(inst, p.x, p.z, e.x, e.z))) {
              best = e; bestD = d;
            }
          }
          return best;
        };
        const hitEnemy = (e, mult, critForce) => {
          const crit = critForce || Math.random() < st.crit;
          const dmg = Math.max(1, Math.round(
            st.atk * mult * DMG_MULT * (0.85 + Math.random() * 0.3) * (crit ? 1.8 : 1)));
          e.hp -= dmg;
          const killed = e.hp <= 0;
          if (killed) e.dead = true;
          broadcastInstance(inst, 'hit', {
            enemyId: e.id, damage: dmg, crit, x: e.x, z: e.z,
            hp: Math.max(0, Math.ceil(e.hp)), maxHp: e.maxHp, by: p.id,
          });
          if (killed) onEnemyKilled(inst, e, p);
          return { enemyId: e.id, damage: dmg, crit, killed };
        };

        if (action === 'attack') {
          if (now - p.lastAtkAt < st.atkCdMs * 0.85) {
            return sendJson(res, 429, { ok: false, error: '攻撃の間隔が短すぎるよ', cdMs: st.atkCdMs });
          }
          const target = nearest(st.range + 1.2);
          if (!target) return sendJson(res, 400, { ok: false, error: '射程内に敵がいないよ' });
          p.lastAtkAt = now;
          p.ry = Math.atan2(target.x - p.x, target.z - p.z);
          broadcastInstance(inst, 'playerAttack', {
            playerId: p.id, classId: cls.id, x: p.x, z: p.z,
            tx: target.x, tz: target.z, enemyId: target.id,
          });
          const r = hitEnemy(target, 1, false);
          return sendJson(res, 200, {
            ok: true, action, hits: [r], player: publicPlayer(p),
            loot: lootView(inst.members.get(p.accountKey)), profile: p.profile,
          });
        }

        const skillIdx = action === 'skill1' ? 0 : action === 'skill2' ? 1 : -1;
        if (skillIdx < 0) return sendJson(res, 400, { ok: false, error: 'そのアクションはないよ' });
        const skill = cls.skills[skillIdx];
        const lastAt = p.skillAt[skill.id] || 0;
        if (now - lastAt < skill.cdMs) {
          return sendJson(res, 429, {
            ok: false, error: `${skill.name}はあと${Math.ceil((skill.cdMs - (now - lastAt)) / 1000)}秒`,
            cdRemainMs: skill.cdMs - (now - lastAt),
          });
        }
        if (p.mp < skill.mp) return sendJson(res, 409, { ok: false, error: 'MPが足りないよ' });
        const hits = [];
        let note = '';
        // 効果ごとに前提チェック（不発でMP/CDを消費しない）
        if (skill.id === 'cleave' || skill.id === 'frost') {
          const around = enemies.filter((e) => Math.hypot(e.x - p.x, e.z - p.z) <= 5.5);
          if (!around.length) return sendJson(res, 400, { ok: false, error: '周囲に敵がいないよ' });
          p.mp -= skill.mp; p.skillAt[skill.id] = now;
          for (const e of around) {
            if (skill.id === 'frost') e.slowUntil = now + 4000;
            hits.push(hitEnemy(e, skill.id === 'cleave' ? 1.7 : 1.1, false));
          }
        } else if (skill.id === 'taunt') {
          p.mp -= skill.mp; p.skillAt[skill.id] = now;
          p.shieldUntil = now + 8000;
          for (const e of enemies) {
            if (Math.hypot(e.x - p.x, e.z - p.z) <= 15) {
              e.tauntKey = p.accountKey; e.tauntUntil = now + 8000;
            }
          }
          note = '敵の狙いを集めた！8秒間ダメージ半減';
        } else if (skill.id === 'fireball' || skill.id === 'backstab') {
          const target = nearest(st.range + 1.2);
          if (!target) return sendJson(res, 400, { ok: false, error: '射程内に敵がいないよ' });
          p.mp -= skill.mp; p.skillAt[skill.id] = now;
          p.ry = Math.atan2(target.x - p.x, target.z - p.z);
          if (skill.id === 'fireball') {
            const around = enemies.filter((e) => Math.hypot(e.x - target.x, e.z - target.z) <= 4.2);
            for (const e of around) hits.push(hitEnemy(e, e.id === target.id ? 2.2 : 1.4, false));
          } else {
            hits.push(hitEnemy(target, 2.6, true));
          }
        } else if (skill.id === 'heal' || skill.id === 'revive') {
          p.mp -= skill.mp; p.skillAt[skill.id] = now;
          const healAmt = Math.round(45 + p.profile.level * 6 + p.profile.gear.weapon * 4);
          let revived = null;
          if (skill.id === 'revive') {
            for (const [key] of inst.members) {
              const mp = playerByAccount(key);
              if (mp && mp.instanceId === inst.id && mp.downed) { revived = mp; break; }
            }
            if (revived) {
              revived.downed = false;
              revived.hp = Math.round(revived.maxHp * 0.5);
              revived.x = p.x + 1; revived.z = p.z + 1;
              if (!isWalkable(inst, revived.x, revived.z)) { revived.x = p.x; revived.z = p.z; }
              broadcastInstance(inst, 'revived', { player: publicPlayer(revived), by: p.name });
              note = `${revived.name} を起こした！`;
            }
          }
          for (const { player: mp } of aliveMembers(inst)) {
            const amt = skill.id === 'revive' && !revived ? healAmt * 2 : healAmt;
            mp.hp = Math.min(mp.maxHp, mp.hp + amt);
            broadcastInstance(inst, 'healed', {
              playerId: mp.id, amount: amt, hp: Math.ceil(mp.hp), maxHp: mp.maxHp,
            });
          }
          if (!note) note = skill.id === 'revive' ? '大回復した！' : 'パーティを回復した！';
        } else if (skill.id === 'smoke') {
          p.mp -= skill.mp; p.skillAt[skill.id] = now;
          p.smokeUntil = now + 6000;
          note = '煙幕！6秒間狙われない';
        }
        broadcastInstance(inst, 'skill', {
          playerId: p.id, classId: cls.id, skillId: skill.id,
          icon: skill.icon, name: skill.name, x: p.x, z: p.z,
        });
        broadcastInstance(inst, 'playerHp', { player: publicPlayer(p) });
        return sendJson(res, 200, {
          ok: true, action, skill: skill.id, hits, note,
          player: publicPlayer(p),
          loot: lootView(inst.members.get(p.accountKey)), profile: p.profile,
        });
      }

      // ---- 消耗品を使う ----
      if (pathname === '/api/item/use') {
        const item = CONSUMABLE_MAP.get(body.itemId);
        if (!item || item.id === 'smoke') {
          return sendJson(res, 400, { ok: false, error: '煙玉は帰還ボタンから使ってね' });
        }
        if ((p.profile.consumables[item.id] || 0) < 1) {
          return sendJson(res, 409, { ok: false, error: `${item.name}を持っていないよ` });
        }
        if (p.downed) return sendJson(res, 409, { ok: false, error: '倒れている間は使えないよ' });
        p.profile.consumables[item.id]--;
        if (item.id === 'potion') p.hp = Math.min(p.maxHp, p.hp + Math.round(p.maxHp * 0.45));
        if (item.id === 'elixir') { p.hp = p.maxHp; p.mp = 100; }
        await saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
        broadcastScope(p, 'playerHp', { player: publicPlayer(p) });
        return sendJson(res, 200, { ok: true, profile: p.profile, player: publicPlayer(p) });
      }

      // ---- 装備強化（素材のみ・コイン不可・txId冪等） ----
      if (pathname === '/api/gear/upgrade') {
        const gear = GEAR_MAP.get(body.gearId);
        if (!gear) return sendJson(res, 400, { ok: false, error: 'その装備はないよ' });
        const txId = validTxId(body.txId);
        if (!txId) return sendJson(res, 400, { ok: false, error: 'txId が必要だよ' });
        const fingerprint = 'gear:' + gear.id;
        const out = await withAccountLock(p.accountKey, async () => {
          const replay = await txReplay(txId, p.accountKey, p.discordId, 'gear', fingerprint);
          if (replay && replay.conflict) return { status: 409, data: { ok: false, error: 'その取引IDはもう使われているよ。もう一度試してね' } };
          if (replay && replay.dup) return { status: 200, data: replay.dup };
          const cur = p.profile.gear[gear.id];
          if (cur >= gear.maxLv) return { status: 409, data: { ok: false, error: 'もう最大レベルだよ' } };
          const cost = gearCost(cur + 1);
          for (const k of ['screw', 'sparkle', 'gem']) {
            if (p.profile.materials[k] < cost[k]) {
              const meta = MATERIALS.find((m) => m.id === k);
              return {
                status: 400,
                data: {
                  ok: false,
                  error: `${meta.icon} ${meta.name}が足りないよ（${p.profile.materials[k]}/${cost[k]}）ダンジョンで集めよう`,
                  profile: p.profile,
                },
              };
            }
          }
          for (const k of ['screw', 'sparkle', 'gem']) p.profile.materials[k] -= cost[k];
          p.profile.gear[gear.id] = cur + 1;
          const ratio = p.maxHp > 0 ? p.hp / p.maxHp : 1;
          p.maxHp = statsOf(p).maxHp;
          if (!p.downed) p.hp = Math.max(1, Math.round(p.maxHp * ratio));
          const view = await balanceView(p);
          const result = {
            ok: true, gearId: gear.id, gearLv: cur + 1, cost,
            profile: JSON.parse(JSON.stringify(p.profile)), ...view,
          };
          // コイン増減なし（delta 0）でも台帳に残して再起動後も冪等にする
          if (p.discordId) {
            await applyCoins(p, 0, 'gear', `${gear.name}をLv${cur + 1}に強化（素材のみ）`,
              txId, result, fingerprint);
          }
          txResults.set(txId, { accountKey: p.accountKey, kind: 'gear', fingerprint, result });
          await saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
          return { status: 200, data: result };
        });
        return sendJson(res, out.status, out.data);
      }

      // ---- 消耗品・衣装の購入（コイン・txId冪等） ----
      if (pathname === '/api/shop/buy') {
        const item = CONSUMABLE_MAP.get(body.itemId);
        const cosmetic = COSMETIC_MAP.get(body.itemId);
        const target = item || cosmetic;
        if (!target) return sendJson(res, 400, { ok: false, error: 'その商品はないよ' });
        const txId = validTxId(body.txId);
        if (!txId) return sendJson(res, 400, { ok: false, error: 'txId が必要だよ' });
        const kind = item ? 'consumable' : 'cosmetic';
        const fingerprint = kind + ':' + target.id;
        const out = await withAccountLock(p.accountKey, async () => {
          const replay = await txReplay(txId, p.accountKey, p.discordId, kind, fingerprint);
          if (replay && replay.conflict) return { status: 409, data: { ok: false, error: 'その取引IDはもう使われているよ。もう一度試してね' } };
          if (replay && replay.dup) return { status: 200, data: replay.dup };
          if (cosmetic && p.profile.cosmetics.includes(cosmetic.id)) {
            // 所有済みは着替えとして扱う（課金なし）
            if (cosmetic.color) { p.profile.color = cosmetic.color; p.color = cosmetic.color; }
            if (cosmetic.hat) p.profile.hat = cosmetic.hat;
            await saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
            broadcastScope(p, 'playerHp', { player: publicPlayer(p) });
            const view = await balanceView(p);
            return { status: 200, data: { ok: true, owned: true, profile: p.profile, player: publicPlayer(p), ...view } };
          }
          const before = await balanceView(p);
          if (before.balance < target.price) {
            return {
              status: 400,
              data: { ok: false, error: `コインが足りないよ（${before.balance}/${target.price}）`, ...before },
            };
          }
          if (item) {
            p.profile.consumables[item.id] = Math.min(99, (p.profile.consumables[item.id] || 0) + 1);
          } else {
            p.profile.cosmetics.push(cosmetic.id);
            if (cosmetic.color) { p.profile.color = cosmetic.color; p.color = cosmetic.color; }
            if (cosmetic.hat) p.profile.hat = cosmetic.hat;
          }
          const result = {
            ok: true, itemId: target.id, price: target.price,
            profile: JSON.parse(JSON.stringify(p.profile)),
            balance: before.balance - target.price,
            pendingDelta: before.pendingDelta - (p.discordId ? target.price : 0),
          };
          const applied = await applyCoins(p, -target.price, kind,
            `${target.name}を購入`, txId, result, fingerprint);
          if (!applied) return { status: 409, data: { ok: false, error: 'その取引IDはもう使われているよ。もう一度試してね' } };
          txResults.set(txId, { accountKey: p.accountKey, kind, fingerprint, result });
          await saveProfile(p.accountKey, p.discordId, p.name, p.profile).catch(() => {});
          broadcastScope(p, 'playerHp', { player: publicPlayer(p) });
          result.player = publicPlayer(p);
          return { status: 200, data: result };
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
            return res.end('<!DOCTYPE html><html lang="ja"><meta charset="utf-8"><title>よりみちダンジョン</title><body style="font-family:sans-serif;text-align:center;padding:40px">⚔️ よりみちダンジョン 準備中…</body></html>');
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
  server.listen(PORT, () => console.log(`yorimichi-dungeon listening on http://localhost:${PORT}`));
}
module.exports = {
  server, players, parties, instances, CATALOG, APP_VERSION, maintenance,
  normalizeProfile, defaultProfile, generateFloor, gearCost,
};
