// On-device audio feedback: speech (speechSynthesis), earcons and a
// parking-sensor style guidance tone (Web Audio). No network needed.

let ctx: AudioContext | null = null
let master: GainNode | null = null

function ac(): AudioContext {
  if (!ctx) {
    ctx = new AudioContext({ latencyHint: 'interactive' })
    master = ctx.createGain()
    master.gain.value = 0.8
    master.connect(ctx.destination)
  }
  return ctx
}

function out(): GainNode {
  ac()
  return master!
}

/** Call from the first user gesture (click, key, touch) so audio and speech may play. */
export async function unlockAudio(): Promise<void> {
  const c = ac()
  if (c.state !== 'running') await c.resume()
  // A silent buffer fully unlocks iOS Safari.
  const src = c.createBufferSource()
  src.buffer = c.createBuffer(1, 1, 22050)
  src.connect(c.destination)
  src.start()
  // Warm up speech: some browsers only allow speak() after a gesture-triggered call.
  if ('speechSynthesis' in window) {
    loadVoices()
    const u = new SpeechSynthesisUtterance('')
    u.volume = 0
    speechSynthesis.speak(u)
  }
}

export function setVolume(v: number): void {
  out().gain.value = Math.max(0, Math.min(1, v))
}

// ---------- Speech ----------

let voice: SpeechSynthesisVoice | null = null
let voicesLoaded = false

// Natural voices first: Premium/Enhanced (macOS, iOS), Natural/Neural (Windows, Edge), Google. On-device voices
// win ties because key names must be spoken instantly and offline. A voice the person chose always wins.
const QUALITY = /(premium|enhanced|natural|neural|siri)/i

function voiceScore(v: SpeechSynthesisVoice): number {
  return (
    (QUALITY.test(v.name) ? 1000 : 0) +
    (/google/i.test(v.name) ? 300 : 0) +
    (v.localService ? 100 : 0) +
    (v.lang === navigator.language ? 10 : 0) +
    (/en-(IN|GB|US)/i.test(v.lang) ? 5 : 0) +
    (/(samantha|ava|zoe|allison|susan|daniel|karen|moira|tessa|rishi|veena)/i.test(v.name) ? 20 : 0) -
    (/(albert|bad news|bahh|bells|boing|bubbles|cellos|good news|jester|organ|superstar|trinoids|whisper|wobble|zarvox|fred|junior|ralph|kathy|grandma|grandpa|eddy|flo|reed|rocko|sandy|shelley)/i.test(v.name) ? 500 : 0)
  )
}

const VOICE_KEY = 'fingertip.voice'

function pickVoice(list: SpeechSynthesisVoice[]): SpeechSynthesisVoice | null {
  let chosen: string | null = null
  try {
    chosen = localStorage.getItem(VOICE_KEY)
  } catch {
    /* ignore */
  }
  const mine = chosen ? list.find((v) => v.voiceURI === chosen) : undefined
  if (mine) return mine
  const en = list.filter((v) => v.lang.toLowerCase().startsWith('en'))
  en.sort((a, b) => voiceScore(b) - voiceScore(a))
  return en[0] ?? list.find((v) => v.localService) ?? list[0] ?? null
}

/** English voices on this device, best first, for the voice chooser. */
export function listVoices(): SpeechSynthesisVoice[] {
  if (!('speechSynthesis' in window)) return []
  return speechSynthesis
    .getVoices()
    .filter((v) => v.lang.toLowerCase().startsWith('en') && voiceScore(v) > 0)
    .sort((a, b) => voiceScore(b) - voiceScore(a))
}

export function chooseVoice(uri: string): void {
  try {
    localStorage.setItem(VOICE_KEY, uri)
  } catch {
    /* ignore */
  }
  const v = speechSynthesis.getVoices().find((x) => x.voiceURI === uri)
  if (v) voice = v
}

function loadVoices(): void {
  if (!('speechSynthesis' in window)) return
  const list = speechSynthesis.getVoices()
  if (list.length) {
    voice = pickVoice(list)
    voicesLoaded = true
  }
  // Voices can arrive late or change (for example after a new voice is downloaded).
  speechSynthesis.addEventListener('voiceschanged', () => {
    const l = speechSynthesis.getVoices()
    if (l.length) {
      voice = pickVoice(l)
      voicesLoaded = true
    }
  })
}
if (typeof window !== 'undefined') loadVoices()

