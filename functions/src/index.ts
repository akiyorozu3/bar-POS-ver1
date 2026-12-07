/**
 * LINE会員ポイントの Cloud Functions。
 *
 * - lineLogin      : LINEのIDトークンを検証し、Firebaseのカスタムトークンを発行（お客様）
 * - claimGrant     : ワンタイムQRを読み取ってポイントを付与（お客様）
 * - requestRedeem  : 特典交換を申請し、6桁の交換コードを発行（お客様）
 * - confirmRedeem  : 交換コードを確認してポイントを引く（スタッフ／POS）
 *
 * ポイント残高・ランクの書き込みはここでしか行わない（Firestoreルールでクライアントの書き込みは禁止）。
 */

import { initializeApp } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore'
import { onCall, HttpsError, type CallableRequest } from 'firebase-functions/v2/https'
import { defineString, defineInt } from 'firebase-functions/params'
import { randomInt } from 'node:crypto'
import {
  normalizeConfig, rankFor, nextRank, applyMultiplier, businessDay,
} from './loyalty'

initializeApp()
const db = getFirestore()

const REGION = 'asia-northeast1'
/** LINEミニアプリ（LINEログイン）チャネルのチャネルID。デプロイ時に設定する */
const LINE_CHANNEL_ID = defineString('LINE_CHANNEL_ID', { default: '' })
/** 営業日の始まりの時刻（POSの VITE_BUSINESS_DAY_START_HOUR と合わせる） */
const BUSINESS_DAY_START_HOUR = defineInt('BUSINESS_DAY_START_HOUR', { default: 17 })
/** 交換コードの有効期限（分） */
const REDEEM_TTL_MIN = 10

const IS_EMULATOR = process.env.FUNCTIONS_EMULATOR === 'true'

// ── 認証まわり ─────────────────────────────────────

function requireCustomer(req: CallableRequest): string {
  const uid = req.auth?.uid
  if (!uid || req.auth?.token.firebase?.sign_in_provider !== 'custom' || !uid.startsWith('line:')) {
    throw new HttpsError('unauthenticated', 'LINEでログインしてください')
  }
  return uid
}

function requireStaff(req: CallableRequest): string {
  const auth = req.auth
  if (!auth || auth.token.firebase?.sign_in_provider !== 'password') {
    throw new HttpsError('permission-denied', 'スタッフ用アカウントでログインしてください')
  }
  return auth.token.email ?? auth.uid
}

interface LineProfile { sub: string; name?: string; picture?: string }

async function verifyLineIdToken(idToken: string): Promise<LineProfile> {
  // エミュレーターでは "mock:<ユーザーID>:<表示名>" を受け付ける（LINEに接続せず動作確認するため）
  if (IS_EMULATOR && idToken.startsWith('mock:')) {
    const [, sub, name] = idToken.split(':')
    if (!sub) throw new HttpsError('invalid-argument', 'mock token が不正です')
    return { sub, name: name || 'テストユーザー' }
  }
  const channelId = LINE_CHANNEL_ID.value()
  if (!channelId) throw new HttpsError('failed-precondition', 'LINE_CHANNEL_ID が未設定です')
  const res = await fetch('https://api.line.me/oauth2/v2.1/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id_token: idToken, client_id: channelId }),
  })
  if (!res.ok) throw new HttpsError('unauthenticated', 'LINEのログイン情報を確認できませんでした')
  const body = (await res.json()) as LineProfile
  if (!body.sub) throw new HttpsError('unauthenticated', 'LINEのログイン情報が不正です')
  return body
}

// ── lineLogin ──────────────────────────────────────

export const lineLogin = onCall({ region: REGION }, async (req) => {
  const idToken = (req.data as { idToken?: unknown })?.idToken
  if (typeof idToken !== 'string' || !idToken) throw new HttpsError('invalid-argument', 'idToken が必要です')

  const profile = await verifyLineIdToken(idToken)
  const uid = `line:${profile.sub}`
  const ref = db.doc(`customers/${uid}`)

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref)
    const base = {
      displayName: profile.name ?? '',
      pictureUrl: profile.picture ?? '',
      lastLoginAt: FieldValue.serverTimestamp(),
    }
    if (snap.exists) {
      tx.update(ref, base)
    } else {
      const config = normalizeConfig((await tx.get(db.doc('loyalty/config'))).data())
      const rank = rankFor(config, { totalEarned: 0, visits: 0 })
      tx.set(ref, {
        ...base,
        balance: 0,
        totalEarned: 0,
        visits: 0,
        lastVisitDay: '',
        rankId: rank.id,
        rankName: rank.name,
        createdAt: FieldValue.serverTimestamp(),
      })
    }
  })

  const token = await getAuth().createCustomToken(uid)
  return { token }
})

