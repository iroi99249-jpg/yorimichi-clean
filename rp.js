'use strict';
/*
 * よりみちクリーン 街RP化 Phase1+2 ロジック
 *
 * server.js が require('./rp') で読み込む。
 * ここには副作用のないカタログと純粋ロジックだけを置く
 * （状態変更・コイン付与・SSE配信は server.js 側の責務）。
 *
 * 数値の基準: 既存の清掃・修理は平均約60コイン/45秒 = 時給約4,800。
 * 合法の役職は時給3,600〜5,400、犯罪は期待値で合法の1.0〜1.5倍。
 */

// ================= 役職カタログ =================
// bonusCategory: 既存 JOB_TYPES の category と一致したら報酬ボーナス。
// uniform: 制服色（クライアントの服色に反映。衣装購入とは別枠）。
const ROLES = [
  { id: 'none',     label: '無職',     icon: '🚶', bonusCategory: null,     uniform: null,      desc: '自由に暮らす。犯罪もできる' },
  { id: 'cleaner',  label: '清掃員',   icon: '🧹', bonusCategory: 'clean',  uniform: '#63E6BE', desc: '清掃の仕事で報酬+20%・素材+1' },
  { id: 'repairer', label: '修理屋',   icon: '🔧', bonusCategory: 'repair', uniform: '#FFA94D', desc: '修理の仕事で報酬+20%・素材+1' },
  { id: 'cafe',     label: 'カフェ店員', icon: '☕', bonusCategory: null,   uniform: '#FF8FAB', desc: '商店街のカフェで注文を作って出す' },
  { id: 'delivery', label: '配達員',   icon: '🛵', bonusCategory: null,     uniform: '#55D6F5', desc: '荷物を届ける。速いほどボーナス' },
  { id: 'police',   label: '警察',     icon: '👮', bonusCategory: null,     uniform: '#4DABF7', desc: '巡回と事件対応で稼ぐ。在職中は犯罪不可' },
  { id: 'doctor',   label: '医者',     icon: '🩺', bonusCategory: null,     uniform: '#F1F3F5', desc: '治療は今後のアップデートで追加予定', phase: 3 },
];
const ROLE_MAP = new Map(ROLES.map((r) => [r.id, r]));
const ROLE_CHANGE_COOLDOWN_MS = 10 * 60 * 1000;
const ROLE_BONUS_PCT = 20; // 役職一致時の報酬上乗せ%

function canChangeRole(profile, now, cooldownMs) {
  if (!profile || !profile.roleChangedAt) return { ok: true };
  const remain = profile.roleChangedAt + (cooldownMs || ROLE_CHANGE_COOLDOWN_MS) - now;
  if (remain > 0) return { ok: false, remainMs: remain };
  return { ok: true };
}

// 既存の仕事報酬への役職ボーナス。jobType は JOB_TYPES の1件。
function roleJobBonus(profile, jobType) {
  const role = ROLE_MAP.get(profile && profile.role);
  if (!role || !role.bonusCategory || role.bonusCategory !== jobType.category) {
    return { coinPct: 0, materialPlus: 0 };
  }
  return { coinPct: ROLE_BONUS_PCT, materialPlus: 1 };
}
function applyRoleBonus(reward, profile, jobType) {
  const b = roleJobBonus(profile, jobType);
  return Math.round(reward * (1 + b.coinPct / 100));
}

// ================= カフェ =================
// 注文: NPC客がメニューから1〜3品注文。正確に作るほどボーナス。
const CAFE_MENU = [
  { id: 'coffee', label: 'コーヒー', icon: '☕', price: 30, makeSec: 5 },
  { id: 'latte',  label: 'カフェラテ', icon: '🥛', price: 40, makeSec: 7 },
  { id: 'cake',   label: 'ケーキ', icon: '🍰', price: 50, makeSec: 6 },
  { id: 'sand',   label: 'サンドイッチ', icon: '🥪', price: 45, makeSec: 8 },
  { id: 'parfait', label: 'パフェ', icon: '🍨', price: 70, makeSec: 10 },
];
const CAFE_MENU_MAP = new Map(CAFE_MENU.map((m) => [m.id, m]));
// 報酬 = 合計価格の45%（店員の取り分）×正確さ（全品正解で+30%、
// 1品ミスごとに-15%、最低0）。客が目の前にいて回転が速い分、
// 1件あたりは小さくして時給を合法水準（約4,700）に合わせる。
function cafeReward(orderIds, madeIds) {
  const total = orderIds.reduce((s, id) => s + ((CAFE_MENU_MAP.get(id) || {}).price || 0), 0);
  const order = [...orderIds].sort();
  const made = [...madeIds].sort();
  let miss = 0;
  const pool = [...made];
  for (const id of order) {
    const i = pool.indexOf(id);
    if (i >= 0) pool.splice(i, 1); else miss++;
  }
  miss += pool.length;
  const pct = miss === 0 ? 130 : Math.max(0, 100 - miss * 15);
  return { reward: Math.max(5, Math.round(total * 0.45 * pct / 100)), miss, perfect: miss === 0 };
}

