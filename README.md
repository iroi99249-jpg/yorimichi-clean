# よりみちクリーン 🧹

3Dの街で役職を選んで暮らして働くマルチプレイRPゲーム。依存ゼロ Node.js（>=18）＋ SSE。
街は半径110（約220×220）で、住宅街（北西）・商店街（北東）・公園（南西）・駅前（南東）の
4区画＋中心の広場。昼夜はクライアント側で日本時間に連動する。

## 遊び方

1. 街に入る（本番は Discord ログイン必須、名前は Discord 表示名固定。
   ログイン未設定の環境では名前を入れてゲスト入室できる）
2. 区画ごとに常時7件（全体28件）湧いている困りごとを、街を歩いて探して作業開始。
   方向ガイド・ミニマップの点・マーカーはなく、ゴミ袋や壊れたベンチなどの実物を見つける形。
   ミニゲームは3種: 連打（tap）・タイミング（timing）・長押し（hold）
3. 完了すると **コイン**（Discordコインへ同期）と **特殊素材** が手に入る
   - 🔩 **ねじ** … 修理系の仕事から多め
   - ✨ **きらめき** … 清掃系の仕事から多め
   - 高ランクほど素材が多く、依頼案件は素材2倍
4. **道具強化はコインでは買えない。素材のみ**で強化する
   （ほうき→掃除機→高圧洗浄機、ドライバー→電動工具→プロ工具セット、手袋→作業服→プロ装備）。
   強化で作業が速くなり、高ランクの仕事が解放される
5. コインの使い道は **衣装・見た目**（服の色・帽子・王冠）だけ
6. 依頼掲示板: 3〜5分ごとに高額依頼（通常の約2.5倍＝報酬2倍＋ボーナス）が湧く（最大3件、期限10分）。
   受注すると10分間その人専用になる
7. きれいさゲージ（0〜100）は仕事で+1〜4。満タンでオンライン全員に
   各200コイン＋素材（ねじ2・きらめき2）ボーナス、ゲージはリセット
8. XPでレベルアップ（累計XPしきい値 `60*(n-1)+20*(n-1)^2`）。
   高ランク仕事はレベルと道具の両方が必要

仕事は17種（ゴミ拾い・草むしり・窓拭き・側溝掃除・落書き消し・噴水掃除・雪かき・外壁洗浄・
高所窓拭き・自転車修理・フェンス修理・ベンチ修理・看板修理・街灯交換・バス停修理・
水道管修理・エレベーター点検）、ランク1〜5、報酬10〜500コイン。

### 街RP（役職・犯罪・警察）

右側の🎭ボタンで役職を選べる（転職後は10分クールダウン）。近づくとアクションボタンが出る。

- **清掃員🧹 / 修理屋🔧**: 得意な仕事で報酬+20%・素材+1。他の役職でも清掃・修理はできる
- **カフェ店員☕**: 商店街のカフェでお客さんの注文を聞き、メニューから選んでトレーに乗せて出す。
  正確に出すほど報酬アップ
- **配達員🛵**: 広場の配達ステーションで荷物を受け取り、宛先の区画の家に住む人へ届ける。
  速いほどボーナス。荷物を持っている間は少し遅い
- **警察👮**: 3区画以上を巡回すると10分ごとに給料300、NPC犯罪イベントの制圧、
  指名手配★のプレイヤーを近くで逮捕（報酬200+★×150）。在職中は犯罪不可
- **医者🩺**: いまは役職だけ（治療は今後）。**無職🚶**は自由に暮らせる
- **犯罪**（警察以外）: スリ（街の人・他プレイヤー、成功率70%）、空き巣（住宅街の留守の家で盗品）、
  強盗（商店街の店、★+3）、闇取引（商店街の裏路地の買い取り屋で盗品を価値の70%で売却）
- **指名手配★0〜5**: 名前の横に表示され、10分で1つ減る。★3以上は警察NPCが追いかけてくる
- **逮捕・刑務所**: 駅前の警察署・刑務所に収監（刑期★×1分、最大5分）。
  罰金★×300（所持金の50%上限）と盗品没収。刑務所の清掃作業で刑期を15秒ずつ短くできる
- **被害者保護**: 他プレイヤーへのスリは所持金の2%・最大120コイン、同じ人には1時間に1回まで。
  Lv3未満と「スリ対象外」設定の人は対象外（設定中は自分もスリ不可）。プレイヤーの家は空き巣対象外

## 稼ぎ水準（釣りとの比較）

