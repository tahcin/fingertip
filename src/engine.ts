// The real-time part of Fingertip. Runs entirely on the device: camera frames, fingertip tracking,
// hit testing against the panel map, speech and sound. No model is called inside this loop.
import { createFingerTracker, type FingerTracker, type FingerReading } from "./lib/hand";
import { buttonAt, directionTo, spokenDirection, Debouncer, spoken, type Button } from "./lib/hittest";
import { speak, earcon, startGuide, updateGuide, stopGuide } from "./lib/audio";
import type { PanelMap } from "./lib/ai";

export interface EngineEvents {
  onFinger?: (r: FingerReading | null) => void;
  onButton?: (b: Button | null) => void;
  onStepReached?: (index: number) => void;
  onTaskDone?: () => void;
  /** A step was pressed (the finger dwelt on it, then moved on). */
  onPressed?: (button: Button, index: number) => void;
  onPanelMoved?: () => void;
  onFps?: (fps: number, detectMs: number) => void;
  /** Guidance messages, so the app can caption them. */
  onSpeak?: (text: string) => void;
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
  private reference: Uint8ClampedArray | null = null;
  private movedSince = 0;
  private lastMotionCheck = 0;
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

  setMap(map: PanelMap | null) {
    this.map = map;
    this.debouncer.reset();
    this.reference = map ? this.grabMotionFrame() : null;
    this.movedSince = 0;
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

  private grabMotionFrame(): Uint8ClampedArray | null {
    if (!this.video.videoWidth) return null;
    const ctx = this.motionCanvas.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(this.video, 0, 0, MOTION_W, MOTION_H);
    const d = ctx.getImageData(0, 0, MOTION_W, MOTION_H).data;
    const g = new Uint8ClampedArray(MOTION_W * MOTION_H);
    for (let i = 0; i < g.length; i++) g[i] = (d[i * 4] * 3 + d[i * 4 + 1] * 6 + d[i * 4 + 2]) / 10;
    return g;
  }

  /** Compares the panel area (outside the hand) with the frame captured at mapping time. */
  private checkMotion(now: number, hand: FingerReading | null) {
    if (!this.motionCheck || !this.reference || !this.map || now - this.lastMotionCheck < 400) return;
    this.lastMotionCheck = now;
    const cur = this.grabMotionFrame();
    if (!cur) return;
    let hx0 = 2, hx1 = -1, hy0 = 2, hy1 = -1;
    if (hand) {
      for (const p of hand.landmarks) {
        hx0 = Math.min(hx0, p.x); hx1 = Math.max(hx1, p.x);
        hy0 = Math.min(hy0, p.y); hy1 = Math.max(hy1, p.y);
      }
      // The arm extends beyond the landmarks, so mask generously.
      hx0 -= 0.12; hx1 += 0.12; hy0 -= 0.12; hy1 = 1;
    }
    let sum = 0, n = 0;
    for (let y = 0; y < MOTION_H; y++) {
      for (let x = 0; x < MOTION_W; x++) {
        const nx = x / MOTION_W, ny = y / MOTION_H;
        if (nx >= hx0 && nx <= hx1 && ny >= hy0 && ny <= hy1) continue;
        sum += Math.abs(cur[y * MOTION_W + x] - this.reference[y * MOTION_W + x]);
        n++;
      }
    }
    const diff = n ? sum / n : 0;
    if (diff > 18) {
      if (!this.movedSince) this.movedSince = now;
      if (now - this.movedSince > 1500) {
        this.movedSince = 0;
        this.reference = cur;
        this.events.onPanelMoved?.();
      }
    } else {
      this.movedSince = 0;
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
    const raw = reading ? buttonAt(buttons, reading.x, reading.y) : null;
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
    this.checkMotion(now, reading);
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
    if (dir.distance === 0) {
      if (!this.dwellSince) this.dwellSince = now;
      if (!this.dwelled && now - this.dwellSince > 350) {
        this.dwelled = true;
        earcon("success");
        this.say(`On ${spoken(target.label)}. Press it now.`, true);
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
