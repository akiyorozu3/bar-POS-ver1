/**
 * LoyaltyScreen.tsx
 * LINE会員ポイント：ワンタイムQRの発行・特典交換の確認・会員一覧・設定（ランク／QR種類／特典）。
 */

import { useEffect, useMemo, useState } from 'react'
import {
  collection, doc, onSnapshot, addDoc, setDoc, updateDoc, deleteDoc,
  query, orderBy, limit, serverTimestamp, Timestamp,
} from 'firebase/firestore'
import { httpsCallable } from 'firebase/functions'
import QRCode from 'qrcode'
import { db, functions, COLLECTIONS } from '@/lib/firebase'
import { usePosStore } from '@/store/posStore'
import {
  normalizeConfig, basisLabel, basisUnit, customerPageUrl, errorMessage,
  type LoyaltyConfig, type QrType, type Reward, type Customer, type RankDef,
} from '@/lib/loyalty'

type Tab = 'issue' | 'redeem' | 'members' | 'settings'

/** ワンタイムQRの有効期限（分）。Firestoreルールでは最長15分 */
const GRANT_TTL_MIN = 10

export default function LoyaltyScreen() {
  const { role } = usePosStore()
  const isOwner = role === 'owner'
  const canViewMembers = role === 'owner' || role === 'manager'
  const [tab, setTab] = useState<Tab>('issue')

  const [config, setConfig] = useState<LoyaltyConfig>(normalizeConfig(null))
  const [qrTypes, setQrTypes] = useState<QrType[]>([])
  const [rewards, setRewards] = useState<Reward[]>([])

  useEffect(() => {
    const u1 = onSnapshot(doc(db, COLLECTIONS.LOYALTY, 'config'), (s) => setConfig(normalizeConfig(s.data())))
    const u2 = onSnapshot(query(collection(db, COLLECTIONS.QR_TYPES), orderBy('sortOrder')), (s) =>
      setQrTypes(s.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<QrType, 'id'>) }))))
    const u3 = onSnapshot(query(collection(db, COLLECTIONS.REWARDS), orderBy('sortOrder')), (s) =>
      setRewards(s.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Reward, 'id'>) }))))
    return () => { u1(); u2(); u3() }
  }, [])

  return (
    <div className="menu-manage loyalty">
      <div className="mm-top">
        <span className="mm-title">LINE会員ポイント</span>
      </div>
      <div className="lp-tabs">
        <button className={tab === 'issue' ? 'active' : ''} onClick={() => setTab('issue')}>
          <i className="ti ti-qrcode" aria-hidden /> ポイントQR
        </button>
        <button className={tab === 'redeem' ? 'active' : ''} onClick={() => setTab('redeem')}>
          <i className="ti ti-gift" aria-hidden /> 特典交換
        </button>
        {canViewMembers && (
          <button className={tab === 'members' ? 'active' : ''} onClick={() => setTab('members')}>
            <i className="ti ti-users" aria-hidden /> 会員
          </button>
        )}
        {isOwner && (
          <button className={tab === 'settings' ? 'active' : ''} onClick={() => setTab('settings')}>
            <i className="ti ti-settings" aria-hidden /> 設定
          </button>
        )}
      </div>
      <div className="mm-body">
        {tab === 'issue' && <IssuePanel qrTypes={qrTypes} />}
        {tab === 'redeem' && <RedeemPanel />}
        {tab === 'members' && canViewMembers && <MembersPanel config={config} />}
        {tab === 'settings' && isOwner && <SettingsPanel config={config} qrTypes={qrTypes} rewards={rewards} />}
      </div>
    </div>
  )
}

// ── ポイントQRの発行 ──────────────────────────────

