// LINE会員ポイントの通しテスト（エミュレーター専用）。
// 前提: ターミナル1) npm run emu   ターミナル2) npm run seed:emu（owner/staff を作成）
// 実行:  npm run test:loyalty
//
// 確認すること:
//  1. 設定（ランク・QR種類・特典）をオーナーが登録できる
//  2. スタッフがワンタイムQRを発行 → お客様が読み取ってポイント付与、ランク倍率・昇格が効く
//  3. 同じQRの2回目・ポイント数を改ざんしたQRは弾かれる
//  4. お客様は売上（transactions）や他人の会員情報を読めない
//  5. 特典交換：申請 → POSで確定 → 残高が減る。ランク限定特典はランク不足だと弾かれる

import { initializeApp } from 'firebase/app'
import {
  getFirestore, connectFirestoreEmulator, doc, setDoc, getDoc, getDocs, addDoc, collection, Timestamp,
} from 'firebase/firestore'
import { getAuth, connectAuthEmulator, signInWithEmailAndPassword, signInWithCustomToken, signOut } from 'firebase/auth'
import { getFunctions, connectFunctionsEmulator, httpsCallable } from 'firebase/functions'
import assert from 'node:assert/strict'

const cfg = { apiKey: 'demo-api-key', projectId: 'demo-bar-pos', authDomain: 'demo-bar-pos.firebaseapp.com' }
const DOMAIN = process.env.VITE_AUTH_ID_DOMAIN || 'bar-pos.local'

function client(name) {
  const app = initializeApp(cfg, name)
  const db = getFirestore(app)
  const auth = getAuth(app)
  const fns = getFunctions(app, 'asia-northeast1')
  connectFirestoreEmulator(db, '127.0.0.1', 8085)
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true })
  connectFunctionsEmulator(fns, '127.0.0.1', 5001)
  return { db, auth, call: (n, d) => httpsCallable(fns, n)(d).then((r) => r.data) }
}

async function rejects(p, label) {
  try { await p } catch (e) { console.log(`  ✓ 拒否された: ${label}（${e.code ?? ''} ${e.message}）`); return }
  throw new Error(`拒否されるべき操作が通った: ${label}`)
}

const owner = client('owner')
const staff = client('staff')
const cust = client('cust')
const other = client('other')

await signInWithEmailAndPassword(owner.auth, `owner@${DOMAIN}`, 'password')
await signInWithEmailAndPassword(staff.auth, `staff@${DOMAIN}`, '000000')

console.log('1. 設定を登録')
await setDoc(doc(owner.db, 'loyalty/config'), {
  basis: 'points',
  ranks: [
    { id: 'bronze', name: 'ブロンズ', threshold: 0, multiplier: 1 },
    { id: 'silver', name: 'シルバー', threshold: 50, multiplier: 1.2 },
  ],
})
await setDoc(doc(owner.db, 'qrTypes/goodDrink'), { name: 'いいドリンク', points: 30, sortOrder: 10 })
await setDoc(doc(owner.db, 'qrTypes/janken'), { name: 'じゃんけん勝ち', points: 10, sortOrder: 20 })
await setDoc(doc(owner.db, 'rewards/cheki'), { name: 'チェキ', cost: 40, minRankId: '', active: true, sortOrder: 10 })
await setDoc(doc(owner.db, 'rewards/vip'), { name: 'VIP特典', cost: 0, minRankId: 'silver', active: true, sortOrder: 20 })
await rejects(setDoc(doc(staff.db, 'qrTypes/x'), { name: 'x', points: 999, sortOrder: 1 }), 'スタッフがQR種類を変更')

const issue = (qrTypeId, qrName, basePoints) => addDoc(collection(staff.db, 'pointGrants'), {
  qrTypeId, qrName, basePoints, cast: 'りな', status: 'open',
  createdAt: Timestamp.now(), expiresAt: Timestamp.fromMillis(Date.now() + 10 * 60_000),
})

console.log('2. お客様ログイン（mock） → 付与')
const tag = Date.now().toString(36)
const { token } = await cust.call('lineLogin', { idToken: `mock:Utest${tag}:テスト太郎` })
await signInWithCustomToken(cust.auth, token)
const uid = cust.auth.currentUser.uid