export interface SpeakOptions {
  /** Cancel whatever is being said first. Default true. */
  interrupt?: boolean
  /** Default 1.1. */
  rate?: number
  pitch?: number
  volume?: number
}

let speaking = false

export function speak(text: string, { interrupt = true, rate = 1.05, pitch = 1, volume = 1 }: SpeakOptions = {}): void {
  if (!('speechSynthesis' in window) || !text) return
  if (!voicesLoaded) loadVoices()
  if (interrupt) speechSynthesis.cancel()
  const u = new SpeechSynthesisUtterance(text)
  // A network voice goes silent offline, so fall back to the best voice on the device.
  let v = voice
  if (v && !v.localService && !navigator.onLine) {
    v = speechSynthesis.getVoices().filter((x) => x.localService && x.lang.startsWith('en')).sort((a, b) => voiceScore(b) - voiceScore(a))[0] ?? v
  }
  if (v) {
    u.voice = v
    u.lang = v.lang
  }
  u.rate = rate
  u.pitch = pitch
  u.volume = volume
  u.onstart = () => {
    speaking = true
  }
  u.onend = u.onerror = () => {
    speaking = speechSynthesis.speaking
  }
  speaking = true
  speechSynthesis.speak(u)
}

export function isSpeaking(): boolean {
  return speaking || ('speechSynthesis' in window && speechSynthesis.speaking)
}

export function stopSpeaking(): void {
  if ('speechSynthesis' in window) speechSynthesis.cancel()
  speaking = false
}

/** The voice that speak() will use, for debugging. */
export function currentVoice(): SpeechSynthesisVoice | null {
  return voice
}

// ---------- Earcons ----------

export type EarconKind = 'enter' | 'edge' | 'success' | 'error' | 'mapped'

interface Note {
  freq: number
  /** Start offset, seconds. */
  at: number
  dur: number
  type?: OscillatorType
  gain?: number
  /** Optional glide target frequency. */
  to?: number
  pan?: number
}

function playNote(n: Note, when: number, dest: AudioNode = out()): void {
  const c = ac()
  const t = when + n.at
  const osc = c.createOscillator()
  const g = c.createGain()
  osc.type = n.type ?? 'sine'
  osc.frequency.setValueAtTime(n.freq, t)
  if (n.to) osc.frequency.exponentialRampToValueAtTime(n.to, t + n.dur)
  const peak = n.gain ?? 0.25
  // Fast attack, exponential decay: soft click-free envelope.
  g.gain.setValueAtTime(0.0001, t)
  g.gain.exponentialRampToValueAtTime(peak, t + 0.006)
  g.gain.exponentialRampToValueAtTime(0.0001, t + n.dur)
  osc.connect(g)
  if (n.pan !== undefined) {
    const p = c.createStereoPanner()
    p.pan.value = n.pan
    g.connect(p)
    p.connect(dest)
  } else {
    g.connect(dest)
  }
  osc.start(t)
  osc.stop(t + n.dur + 0.02)
}

const EARCONS: Record<EarconKind, Note[]> = {
  // Soft wooden tick.
  enter: [
    { freq: 1400, at: 0, dur: 0.035, type: 'triangle', gain: 0.18 },
    { freq: 2800, at: 0, dur: 0.02, type: 'sine', gain: 0.05 },
  ],
  // Low muffled thud with a downward glide.
  edge: [{ freq: 160, to: 90, at: 0, dur: 0.11, type: 'sine', gain: 0.4 }],
  // Two-note rise (E5 to A5).
  success: [
    { freq: 659, at: 0, dur: 0.07, type: 'sine', gain: 0.25 },
    { freq: 880, at: 0.055, dur: 0.065, type: 'sine', gain: 0.25 },
  ],
  // Two quick low notes, a gentle "uh-oh" rather than a buzzer.
  error: [
    { freq: 330, at: 0, dur: 0.05, type: 'triangle', gain: 0.25 },
    { freq: 247, at: 0.055, dur: 0.06, type: 'triangle', gain: 0.25 },
  ],
  // Bright three-note arpeggio chime (C6, E6, G6), overlapping.
  mapped: [
    { freq: 1047, at: 0, dur: 0.09, type: 'sine', gain: 0.18 },
    { freq: 1319, at: 0.03, dur: 0.08, type: 'sine', gain: 0.16 },
    { freq: 1568, at: 0.06, dur: 0.06, type: 'sine', gain: 0.14 },
  ],
}

