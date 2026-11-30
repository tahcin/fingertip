// Pure hit-testing helpers for a map of labelled panel buttons.
// All coordinates are normalised 0..1 in image space (y grows downward).

export interface Button {
  id: string
  label: string
  /** [ymin, xmin, ymax, xmax], normalised 0..1 (Gemini box order). */
  box: [number, number, number, number]
}

export interface Direction {
  /** Signed offset from the finger to the nearest point of the button (positive = target is to the right). */
  dx: number
  /** Positive = target is below the finger. */
  dy: number
  /** Euclidean distance to the button edge; 0 when inside. */
  distance: number
}

function area(b: Button): number {
  const [y0, x0, y1, x1] = b.box
  return Math.max(0, y1 - y0) * Math.max(0, x1 - x0)
}

function contains(b: Button, x: number, y: number): boolean {
  const [y0, x0, y1, x1] = b.box
  return x >= x0 && x <= x1 && y >= y0 && y <= y1
}

/** Distance from a point to a box edge (0 if inside). */
export function distanceToBox(b: Button, x: number, y: number): number {
  const d = directionTo(b, x, y)
  return d.distance
}

/**
 * Button under the point. Picks the smallest containing box (so a small
 * button inside a larger region wins). If none contains it, returns the
 * nearest button within `padding`, else null.
 */
export function buttonAt(buttons: readonly Button[], x: number, y: number, padding = 0.01): Button | null {
  let best: Button | null = null
  let bestArea = Infinity
  for (const b of buttons) {
    if (contains(b, x, y)) {
      const a = area(b)
      if (a < bestArea) {
        best = b
        bestArea = a
      }
    }
  }
  if (best) return best
  let nearest: Button | null = null
  let nearestD = padding
  for (const b of buttons) {
    const d = distanceToBox(b, x, y)
    if (d <= nearestD) {
      nearest = b
      nearestD = d
    }
  }
  return nearest
}

/**
 * Vector from the finger to the button. dx/dy point to the nearest point on
 * the box (0 on an axis where the finger is already within the box span),
 * so "move right" stops being said once the finger is in the right column.
 */
export function directionTo(button: Button, x: number, y: number): Direction {
  const [y0, x0, y1, x1] = button.box
  const dx = x < x0 ? x0 - x : x > x1 ? x1 - x : 0
  const dy = y < y0 ? y0 - y : y > y1 ? y1 - y : 0
  return { dx, dy, distance: Math.hypot(dx, dy) }
}

/** Centre of a button box. */
export function centerOf(button: Button): { x: number; y: number } {
  const [y0, x0, y1, x1] = button.box
  return { x: (x0 + x1) / 2, y: (y0 + y1) / 2 }
}

/**
 * Words for a movement. dx > 0 means move right, dy > 0 means move down.
 * An axis is ignored when it is under `deadZone` or much smaller than the other.
 */
export function spokenDirection(dx: number, dy: number, deadZone = 0.01): string {
  const ax = Math.abs(dx)
  const ay = Math.abs(dy)
  const useX = ax > deadZone && ax > ay * 0.4
  const useY = ay > deadZone && ay > ax * 0.4
  const h = dx > 0 ? 'right' : 'left'
  const v = dy > 0 ? 'down' : 'up'
  if (useX && useY) return `${v} and ${h}`
  if (useY) return v
  if (useX) return h
  return 'here'
}

export type DebounceEvent =
  | { type: 'enter'; button: Button; repeat: boolean }
  | { type: 'leave'; button: Button }

/**
 * Smooths button changes so a finger on a boundary does not flicker between
 * neighbours. A new value (button or null) is reported only after it has been
 * stable for `stableMs`. `shouldSpeak` on an enter event is false when the same
 * label was announced within `repeatMs` and the finger never left all buttons.
 */
export class Debouncer {
  private current: Button | null = null
  private candidate: Button | null = null
  private candidateSince = 0
  private lastSpokenLabel: string | null = null
  private lastSpokenAt = -Infinity
  private leftSinceSpoken = true

  private readonly stableMs: number
  private readonly repeatMs: number

  constructor(stableMs = 120, repeatMs = 1500) {
    this.stableMs = stableMs
    this.repeatMs = repeatMs
  }

  get button(): Button | null {
    return this.current
  }

  /** Feed the raw button under the finger. Returns an event when the stable button changes. */
  update(raw: Button | null, nowMs: number): (DebounceEvent & { shouldSpeak: boolean }) | null {
    const rawId = raw?.id ?? null
    const candId = this.candidate?.id ?? null
    if (rawId !== candId) {
      this.candidate = raw
      this.candidateSince = nowMs
    }
    const curId = this.current?.id ?? null
    if (candId === curId && rawId === curId) return null
    if (rawId === curId) return null
    if (nowMs - this.candidateSince < this.stableMs) return null

    const prev = this.current
    this.current = this.candidate
    if (!this.current) {
      this.leftSinceSpoken = true
      return prev ? { type: 'leave', button: prev, shouldSpeak: false } : null
    }
    const b = this.current
    const sameLabel = b.label === this.lastSpokenLabel
    const recent = nowMs - this.lastSpokenAt < this.repeatMs
    const repeat = sameLabel && recent && !this.leftSinceSpoken
    const shouldSpeak = !repeat
    if (shouldSpeak) {
      this.lastSpokenLabel = b.label
      this.lastSpokenAt = nowMs
      this.leftSinceSpoken = false
    }
    return { type: 'enter', button: b, repeat, shouldSpeak }
  }

  reset(): void {
    this.current = null
    this.candidate = null
    this.lastSpokenLabel = null
    this.lastSpokenAt = -Infinity
    this.leftSinceSpoken = true
  }
}

/** How a key name is read aloud: "Number 2" becomes "2", "Start +30 Sec" becomes "Start, plus 30 seconds". */
export function spoken(label: string): string {
  return label
    .replace(/^number\s+(\d)$/i, "$1")
    .replace(/\s*\+\s*(\d+)\s*sec(onds?)?\.?/i, ", plus $1 seconds")
    .replace(/\s*\+\s*(\d+)\s*min(utes?)?\.?/i, ", plus $1 minutes");
}
