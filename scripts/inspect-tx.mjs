// 1件の取引の中身を全部出す（読み取り専用）。サーバー作成/更新時刻つき。
// 使い方: OWNER_PW='...' node scripts/inspect-tx.mjs .env 25J05O02hR5GU5VxwARN
import { readFileSync } from 'fs'
import { initializeApp } from 'firebase/app'
import { getAuth, signInWithEmailAndPassword } from 'firebase/auth'

const envPath = process.argv[2] || '.env'
const ID = process.argv[3]
if (!ID) { console.error('取引idを指定してください'); process.exit(1) }
const env = Object.fromEntries(
  readFileSync(envPath, 'utf8').split('\n').filter((l) => l.includes('=') && !l.trim().startsWith('#'))
    .map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()] })
)
const PID = env.VITE_FIREBASE_PROJECT_ID
const app = initializeApp({ apiKey: env.VITE_FIREBASE_API_KEY, authDomain: env.VITE_FIREBASE_AUTH_DOMAIN, projectId: PID })
const auth = getAuth(app)
const DOMAIN = env.VITE_AUTH_ID_DOMAIN || 'bar-pos.local'
const OWNER_PW = process.env.OWNER_PW
if (!OWNER_PW) { console.error('OWNER_PW を指定してください'); process.exit(1) }
const TZ = 'Asia/Tokyo'
const jst = (v) => v ? new Date(typeof v === 'number' ? v : v).toLocaleString('ja-JP', { timeZone: TZ }) : ''

async function main() {
  const cred = await signInWithEmailAndPassword(auth, `owner@${DOMAIN}`, OWNER_PW)
  const token = await cred.user.getIdToken()
  const url = `https://firestore.googleapis.com/v1/projects/${PID}/databases/(default)/documents/transactions/${ID}`
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
  if (!res.ok) { console.error('REST error', res.status, await res.text()); process.exit(1) }
  const d = await res.json()
  const f = d.fields ?? {}
  const num = (x) => x == null ? undefined : Number(x.integerValue ?? x.doubleValue ?? 0)
  const str = (x) => x?.stringValue
  console.log(`対象: ${PID} / id ${ID}`)
  console.log(`サーバー作成: ${jst(d.createTime)}   更新: ${jst(d.updateTime)}`)
  console.log(`会計時刻(completedAt): ${jst(num(f.completedAt))}`)
  console.log(`席立ち上げ(openedAt): ${f.openedAt ? jst(num(f.openedAt)) : '—'}`)
  console.log(`席: ${str(f.seatName)}  人数: ${num(f.headcount)}  支払: ${str(f.payMethod)}`)
  console.log(`小計: ¥${num(f.subtotal)?.toLocaleString?.()}  税: ¥${num(f.tax)?.toLocaleString?.()}  税込: ¥${num(f.total)?.toLocaleString?.()}`)
  console.log(`担当(tableCasts): ${(f.tableCasts?.arrayValue?.values ?? []).map(v=>v.stringValue).join('・') || '(なし)'}`)
  console.log('品目:')
  for (const it of (f.items?.arrayValue?.values ?? [])) {
    const o = it.mapValue?.fields ?? {}
    console.log(`  - ${str(o.name)} ×${num(o.qty)}  @¥${num(o.priceExTax)?.toLocaleString?.()}  cat:${str(o.category)||''}  cast:${str(o.cast)||''}`)
  }
  process.exit(0)
}
main().catch((e) => { console.error('ERROR:', e.code || e.message); process.exit(1) })