- ランク出現率 1:40% / 2:30% / 3:18% / 4:9% / 5:3% 込みで **平均報酬 約60コイン/件**
- 1サイクル（移動＋作業）約45秒想定で **時間あたり約4,800コイン**
- 釣り序盤（約59コイン/匹・1分弱サイクル）と同水準に合わせてある
- 依頼（約2.5倍）とゲージ満タンボーナス（全員200コイン）は上乗せ分。
  道具強化は素材制なので、コインの稼ぎがそのまま強化速度にはならない
- 合法の役職（カフェ・配達・警察）は時給約3,600〜5,400に収まるよう調整
  （カフェは1件約45〜65を約35秒、配達は1件約45〜75を往復約40秒サイクル想定。
  ダッシュが速い分、1件あたりは設計書の当初案より小さくして時給を合わせた）
- 犯罪は期待値で合法の約1.0〜1.5倍まで。強盗は1回800〜1,600だが
  クールダウン8分・★+3・罰金900・刑期で期待値を抑えている

## コイン同期の仕組み

残高の正本は Discord Bot 側 economy。このサーバーは Turso に
「最後に同期した確定残高（`clean_wallets`）＋未同期の台帳（`clean_ledger`）」を持ち、
Bot が定期的に取りに来る。

- `GET /api/coin-sync/pending`（ヘッダー `x-coin-sync-secret` 必須）
  → `{entries:[{txId,discordId,delta,kind,detail}], wallets:[{id,name}]}`
- `POST /api/coin-sync/confirm` `{users:[{id,name,balance}], ackTxIds:[]}`
  → 確定残高を反映し、台帳を同期済みにする
- 台帳に載るのは仕事・依頼・ゲージボーナス・衣装購入と、RPの報酬/罰金/スリ被害など
  （kind: `cafe` / `delivery` / `police_event` / `patrol` / `arrest` / `fine` /
  `pickpocket` / `pickpocket_loss` / `robbery` / `fence`）。
  **道具強化は素材のみなので台帳に記録しない**
- ゲスト（ログイン未設定環境）のコインはサーバーメモリのローカル残高で、同期対象外

プロフィール（レベル・XP・素材・道具・衣装・色）は Turso `clean_accounts`
（`discord_id, name, save_json, updated_at`）に保存。Turso 未設定時はメモリのみ。

## 環境変数

| 変数 | 用途 |
|---|---|
| `PORT` | 待ち受けポート（既定 3000。Render が自動設定） |
| `DISCORD_CLIENT_ID` | Discord アプリの Client ID |
| `DISCORD_CLIENT_SECRET` | Discord アプリの Client Secret |
| `TURSO_DATABASE_URL` | Turso の URL（`libsql://` でも可） |
| `TURSO_AUTH_TOKEN` | Turso の認証トークン |
| `SESSION_SECRET` | セッションクッキー署名鍵（任意。未設定時は Client Secret から導出） |
| `AUTH_RELAY_URL` | Discord 通信を Cloudflare Worker 経由にする場合の URL（429回避、任意） |
| `COIN_SYNC_SECRET` | Bot とのコイン同期の共有秘密（Bot 側設定と同じ値。未設定だと同期APIは503） |
| `CLEAN_WALLET_STORE` | `memory` で財布・プロフィールをメモリに（テスト専用。本番では設定しない） |
| `CLEAN_GAUGE_START` | ゲージ初期値（テスト用） |
| `CLEAN_START_MATERIALS` | 新規プロフィールの初期素材 `"ねじ,きらめき"`（テスト・開発用） |
| `CLEAN_DURATION_SCALE` | 作業時間の倍率（テスト用） |
| `CLEAN_SPEED_MULT` | 移動速度上限の倍率（テスト用） |
| `CLEAN_REQUEST_INTERVAL_MS` | 依頼の湧き間隔を固定（テスト用。既定は3〜5分ランダム） |
| `CLEAN_REQUEST_RANK` | 依頼ランクを固定（テスト用） |
| `CLEAN_TICK_MS` | 定期処理の間隔（テスト用、既定5000） |

ログイン必須になる条件は `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` /
`TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` の4つが揃ったとき（釣りと同じ）。
揃っていない環境ではゲスト入室可。セッションクッキーは `clean_session`
（HMAC署名、30日）、OAuth state は `clean_oauth_state`。

## Discord Redirect URI 登録手順