// ── claimGrant ─────────────────────────────────────

export const claimGrant = onCall({ region: REGION }, async (req) => {
  const uid = requireCustomer(req)
  const grantId = (req.data as { grantId?: unknown })?.grantId
  if (typeof grantId !== 'string' || !/^[A-Za-z0-9]{10,40}$/.test(grantId)) {
    throw new HttpsError('invalid-argument', 'QRコードが正しくありません')
  }

  const grantRef = db.doc(`pointGrants/${grantId}`)
  const custRef = db.doc(`customers/${uid}`)
  const configRef = db.doc('loyalty/config')
  const now = Date.now()

  return db.runTransaction(async (tx) => {
    const [grantSnap, custSnap, configSnap] = await Promise.all([
      tx.get(grantRef), tx.get(custRef), tx.get(configRef),
    ])
    if (!grantSnap.exists) throw new HttpsError('not-found', 'このQRコードは使えません')
    const g = grantSnap.data()!
    if (g.status !== 'open') throw new HttpsError('failed-precondition', 'このQRコードは使用済みです')
    if ((g.expiresAt as Timestamp).toMillis() < now) throw new HttpsError('deadline-exceeded', 'QRコードの有効期限が切れています。スタッフに再表示を頼んでください')
    if (!custSnap.exists) throw new HttpsError('failed-precondition', '会員情報が見つかりません。開き直してください')

    const c = custSnap.data()!
    const config = normalizeConfig(configSnap.data())
    const before = { totalEarned: c.totalEarned ?? 0, visits: c.visits ?? 0 }
    const rankBefore = rankFor(config, before)
    // 付与ポイントは「読み取った時点のランク」の倍率で計算する
    const points = applyMultiplier(Number(g.basePoints) || 0, rankBefore)

    const day = businessDay(now, BUSINESS_DAY_START_HOUR.value())
    const isNewVisit = c.lastVisitDay !== day
    const after = {
      totalEarned: before.totalEarned + points,
      visits: before.visits + (isNewVisit ? 1 : 0),
    }
    const rankAfter = rankFor(config, after)
    const balance = (c.balance ?? 0) + points

    tx.update(custRef, {
      balance,
      totalEarned: after.totalEarned,
      visits: after.visits,
      lastVisitDay: day,
      rankId: rankAfter.id,
      rankName: rankAfter.name,
    })
    // ポイント履歴（いつ・どのQRで・何pt）。将来の「直近◯ヶ月」方式はここから再計算できる
    tx.set(custRef.collection('ledger').doc(), {
      type: 'earn',
      points,
      basePoints: g.basePoints,
      multiplier: rankBefore.multiplier,
      rankId: rankBefore.id,
      qrTypeId: g.qrTypeId,
      qrName: g.qrName ?? '',
      cast: g.cast ?? '',
      grantId,
      businessDay: day,
      balanceAfter: balance,
      at: FieldValue.serverTimestamp(),
    })
    tx.update(grantRef, {
      status: 'claimed',
      claimedBy: uid,
      claimedPoints: points,
      claimedAt: FieldValue.serverTimestamp(),
    })

    const next = nextRank(config, after)
    return {
      points,
      qrName: g.qrName ?? '',
      balance,
      rankName: rankAfter.name,
      rankUp: rankAfter.id !== rankBefore.id && rankAfter.threshold > rankBefore.threshold,
      next: next ? { name: next.rank.name, remaining: next.remaining, basis: config.basis } : null,
    }
  })
})

// ── requestRedeem ──────────────────────────────────

