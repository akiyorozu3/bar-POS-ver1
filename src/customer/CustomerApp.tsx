/**
 * お客様用マイページ（LINEミニアプリ / LIFF のエンドポイント: /m/）
 *
 * 1. LIFFでLINEログイン → IDトークンを Functions(lineLogin) に渡し、Firebaseにログイン
 * 2. 会員情報（ランク・残高）・特典・履歴を表示
 * 3. ポイントQRの読み取り（LINE内のスキャナー、またはQRのURLから直接開いた場合は自動）
 * 4. 特典交換の申請 → 6桁コードを表示 → スタッフがPOSで確定
 *
 * エミュレーターで VITE_LIFF_ID が無いときは、LINEに接続せず「テスト会員」でログインする。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import liff from '@line/liff'
import { signInWithCustomToken, onAuthStateChanged, type User } from 'firebase/auth'
import { collection, doc, onSnapshot, query, orderBy, limit } from 'firebase/firestore'
import { httpsCallable } from 'firebase/functions'
import { auth, db, functions, COLLECTIONS, USE_EMULATOR } from './firebase'
import {
  normalizeConfig, basisUnit, errorMessage,
  type LoyaltyConfig, type Reward, type Customer, type LedgerEntry,
} from '@/lib/loyalty'

const LIFF_ID = import.meta.env.VITE_LIFF_ID as string | undefined
const MOCK = USE_EMULATOR && !LIFF_ID
const STORE_NAME = (import.meta.env.VITE_STORE_NAME as string | undefined) ?? ''

interface ClaimResult {
  points: number
  qrName: string
  balance: number
  rankName: string
  rankUp: boolean
  next: { name: string; remaining: number; basis: 'points' | 'visits' } | null
}
interface RedeemTicket { redemptionId: string; code: string; rewardName: string; cost: number; ttlMin: number }

/** QRの中身（URL または grantId そのもの）から grantId を取り出す */
function grantIdFrom(text: string): string | null {
  const t = text.trim()
  try {
    const u = new URL(t)
    const g = u.searchParams.get('g')
    if (g) return g
    // LINEミニアプリ経由だと liff.state に元のクエリが入ることがある
    const st = u.searchParams.get('liff.state')
    if (st) return new URLSearchParams(st.replace(/^[^?]*\?/, '')).get('g')
  } catch { /* URLでなければ下へ */ }
  return /^[A-Za-z0-9]{10,40}$/.test(t) ? t : null
}

export default function CustomerApp() {
  const [phase, setPhase] = useState<'loading' | 'mockLogin' | 'ready' | 'error'>('loading')
  const [fatal, setFatal] = useState('')
  const [user, setUser] = useState<User | null>(null)
  const pendingGrant = useRef<string | null>(null)

  const exchange = useCallback(async (idToken: string) => {
    const fn = httpsCallable<{ idToken: string }, { token: string }>(functions, 'lineLogin')
    const res = await fn({ idToken })
    await signInWithCustomToken(auth, res.data.token)
  }, [])

  // 起動：LIFF初期化 → ログイン
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => setUser(u?.uid.startsWith('line:') ? u : null))
    ;(async () => {
      try {
        if (MOCK) {
          pendingGrant.current = grantIdFrom(location.href)
          const saved = localStorage.getItem('mock:line')
          if (saved) { await exchange(saved); setPhase('ready') } else setPhase('mockLogin')
          return
        }
        if (!LIFF_ID) throw new Error('LIFF ID が設定されていません（VITE_LIFF_ID）')
        await liff.init({ liffId: LIFF_ID })
        pendingGrant.current = grantIdFrom(location.href)
        if (!liff.isLoggedIn()) { liff.login({ redirectUri: location.href }); return }
        const idToken = liff.getIDToken()
        if (!idToken) throw new Error('LINEのログイン情報を取得できませんでした')
        await exchange(idToken)
        setPhase('ready')
      } catch (e) {
        setFatal(errorMessage(e)); setPhase('error')
      }
    })()
    return unsub
  }, [exchange])

  if (phase === 'loading') return <div className="cp-center">読み込み中...</div>
  if (phase === 'error') return <div className="cp-center cp-error">{fatal}</div>
  if (phase === 'mockLogin') {
    return <MockLogin onLogin={async (tok) => {
      localStorage.setItem('mock:line', tok)
      try { await exchange(tok); setPhase('ready') } catch (e) { setFatal(errorMessage(e)); setPhase('error') }
    }} />
  }
  if (!user) return <div className="cp-center">ログイン中...</div>
  return <MyPage uid={user.uid} initialGrant={pendingGrant} />
}

