// 診断：指定営業日の取引を全部ならべる（読み取り専用）。
//   会計時刻・席・人数・税込合計・担当・支払方法・品数 を一覧し、売上合計を出す。
//   「売上が変わった／見覚えのない取引が無いか」を目視確認するため。
// 使い方: OWNER_PW='...' node scripts/diag-day-tx.mjs .env 2026-11-18
import { readFileSync } from 'fs'
import { initializeApp } from 'firebase/app'
import { getFirestore, collection, getDocs } from 'firebase/firestore'
import { getAuth, signInWithEmailAndPassword } from 'firebase/auth'

const envPath = process.argv[2] || '.env'
const DATE = process.argv[3] || '2026-11-18'
const env = Object.fromEntries(
  readFileSync(envPath, 'utf8').split('\n').filter((l) => l.includes('=') && !l.trim().startsWith('#'))
    .map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()] })
)
const app = initializeApp({
  apiKey: env.VITE_FIREBASE_API_KEY, authDomain: env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: env.VITE_FIREBASE_PROJECT_ID, storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID, appId: env.VITE_FIREBASE_APP_ID,
})
const db = getFirestore(app), auth = getAuth(app)
const DOMAIN = env.VITE_AUTH_ID_DOMAIN || 'bar-pos.local'
const OWNER_PW = process.env.OWNER_PW
if (!OWNER_PW) { console.error('OWNER_PW を指定して実行してください'); process.exit(1) }
const H = 17
const dateStrOf = (ts) => { const d = new Date(ts - H * 3600 * 1000); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}` }
const hhmm = (ts) => { const d = new Date(ts); return `${String(d.getMonth()+1).padStart(2,'0')}/${String(d.getDate()).padStart(2,'0')} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}` }

async function main() {
  console.log(`対象: ${env.VITE_FIREBASE_PROJECT_ID} / 営業日 ${DATE}（17時境界）`)
  await signInWithEmailAndPassword(auth, `owner@${DOMAIN}`, OWNER_PW)
  const rows = []
  ;(await getDocs(collection(db, 'transactions'))).forEach((d) => {
    const t = d.data()
    if (!t.completedAt || dateStrOf(t.completedAt) !== DATE) return
    rows.push({
      会計時刻: hhmm(t.completedAt),
      席: t.seatName || '',
      人数: t.headcount ?? '',
      税込合計: t.total || 0,
      担当: (t.tableCasts || []).filter(Boolean).join('・') || '(なし)',
      支払: t.payMethod || '',
      品数: (t.items || []).length,
      id: d.id,
    })
  })
  rows.sort((a, b) => a.会計時刻.localeCompare(b.会計時刻))
  const total = rows.reduce((a, r) => a + r.税込合計, 0)
  console.table(rows.map(r => ({ ...r, 税込合計: `¥${r.税込合計.toLocaleString()}` })))
  console.log(`\n件数: ${rows.length}   売上合計: ¥${total.toLocaleString()}   (15万 ${total>=150000?'到達':'未達'} / 25万 ${total>=250000?'到達':'未達'})`)
  // どの1件を外すと15万未満に落ちるか（＝境界をまたがせている取引の目安）
  const over = rows.filter(r => total - r.税込合計 < 150000).sort((a,b)=>b.税込合計-a.税込合計)
  if (total >= 150000 && over.length) {
    console.log('\n※ この取引のどれかを除くと15万未満になります（最近足された取引が無いか確認の目安）:')
    for (const r of over.slice(0, 6)) console.log(`   ${r.会計時刻}  ${r.席}  ¥${r.税込合計.toLocaleString()}  担当:${r.担当}  id:${r.id}`)
  }
  process.exit(0)
}
main().catch((e) => { console.error('ERROR:', e.code || e.message); process.exit(1) })