function IssuePanel({ qrTypes }: { qrTypes: QrType[] }) {
  const { casts } = usePosStore()
  const [cast, setCast] = useState('')
  const [busy, setBusy] = useState(false)
  const [active, setActive] = useState<{ id: string; qrName: string; points: number; dataUrl: string; expiresAt: number } | null>(null)
  const [err, setErr] = useState('')

  const issue = async (t: QrType) => {
    setBusy(true); setErr('')
    try {
      const expiresAt = Date.now() + GRANT_TTL_MIN * 60_000
      const ref = await addDoc(collection(db, COLLECTIONS.POINT_GRANTS), {
        qrTypeId: t.id,
        qrName: t.name,
        basePoints: t.points,
        cast,
        status: 'open',
        createdAt: serverTimestamp(),
        expiresAt: Timestamp.fromMillis(expiresAt),
      })
      const url = `${customerPageUrl()}?g=${ref.id}`
      const dataUrl = await QRCode.toDataURL(url, { width: 520, margin: 2 })
      setActive({ id: ref.id, qrName: t.name, points: t.points, dataUrl, expiresAt })
    } catch (e) {
      setErr(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  if (qrTypes.length === 0) {
    return <div className="mm-note">QRの種類が未登録です。オーナーが「設定」タブで登録してください。</div>
  }

  return (
    <>
      <div className="mm-add">
        <div className="mm-add-title">担当キャスト（任意・応援投票や分析に使います）</div>
        <select className="lp-select" value={cast} onChange={(e) => setCast(e.target.value)}>
          <option value="">指定なし</option>
          {casts.map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}
        </select>
      </div>
      <div className="lp-qr-grid">
        {qrTypes.map((t) => (
          <button key={t.id} className="lp-qr-btn" disabled={busy} onClick={() => issue(t)}>
            <span className="lp-qr-name">{t.name}</span>
            <span className="lp-qr-pt">{t.points}pt</span>
          </button>
        ))}
      </div>
      {err && <div className="lp-error">{err}</div>}
      {active && <GrantModal grant={active} onClose={() => setActive(null)} />}
    </>
  )
}

function GrantModal({ grant, onClose }: {
  grant: { id: string; qrName: string; points: number; dataUrl: string; expiresAt: number }
  onClose: () => void
}) {
  const [status, setStatus] = useState<'open' | 'claimed' | 'cancelled'>('open')
  const [claimed, setClaimed] = useState(0)
  const [now, setNow] = useState(Date.now())

  useEffect(() => {
    const unsub = onSnapshot(doc(db, COLLECTIONS.POINT_GRANTS, grant.id), (s) => {
      const d = s.data()
      if (!d) return
      setStatus(d.status)
      if (d.status === 'claimed') setClaimed(d.claimedPoints ?? 0)
    })
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => { unsub(); clearInterval(t) }
  }, [grant.id])

  const remainSec = Math.max(0, Math.floor((grant.expiresAt - now) / 1000))
  const expired = status === 'open' && remainSec === 0

  const cancel = async () => {
    if (status === 'open' && !expired) {
      await updateDoc(doc(db, COLLECTIONS.POINT_GRANTS, grant.id), { status: 'cancelled' }).catch(() => {})
    }
    onClose()
  }

  return (
    <div className="modal-overlay" onClick={cancel}>
      <div className="modal lp-grant-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">{grant.qrName}（{grant.points}pt）</div>
        {status === 'claimed' ? (
          <div className="lp-done">
            <i className="ti ti-circle-check" aria-hidden />
            <div>付与しました：+{claimed}pt</div>
            <div className="lp-sub">（ランク倍率込み）</div>
          </div>
        ) : expired ? (
          <div className="lp-done lp-expired">有効期限が切れました。もう一度発行してください。</div>
        ) : (
          <>
            <img className="lp-qr-img" src={grant.dataUrl} alt="ポイントQR" />
            <div className="lp-sub">お客様にLINEのマイページから読み取ってもらってください</div>
            <div className="lp-sub">残り {Math.floor(remainSec / 60)}:{String(remainSec % 60).padStart(2, '0')}・1回限り有効</div>
          </>
        )}
        <div className="modal-btns">
          <button className="modal-btn ok" onClick={status === 'open' && !expired ? cancel : onClose}>
            {status === 'open' && !expired ? '取り消して閉じる' : '閉じる'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── 特典交換の確認 ────────────────────────────────

function RedeemPanel() {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ customerName: string; rewardName: string; cost: number; balance: number } | null>(null)
  const [err, setErr] = useState('')

  const confirm = async () => {
    setBusy(true); setErr(''); setResult(null)
    try {
      const fn = httpsCallable<{ code: string }, typeof result>(functions, 'confirmRedeem')
      const res = await fn({ code })
      setResult(res.data)
      setCode('')
    } catch (e) {
      setErr(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mm-add">
      <div className="mm-add-title">お客様のマイページに表示された6桁の交換コードを入力</div>
      <div className="mm-add-row">
        <input
          className="mm-add-name lp-code-input"
          inputMode="numeric"
          maxLength={6}
          placeholder="000000"
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          onKeyDown={(e) => { if (e.key === 'Enter' && code.length === 6) confirm() }}
        />
        <button className="btn-primary" disabled={busy || code.length !== 6} onClick={confirm}>交換を確定</button>
      </div>
      {err && <div className="lp-error">{err}</div>}
      {result && (
        <div className="lp-done">
          <i className="ti ti-circle-check" aria-hidden />
          <div>{result.customerName || 'お客様'}：{result.rewardName}（-{result.cost}pt）</div>
          <div className="lp-sub">特典をお渡しください。残り {result.balance}pt</div>
        </div>
      )}
    </div>
  )
}

// ── 会員一覧 ────────────────────────────────────

function MembersPanel({ config }: { config: LoyaltyConfig }) {
  const [list, setList] = useState<Customer[]>([])
  useEffect(() => onSnapshot(
    query(collection(db, COLLECTIONS.CUSTOMERS), orderBy('totalEarned', 'desc'), limit(200)),
    (s) => setList(s.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Customer, 'id'>) }))),
  ), [])

  const rankCounts = useMemo(() => {
    const m: Record<string, number> = {}
    list.forEach((c) => { m[c.rankName] = (m[c.rankName] ?? 0) + 1 })
    return m
  }, [list])

  return (
    <>
      <div className="mm-note">
        会員 {list.length}人（{config.ranks.map((r) => `${r.name} ${rankCounts[r.name] ?? 0}`).join(' / ')}）
      </div>
      <table className="lp-table">
        <thead><tr><th>名前</th><th>ランク</th><th>残高</th><th>累計</th><th>来店</th></tr></thead>
        <tbody>
          {list.map((c) => (
            <tr key={c.id}>
              <td>{c.displayName || '(名前なし)'}</td>
              <td>{c.rankName}</td>
              <td>{c.balance}pt</td>
              <td>{c.totalEarned}pt</td>
              <td>{c.visits}回</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  )
}

// ── 設定（オーナー） ──────────────────────────────

function SettingsPanel({ config, qrTypes, rewards }: { config: LoyaltyConfig; qrTypes: QrType[]; rewards: Reward[] }) {
  return (
    <>
      <RankSettings config={config} />
      <QrTypeSettings qrTypes={qrTypes} />
      <RewardSettings rewards={rewards} ranks={config.ranks} />
    </>
  )
}

function RankSettings({ config }: { config: LoyaltyConfig }) {
  const [basis, setBasis] = useState(config.basis)
  const [ranks, setRanks] = useState<RankDef[]>(config.ranks)
  const [saved, setSaved] = useState('')
  useEffect(() => { setBasis(config.basis); setRanks(config.ranks) }, [config])

  const edit = (i: number, patch: Partial<RankDef>) =>
    setRanks((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)))

  const save = async () => {
    const cleaned = ranks
      .filter((r) => r.name.trim())
      .map((r) => ({ ...r, name: r.name.trim(), threshold: Math.max(0, Math.floor(r.threshold)), multiplier: r.multiplier > 0 ? r.multiplier : 1 }))
      .sort((a, b) => a.threshold - b.threshold)
    if (cleaned.length === 0) return
    cleaned[0].threshold = 0
    await setDoc(doc(db, COLLECTIONS.LOYALTY, 'config'), { basis, ranks: cleaned, updatedAt: serverTimestamp() })
    setSaved('保存しました')
    setTimeout(() => setSaved(''), 2000)
  }

  const unit = basisUnit(basis)
  return (
    <div className="mm-group">
      <div className="mm-group-title">会員ランク</div>
      <div className="mm-note">
        昇格の基準：
        <label className="lp-radio"><input type="radio" checked={basis === 'points'} onChange={() => setBasis('points')} /> {basisLabel('points')}</label>
        <label className="lp-radio"><input type="radio" checked={basis === 'visits'} onChange={() => setBasis('visits')} /> {basisLabel('visits')}</label>
      </div>
      <div className="mm-note">
        一番下のランクは全員が最初に入るランクです（昇格ラインは0固定）。倍率は、QRを読んだ時点のランクで計算されます。
        来店回数は「同じ営業日に何度読んでも1回」と数えます。
      </div>
      <table className="lp-table">
        <thead><tr><th>ランク名</th><th>昇格ライン（{unit}以上）</th><th>ポイント倍率</th><th /></tr></thead>
        <tbody>
          {ranks.map((r, i) => (
            <tr key={r.id}>
              <td><input value={r.name} onChange={(e) => edit(i, { name: e.target.value })} /></td>
              <td>
                <input type="number" min={0} disabled={i === 0} value={i === 0 ? 0 : r.threshold}
                  onChange={(e) => edit(i, { threshold: Number(e.target.value) })} />
              </td>
              <td>
                <input type="number" min={0.1} step={0.1} value={r.multiplier}
                  onChange={(e) => edit(i, { multiplier: Number(e.target.value) })} /> 倍
              </td>
              <td>
                {i > 0 && <button className="mm-row-del" onClick={() => setRanks((rs) => rs.filter((_, j) => j !== i))}>削除</button>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mm-add-row">
        <button className="btn-secondary" onClick={() => setRanks((rs) => [...rs, {
          id: `r${Date.now().toString(36)}`, name: '', threshold: (rs[rs.length - 1]?.threshold ?? 0) + 1, multiplier: 1,
        }])}>＋ ランクを追加</button>
        <button className="btn-primary" onClick={save}>ランク設定を保存</button>
      </div>
      {saved && <div className="lp-saved">{saved}</div>}
      <div className="mm-note">
        ※ 昇格ラインを変えた場合、各会員のランクは次にQRを読んだときに新しい基準で再計算されます。
      </div>
    </div>
  )
}

function QrTypeSettings({ qrTypes }: { qrTypes: QrType[] }) {
  const [name, setName] = useState('')
  const [points, setPoints] = useState('')

  const add = async () => {
    const p = parseInt(points, 10)
    if (!name.trim() || !(p > 0)) return
    await addDoc(collection(db, COLLECTIONS.QR_TYPES), {
      name: name.trim(), points: p, sortOrder: (qrTypes[qrTypes.length - 1]?.sortOrder ?? 0) + 10,
    })
    setName(''); setPoints('')
  }

  return (
    <div className="mm-group">
      <div className="mm-group-title">ポイントQRの種類</div>
      {qrTypes.map((t) => <QrTypeRow key={t.id} t={t} />)}
      <div className="mm-add-row">
        <input className="mm-add-name" placeholder="名前（例：じゃんけん勝ち）" value={name} onChange={(e) => setName(e.target.value)} />
        <input className="mm-add-name lp-num" type="number" min={1} placeholder="pt" value={points} onChange={(e) => setPoints(e.target.value)} />
        <button className="btn-primary" onClick={add}>追加</button>
      </div>
    </div>
  )
}

function QrTypeRow({ t }: { t: QrType }) {
  const [name, setName] = useState(t.name)
  const [points, setPoints] = useState(String(t.points))
  const dirty = name !== t.name || points !== String(t.points)
  return (
    <div className="mm-row">
      <input className="mm-row-name" value={name} onChange={(e) => setName(e.target.value)} />
      <input className="mm-row-name lp-num" type="number" min={1} value={points} onChange={(e) => setPoints(e.target.value)} /> pt
      {dirty && (
        <button className="mm-row-save" onClick={() => {
          const p = parseInt(points, 10)
          if (name.trim() && p > 0) updateDoc(doc(db, COLLECTIONS.QR_TYPES, t.id), { name: name.trim(), points: p })
        }}>保存</button>
      )}
      <button className="mm-row-del" onClick={() => {
        if (confirm(`「${t.name}」を削除しますか？（付与済みのポイントは消えません）`)) deleteDoc(doc(db, COLLECTIONS.QR_TYPES, t.id))
      }}>削除</button>
    </div>
  )
}

function RewardSettings({ rewards, ranks }: { rewards: Reward[]; ranks: RankDef[] }) {
  const [name, setName] = useState('')
  const [cost, setCost] = useState('')
  const [minRankId, setMinRankId] = useState('')

  const add = async () => {
    const c = parseInt(cost, 10)
    if (!name.trim() || !(c > 0)) return
    await addDoc(collection(db, COLLECTIONS.REWARDS), {
      name: name.trim(), cost: c, minRankId, active: true,
      sortOrder: (rewards[rewards.length - 1]?.sortOrder ?? 0) + 10,
    })
    setName(''); setCost(''); setMinRankId('')
  }

  const rankName = (id?: string) => ranks.find((r) => r.id === id)?.name
  return (
    <div className="mm-group">
      <div className="mm-group-title">特典</div>
      {rewards.map((r) => (
        <div key={r.id} className="mm-row">
          <span className="mm-row-name">{r.name}</span>
          <span>{r.cost}pt</span>
          <span className="lp-sub">{r.minRankId ? `${rankName(r.minRankId) ?? '（削除されたランク）'}以上限定` : '全員'}</span>
          <label className="lp-radio">
            <input type="checkbox" checked={r.active}
              onChange={(e) => updateDoc(doc(db, COLLECTIONS.REWARDS, r.id), { active: e.target.checked })} /> 公開
          </label>
          <button className="mm-row-del" onClick={() => {
            if (confirm(`「${r.name}」を削除しますか？`)) deleteDoc(doc(db, COLLECTIONS.REWARDS, r.id))
          }}>削除</button>
        </div>
      ))}
      <div className="mm-add-row">
        <input className="mm-add-name" placeholder="特典名（例：チェキ）" value={name} onChange={(e) => setName(e.target.value)} />
        <input className="mm-add-name lp-num" type="number" min={1} placeholder="必要pt" value={cost} onChange={(e) => setCost(e.target.value)} />
        <select className="lp-select" value={minRankId} onChange={(e) => setMinRankId(e.target.value)}>
          <option value="">全員</option>
          {ranks.map((r) => <option key={r.id} value={r.id}>{r.name}以上限定</option>)}
        </select>
        <button className="btn-primary" onClick={add}>追加</button>
      </div>
    </div>
  )
}