// ================= 配達 =================
// 報酬 = 基本25 + 距離ボーナス + 速さボーナス。遅れると減額（最低25）。
// ダッシュ（13u/s）だと区画間も十数秒で着くため、1件は45〜80程度にし、
// 往復約40秒サイクルで時給約4,800に合わせる。
const DELIVERY = { base: 25, perUnit: 0.35, fastBonusMax: 20, min: 25, deadlineSecPerUnit: 0.55 };
function deliveryReward(distUnits, elapsedSec) {
  const distBonus = Math.round(distUnits * DELIVERY.perUnit);
  const deadline = Math.max(25, distUnits * DELIVERY.deadlineSecPerUnit);
  let fast = 0;
  if (elapsedSec <= deadline) {
    fast = Math.round(DELIVERY.fastBonusMax * (1 - elapsedSec / deadline));
  }
  const latePenalty = elapsedSec > deadline * 2 ? 15 : 0;
  return Math.max(DELIVERY.min, DELIVERY.base + distBonus + fast - latePenalty);
}

// ================= 警察（Phase1: NPCイベント・巡回） =================
const POLICE = {
  patrolPay: 300,          // 巡回給料（10分ごと、区画を回っていることが条件）
  patrolIntervalMs: 10 * 60 * 1000,
  npcEventRewardMin: 150,  // NPC犯罪イベント制圧（約4分に1件）
  npcEventRewardMax: 280,
  arrestBase: 200,         // Phase2: 逮捕報酬 = base + ★×perStar
  arrestPerStar: 150,
};
function arrestReward(stars) {
  return POLICE.arrestBase + Math.max(0, Math.min(5, stars)) * POLICE.arrestPerStar;
}

// ================= 犯罪（Phase2用に数値だけ先行定義） =================
const CRIMES = {
  pickpocket: { label: 'スリ', icon: '🤏', successRate: 0.70, gainMin: 30, gainMax: 120, starsOnFail: 1, starsOnWitness: 1, witnessRate: 0.25, cooldownMs: 30 * 1000, durationSec: 3, victimCooldownMs: 60 * 60 * 1000 },
  burglary:   { label: '空き巣', icon: '🏠', successRate: 0.85, gainMin: 200, gainMax: 600, starsOnAlarm: 2, alarmRate: 0.20, durationSec: 15, cooldownMs: 150 * 1000, houseCooldownMs: 4 * 60 * 1000 },
  robbery:    { label: '強盗', icon: '🔫', successRate: 0.90, gainMin: 800, gainMax: 1600, stars: 3, durationSec: 20, cooldownMs: 8 * 60 * 1000, shopCooldownMs: 10 * 60 * 1000 },
  fence:      { label: '闇取引', icon: '💰', witnessRate: 0.15, starsOnWitness: 1, durationSec: 4, cooldownMs: 20 * 1000 },
  fenceRate: 0.70, // 盗品の買い取り率
};
const STOLEN_LABELS = ['宝石のブローチ', '高級腕時計', '銀の食器セット', '骨董の壺', 'ブランドバッグ', '金のネックレス', '古い絵画', '限定フィギュア'];
const WANTED = {
  max: 5,
  decayMsPerStar: 10 * 60 * 1000, // ★1につき10分で1減る
  finePerStar: 300,               // 罰金 = ★×300（所持金の50%上限）
  jailMsPerStar: 60 * 1000,       // 刑期 = ★×1分（最大5分）
};
// 経過時間で★を減衰させる。戻り値 {stars, updatedAt} を profile に保存する。
function decayWanted(stars, updatedAt, now, decayMs) {
  const per = decayMs || WANTED.decayMsPerStar;
  let s = Math.max(0, Math.min(WANTED.max, Math.floor(stars) || 0));
  let at = updatedAt || now;
  while (s > 0 && now - at >= per) {
    s -= 1;
    at += per;
  }
  if (s === 0) at = now;
  return { stars: s, updatedAt: at };
}
function addWanted(stars, delta) {
  return Math.max(0, Math.min(WANTED.max, (Math.floor(stars) || 0) + delta));
}
function fineFor(stars, balance) {
  const fine = Math.max(0, Math.min(WANTED.max, stars)) * WANTED.finePerStar;
  return Math.min(fine, Math.floor(Math.max(0, balance) * 0.5));
}
function jailMsFor(stars, msPerStar) {
  return Math.max(0, Math.min(WANTED.max, stars)) * (msPerStar || WANTED.jailMsPerStar);
}
// 他プレイヤーへのスリ上限: 所持金の2%・上限120。Lv3未満と対象外設定は不可。
function pickpocketCap(victim) {
  if (!victim || victim.noSteal || (victim.level || 1) < 3) return 0;
  return Math.min(CRIMES.pickpocket.gainMax, Math.floor(Math.max(0, victim.balance || 0) * 0.02));
}
function fenceValue(itemValue) {
  return Math.round(Math.max(0, itemValue) * CRIMES.fenceRate);
}