export function earcon(kind: EarconKind, pan?: number): void {
  const c = ac()
  if (c.state !== 'running') void c.resume()
  const when = c.currentTime + 0.005
  for (const n of EARCONS[kind]) playNote(pan === undefined ? n : { ...n, pan }, when)
}

// ---------- Guidance sonifier ----------
//
// Parking-sensor beeps: as distance falls, beeps get faster and higher.
// Stereo pan follows dx so the sound comes from the side the finger should move to.
// At distance 0 the beeps merge into a steady soft tone.

interface GuideState {
  panner: StereoPannerNode
  bus: GainNode
  timer: number
  nextAt: number
  distance: number
  dx: number
  dy: number
  hum: { osc: OscillatorNode; g: GainNode } | null
}

let guide: GuideState | null = null

const LOOKAHEAD_S = 0.1
const TICK_MS = 25

function guideParams(d: number): { interval: number; freq: number } {
  const k = Math.sqrt(Math.max(0, Math.min(1, d)))
  return {
    interval: 0.07 + 0.55 * k, // 70 ms near, 620 ms far
    freq: 880 - 440 * k, // 440 Hz far, 880 Hz near
  }
}

function guideTick(): void {
  if (!guide) return
  const c = ac()
  const g = guide
  const onTarget = g.distance <= 0.001
  if (onTarget) {
    if (!g.hum) {
      const osc = c.createOscillator()
      const hg = c.createGain()
      osc.type = 'sine'
      osc.frequency.value = 988
      hg.gain.setValueAtTime(0.0001, c.currentTime)
      hg.gain.exponentialRampToValueAtTime(0.08, c.currentTime + 0.05)
      osc.connect(hg)
      hg.connect(g.panner)
      osc.start()
      g.hum = { osc, g: hg }
    }
    g.nextAt = c.currentTime
    return
  }
  if (g.hum) {
    const { osc, g: hg } = g.hum
    hg.gain.cancelScheduledValues(c.currentTime)
    hg.gain.setTargetAtTime(0.0001, c.currentTime, 0.02)
    osc.stop(c.currentTime + 0.1)
    g.hum = null
  }
  if (g.nextAt < c.currentTime) g.nextAt = c.currentTime + 0.01
  while (g.nextAt < c.currentTime + LOOKAHEAD_S) {
    const { interval, freq } = guideParams(g.distance)
    // Slight pitch bias by vertical direction: target above sounds a touch higher.
    const bias = g.dy < 0 ? 1.06 : g.dy > 0 ? 0.94 : 1
    playNote({ freq: freq * bias, at: 0, dur: 0.045, type: 'sine', gain: 0.22 }, g.nextAt, g.panner)
    g.nextAt += interval
  }
}

export function startGuide(): void {
  if (guide) return
  const c = ac()
  const panner = c.createStereoPanner()
  const bus = c.createGain()
  bus.gain.value = 1
  panner.connect(bus)
  bus.connect(out())
  guide = {
    panner,
    bus,
    timer: window.setInterval(guideTick, TICK_MS),
    nextAt: c.currentTime + 0.02,
    distance: 1,
    dx: 0,
    dy: 0,
    hum: null,
  }
}

/**
 * @param distance01 0 = on target, 1 = far (caller normalises, e.g. distance / 0.5).
 * @param direction  where the finger should move: dx > 0 means move right, dy > 0 means move down.
 */
export function updateGuide(distance01: number, direction: { dx: number; dy: number }): void {
  if (!guide) return
  guide.distance = Math.max(0, Math.min(1, distance01))
  guide.dx = direction.dx
  guide.dy = direction.dy
  const len = Math.hypot(direction.dx, direction.dy)
  // Pan by the horizontal share of the direction; full left/right when purely sideways.
  const pan = len > 1e-4 ? Math.max(-1, Math.min(1, (direction.dx / len) * 0.9)) : 0
  guide.panner.pan.setTargetAtTime(pan, ac().currentTime, 0.03)
}

export function stopGuide(): void {
  if (!guide) return
  const g = guide
  guide = null
  clearInterval(g.timer)
  const c = ac()
  g.bus.gain.setTargetAtTime(0.0001, c.currentTime, 0.02)
  if (g.hum) g.hum.osc.stop(c.currentTime + 0.1)
  window.setTimeout(() => g.bus.disconnect(), 300)
}

export function isGuiding(): boolean {
  return guide !== null
}