const g1 = await issue('goodDrink', 'いいドリンク', 30)
const r1 = await cust.call('claimGrant', { grantId: g1.id })
assert.equal(r1.points, 30); assert.equal(r1.rankName, 'ブロンズ')
console.log(`  ✓ +${r1.points}pt（${r1.rankName}）次: ${r1.next?.name} まで ${r1.next?.remaining}`)

const g2 = await issue('goodDrink', 'いいドリンク', 30)
const r2 = await cust.call('claimGrant', { grantId: g2.id })
assert.equal(r2.points, 30); assert.equal(r2.rankUp, true); assert.equal(r2.rankName, 'シルバー')
console.log(`  ✓ +${r2.points}pt → ${r2.rankName}に昇格`)

const g3 = await issue('janken', 'じゃんけん勝ち', 10)
const r3 = await cust.call('claimGrant', { grantId: g3.id })
assert.equal(r3.points, 12) // シルバー 1.2倍
console.log(`  ✓ シルバー倍率: 10pt → +${r3.points}pt（残高 ${r3.balance}）`)

const me = (await getDoc(doc(cust.db, `customers/${uid}`))).data()
assert.equal(me.balance, 72); assert.equal(me.totalEarned, 72); assert.equal(me.visits, 1)
console.log(`  ✓ 来店回数は同じ営業日なので1回: visits=${me.visits}`)

console.log('3. 不正の防止')
await rejects(cust.call('claimGrant', { grantId: g1.id }), '同じQRの2回目')
await rejects(issue('janken', 'じゃんけん勝ち', 999), 'ポイント数を改ざんしたQRの発行')
await rejects(addDoc(collection(staff.db, 'pointGrants'), {
  qrTypeId: 'janken', qrName: 'x', basePoints: 10, cast: '', status: 'open',
  createdAt: Timestamp.now(), expiresAt: Timestamp.fromMillis(Date.now() + 24 * 3600_000),
}), '有効期限が長すぎるQR')
await rejects(setDoc(doc(cust.db, `customers/${uid}`), { balance: 99999 }, { merge: true }), 'お客様が残高を書き換え')

console.log('4. お客様はPOSのデータを読めない')
await rejects(getDocs(collection(cust.db, 'transactions')), '売上の閲覧')
await rejects(getDocs(collection(cust.db, 'casts')), 'キャスト情報の閲覧')
await rejects(getDocs(collection(cust.db, 'pointGrants')), 'QR発行履歴の閲覧')
const o = await other.call('lineLogin', { idToken: `mock:Uother${tag}:別の人` })
await signInWithCustomToken(other.auth, o.token)
await rejects(getDoc(doc(other.db, `customers/${uid}`)), '他人の会員情報の閲覧')

console.log('5. 特典交換')
await rejects(other.call('requestRedeem', { rewardId: 'vip' }), 'ランク不足（ブロンズでVIP特典）')
const t = await cust.call('requestRedeem', { rewardId: 'cheki' })
assert.match(t.code, /^\d{6}$/)
console.log(`  ✓ 交換コード発行: ${t.code}`)
await rejects(cust.call('confirmRedeem', { code: t.code }), 'お客様自身が交換を確定')
const done = await staff.call('confirmRedeem', { code: t.code })
assert.equal(done.balance, 32)
console.log(`  ✓ POSで確定: ${done.rewardName} -${done.cost}pt → 残高 ${done.balance}`)
await rejects(staff.call('confirmRedeem', { code: t.code }), '同じコードの2回目')
await rejects(cust.call('requestRedeem', { rewardId: 'cheki' }), '残高不足')
const after = (await getDoc(doc(cust.db, `customers/${uid}`))).data()
assert.equal(after.totalEarned, 72) // 交換しても累計は減らない＝ランクは下がらない
console.log('  ✓ 交換しても累計獲得ポイント（ランク判定）は減らない')

await Promise.all([owner, staff, cust, other].map((c) => signOut(c.auth)))
console.log('\nすべてOK')
process.exit(0)
