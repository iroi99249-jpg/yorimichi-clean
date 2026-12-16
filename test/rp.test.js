'use strict';
/* 下書きロジックの単体テスト。node rp.test.js で全PASSすること。 */
const RP = require('../rp');
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS ' + name); }
  else { failed++; console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')); }
}

// 役職
check('役職7種（医者はPhase3）', RP.ROLES.length === 7 && RP.ROLE_MAP.get('doctor').phase === 3);
check('転職直後はクールダウン', RP.canChangeRole({ roleChangedAt: 1000 }, 1000 + 60 * 1000).ok === false);
check('10分後は転職可', RP.canChangeRole({ roleChangedAt: 1000 }, 1000 + 10 * 60 * 1000).ok === true);
check('清掃員×清掃仕事は+20%', RP.applyRoleBonus(100, { role: 'cleaner' }, { category: 'clean' }) === 120);
check('清掃員×修理仕事はボーナスなし', RP.applyRoleBonus(100, { role: 'cleaner' }, { category: 'repair' }) === 100);
check('役職一致で素材+1', RP.roleJobBonus({ role: 'repairer' }, { category: 'repair' }).materialPlus === 1);

// カフェ
const perfect = RP.cafeReward(['coffee', 'cake'], ['cake', 'coffee']);
check('カフェ全品正解は取り分45%×1.3', perfect.perfect && perfect.reward === Math.round(80 * 0.45 * 1.3), JSON.stringify(perfect));
const miss1 = RP.cafeReward(['coffee', 'cake'], ['coffee', 'latte']);
check('カフェ1品ミスは減額', miss1.miss === 2 && miss1.reward === Math.round(80 * 0.45 * 0.7), JSON.stringify(miss1));

// 配達
check('配達は速いほど高い', RP.deliveryReward(60, 20) > RP.deliveryReward(60, 70));
check('配達は大遅れでも最低25', RP.deliveryReward(10, 9999) >= 25);
check('配達の時給水準（65uを15秒・往復約40秒サイクルで時給約4,800）',
  RP.deliveryReward(65, 15) >= 45 && RP.deliveryReward(65, 15) <= 75,
  String(RP.deliveryReward(65, 15)));

// 警察・逮捕
check('逮捕報酬 ★3で650', RP.arrestReward(3) === 650);
check('逮捕報酬 ★は5で頭打ち', RP.arrestReward(99) === RP.arrestReward(5));

// 指名手配
check('★は5で頭打ち', RP.addWanted(4, 3) === 5);
const T0 = 1000000;
const decayed = RP.decayWanted(3, T0, T0 + 25 * 60 * 1000);
check('★は10分で1減る', decayed.stars === 1, JSON.stringify(decayed));
check('★0では基準時刻が現在に', RP.decayWanted(1, T0, T0 + 60 * 60 * 1000).stars === 0);
check('罰金は所持金の50%上限', RP.fineFor(5, 1000) === 500 && RP.fineFor(5, 100000) === 1500);
check('刑期は★×1分・最大5分', RP.jailMsFor(3) === 180000 && RP.jailMsFor(99) === 300000);

// スリ・闇取引
check('スリ上限は所持金2%・上限120', RP.pickpocketCap({ level: 5, balance: 10000 }) === 120
  && RP.pickpocketCap({ level: 5, balance: 1000 }) === 20);
check('Lv3未満と対象外設定はスリ不可', RP.pickpocketCap({ level: 2, balance: 10000 }) === 0
  && RP.pickpocketCap({ level: 9, balance: 10000, noSteal: true }) === 0);
check('盗品は70%で買い取り', RP.fenceValue(1000) === 700);

// プロフィール互換
const old = RP.normalizeRpProfile({ level: 3, xp: 100 });
check('旧プロフィールに初期値が入る', old.role === 'none' && old.wanted === 0 && Array.isArray(old.stolenItems));
const bad = RP.normalizeRpProfile({ role: 'hacker', wanted: 99, hunger: 500, stolenItems: 'x' });
check('不正値は正規化される', bad.role === 'none' && bad.wanted === 5 && bad.hunger === 100 && bad.stolenItems.length === 0);

check('犯罪4種の定義', !!(RP.CRIMES.pickpocket && RP.CRIMES.burglary && RP.CRIMES.robbery && RP.CRIMES.fence));
check('強盗は★+3・クールダウン8分', RP.CRIMES.robbery.stars === 3 && RP.CRIMES.robbery.cooldownMs === 480000);
check('旧プロフィールに配達・スリ保護キーが入る',
  old.delivery === null && typeof old.stealCooldowns === 'object' && old.noSteal === false);

console.log(`\n${passed} PASS / ${failed} FAIL`);
process.exit(failed ? 1 : 0);