function MockLogin({ onLogin }: { onLogin: (token: string) => void }) {
  const [name, setName] = useState('テスト会員')
  return (
    <div className="cp-center">
      <div className="cp-card">
        <div className="cp-title">🧪 テスト用ログイン（エミュレーター）</div>
        <p className="cp-sub">LINEには接続しません。名前ごとに別の会員になります。</p>
        <input className="cp-input" value={name} onChange={(e) => setName(e.target.value)} />
        <button className="cp-btn" onClick={() => {
          const id = 'U' + Array.from(name).map((c) => c.codePointAt(0)!.toString(16)).join('').slice(0, 30)
          onLogin(`mock:${id}:${name}`)
        }}>ログイン</button>
      </div>
    </div>
  )
}

function MyPage({ uid, initialGrant }: { uid: string; initialGrant: React.MutableRefObject<string | null> }) {
  const [me, setMe] = useState<Customer | null>(null)
  const [config, setConfig] = useState<LoyaltyConfig>(normalizeConfig(null))
  const [rewards, setRewards] = useState<Reward[]>([])
  const [ledger, setLedger] = useState<LedgerEntry[]>([])
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string; sub?: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [ticket, setTicket] = useState<RedeemTicket | null>(null)
  const [manual, setManual] = useState('')

  useEffect(() => {
    const u1 = onSnapshot(doc(db, COLLECTIONS.CUSTOMERS, uid), (s) =>
      setMe(s.exists() ? ({ id: s.id, ...(s.data() as Omit<Customer, 'id'>) }) : null))
    const u2 = onSnapshot(doc(db, COLLECTIONS.LOYALTY, 'config'), (s) => setConfig(normalizeConfig(s.data())))
    const u3 = onSnapshot(query(collection(db, COLLECTIONS.REWARDS), orderBy('sortOrder')), (s) =>
      setRewards(s.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Reward, 'id'>) })).filter((r) => r.active)))
    const u4 = onSnapshot(query(collection(db, COLLECTIONS.CUSTOMERS, uid, 'ledger'), orderBy('at', 'desc'), limit(20)), (s) =>
      setLedger(s.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<LedgerEntry, 'id'>) }))))
    return () => { u1(); u2(); u3(); u4() }
  }, [uid])

  const claim = useCallback(async (grantId: string) => {
    setBusy(true); setToast(null)
    try {
      const fn = httpsCallable<{ grantId: string }, ClaimResult>(functions, 'claimGrant')
      const r = (await fn({ grantId })).data
      const nextText = r.next ? `${r.next.name}まであと${r.next.remaining}${basisUnit(r.next.basis)}` : '最上位ランクです'
      setToast({
        kind: 'ok',
        text: `${r.qrName ? r.qrName + '：' : ''}+${r.points}pt`,
        sub: r.rankUp ? `🎉 ${r.rankName}にランクアップしました！` : nextText,
      })
    } catch (e) {
      setToast({ kind: 'err', text: errorMessage(e) })
    } finally {
      setBusy(false)
    }
  }, [])

  // QRのURLから開かれた場合は自動で付与（1回だけ）
  useEffect(() => {
    const g = initialGrant.current
    if (!g) return
    initialGrant.current = null
    history.replaceState(null, '', location.pathname)
    claim(g)
  }, [claim, initialGrant])

  const scan = async () => {
    try {
      if (!liff.isApiAvailable('scanCodeV2')) {
        setToast({ kind: 'err', text: 'この端末ではアプリ内のQR読み取りが使えません。スマホのカメラでQRを読み取ってください' })
        return
      }
      const res = await liff.scanCodeV2()
      const g = res.value ? grantIdFrom(res.value) : null
      if (!g) { setToast({ kind: 'err', text: 'お店のポイントQRではないようです' }); return }
      claim(g)
    } catch (e) {
      setToast({ kind: 'err', text: errorMessage(e) })
    }
  }

  const redeem = async (r: Reward) => {
    if (!confirm(`「${r.name}」と交換しますか？（${r.cost}pt）\nコードをスタッフに見せた時点でポイントが引かれます。`)) return
    setBusy(true); setToast(null)
    try {
      const fn = httpsCallable<{ rewardId: string }, RedeemTicket>(functions, 'requestRedeem')
      setTicket((await fn({ rewardId: r.id })).data)
    } catch (e) {
      setToast({ kind: 'err', text: errorMessage(e) })
    } finally {
      setBusy(false)
    }
  }

  if (!me) return <div className="cp-center">会員情報を読み込み中...</div>

  const value = config.basis === 'visits' ? me.visits : me.totalEarned
  const idx = Math.max(0, config.ranks.findIndex((r) => r.id === me.rankId))
  const next = config.ranks.find((r) => r.threshold > value)
  const cur = config.ranks[idx]
  const progress = next ? Math.min(1, (value - (cur?.threshold ?? 0)) / Math.max(1, next.threshold - (cur?.threshold ?? 0))) : 1
  const rankOrder = (id?: string) => config.ranks.findIndex((r) => r.id === id)

  return (
    <div className="cp">
      {STORE_NAME && <div className="cp-store">{STORE_NAME}</div>}
      <div className="cp-card cp-member">
        <div className="cp-hello">{me.displayName || 'ゲスト'} さん</div>
        <div className="cp-rank">{me.rankName}</div>
        <div className="cp-balance"><span>{me.balance}</span> pt</div>
        <div className="cp-progress"><div style={{ width: `${progress * 100}%` }} /></div>
        <div className="cp-sub">
          {next ? `${next.name}まであと ${next.threshold - value}${basisUnit(config.basis)}` : '最上位ランクです'}
          {cur && cur.multiplier !== 1 && `・ポイント${cur.multiplier}倍`}
        </div>
      </div>

      {!MOCK && (
        <button className="cp-btn cp-scan" disabled={busy} onClick={scan}>
          <i className="ti ti-scan" aria-hidden /> お店のQRを読み取る
        </button>
      )}
      {MOCK && (
        <div className="cp-card">
          <div className="cp-sub">🧪 テスト：QRのURLを貼り付け</div>
          <input className="cp-input" value={manual} onChange={(e) => setManual(e.target.value)} placeholder="https://.../m/?g=..." />
          <button className="cp-btn" disabled={busy} onClick={() => {
            const g = grantIdFrom(manual)
            if (g) { claim(g); setManual('') } else setToast({ kind: 'err', text: 'QRのURLを貼り付けてください' })
          }}>読み取る</button>
        </div>
      )}

      {toast && (
        <div className={`cp-toast ${toast.kind}`} onClick={() => setToast(null)}>
          <div>{toast.text}</div>
          {toast.sub && <div className="cp-sub">{toast.sub}</div>}
        </div>
      )}

      <div className="cp-section">特典と交換</div>
      {rewards.length === 0 && <div className="cp-sub">現在交換できる特典はありません</div>}
      {rewards.map((r) => {
        const locked = !!r.minRankId && rankOrder(me.rankId) < rankOrder(r.minRankId)
        const short = me.balance < r.cost
        return (
          <div key={r.id} className="cp-card cp-reward">
            <div>
              <div className="cp-reward-name">{r.name}</div>
              <div className="cp-sub">
                {r.cost}pt
                {r.minRankId && `・${config.ranks[rankOrder(r.minRankId)]?.name ?? ''}以上限定`}
              </div>
            </div>
            <button className="cp-btn cp-small" disabled={busy || locked || short} onClick={() => redeem(r)}>
              {locked ? 'ランク不足' : short ? 'pt不足' : '交換'}
            </button>
          </div>
        )
      })}

      <div className="cp-section">ポイント履歴</div>
      {ledger.length === 0 && <div className="cp-sub">まだ履歴はありません</div>}
      {ledger.map((l) => (
        <div key={l.id} className="cp-ledger">
          <span>{l.at ? new Date(l.at.toMillis()).toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' }) : ''}</span>
          <span className="cp-ledger-name">{l.type === 'earn' ? l.qrName : `${l.rewardName}と交換`}</span>
          <span className={l.points >= 0 ? 'plus' : 'minus'}>{l.points >= 0 ? '+' : ''}{l.points}pt</span>
        </div>
      ))}

      {ticket && <TicketModal ticket={ticket} onClose={() => setTicket(null)} />}
    </div>
  )
}

function TicketModal({ ticket, onClose }: { ticket: RedeemTicket; onClose: () => void }) {
  const [status, setStatus] = useState('pending')
  useEffect(() => onSnapshot(doc(db, COLLECTIONS.REDEMPTIONS, ticket.redemptionId), (s) => setStatus(s.data()?.status ?? 'pending')),
    [ticket.redemptionId])
  return (
    <div className="cp-overlay">
      <div className="cp-card cp-ticket">
        <div className="cp-reward-name">{ticket.rewardName}（{ticket.cost}pt）</div>
        {status === 'done' ? (
          <div className="cp-done">✓ 交換が完了しました</div>
        ) : status === 'pending' ? (
          <>
            <div className="cp-sub">この画面をスタッフに見せてください</div>
            <div className="cp-code">{ticket.code}</div>
            <div className="cp-sub">{ticket.ttlMin}分間有効</div>
          </>
        ) : (
          <div className="cp-sub">このコードは無効になりました</div>
        )}
        <button className="cp-btn" onClick={onClose}>閉じる</button>
      </div>
    </div>
  )
}
