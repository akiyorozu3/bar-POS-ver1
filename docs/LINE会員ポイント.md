# LINE会員ポイント（コンカフェ向け）

公式LINEを窓口にした会員ポイント。POS（iPad）でワンタイムQRを出し、お客様がLINEのマイページで読み取るとポイントが付く。ポイントは特典交換のみに使う（会計の値引きには使わない）。

## 構成

| 部分 | 場所 | 役割 |
| --- | --- | --- |
| POS「ポイント」タブ | `src/components/LoyaltyScreen.tsx` | ワンタイムQRの発行、特典交換の確定、会員一覧、設定（ランク／QR種類／特典） |
| お客様マイページ | `m/index.html` → `src/customer/` | LINEミニアプリ（LIFF）のエンドポイント `/m/`。ランク・残高・特典・履歴、QR読み取り、交換コード表示 |
| Cloud Functions | `functions/src/` | `lineLogin` / `claimGrant` / `requestRedeem` / `confirmRedeem`。残高とランクの書き込みはここだけ |
| Firestoreルール | `firestore.rules` | スタッフ＝パスワード認証、お客様＝カスタムトークン（uid `line:<LINEのユーザーID>`）で区別 |

### Firestore コレクション

- `loyalty/config` … `{ basis: 'points' | 'visits', ranks: [{ id, name, threshold, multiplier }] }`
- `qrTypes/{id}` … `{ name, points, sortOrder }`
- `rewards/{id}` … `{ name, cost, minRankId, active, sortOrder }`
- `pointGrants/{id}` … ワンタイムQR。ドキュメントIDがQRに入る。`status: open → claimed / cancelled`、有効期限10分（ルール上の上限15分）
- `customers/{line:xxx}` … `{ displayName, balance, totalEarned, visits, lastVisitDay, rankId, rankName }`
- `customers/{uid}/ledger/{id}` … ポイント履歴（付与・交換）。将来「直近◯ヶ月の実績」方式を足すときはここから再計算する
- `redemptions/{id}` … 交換申請。6桁コード、`status: pending → done / cancelled / expired`、有効期限10分

### ルールの考え方

- **付与**：QRのポイント数はQR種類の設定と一致しないと発行できない。読み取り時は「その時点のランクの倍率」をかけて付与し、同じQRは1回しか使えない
- **ランク**：累計獲得ポイント（交換しても減らない）または来店回数で判定。来店回数は営業日単位（同じ営業日に何度読んでも1回）。昇格ラインを変えた場合、各会員のランクは次にQRを読んだときに再計算される
- **交換**：お客様が申請（コード発行）した時点ではポイントは減らない。スタッフがPOSでコードを確定した時点で引く

> ⚠ このブランチで `firestore.rules` の `isAuthed()` を「パスワード認証のスタッフのみ」に変えています。POSのアカウントはすべてメール/パスワード認証なので既存の動作は変わりませんが、ほかの認証方式で入っている端末があれば弾かれます。

## ローカルでの動作確認（エミュレーター）

```bash
npm ci && npm --prefix functions ci
npm run emu            # ターミナル1：auth / firestore / functions
npm run seed:emu       # ターミナル2：owner / staff アカウントなどを作成
npm run test:loyalty   # 付与・昇格・不正防止・権限・交換の通しテスト
npm run dev:emu        # POS（http://localhost:5173/）→ ownerでログイン →「ポイント」タブ
#                       お客様マイページ（http://localhost:5173/m/）→ テスト用ログイン
```

エミュレーターでは LINE に接続せず、マイページは「テスト用ログイン」になる。POSでQRを出し、QRの下のURL（またはQRを読み取ったURL）をマイページのテスト欄に貼ると付与できる。

## 本番（bar-pos-concafe）への導入手順

1. **Firebase を Blaze プランにする**（Cloud Functions に必要）
2. **LINE側の準備**
   - LINE公式アカウントを作成し、萬を管理者に追加
   - LINE Developers で、公式アカウントと同じプロバイダーに **LINEミニアプリチャネル** を作成
   - エンドポイントURL：`https://bar-pos-concafe.web.app/m/`
   - スコープ：`openid` `profile`
   - 「Scan QR」を有効にする（マイページの「お店のQRを読み取る」に必要）
   - 発行された **チャネルID** と **LIFF ID** を控える
3. **Functions のパラメータ**：初回 `firebase deploy` 時に聞かれるので入力する（`functions/.env.bar-pos-concafe` に書いてもよい）
   - `LINE_CHANNEL_ID` … ミニアプリチャネルのチャネルID
   - `BUSINESS_DAY_START_HOUR` … `10`（POSの `VITE_BUSINESS_DAY_START_HOUR` と同じ値）
4. **デプロイ**
   ```bash
   npm --prefix functions ci
   npm run deploy:concafe:functions   # Functions とルール
   ```
5. **POS側の有効化**：`.env.concafe` の `VITE_LOYALTY_ENABLED=true` と `VITE_LIFF_ID=<LIFF ID>` のコメントを外し、`npm run deploy:concafe`
6. **公式LINEのリッチメニュー**に「マイページ」ボタンを置き、リンク先を `https://miniapp.line.me/<LIFF ID>` にする
7. POSの「ポイント」→「設定」で、ランク・QR種類・特典を登録する

## 今後の拡張

- 応援投票：`pointGrants.cast` / ledger の `cast` に担当キャストが記録されているので、キャスト別の集計や投票はここから作れる
- 「直近◯ヶ月の実績で毎月見直し」方式：ledger から集計する月次の定期実行関数を追加する
