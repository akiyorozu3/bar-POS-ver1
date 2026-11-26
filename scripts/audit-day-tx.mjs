// 監査：指定営業日の取引を、Firestoreの「サーバー作成時刻(createTime)・更新時刻(updateTime)」付きで一覧する。
//   createTime/updateTime はサーバーが自動記録する改ざん不可の値（アプリからは書けない）。
//   会計日(completedAt)が 11/18 なのに createTime が後日なら「後から足された／編集された」証拠になる。
// 使い方: OWNER_PW='...' node scripts/audit-day-tx.mjs .env 2026-11-18
import { readFileSync } from 'fs'
import { initializeApp } from 'firebase/app'
import { getAuth, signInWithEmailAndPassword } from 'firebase/auth'

const envPath = process.argv[2] || '.env'
const DATE = process.argv[3] || '2026-11-18'
const env = Object.fromEntries(
  readFileSync(envPath, 'utf8').split('\n').filter((l) => l.includes('=') && !l.trim().startsWith('#'))
    .map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()] })
)
const PID = env.VITE_FIREBASE_PROJECT_ID
const app = initializeApp({ apiKey: env.VITE_FIREBASE_API_KEY, authDomain: env.VITE_FIREBASE_AUTH_DOMAIN, projectId: PID })
const auth = getAuth(app)
const DOMAIN = env.VITE_AUTH_ID_DOMAIN || 'bar-pos.local'
const OWNER_PW = process.env.OWNER_PW
if (!OWNER_PW) { console.error('OWNER_PW を指定して実行してください'); process.exit(1) }

const H = 17
const TZ = 'Asia/Tokyo'
const dateStrOf = (ts) => { const d = new Date(ts - H * 3600 * 1000); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}` }
const jst = (iso) => iso ? new Date(iso).toLocaleString('ja-JP', { timeZone: TZ, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''
const jstDay = (iso) => iso ? new Date(iso).toLocaleDateString('ja-JP', { timeZone: TZ }) : ''
const num = (f) => f == null ? 0 : Number(f.integerValue ?? f.doubleValue ?? 0)
const str = (f) => f?.stringValue ?? ''
const arrLen = (f) => f?.arrayValue?.values?.length ?? 0
const arrStr = (f) => (f?.arrayValue?.values ?? []).map((v) => v.stringValue).filter(Boolean)

async function main() {
  console.log(`対象: ${PID} / 営業日 ${DATE}（17時境界・JST表示）`)
  const cred = await signInWithEmailAndPassword(auth, `owner@${DOMAIN}`, OWNER_PW)
  const token = await cred.user.getIdToken()
  const base = `https://firestore.googleapis.com/v1/projects/${PID}/databases/(default)/documents/transactions`

  const docs = []
  let pageToken = ''
  do {
    const url = `${base}?pageSize=300${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
    if (!res.ok) { console.error('REST error', res.status, await res.text()); process.exit(1) }
    const data = await res.json()
    for (const d of (data.documents ?? [])) docs.push(d)
    pageToken = data.nextPageToken ?? ''
  } while (pageToken)

  const rows = []
  for (const d of docs) {
    const f = d.fields ?? {}
    const completedAt = num(f.completedAt)
    if (!completedAt || dateStrOf(completedAt) !== DATE) continue
    const createdDay = jstDay(d.createTime)
    const edited = d.updateTime && d.createTime && Math.abs(new Date(d.updateTime) - new Date(d.createTime)) > 1000
    rows.push({
      会計時刻: jst(completedAt),
      税込: `¥${num(f.total).toLocaleString()}`,
      席: str(f.seatName),
      担当: arrStr(f.tableCasts).join('・') || '(なし)',
      品数: arrLen(f.items),
      サーバー作成: jst(d.createTime),
      更新: edited ? jst(d.updateTime) : '—',
      後日入力: createdDay !== new Date(completedAt).toLocaleDateString('ja-JP', { timeZone: TZ }) ? '⚠️' : '',
      id: d.name.split('/').pop(),
    })
  }
  rows.sort((a, b) => a.会計時刻.localeCompare(b.会計時刻))
  console.table(rows)
  const total = rows.reduce((a, r) => a + Number(r.税込.replace(/[¥,]/g, '')), 0)
  console.log(`\n件数: ${rows.length}   売上合計: ¥${total.toLocaleString()}   (15万 ${total>=150000?'到達':'未達'})`)
  const flagged = rows.filter((r) => r.後日入力 === '⚠️')
  if (flagged.length) {
    console.log(`\n⚠️ 会計日と違う日に作成された取引が ${flagged.length} 件あります（＝後から足された／別日に入力）:`)
    for (const r of flagged) console.log(`   会計:${r.会計時刻}  作成:${r.サーバー作成}  ${r.席}  ${r.税込}  担当:${r.担当}  id:${r.id}`)
  } else {
    console.log('\n会計日とサーバー作成日が全件一致。後日に足された形跡は見当たりません。')
  }
  process.exit(0)
}
main().catch((e) => { console.error('ERROR:', e.code || e.message); process.exit(1) })
