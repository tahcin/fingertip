// The real-time part of Fingertip. Runs entirely on the device: camera frames, fingertip tracking,
// hit testing against the panel map, speech and sound. No model is called inside this loop.
import { createFingerTracker, type FingerTracker, type FingerReading } from "./lib/hand";
import { buttonAt, directionTo, spokenDirection, Debouncer, spoken, type Button } from "./lib/hittest";
import { speak, earcon, startGuide, updateGuide, stopGuide } from "./lib/audio";
import type { PanelMap } from "./lib/ai";
import { grayFrom, track, align, moveBox, type Alignment, type Rect } from "./lib/align";

export interface EngineEvents {
  onFinger?: (r: FingerReading | null) => void;
  onButton?: (b: Button | null) => void;
  onStepReached?: (index: number) => void;
  onTaskDone?: () => void;
  /** A step was pressed (the finger dwelt on it, then moved on). */
  onPressed?: (button: Button, index: number) => void;
  onPanelMoved?: () => void;
  /** The panel left the camera view (true) or came back (false). */
  onLost?: (lost: boolean) => void;
  onFps?: (fps: number, detectMs: number) => void;
  /** Guidance messages, so the app can caption them. */
  onSpeak?: (text: string) => void;
  /** UI only: direction from the finger to the current target (x right, y down), for the on-screen mascot. */
  onGuide?: (dx: number, dy: number, distance: number) => void;
}

const MOTION_W = 48;
const MOTION_H = 27;

export class Engine {
  video: HTMLVideoElement;
  overlay: HTMLCanvasElement;
  tracker: FingerTracker | null = null;
  map: PanelMap | null = null;
  events: EngineEvents = {};
  private raf = 0;
  private debouncer = new Debouncer(110, 1500);
  private lastReading: FingerReading | null = null;
  private frames = 0;
  private fpsAt = performance.now();
  private detectSum = 0;

  // Task guidance
  steps: Button[] = [];
  stepIndex = -1;
  private dwellSince = 0;
  private dwelled = false;
  private lastHintAt = 0;

  // Panel motion check
  private motionCanvas = document.createElement("canvas");
  motionCheck = true;

  constructor(video: HTMLVideoElement, overlay: HTMLCanvasElement) {
    this.video = video;
    this.overlay = overlay;
    this.motionCanvas.width = MOTION_W;
    this.motionCanvas.height = MOTION_H;
  }

