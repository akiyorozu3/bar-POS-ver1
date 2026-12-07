/**
 * loyalty.ts
 * ランク計算・営業日計算などの純粋ロジック（Firestoreに依存しない）。
 */

/** 昇格の基準：累計獲得ポイント or 来店回数 */
export type RankBasis = 'points' | 'visits'

export interface RankDef {
  id: string
  name: string
  threshold: number   // この値以上で到達（basis が points なら累計pt、visits なら来店回数）
  multiplier: number  // 付与ポイントの倍率（1.0 = 等倍）
}

export interface LoyaltyConfig {
  basis: RankBasis
  ranks: RankDef[]
}

/** 設定が未登録のときの既定値（オーナーがPOSで変更する前提の仮の値） */
export const DEFAULT_CONFIG: LoyaltyConfig = {
  basis: 'points',
  ranks: [
    { id: 'bronze', name: 'ブロンズ', threshold: 0, multiplier: 1.0 },
  ],
}

/** Firestore から読んだ値を安全な設定に整える（閾値昇順・最低ランクは閾値0） */
export function normalizeConfig(raw: unknown): LoyaltyConfig {
  const r = (raw ?? {}) as Partial<LoyaltyConfig>
  const basis: RankBasis = r.basis === 'visits' ? 'visits' : 'points'
  const ranks = Array.isArray(r.ranks)
    ? r.ranks
        .filter((x) => x && typeof x.id === 'string' && x.id)
        .map((x) => ({
          id: String(x.id),
          name: String(x.name ?? x.id),
          threshold: Math.max(0, Math.floor(Number(x.threshold) || 0)),
          multiplier: Number(x.multiplier) > 0 ? Number(x.multiplier) : 1,
        }))
        .sort((a, b) => a.threshold - b.threshold)
    : []
  if (ranks.length === 0) return DEFAULT_CONFIG
  ranks[0] = { ...ranks[0], threshold: 0 }
  return { basis, ranks }
}

export interface CustomerStats {
  totalEarned: number  // 累計獲得ポイント（交換しても減らない）
  visits: number       // 来店回数（営業日単位）
}

/** 現在の実績から該当ランクを求める */
export function rankFor(config: LoyaltyConfig, stats: CustomerStats): RankDef {
  const value = config.basis === 'visits' ? stats.visits : stats.totalEarned
  let current = config.ranks[0]
  for (const r of config.ranks) if (value >= r.threshold) current = r
  return current
}

/** 次のランクと、そこまでの残り（最上位なら null） */
export function nextRank(config: LoyaltyConfig, stats: CustomerStats): { rank: RankDef; remaining: number } | null {
  const value = config.basis === 'visits' ? stats.visits : stats.totalEarned
  const next = config.ranks.find((r) => r.threshold > value)
  return next ? { rank: next, remaining: next.threshold - value } : null
}

/** ランク倍率をかけた付与ポイント（端数切り捨て） */
export function applyMultiplier(basePoints: number, rank: RankDef): number {
  return Math.floor(basePoints * rank.multiplier + 1e-9)
}

/**
 * 営業日（"YYYY-MM-DD"、日本時間）。
 * startHour 時より前は前日の営業日として扱う（例：10時始まりなら 9:59 は前日）。
 * 来店回数は「同じ営業日に何度QRを読んでも1回」と数える。
 */
export function businessDay(nowMs: number, startHour: number): string {
  const jst = new Date(nowMs + 9 * 3600_000 - startHour * 3600_000)
  return jst.toISOString().slice(0, 10)
}
