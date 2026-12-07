/**
 * LINE会員ポイント（POS・お客様マイページ共通）の型と小物。
 * ランク計算の本体は Cloud Functions（functions/src/loyalty.ts）側にある。
 */

export type RankBasis = 'points' | 'visits'

export interface RankDef {
  id: string
  name: string
  threshold: number
  multiplier: number
}

export interface LoyaltyConfig {
  basis: RankBasis
  ranks: RankDef[]
}

export interface QrType {
  id: string
  name: string
  points: number
  sortOrder: number
}

export interface Reward {
  id: string
  name: string
  cost: number
  minRankId?: string   // このランク以上のみ交換可（空＝誰でも）
  active: boolean
  sortOrder: number
}

export interface Customer {
  id: string
  displayName: string
  pictureUrl?: string
  balance: number
  totalEarned: number
  visits: number
  rankId: string
  rankName: string
}

export interface LedgerEntry {
  id: string
  type: 'earn' | 'redeem'
  points: number
  qrName?: string
  rewardName?: string
  at?: { toMillis: () => number }
}

export const DEFAULT_LOYALTY_CONFIG: LoyaltyConfig = {
  basis: 'points',
  ranks: [{ id: 'bronze', name: 'ブロンズ', threshold: 0, multiplier: 1 }],
}

export function normalizeConfig(raw: unknown): LoyaltyConfig {
  const r = (raw ?? {}) as Partial<LoyaltyConfig>
  const ranks = Array.isArray(r.ranks) && r.ranks.length > 0
    ? [...r.ranks].sort((a, b) => a.threshold - b.threshold)
    : DEFAULT_LOYALTY_CONFIG.ranks
  return { basis: r.basis === 'visits' ? 'visits' : 'points', ranks }
}

export const basisLabel = (b: RankBasis) => (b === 'visits' ? '来店回数' : '累計獲得ポイント')
export const basisUnit = (b: RankBasis) => (b === 'visits' ? '回' : 'pt')

/** お客様マイページのURL（QRに埋め込む）。LIFF ID が設定されていればLINEミニアプリのリンク */
export function customerPageUrl(): string {
  const liffId = import.meta.env.VITE_LIFF_ID as string | undefined
  return liffId ? `https://miniapp.line.me/${liffId}` : `${location.origin}/m/`
}

/** Firebase Functions のエラーから、画面に出す日本語メッセージを取り出す */
export function errorMessage(e: unknown): string {
  const m = (e as { message?: string })?.message
  return m && !/^internal$/i.test(m) ? m : 'エラーが発生しました。もう一度お試しください'
}