  async startCamera(deviceId?: string) {
    const old = this.video.srcObject as MediaStream | null;
    old?.getTracks().forEach((t) => t.stop());
    const stream = await navigator.mediaDevices.getUserMedia({
      video: deviceId
        ? { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
        : { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
    this.video.srcObject = stream;
    await Promise.race([this.video.play(), new Promise((r) => setTimeout(r, 1500))]);
  }

  /** Sample mode: a still photo of a real panel stands in for the camera, and the mouse stands in for the finger. */
  pointer: { x: number; y: number } | null = null;
  sampleMode = false;

  /** Footage mode: a recorded video stands in for the camera. Hand tracking and everything else run on it for real. */
  async startFootage(url: string) {
    const old = this.video.srcObject as MediaStream | null;
    old?.getTracks().forEach((t) => t.stop());
    this.video.srcObject = null;
    this.video.src = url;
    this.video.loop = true;
    this.video.muted = true;
    // ?rate=0.33 plays recorded footage slowly (used to capture smooth demo video from a background tab).
    const rate = Number(new URLSearchParams(location.search).get("rate") || "1");
    this.video.playbackRate = rate > 0 && rate <= 2 ? rate : 1;
    await new Promise<void>((resolve) => {
      if (this.video.readyState >= 2) return resolve();
      this.video.onloadeddata = () => resolve();
      setTimeout(resolve, 4000);
    });
    await Promise.race([this.video.play(), new Promise((r) => setTimeout(r, 1500))]);
    this.sampleMode = false;
  }

  async startSample(url: string) {
    const old = this.video.srcObject as MediaStream | null;
    old?.getTracks().forEach((t) => t.stop());
    // createImageBitmap, not img.decode(): decode() can hang in a background tab.
    const img = await createImageBitmap(await (await fetch(url)).blob());
    const c = document.createElement("canvas");
    c.width = img.width;
    c.height = img.height;
    const ctx = c.getContext("2d")!;
    const paint = () => ctx.drawImage(img, 0, 0);
    paint();
    const stream = c.captureStream(10);
    // captureStream only emits frames when the canvas changes, so repaint gently.
    setInterval(paint, 200);
    this.video.srcObject = stream;
    await Promise.race([this.video.play(), new Promise((r) => setTimeout(r, 1500))]);
    this.sampleMode = true;
    this.motionCheck = false;
  }

  /** Converts a client point over the overlay into normalised video coordinates (object-fit: contain). */
  pointFromClient(clientX: number, clientY: number): { x: number; y: number } | null {
    const r = this.overlay.getBoundingClientRect();
    const vw = this.video.videoWidth, vh = this.video.videoHeight;
    if (!vw || !r.width) return null;
    const scale = Math.min(r.width / vw, r.height / vh);
    const dw = vw * scale, dh = vh * scale;
    const x = (clientX - r.left - (r.width - dw) / 2) / dw;
    const y = (clientY - r.top - (r.height - dh) / 2) / dh;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    return { x, y };
  }

  async loadTracker() {
    if (!this.tracker) this.tracker = await createFingerTracker({ tipOffsetPx: 6 });
  }

  start() {
    cancelAnimationFrame(this.raf);
    clearTimeout(this.raf);
    // requestAnimationFrame stops in a hidden tab; a timer keeps speech guidance alive if the window loses focus.
    const loop = () => {
      this.tick();
      this.raf = document.hidden ? (setTimeout(loop, 33) as unknown as number) : requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop() {
    cancelAnimationFrame(this.raf);
    clearTimeout(this.raf);
    stopGuide();
  }

  /** JPEG of the current frame, longest side at most `max` px. Returns base64 without the data: prefix. */
  snapshot(max = 1024, crop?: [number, number, number, number]): string {
    const v = this.video;
    const [y0, x0, y1, x1] = crop ?? [0, 0, 1, 1];
    const sw = (x1 - x0) * v.videoWidth;
    const sh = (y1 - y0) * v.videoHeight;
    const scale = Math.min(1, max / Math.max(sw, sh));
    const c = document.createElement("canvas");
    c.width = Math.round(sw * scale);
    c.height = Math.round(sh * scale);
    c.getContext("2d")!.drawImage(v, x0 * v.videoWidth, y0 * v.videoHeight, sw, sh, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.88).split(",")[1];
  }

  /**
   * The display crop, cleaned up for reading: seven-segment displays have faint unlit segments that look like 8s,
   * so we keep only the strongest marks (Otsu threshold on brightness, with the minority side as the digits)
   * and send black digits on white. This runs on the device before Gemini Nano sees the image.
   */
  snapshotDisplay(crop: [number, number, number, number]): string {
    const v = this.video;
    const [y0, x0, y1, x1] = crop;
    const sw = (x1 - x0) * v.videoWidth, sh = (y1 - y0) * v.videoHeight;
    const scale = Math.max(1, 200 / sh);
    const c = document.createElement("canvas");
    c.width = Math.round(sw * scale);
    c.height = Math.round(sh * scale);
    const ctx = c.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(v, x0 * v.videoWidth, y0 * v.videoHeight, sw, sh, 0, 0, c.width, c.height);
    const img = ctx.getImageData(0, 0, c.width, c.height);
    const d = img.data;
    const lum = new Uint8Array(c.width * c.height);
    const hist = new Array(256).fill(0);
    for (let i = 0; i < lum.length; i++) {
      // max channel, so coloured LED segments (red, green, blue) count as bright
      lum[i] = Math.max(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]);
      hist[lum[i]]++;
    }
    // Otsu threshold
    let sum = 0;
    for (let t = 0; t < 256; t++) sum += t * hist[t];
    let sumB = 0, wB = 0, best = 0, thr = 128;
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (!wB) continue;
      const wF = lum.length - wB;
      if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB, mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) ** 2;
      if (between > best) { best = between; thr = t; }
    }
    // Lift the threshold a little so faint unlit segments fall on the background side.
    const brightCount = lum.reduce((n, l) => n + (l > thr ? 1 : 0), 0);
    const digitsAreBright = brightCount < lum.length / 2;
    const cut = digitsAreBright ? thr + (255 - thr) * 0.25 : thr * 0.75;
    for (let i = 0; i < lum.length; i++) {
      const isDigit = digitsAreBright ? lum[i] > cut : lum[i] < cut;
      const val = isDigit ? 0 : 255;
      d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = val;
    }
    ctx.putImageData(img, 0, 0);
    return c.toDataURL("image/jpeg", 0.92).split(",")[1];
  }

  setMap(map: PanelMap | null) {
    this.map = map;
    this.debouncer.reset();
    // Handheld tracking: remember the keys and the panel's look at this moment, then follow the panel.
    this.base = map ? { buttons: map.buttons.map((b) => ({ ...b, box: [...b.box] as [number, number, number, number] })), display: map.display } : null;
    this.trackRef = map && this.video.videoWidth ? grayFrom(this.video) : null;
    this.trackState = { scale: 1, tx: 0, ty: 0, confidence: 1 };
    this.lost = false;
    this.lowSince = 0;
  }

  private base: { buttons: Button[]; display: PanelMap["display"] } | null = null;
  private trackRef: Uint8ClampedArray | null = null;
  private trackState: Alignment = { scale: 1, tx: 0, ty: 0, confidence: 1 };
  private lastTrack = 0;
  private lowSince = 0;
  private lastReacquire = 0;
  lost = false;
  /** What to say when the finger reaches the target key (pressing, or placing a bump dot in label mode). */
  dwellPrompt = (label: string) => `On ${label}. Press it now.`;

  /** Re-locates the panel a few times a second so the keys stay on it while the phone moves in a hand. */
  private follow(now: number, hand: FingerReading | null) {
    if (this.sampleMode || !this.map || !this.base || !this.trackRef || now - this.lastTrack < 250) return;
    this.lastTrack = now;
    const cur = grayFrom(this.video);
    let mask: Rect | null = null;
    if (hand && hand.landmarks.length) {
      let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
      for (const p of hand.landmarks) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
      mask = { x0: x0 - 0.08, y0: y0 - 0.08, x1: x1 + 0.08, y1: 1 };
    }
    let a = track(this.trackRef, cur, this.trackState, mask);
    if (a.confidence < 0.35 && now - this.lastReacquire > 1000) {
      // Lost it: try a full search to find the panel again.
      this.lastReacquire = now;
      const wide = align(this.trackRef, cur);
      if (wide.confidence > a.confidence) a = wide;
    }
    if (a.confidence >= 0.35) {
      this.trackState = a;
      this.lowSince = 0;
      this.map.buttons = this.base.buttons.map((b) => ({ ...b, box: moveBox(b.box, a) }));
      this.map.display = this.base.display ? moveBox(this.base.display, a) : null;
      if (this.lost) {
        this.lost = false;
        this.events.onLost?.(false);
      }
    } else {
      if (!this.lowSince) this.lowSince = now;
      if (!this.lost && now - this.lowSince > 900) {
        this.lost = true;
        this.debouncer.reset();
        this.events.onLost?.(true);
      }
    }
  }

  setTask(steps: Button[]) {
    this.steps = steps;
    this.stepIndex = steps.length ? 0 : -1;
    this.dwellSince = 0;
    this.dwelled = false;
    this.lastHintAt = 0;
    if (steps.length) startGuide();
  }

  cancelTask() {
    this.steps = [];
    this.stepIndex = -1;
    stopGuide();
  }

  /** Move on to the next step (also used by the keyboard). */
  advance() {
    if (this.stepIndex < 0) return;
    this.events.onPressed?.(this.steps[this.stepIndex], this.stepIndex);
    this.stepIndex += 1;
    this.dwellSince = 0;
    this.dwelled = false;
    this.lastHintAt = 0;
    if (this.stepIndex >= this.steps.length) {
      this.cancelTask();
      earcon("mapped");
      this.events.onTaskDone?.();
    } else {
      this.events.onStepReached?.(this.stepIndex);
      this.say(`Next: ${spoken(this.steps[this.stepIndex].label)}.`, false);
    }
  }

  private tick() {
    const now = performance.now();
    let reading: FingerReading | null = null;
    if (this.sampleMode) {
      reading = this.pointer
        ? ({ x: this.pointer.x, y: this.pointer.y, raw: this.pointer, pointing: true, confidence: 1, handedness: "Right", landmarks: [], detectMs: 0 } as FingerReading)
        : null;
    } else if (this.tracker && this.video.readyState >= 2) {
      reading = this.tracker.detect(this.video, now);
      if (reading) this.detectSum += reading.detectMs;
    }
    this.lastReading = reading;
    this.frames++;
    if (now - this.fpsAt > 1000) {
      this.events.onFps?.((this.frames * 1000) / (now - this.fpsAt), this.frames ? this.detectSum / this.frames : 0);
      this.frames = 0;
      this.detectSum = 0;
      this.fpsAt = now;
    }
    this.events.onFinger?.(reading);

    const buttons = this.map?.buttons ?? [];
    const raw = reading && !this.lost ? buttonAt(buttons, reading.x, reading.y) : null;
    const ev = this.debouncer.update(raw, now);
    if (ev) {
      if (ev.type === "enter") {
        this.events.onButton?.(ev.button);
        const isTarget = this.stepIndex >= 0 && this.steps[this.stepIndex]?.id === ev.button.id;
        if (!isTarget) {
          earcon("enter", (ev.button.box[1] + ev.button.box[3]) - 1);
          if (ev.shouldSpeak) speak(spoken(ev.button.label));
        }
      } else {
        this.events.onButton?.(null);
        if (!raw && reading && buttons.length) earcon("edge");
      }
    }

    this.guide(now, reading);
    this.follow(now, reading);
    this.draw(reading);
  }

  private guide(now: number, reading: FingerReading | null) {
    if (this.stepIndex < 0) return;
    const target = this.steps[this.stepIndex];
    if (!reading) {
      updateGuide(1, { dx: 0, dy: 0 });
      return;
    }
    const dir = directionTo(target, reading.x, reading.y);
    updateGuide(Math.min(1, dir.distance / 0.5), { dx: dir.dx, dy: dir.dy });
    this.events.onGuide?.(dir.dx, dir.dy, dir.distance);
    if (dir.distance === 0) {
      if (!this.dwellSince) this.dwellSince = now;
      if (!this.dwelled && now - this.dwellSince > 350) {
        this.dwelled = true;
        earcon("success");
        this.say(this.dwellPrompt(spoken(target.label)), true);
        this.events.onStepReached?.(this.stepIndex);
      }
    } else {
      // Pressed and moved away: the next key becomes the target.
      if (this.dwelled && now - this.dwellSince > 900) {
        this.advance();
        return;
      }
      this.dwellSince = 0;
      if (!this.dwelled && now - this.lastHintAt > 2600) {
        this.lastHintAt = now;
        this.say(`${spoken(target.label)}: move ${spokenDirection(dir.dx, dir.dy)}.`, false);
      }
    }
  }

  private draw(reading: FingerReading | null) {
    const c = this.overlay;
    const w = this.video.videoWidth, h = this.video.videoHeight;
    if (!w) return;
    if (c.width !== w) c.width = w;
    if (c.height !== h) c.height = h;
    const ctx = c.getContext("2d")!;
    ctx.clearRect(0, 0, w, h);
    const target = this.stepIndex >= 0 ? this.steps[this.stepIndex] : null;
    const hover = this.debouncer.button;
    for (const b of this.map?.buttons ?? []) {
      const [y0, x0, y1, x1] = b.box;
      const isT = target?.id === b.id;
      const isH = hover?.id === b.id;
      ctx.lineWidth = isT || isH ? 5 : 2.5;
      ctx.strokeStyle = isT ? "#ffd60a" : isH ? "#ffffff" : "rgba(255,255,255,0.7)";
      ctx.fillStyle = isT ? "rgba(255,214,10,0.22)" : isH ? "rgba(255,255,255,0.18)" : "rgba(0,0,0,0)";
      ctx.beginPath();
      ctx.roundRect(x0 * w, y0 * h, (x1 - x0) * w, (y1 - y0) * h, 8);
      ctx.fill();
      // A dark outer line under a light inner line keeps every key outline visible on light and dark panels.
      const inner = ctx.strokeStyle;
      const lw = ctx.lineWidth;
      ctx.strokeStyle = "rgba(11,13,18,0.75)";
      ctx.lineWidth = lw + 3;
      ctx.stroke();
      ctx.strokeStyle = inner;
      ctx.lineWidth = lw;
      ctx.stroke();
    }
    const d = this.map?.display;
    if (d) {
      ctx.setLineDash([10, 8]);
      ctx.strokeStyle = "rgba(255,255,255,0.9)";
      ctx.lineWidth = 2.5;
      ctx.strokeRect(d[1] * w, d[0] * h, (d[3] - d[1]) * w, (d[2] - d[0]) * h);
      ctx.setLineDash([]);
    }
    if (reading) {
      ctx.fillStyle = "#ffd60a";
      ctx.strokeStyle = "#0b0d12";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(reading.x * w, reading.y * h, 12, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }

  private say(text: string, interrupt: boolean) {
    speak(text, { interrupt });
    this.events.onSpeak?.(text);
  }

  get finger() {
    return this.lastReading;
  }
}
