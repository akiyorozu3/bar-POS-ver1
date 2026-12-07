/**
 * お客様マイページ用の Firebase 初期化。
 * POS（src/lib/firebase.ts）とは別名のアプリにして、ログイン状態を共有しないようにする
 * （同じiPadでマイページを試しても、POSのスタッフログインが外れない）。
 */
import { initializeApp } from 'firebase/app'
import { getFirestore, connectFirestoreEmulator } from 'firebase/firestore'
import { getAuth, connectAuthEmulator } from 'firebase/auth'
import { getFunctions, connectFunctionsEmulator } from 'firebase/functions'
export { COLLECTIONS } from '@/lib/firebase-collections'

const app = initializeApp({
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
}, 'customer')

export const db = getFirestore(app)
export const auth = getAuth(app)
export const functions = getFunctions(app, 'asia-northeast1')
export const USE_EMULATOR = import.meta.env.VITE_USE_EMULATOR === 'true'
if (USE_EMULATOR) {
  connectFirestoreEmulator(db, '127.0.0.1', 8085)
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true })
  connectFunctionsEmulator(functions, '127.0.0.1', 5001)
}
