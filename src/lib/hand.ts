// On-device index fingertip tracker built on MediaPipe HandLandmarker.
// Wasm and model are served from /public so the app works offline after first load.

import { FilesetResolver, HandLandmarker, type NormalizedLandmark } from '@mediapipe/tasks-vision'

export const WASM_BASE = '/mediapipe/wasm'
export const MODEL_URL = '/mediapipe/hand_landmarker.task'

export interface FingerReading {
  /** Raw index fingertip (landmark 8), normalised 0..1 in video coordinates (not mirrored). */
  raw: { x: number; y: number }
  /** Smoothed pointer position with the tip offset applied. Use this for hit testing. */
  x: number
  y: number
  /** Index finger extended while middle, ring and pinky are curled. */
  pointing: boolean
  /** Handedness score from the model, 0..1. */
  confidence: number
  /** 'Left' or 'Right' as reported by MediaPipe (relative to the unmirrored image). */
  handedness: string
  /** All 21 landmarks, for drawing or debugging. */
  landmarks: NormalizedLandmark[]
  /** Time spent inside detectForVideo for this frame, ms. */
  detectMs: number
}

export interface FingerTrackerOptions {
  /**
   * Project the pointer this many video pixels beyond the fingertip along the
   * finger direction (landmark 7 to 8), so the point sits where the pad touches
   * rather than under the nail. 0 disables it. Default 0.
   */
  tipOffsetPx?: number
  /** One-euro filter: lower = smoother when still, more lag. Default 1.0 Hz. */
  minCutoff?: number
  /** One-euro filter: higher = less lag on fast moves. Default 0.02. */
  beta?: number
  /** Minimum handedness score to report a reading. Default 0.5. */
  minConfidence?: number
}

export interface FingerTracker {
  detect(video: HTMLVideoElement, timestampMs: number): FingerReading | null
  setOptions(opts: Partial<FingerTrackerOptions>): void
  /** Drop filter state, e.g. after the hand leaves the frame. */
  reset(): void
  readonly delegate: 'GPU' | 'CPU'
  close(): void
}

class LowPass {
  private y: number | null = null
  filter(x: number, alpha: number): number {
    this.y = this.y === null ? x : alpha * x + (1 - alpha) * this.y
    return this.y
  }
  get last(): number | null {
    return this.y
  }
  reset(): void {
    this.y = null
  }
}

/** One-euro filter (Casiez et al. 2012): low jitter at rest, low lag when moving. */
class OneEuro {
  private x = new LowPass()
  private dx = new LowPass()
  private lastT: number | null = null
  minCutoff: number
  beta: number
  private dCutoff: number
  constructor(minCutoff: number, beta: number, dCutoff = 1.0) {
    this.minCutoff = minCutoff
    this.beta = beta
    this.dCutoff = dCutoff
  }
  private static alpha(cutoff: number, dt: number): number {
    const tau = 1 / (2 * Math.PI * cutoff)
    return 1 / (1 + tau / dt)
  }
  filter(value: number, tMs: number): number {
    const prev = this.x.last
    if (this.lastT === null || prev === null) {
      this.lastT = tMs
      this.dx.filter(0, 1)
      return this.x.filter(value, 1)
    }
    const dt = Math.max(1e-3, (tMs - this.lastT) / 1000)
    this.lastT = tMs
    const edx = this.dx.filter((value - prev) / dt, OneEuro.alpha(this.dCutoff, dt))
    const cutoff = this.minCutoff + this.beta * Math.abs(edx)
    return this.x.filter(value, OneEuro.alpha(cutoff, dt))
  }
  reset(): void {
    this.x.reset()
    this.dx.reset()
    this.lastT = null
  }
}

async function makeLandmarker(delegate: 'GPU' | 'CPU'): Promise<HandLandmarker> {
  const fileset = await FilesetResolver.forVisionTasks(WASM_BASE)
  return HandLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: MODEL_URL, delegate },
    runningMode: 'VIDEO',
    numHands: 1,
    minHandDetectionConfidence: 0.5,
    minHandPresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
  })
}

/** True when a finger's tip is farther from the wrist than its PIP joint (extended). */
function extended(lm: NormalizedLandmark[], tip: number, pip: number, aspect: number): boolean {
  const w = lm[0]
  const d = (p: NormalizedLandmark) => Math.hypot((p.x - w.x) * aspect, p.y - w.y)
  return d(lm[tip]) > d(lm[pip]) * 1.05
}

export async function createFingerTracker(options: FingerTrackerOptions = {}): Promise<FingerTracker> {
  let opts: Required<FingerTrackerOptions> = {
    tipOffsetPx: 0,
    minCutoff: 1.0,
    beta: 0.02,
    minConfidence: 0.5,
    ...options,
  }

  let landmarker: HandLandmarker
  let delegate: 'GPU' | 'CPU' = 'GPU'
  try {
    landmarker = await makeLandmarker('GPU')
  } catch (err) {
    console.warn('[hand] GPU delegate failed, falling back to CPU', err)
    delegate = 'CPU'
    landmarker = await makeLandmarker('CPU')
  }

  // Filters work in pixel space so beta behaves the same for any resolution.
  const fx = new OneEuro(opts.minCutoff, opts.beta)
  const fy = new OneEuro(opts.minCutoff, opts.beta)
  let lastTs = -1

  const reset = () => {
    fx.reset()
    fy.reset()
  }

  return {
    get delegate() {
      return delegate
    },
    setOptions(next) {
      opts = { ...opts, ...next }
      fx.minCutoff = fy.minCutoff = opts.minCutoff
      fx.beta = fy.beta = opts.beta
    },
    reset,
    close() {
      landmarker.close()
    },
    detect(video, timestampMs) {
      if (video.readyState < 2 || !video.videoWidth) return null
      // MediaPipe requires strictly increasing timestamps in VIDEO mode.
      let ts = Math.round(timestampMs)
      if (ts <= lastTs) ts = lastTs + 1
      lastTs = ts

      const t0 = performance.now()
      const res = landmarker.detectForVideo(video, ts)
      const detectMs = performance.now() - t0

      const lm = res.landmarks?.[0]
      const hand = res.handedness?.[0]?.[0]
      const confidence = hand?.score ?? 0
      if (!lm || lm.length < 21 || confidence < opts.minConfidence) {
        reset()
        return null
      }

      const W = video.videoWidth
      const H = video.videoHeight
      const aspect = W / H
      const tip = lm[8]
      const dip = lm[7]

      let px = tip.x * W
      let py = tip.y * H
      if (opts.tipOffsetPx > 0) {
        const vx = (tip.x - dip.x) * W
        const vy = (tip.y - dip.y) * H
        const len = Math.hypot(vx, vy)
        if (len > 1e-3) {
          px += (vx / len) * opts.tipOffsetPx
          py += (vy / len) * opts.tipOffsetPx
        }
      }

      const sx = fx.filter(px, ts) / W
      const sy = fy.filter(py, ts) / H

      const pointing =
        extended(lm, 8, 6, aspect) &&
        !extended(lm, 12, 10, aspect) &&
        !extended(lm, 16, 14, aspect) &&
        !extended(lm, 20, 18, aspect)

      return {
        raw: { x: tip.x, y: tip.y },
        x: Math.min(1, Math.max(0, sx)),
        y: Math.min(1, Math.max(0, sy)),
        pointing,
        confidence,
        handedness: hand?.categoryName ?? '',
        landmarks: lm,
        detectMs,
      }
    },
  }
}