1. [Discord Developer Portal](https://discord.com/developers/applications) でアプリを作成
   （釣り・麻雀とは別アプリ推奨）
2. OAuth2 → Redirects に本番URLのコールバックを追加:
   `https://yorimichi-clean.onrender.com/auth/discord/callback`
   （ローカル確認用に `http://localhost:3000/auth/discord/callback` も追加可）
3. Client ID / Client Secret を Render の環境変数へ設定
4. スコープは `identify` のみ（Bot 招待は不要）

## Render デプロイ手順

1. GitHub にリポジトリを作って push（`render.yaml` 同梱）
2. Render → New → Blueprint でリポジトリを指定
   （`yorimichi-clean` / free / healthCheckPath `/api/health` / autoDeploy）
3. 環境変数を設定: `DISCORD_CLIENT_ID`・`DISCORD_CLIENT_SECRET`・
   `TURSO_DATABASE_URL`・`TURSO_AUTH_TOKEN`・`COIN_SYNC_SECRET`
   （必要なら `SESSION_SECRET`・`AUTH_RELAY_URL`）
4. デプロイ後 `https://yorimichi-clean.onrender.com/api/health` が `{"ok":true}` を返すこと、
   Discord ログインできることを確認
5. Bot 側のコイン同期設定にこのサービスの URL と同じ `COIN_SYNC_SECRET` を登録
   （釣りと同じ同期の仕組み。Bot 側の対応が別途必要）

## 構成

```
server.js        サーバー全部（静的配信・SSE・認証・台帳・ゲームロジック）
rp.js            街RPの役職・犯罪・指名手配のカタログと純粋ロジック
public/index.html クライアント（3D表示・ミニゲーム・昼夜）
test/test.js     サーバーテスト（子プロセス起動、113項目）
test/rp.test.js  rp.js の単体テスト（26項目）
package.json     start / test スクリプト（依存ゼロ）
render.yaml      Render Blueprint
```

## API 概要

- `GET /api/health` / `GET /api/me` / `GET /auth/discord` /
  `GET /auth/discord/callback` / `POST /auth/logout`
- `POST /api/join` → プレイヤー・ジョブ・依頼・ゲージ・プロフィール・残高・カタログ
  （`catalog: {jobTypes, tools, districts, cosmetics, roles, cafeMenu, rpSpots}`。
  tools の `price` は素材コスト。応答に `rp` / `npcs` / `policeEvent` も含む）
- `GET /api/events?id=&token=` SSE
  （`init` / `join` / `leave` / `move` / `chat` / `job` / `gauge` / `request` / `feed` /
  `npc` / `rp`）
- `POST /api/move`（速度検証・半径110クランプ）/ `POST /api/chat`（120字・400ms制限）/
  `POST /api/heartbeat` / `POST /api/leave`
- `POST /api/job/start`（距離6以内・道具/レベル・ロック90秒）→ `{durationMs, mini}`
- `POST /api/job/complete`（最短時間80%・txId冪等）→
  `{reward, xp, level, gauge, materials, profile, balance, pendingDelta}`
- `POST /api/request/accept`（依頼を10分予約。作業は job/start に依頼IDを渡す）
- `POST /api/tool/buy`（**素材のみ**。コイン残高不変・台帳記録なし・txId冪等）
- `POST /api/cosmetic/buy`（コイン。台帳記録・txId冪等）
- `POST /api/role/set`（役職変更・10分クールダウン）/ `POST /api/rp/settings`（スリ対象外）/
  `POST /api/rp/state`（RP状態・NPC・事件）
- `POST /api/rp/start` / `POST /api/rp/complete` / `POST /api/rp/cancel`
  （カフェ・配達・事件・逮捕・スリ・空き巣・強盗・闇取引・刑務所作業。
  距離・役職・クールダウン・最短時間をサーバーで検証、txId冪等）
- `GET /api/coin-sync/pending` / `POST /api/coin-sync/confirm`（Bot同期）

## テスト

```bash
npm test            # node test/test.js（113項目）
node test/rp.test.js  # rp.js 単体テスト（26項目）
```

ゲスト2人入室・移動速度検証・ジョブ開始/完了（遠距離/早すぎ拒否）・素材獲得・
素材でのみ強化可（コイン残高不変・素材不足拒否・冪等）・依頼の受注競合と素材2倍・
ゲージ満タンボーナス・ログイン設定済み時の401と名前固定・
coin-sync pending/confirm・衣装のコイン購入に加え、役職変更とクールダウン・役職ボーナス・
カフェ注文・配達・警察の巡回/事件/逮捕・犯罪4種・指名手配の減衰・罰金・刑務所と出所・
被害者保護（Lv3未満/対象外/上限/再スリ制限）・警察の犯罪不可までを確認する。