export const requestRedeem = onCall({ region: REGION }, async (req) => {
  const uid = requireCustomer(req)
  const rewardId = (req.data as { rewardId?: unknown })?.rewardId
  if (typeof rewardId !== 'string' || !rewardId) throw new HttpsError('invalid-argument', '特典を選んでください')

  const [rewardSnap, custSnap, configSnap] = await Promise.all([
    db.doc(`rewards/${rewardId}`).get(),
    db.doc(`customers/${uid}`).get(),
    db.doc('loyalty/config').get(),
  ])
  if (!rewardSnap.exists || rewardSnap.data()!.active === false) throw new HttpsError('not-found', 'この特典は現在交換できません')
  if (!custSnap.exists) throw new HttpsError('failed-precondition', '会員情報が見つかりません')
  const reward = rewardSnap.data()!
  const c = custSnap.data()!
  checkRedeemable(normalizeConfig(configSnap.data()), c, reward)

  // この会員の未確認の申請は取り消してから、新しいコードを出す（同時に複数持たせない）
  const pending = await db.collection('redemptions')
    .where('customerId', '==', uid).where('status', '==', 'pending').get()
  const batch = db.batch()
  pending.forEach((d) => batch.update(d.ref, { status: 'cancelled' }))

  // 有効な申請の中で重複しない6桁コード
  let code = ''
  for (let i = 0; i < 10 && !code; i++) {
    const c6 = String(randomInt(0, 1_000_000)).padStart(6, '0')
    const dup = await db.collection('redemptions')
      .where('code', '==', c6).where('status', '==', 'pending').limit(1).get()
    if (dup.empty) code = c6
  }
  if (!code) throw new HttpsError('resource-exhausted', 'もう一度お試しください')

  const ref = db.collection('redemptions').doc()
  batch.set(ref, {
    code,
    status: 'pending',
    customerId: uid,
    customerName: c.displayName ?? '',
    rewardId,
    rewardName: reward.name ?? '',
    cost: Number(reward.cost) || 0,
    createdAt: FieldValue.serverTimestamp(),
    expiresAt: Timestamp.fromMillis(Date.now() + REDEEM_TTL_MIN * 60_000),
  })
  await batch.commit()
  return { redemptionId: ref.id, code, rewardName: reward.name ?? '', cost: Number(reward.cost) || 0, ttlMin: REDEEM_TTL_MIN }
})

/** 交換できるか（残高とランク条件）を確認。だめなら HttpsError */
function checkRedeemable(
  config: ReturnType<typeof normalizeConfig>,
  c: FirebaseFirestore.DocumentData,
  reward: FirebaseFirestore.DocumentData,
) {
  const cost = Number(reward.cost) || 0
  if ((c.balance ?? 0) < cost) throw new HttpsError('failed-precondition', 'ポイントが足りません')
  if (reward.minRankId) {
    const order = config.ranks.findIndex((r) => r.id === reward.minRankId)
    const mine = config.ranks.findIndex((r) => r.id === rankFor(config, { totalEarned: c.totalEarned ?? 0, visits: c.visits ?? 0 }).id)
    if (order >= 0 && mine < order) throw new HttpsError('permission-denied', `この特典は${config.ranks[order].name}以上の方限定です`)
  }
}

// ── confirmRedeem（POS） ───────────────────────────

export const confirmRedeem = onCall({ region: REGION }, async (req) => {
  const staff = requireStaff(req)
  const code = (req.data as { code?: unknown })?.code
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) throw new HttpsError('invalid-argument', '6桁のコードを入力してください')

  const found = await db.collection('redemptions')
    .where('code', '==', code).where('status', '==', 'pending').limit(1).get()
  if (found.empty) throw new HttpsError('not-found', 'このコードの交換申請が見つかりません')
  const redRef = found.docs[0].ref

  return db.runTransaction(async (tx) => {
    const redSnap = await tx.get(redRef)
    const r = redSnap.data()!
    if (r.status !== 'pending') throw new HttpsError('failed-precondition', 'この交換は処理済みです')
    if ((r.expiresAt as Timestamp).toMillis() < Date.now()) {
      tx.update(redRef, { status: 'expired' })
      throw new HttpsError('deadline-exceeded', 'コードの有効期限が切れています。お客様に出し直してもらってください')
    }
    const custRef = db.doc(`customers/${r.customerId}`)
    const [custSnap, rewardSnap, configSnap] = await Promise.all([
      tx.get(custRef), tx.get(db.doc(`rewards/${r.rewardId}`)), tx.get(db.doc('loyalty/config')),
    ])
    if (!custSnap.exists) throw new HttpsError('not-found', '会員情報が見つかりません')
    const c = custSnap.data()!
    // 申請時の内容で、残高とランク条件をもう一度確認する
    checkRedeemable(normalizeConfig(configSnap.data()), c, { ...(rewardSnap.data() ?? {}), cost: r.cost })

    const balance = (c.balance ?? 0) - r.cost
    tx.update(custRef, { balance })
    tx.set(custRef.collection('ledger').doc(), {
      type: 'redeem',
      points: -r.cost,
      rewardId: r.rewardId,
      rewardName: r.rewardName,
      redemptionId: redRef.id,
      balanceAfter: balance,
      by: staff,
      at: FieldValue.serverTimestamp(),
    })
    tx.update(redRef, { status: 'done', confirmedBy: staff, confirmedAt: FieldValue.serverTimestamp() })
    return { customerName: r.customerName, rewardName: r.rewardName, cost: r.cost, balance }
  })
})
