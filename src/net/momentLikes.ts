export type LikeState = {
  heartedByMe: boolean
  likeCount: number
}

function safeCount(value: number): number {
  return Math.max(0, Math.trunc(Number.isFinite(value) ? value : 0))
}

export function nextLikeCount(current: number, wasLiked: boolean, isLiked: boolean): number {
  const count = safeCount(current)
  if (wasLiked === isLiked) return count
  return Math.max(0, count + (isLiked ? 1 : -1))
}

/** Immediate local feedback while the server request is in flight. */
export function optimisticLikeState(heartedByMe: boolean, likeCount: number): LikeState {
  const liked = !heartedByMe
  return {
    heartedByMe: liked,
    likeCount: nextLikeCount(likeCount, heartedByMe, liked),
  }
}

/** One entry per username, so a second tap removes the same person's like. */
export function toggleLikeSet(likes: Iterable<string>, username: string): Set<string> {
  const next = new Set(likes)
  if (next.has(username)) next.delete(username)
  else next.add(username)
  return next
}