// ================= プロフィール追加キー =================
// server.js の defaultProfile / normalizeProfile に組み込む初期値と正規化。
function rpProfileDefaults() {
  return {
    role: 'none', roleChangedAt: 0, roleXp: {},
    wanted: 0, wantedUpdatedAt: 0, jailedUntil: 0,
    stolenItems: [], noSteal: false,
    delivery: null, stealCooldowns: {}, lastRobberyAt: 0, lastBurglaryAt: 0,
    crimeStats: { pickpocket: 0, burglary: 0, robbery: 0, arrests: 0, jailed: 0 },
    // Phase3
    house: null, hunger: 100, stamina: 100,
  };
}
function normalizeRpProfile(p) {
  const d = rpProfileDefaults();
  if (!ROLE_MAP.has(p.role)) p.role = d.role;
  p.roleChangedAt = Math.max(0, Math.floor(Number(p.roleChangedAt) || 0));
  p.roleXp = (p.roleXp && typeof p.roleXp === 'object' && !Array.isArray(p.roleXp)) ? p.roleXp : {};
  p.wanted = Math.max(0, Math.min(WANTED.max, Math.floor(Number(p.wanted) || 0)));
  p.wantedUpdatedAt = Math.max(0, Math.floor(Number(p.wantedUpdatedAt) || 0));
  p.jailedUntil = Math.max(0, Math.floor(Number(p.jailedUntil) || 0));
  p.stolenItems = Array.isArray(p.stolenItems)
    ? p.stolenItems.filter((i) => i && typeof i.label === 'string' && Number.isFinite(i.value)).slice(0, 20)
    : [];
  p.noSteal = !!p.noSteal;
  p.delivery = (p.delivery && typeof p.delivery === 'object'
    && typeof p.delivery.recipientId === 'string'
    && Number.isFinite(p.delivery.startedAt)) ? p.delivery : null;
  p.stealCooldowns = (p.stealCooldowns && typeof p.stealCooldowns === 'object'
    && !Array.isArray(p.stealCooldowns)) ? p.stealCooldowns : {};
  p.lastRobberyAt = Math.max(0, Math.floor(Number(p.lastRobberyAt) || 0));
  p.lastBurglaryAt = Math.max(0, Math.floor(Number(p.lastBurglaryAt) || 0));
  const cs = (p.crimeStats && typeof p.crimeStats === 'object') ? p.crimeStats : {};
  p.crimeStats = {
    pickpocket: Math.max(0, Math.floor(Number(cs.pickpocket) || 0)),
    burglary: Math.max(0, Math.floor(Number(cs.burglary) || 0)),
    robbery: Math.max(0, Math.floor(Number(cs.robbery) || 0)),
    arrests: Math.max(0, Math.floor(Number(cs.arrests) || 0)),
    jailed: Math.max(0, Math.floor(Number(cs.jailed) || 0)),
  };
  if (!p.house || typeof p.house !== 'object') p.house = null;
  p.hunger = Math.max(0, Math.min(100, Math.floor(Number(p.hunger ?? 100))));
  p.stamina = Math.max(0, Math.min(100, Math.floor(Number(p.stamina ?? 100))));
  return p;
}

module.exports = {
  ROLES, ROLE_MAP, ROLE_CHANGE_COOLDOWN_MS, ROLE_BONUS_PCT,
  canChangeRole, roleJobBonus, applyRoleBonus,
  CAFE_MENU, CAFE_MENU_MAP, cafeReward,
  DELIVERY, deliveryReward,
  POLICE, arrestReward,
  CRIMES, STOLEN_LABELS, WANTED, decayWanted, addWanted, fineFor, jailMsFor,
  pickpocketCap, fenceValue,
  rpProfileDefaults, normalizeRpProfile,
};
