import { useCallback, useEffect, useRef, useState } from "react";
import { Engine } from "./engine";
import { mapPanel, planTask, readDisplay, describePanel, understand, onDeviceState, prepareOnDevice, type PanelMap, type Source } from "./lib/ai";
import { loadRemoteConfig, getCloudModelName } from "./lib/firebase";
import { unlockAudio, speak, earcon, stopSpeaking, listVoices, chooseVoice, currentVoice } from "./lib/audio";
import { spoken, type Button } from "./lib/hittest";
import { grayFrom, encodeGray, decodeGray, align, alignAcrossDevices, moveBox } from "./lib/align";
import { listLocal, savePanel, syncFromCloud, sharePanel, loadShared, type SavedPanel } from "./lib/store";
import { checkPlan, rulePlan, parseDuration } from "./lib/plan";
import { quickIntent, matchKey } from "./lib/intent";
import { createListener, type Listener } from "./lib/voice";
import { Tip, type TipMood } from "./ui/Tip";
import { Landing } from "./ui/Landing";
import { LandingNav, AppNav } from "./ui/Nav";

type Phase = "welcome" | "loading" | "ready";

const SAMPLES = [
  { src: "/samples/microwave-sharp-r309.jpg", name: "Sharp microwave" },
  { src: "/samples/microwave-sharp-silver.jpg", name: "Silver microwave" },
  { src: "/samples/microwave-panasonic-sd69.jpg", name: "Panasonic microwave" },
  { src: "/samples/washer-heran.jpg", name: "Washing machine" },
  { src: "/samples/elevator-panel.jpg", name: "Lift panel" },
];

const HELP =
  "You can say: map this panel. Where is Start. Reheat for two minutes. What does the display say. Describe the panel. List the buttons. Help me put bump dots on the keys. Or stop.";

interface LogEntry {
  id: number;
  what: string;
  source: Source | "device_only" | "rules";
  ms?: number;
  sent: string;
}

/** The key name as shown on screen, matching what is spoken ("2", not "Number 2"). */
const shown = (label: string) => label.replace(/^number\s+(\d+)$/i, "$1");
/** A key used as a step: a combined "Start +30 Sec" key reads as "Start" when the plan uses it to start. */
const stepName = (label: string) => (/^start\b/i.test(label) ? "Start" : shown(label));
const sayKey = (label: string) => (/^start\b/i.test(label) ? "Start" : spoken(label));
/** Sentence case for saved panel names, keeping acronyms like ATM. */
const sentence = (n: string) =>
  n
    .split(" ")
    .map((w, i) => (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : /^[A-Z][a-z]+$/.test(w) ? w.toLowerCase() : w))
    .join(" ");
const coarse = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
/** Ready-made maps shipped next to the bundled samples, so a sample works at once with no model call. */
const readyMapUrl = (src: string) => (src.startsWith("/samples/") ? src.replace(/\.(jpg|mp4)$/, ".map.json") : null);

function SourceBadge({ source }: { source: LogEntry["source"] }) {
  const label =
    source === "in_cloud" ? "Cloud Gemini" : source === "on_device" ? "Gemini Nano, on device" : source === "rules" ? "Rules, on device" : "On device, no model";
  return <span className={`badge badge-${source}`}>{label}</span>;
}

/** Warns when keys touch the edge of the picture, which usually means part of the panel is cut off. */
function framingAdvice(m: PanelMap): string | null {
  const e = 0.015;
  const near = { left: 0, right: 0, top: 0, bottom: 0 };
  for (const b of m.buttons) {
    const [y0, x0, y1, x1] = b.box;
    if (x0 < e) near.left++;
    if (x1 > 1 - e) near.right++;
    if (y0 < e) near.top++;
    if (y1 > 1 - e) near.bottom++;
  }
  const sides = (Object.keys(near) as (keyof typeof near)[]).filter((k) => near[k] > 0);
  if (!sides.length) return null;
  const move: Record<string, string> = { left: "left", right: "right", top: "up", bottom: "down" };
  return `Some buttons touch the ${sides.join(" and ")} edge, so part of the panel may be cut off. Move the camera ${sides.map((s) => move[s]).join(" and ")} a little, or step back, and map again.`;
}

export default function App() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<Engine | null>(null);
  const listenerRef = useRef<Listener | null>(null);
  const logId = useRef(0);
  const lastSaid = useRef("");
  const readingRef = useRef(false);
  const reqRef = useRef(0);
  const recogniseRef = useRef<() => boolean>(() => false);
  const useSavedRef = useRef<(p: SavedPanel) => Promise<void>>(async () => undefined);

  const [phase, setPhase] = useState<Phase>("welcome");
  const [status, setStatus] = useState("");
  const [nano, setNano] = useState("checking");
  const [online, setOnline] = useState(navigator.onLine);
  const [map, setMap] = useState<PanelMap | null>(null);
  const [mapOrigin, setMapOrigin] = useState<"cloud" | "nano" | "saved" | "ready" | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [hover, setHover] = useState<Button | null>(null);
  const [handSeen, setHandSeen] = useState(false);
  const [handSteady, setHandSteady] = useState(false);
  const [footageMode, setFootageMode] = useState(false);
  const footageRef = useRef(false);
  const floatRef = useRef<HTMLDivElement>(null);
  const [fps, setFps] = useState(0);
  const [steps, setSteps] = useState<Button[]>([]);
  const [stepIndex, setStepIndex] = useState(-1);
  const [goal, setGoal] = useState("");
  const [log, setLog] = useState<LogEntry[]>([]);
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([]);
  const [cameraId, setCameraId] = useState<string>("");
  const [listening, setListening] = useState(false);
  const [heard, setHeard] = useState("");
  const [caption, setCaption] = useState("");
  const [sampleMode, setSampleMode] = useState(false);
  const [saved, setSaved] = useState<SavedPanel[]>(() => listLocal());
  const [currentSaved, setCurrentSaved] = useState<SavedPanel | null>(null);
  const [shareCode, setShareCode] = useState<string | null>(null);
  const [codeInput, setCodeInput] = useState("");
  const [srMode, setSrMode] = useState(() => {
    try {
      return localStorage.getItem("fingertip.sr") === "1";
    } catch {
      return false;
    }
  });
  const [politeMsg, setPoliteMsg] = useState("");
  const [cheer, setCheer] = useState(false);
  const [lost, setLost] = useState(false);
  const tipRef = useRef<HTMLSpanElement>(null);
  const talkRef = useRef<HTMLButtonElement>(null);
  const cheerTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const celebrate = useCallback((ms = 2600) => {
    setCheer(true);
    clearTimeout(cheerTimer.current);
    cheerTimer.current = setTimeout(() => setCheer(false), ms);
  }, []);

  const mapRef = useRef(map);
  mapRef.current = map;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  /** Everything Fingertip says goes through here: spoken aloud, captioned on screen, and announced politely. */
  const say = useCallback(
    (text: string, opts?: { interrupt?: boolean }) => {
      lastSaid.current = text;
      setCaption(text);
      setPoliteMsg(text);
      if (!srMode) speak(text, opts);
    },
    [srMode],
  );

  const addLog = useCallback((e: Omit<LogEntry, "id">) => {
    setLog((l) => [{ ...e, id: ++logId.current }, ...l].slice(0, 14));
  }, []);

  /** A soft tick every 1.5 s while a model is thinking, so a blind user knows it has not frozen. */
  const withProgress = useCallback(async <T,>(label: string, fn: () => Promise<T>): Promise<T> => {
    setBusy(label);
    const t = setInterval(() => earcon("enter"), 1500);
    try {
      return await fn();
    } finally {
      clearInterval(t);
      setBusy(null);
    }
  }, []);

  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    onDeviceState().then(setNano);
    loadRemoteConfig();
    syncFromCloud().then(setSaved);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, []);

  // ?footage=<video url> runs Fingertip on a recorded clip instead of the camera (used for the demo video).
  const footageParam = new URLSearchParams(location.search).get("footage");

  useEffect(() => {
    try {
      localStorage.setItem("fingertip.sr", srMode ? "1" : "0");
    } catch {
      /* ignore */
    }
  }, [srMode]);

  const resetTask = useCallback(() => {
    engineRef.current?.cancelTask();
    setSteps([]);
    setStepIndex(-1);
  }, []);

  const loadReadyRef = useRef<(src: string) => Promise<PanelMap | null>>(async () => null);
  loadReadyRef.current = async (src: string) => {
    const engine = engineRef.current;
    const url = readyMapUrl(src);
    if (!engine || !url) return null;
    try {
      const r = await fetch(url);
      if (!r.ok) return null;
      const j = (await r.json()) as { name: string; buttons: Button[]; display: PanelMap["display"]; frameTime?: number };
      const m: PanelMap = { name: j.name, buttons: j.buttons, display: j.display, source: "in_cloud", ms: 0, createdAt: Date.now() };
      const v = engine.video;
      if (j.frameTime !== undefined && v.src) {
        // The map was made from this frame of the clip, so pin it there, then let handheld tracking follow the keypad.
        v.pause();
        v.currentTime = j.frameTime;
        await new Promise<void>((res) => {
          v.onseeked = () => res();
          setTimeout(res, 1500);
        });
      }
      resetTask();
      engine.setMap(m);
      if (j.frameTime !== undefined && v.src) void v.play().catch(() => undefined);
      setMap(m);
      setMapOrigin("ready");
      setCurrentSaved(null);
      setShareCode(null);
      addLog({ what: "Loaded the ready-made map for this sample", source: "device_only", ms: 0, sent: "Nothing" });
      return m;
    } catch {
      return null;
    }
  };

  const doMap = useCallback(
    async (reason?: string) => {
      const engine = engineRef.current;
      if (!engine || busyRef.current) return;
      resetTask();
      // First look for a panel mapped before. Recognising it runs on the device, with no model and no internet.
      if (!reason && recogniseRef.current()) return;
      say(reason ?? "Hold the camera still. Reading every key.");
      try {
        const m = await withProgress("map", () => mapPanel(engine.snapshot(1024)));
        if (!m.buttons.length) throw new Error("No buttons found");
        engine.setMap(m);
        setMap(m);
        setMapOrigin(m.source === "in_cloud" ? "cloud" : "nano");
        const existing = listLocal().find((p) => p.name === m.name && Date.now() - p.savedAt < 6 * 3600 * 1000);
        const panel: SavedPanel = { id: existing?.id ?? `p${Date.now()}`, name: m.name, map: m, ref: encodeGray(grayFrom(engine.video)), savedAt: Date.now() };
        setCurrentSaved(panel);
        setShareCode(null);
        // Maps of the bundled samples are not the user's own panels, so they stay out of the saved list.
        if (!engine.sampleMode && !footageRef.current) savePanel(panel).then(() => setSaved(listLocal()));
        addLog({
          what: `Mapped ${m.buttons.length} keys on the ${m.name.toLowerCase()}`,
          source: m.source,
          ms: m.ms,
          sent: m.source === "in_cloud" ? "One photo of the panel" : "Nothing",
        });
        earcon("mapped");
        const advice =
          m.source === "on_device"
            ? "You are offline, so Gemini Nano made this map on your device and key positions may be rough. Connect to the internet and map again for an exact map."
            : framingAdvice(m);
        say(
          `${m.name}, ${m.buttons.length} keys. ${advice ?? "Hover a finger just above the panel, and I will name each key. Say what you want to do, or ask where a key is."}`,
        );
      } catch (e) {
        earcon("error");
        say("I could not read the panel. Move a little closer, add light, and try again.");
        setStatus((e as Error).message);
      }
    },
    [say, addLog, resetTask, withProgress],
  );
  const doMapRef = useRef(doMap);
  doMapRef.current = doMap;

  const guideTo = useCallback(
    (keys: Button[], intro: string) => {
      const engine = engineRef.current;
      if (!engine || !keys.length) return;
      if (!intro.startsWith("Let's mark")) engine.dwellPrompt = (label) => `On ${label}. Press it now.`;
      setSteps(keys);
      setStepIndex(0);
      setHover(null);
      engine.setTask(keys);
      const last = keys[keys.length - 1];
      const more = /start/i.test(last.label) || intro.startsWith("Let's mark") ? "" : " After that, the display may ask for more, like a weight or a size. Ask me what the display says.";
      say(`${intro}${more} Follow the beeping to ${sayKey(keys[0].label)}. Faster beeps mean closer.`);
    },
    [say],
  );

  const runTask = useCallback(
    async (text: string, cloudOnly = false) => {
      const m = mapRef.current;
      if (!m || !text.trim() || busyRef.current) return;
      const g = text.trim();
      setGoal(g);
      // Timed cooking has one right answer, so code builds it instantly. Open-ended tasks go to Gemini Nano.
      if (parseDuration(g) !== null) {
        const rp = rulePlan(g, m.buttons);
        if (rp) {
          addLog({ what: `Planned "${g}" from rules: ${rp.map((b) => b.label).join(", ")}`, source: "rules", ms: 0, sent: "Nothing" });
          return guideTo(rp, `Here is how: press ${rp.map((b) => sayKey(b.label)).join(", then ")}.`);
        }
      }
      say(cloudOnly ? "Checking with cloud Gemini." : "Planning on your device.");
      try {
        const t0 = performance.now();
        let plan = await withProgress("plan", () => planTask(g, m, cloudOnly && navigator.onLine));
        let check = checkPlan(g, plan.steps);
        addLog({
          what: `Planned "${g}": ${plan.steps.map((s) => s.label).join(", ") || "no keys"}${check.ok ? "" : ` (failed the check: ${check.problems.join("; ")})`}`,
          source: plan.source,
          ms: Math.round(performance.now() - t0),
          sent: plan.source === "in_cloud" ? "Your request and the key names" : "Nothing",
        });
        if (!check.ok && navigator.onLine && !cloudOnly) {
          const t1 = performance.now();
          plan = await withProgress("plan", () => planTask(g, m, true));
          check = checkPlan(g, plan.steps);
          addLog({
            what: `Asked cloud Gemini instead: ${plan.steps.map((s) => s.label).join(", ")}${check.ok ? "" : " (also failed the check)"}`,
            source: "in_cloud",
            ms: Math.round(performance.now() - t1),
            sent: "Your request and the key names",
          });
        }
        if (!check.ok) {
          const rp = rulePlan(g, m.buttons);
          if (rp) {
            plan = { steps: rp, say: `Press ${rp.map((b) => b.label).join(", then ")}.`, source: "on_device" };
            addLog({ what: `Built the plan from rules: ${rp.map((b) => b.label).join(", ")}`, source: "rules", sent: "Nothing" });
            check = { ok: true, problems: [] };
          }
        }
        if (!check.ok || !plan.steps.length) {
          say(plan.say && !plan.steps.length ? plan.say : "I am not sure how to do that safely on this panel. Try saying it another way.");
          return;
        }
        guideTo(plan.steps, `Here is how: press ${plan.steps.map((b) => sayKey(b.label)).join(", then ")}.`);
      } catch (e) {
        earcon("error");
        say("I could not plan that. Try saying it another way.");
        setStatus((e as Error).message);
      }
    },
    [say, addLog, guideTo, withProgress],
  );

  const doDescribe = useCallback(async () => {
    const m = mapRef.current;
    if (!m || busyRef.current) return;
    try {
      const t0 = performance.now();
      const d = await withProgress("describe", () => describePanel(m));
      addLog({ what: "Described the layout", source: d.source, ms: Math.round(performance.now() - t0), sent: d.source === "in_cloud" ? "Key names and positions" : "Nothing" });
      say(d.text);
    } catch (e) {
      setStatus((e as Error).message);
    }
  }, [say, addLog, withProgress]);

  const readDisplayNow = useCallback(
    async (prefix = "") => {
      const engine = engineRef.current;
      const m = mapRef.current;
      if (!engine || !m) return;
      if (!m.display) {
        if (!prefix) say("I did not find a display on this panel.");
        return;
      }
      if (readingRef.current) return;
      readingRef.current = true;
      try {
        const [y0, x0, y1, x1] = m.display;
        const crop: [number, number, number, number] = [Math.max(0, y0 - 0.02), Math.max(0, x0 - 0.02), Math.min(1, y1 + 0.02), Math.min(1, x1 + 0.02)];
        const r = await readDisplay(engine.snapshotDisplay(crop));
        addLog({ what: `Read the display: "${r.text}"`, source: r.source, ms: r.ms, sent: r.source === "in_cloud" ? "A crop of the display" : "Nothing" });
        say(`${prefix}${r.text}`, { interrupt: !prefix });
      } catch (e) {
        setStatus((e as Error).message);
      } finally {
        readingRef.current = false;
      }
    },
    [say, addLog],
  );
  const readRef = useRef(readDisplayNow);
  readRef.current = readDisplayNow;

  const stop = useCallback(() => {
    resetTask();
    stopSpeaking();
    say("Stopped.");
  }, [resetTask, say]);

  /** Bump-dot mode: guides the finger to the keys people use most, so they can be marked for good. */
  const labelKeys = useCallback(() => {
    const m = mapRef.current;
    const engine = engineRef.current;
    if (!m || !engine) return;
    const pick = (re: RegExp) => m.buttons.find((b) => re.test(b.label));
    const keys = [
      pick(/^(number\s*)?5$/i),
      pick(/start/i),
      pick(/stop|cancel|clear/i),
      pick(/\+\s*30|plus 30|express|quick/i),
    ].filter((b, i, a): b is Button => !!b && a.indexOf(b) === i);
    if (!keys.length) return say("I could not find the usual keys on this panel. Ask me where a key is instead.");
    engine.dwellPrompt = (label) => `On ${label}. Put a bump dot here, then lift your finger away.`;
    addLog({ what: `Bump-dot mode: ${keys.map((k) => k.label).join(", ")}`, source: "rules", sent: "Nothing" });
    guideTo(
      keys,
      `Let's mark the keys you will use most: ${keys.map((k) => sayKey(k.label)).join(", ")}. The 5 key is the centre of the number pad, so a dot there lets you find every number by touch.`,
    );
  }, [say, addLog, guideTo]);
  const labelRef = useRef(labelKeys);
  labelRef.current = labelKeys;

  /** Handles a spoken or typed command. Obvious commands are matched by code; the rest go to Gemini Nano. */
  const handleUtterance = useCallback(
    async (text: string) => {
      const t = text.toLowerCase().trim();
      const reqId = ++reqRef.current;
      setHeard(text);
      if (!t) return;
      const m = mapRef.current;
      if (/^(stop|cancel|quiet|pause)\b/.test(t)) return stop();
      if (/(bump dot|label (my|the) (keys|buttons)|mark (my|the) (keys|buttons))/.test(t) && mapRef.current) return labelRef.current();
      if (/^(help|what can i say)/.test(t)) return say(HELP);
      if (/^(repeat|say (that|it) again|again)\b/.test(t)) return say(lastSaid.current || HELP);
      if (!m && /(map|scan|read|start|look|what.*(front|panel))/.test(t)) return doMapRef.current();
      if (!m) return say("First point the camera at the panel and say: map this.");
      const q = quickIntent(text, m.buttons);
      if (q) {
        addLog({ what: `Understood "${text}" as ${q.intent.replace("_", " ")}${q.key ? `: ${q.key.label}` : ""}`, source: "rules", ms: 0, sent: "Nothing" });
        if (q.intent === "find" && q.key) return guideTo([q.key], q.goal ? `Press ${sayKey(q.key.label)}.` : "");
        if (q.intent === "guide") return runTask(q.goal || text);
        if (q.intent === "map") return doMapRef.current();
        if (q.intent === "read_display") return readRef.current();
        if (q.intent === "describe") return doDescribe();
        if (q.intent === "list") return say(`The keys are: ${m.buttons.map((b) => b.label).join(", ")}.`);
        if (q.intent === "stop") return stop();
        if (q.intent === "label") return labelRef.current();
      }
      try {
        const u = await withProgress("understand", () =>
          understand(
            text,
            m.buttons.map((b) => b.label),
            m.name,
          ),
        );
        if (reqId !== reqRef.current) return; // a newer request replaced this one
        addLog({
          what: `Understood "${text}" as ${u.intent.replace("_", " ")}${u.key ? `: ${u.key}` : ""}${u.handoff ? `. ${u.handoff}` : ""}`,
          source: u.source,
          ms: u.ms,
          sent: u.source === "in_cloud" ? "What you said and the key names" : "Nothing",
        });
        switch (u.intent) {
          case "map":
            return doMapRef.current();
          case "find": {
            const key = u.key ? (m.buttons.find((b) => b.label === u.key) ?? matchKey(u.key, m.buttons)) : null;
            if (!key) return say("I could not find that key on this panel.");
            return guideTo([key], "");
          }
          case "guide": {
            // Nano planned in the same call. Code checks the plan; a failed check goes to the cloud.
            const proposed = u.steps.map((l) => m.buttons.find((b) => b.label === l) ?? matchKey(l, m.buttons)).filter((b): b is Button => !!b);
            const check = checkPlan(u.goal || text, proposed);
            if (proposed.length && check.ok) return guideTo(proposed, `Here is how: press ${proposed.map((b) => sayKey(b.label)).join(", then ")}.`);
            addLog({ what: `Nano's plan (${proposed.map((b) => b.label).join(", ") || "none"}) failed the check${check.problems.length ? `: ${check.problems.join("; ")}` : ""}`, source: "rules", sent: "Nothing" });
            return runTask(u.goal || text, true);
          }
          case "read_display":
            return readRef.current();
          case "describe":
            return doDescribe();
          case "list":
            return say(`The keys are: ${m.buttons.map((b) => b.label).join(", ")}.`);
          case "stop":
            return stop();
          case "label":
            return labelRef.current();
          case "repeat":
            return say(lastSaid.current);
          case "help":
            return say(HELP);
          default:
            return say(`Sorry, I did not get that. ${HELP}`);
        }
      } catch (e) {
        setStatus((e as Error).message);
        say("Sorry, something went wrong. Try again.");
      }
    },
    [say, stop, addLog, guideTo, runTask, doDescribe, withProgress],
  );

  const talk = useCallback(async () => {
    if (listening) {
      listenerRef.current?.stop();
      return;
    }
    stopSpeaking();
    if (!listenerRef.current) listenerRef.current = createListener();
    const l = listenerRef.current;
    if (!l.supported) {
      say("Voice input is not available in this browser. Type what you want instead.");
      return;
    }
    setListening(true);
    earcon("enter");
    const r = await l.listen();
    setListening(false);
    if (r.text) {
      addLog({ what: `Heard "${r.text}"`, source: r.onDevice ? "device_only" : "in_cloud", sent: r.onDevice ? "Nothing (Chrome on-device speech)" : "Your voice, to Chrome's speech service" });
      handleUtterance(r.text);
    } else {
      say("I did not hear anything. Press Talk and try again.");
    }
  }, [listening, say, addLog, handleUtterance]);

  const start = useCallback(
    async (sample?: string, footage?: string) => {
      setPhase("loading");
      void unlockAudio().catch(() => undefined);
      const engine = new Engine(videoRef.current!, canvasRef.current!);
      engineRef.current = engine;
      engine.events = {
        onFinger: (r) => {
          setHandSeen(!!r);
          const el = floatRef.current;
          const v = engine.video;
          if (!el || !r || !v.videoWidth) return;
          const c = engine.overlay.getBoundingClientRect();
          const scale = Math.min(c.width / v.videoWidth, c.height / v.videoHeight);
          const dw = v.videoWidth * scale, dh = v.videoHeight * scale;
          const x = (c.width - dw) / 2 + r.x * dw, y = (c.height - dh) / 2 + r.y * dh;
          el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
          el.dataset.side = x > c.width * 0.6 ? "left" : "right";
        },
        onButton: (b) => setHover(b),
        onFps: (f) => setFps(Math.round(f)),
        onSpeak: (t) => {
          setCaption(t);
          setPoliteMsg(t);
        },
        onStepReached: (i) => setStepIndex(i),
        onGuide: (dx, dy, d) => {
          const el = tipRef.current;
          if (el) el.style.setProperty("--tip-angle", `${d === 0 ? 90 : Math.round((Math.atan2(dy, dx) * 180) / Math.PI)}deg`);
        },
        onTaskDone: () => {
          celebrate();
          setStepIndex(-1);
          setSteps([]);
          if (mapRef.current?.display) setTimeout(() => readRef.current("All done. The display shows: "), 900);
          else say("All done.");
        },
        onPressed: (_b, i) => {
          // After each key press in a task, Gemini Nano reads the display so the person knows the press landed.
          const total = engine.steps.length;
          if (i < total - 1) setTimeout(() => readRef.current("Display: "), 700);
        },
        onLost: (lost) => {
          setLost(lost);
          if (lost) {
            earcon("edge");
            say("I have lost the panel. Point the camera back at it. I will not name keys until I can see it again.");
          } else {
            earcon("mapped");
            say("Panel found again.");
          }
        },
      };
      try {
        footageRef.current = !!footage;
        setFootageMode(!!footage);
        if (footage) {
          await engine.startFootage(footage);
          setStatus("Loading hand tracking");
          await engine.loadTracker();
        } else if (sample) {
          await engine.startSample(sample);
          setSampleMode(true);
        } else {
          await engine.startCamera(cameraId || undefined);
          const devices = await navigator.mediaDevices.enumerateDevices();
          setCameras(devices.filter((d) => d.kind === "videoinput"));
          setStatus("Loading hand tracking");
          await engine.loadTracker();
          // Zero taps for a panel seen before: recognise it as soon as the camera is on.
          setTimeout(() => recogniseRef.current(), 1200);
        }
        engine.start();
        setStatus("");
        setPhase("ready");
        const ready = await loadReadyRef.current(sample ?? footage ?? "");
        if (ready)
          say(
            `${ready.name}, ${ready.buttons.length} keys, from a ready-made map, so nothing was sent. ${
              footage ? "Watch the finger in the video, and I will name each key it reaches." : "Move your mouse over the photo as if it were your finger."
            }`,
          );
        else say(
          footage
            ? "Recorded video loaded. Fingertip is tracking the hand in it. Say: map this."
            : sample
            ? "Sample panel loaded. Press Talk and say: map this. Then move your mouse over the photo as if it were your finger."
            : "Fingertip is ready. Point the camera at the panel, press Talk, and say: map this.",
        );
        if (nano === "downloadable" || nano === "downloading") {
          prepareOnDevice((p) => setNano(p >= 1 ? "available" : `downloading ${Math.round(p * 100)}%`))
            .then(() => onDeviceState().then(setNano))
            .catch(() => undefined);
        }
      } catch (e) {
        setPhase("welcome");
        say("I could not open the camera. Allow camera access and try again.");
        setStatus((e as Error).message);
      }
    },
    [cameraId, nano, say, celebrate],
  );

  const useSaved: (p: SavedPanel) => Promise<void> = useCallback(
    async (p: SavedPanel) => {
      const engine = engineRef.current;
      if (!engine) return;
      const t0 = performance.now();
      const a = alignAcrossDevices(decodeGray(p.ref), grayFrom(engine.video));
      const moved = { ...p.map, buttons: p.map.buttons.map((b) => ({ ...b, box: moveBox(b.box, a) })), display: p.map.display ? moveBox(p.map.display, a) : null };
      resetTask();
      engine.setMap(moved);
      setMap(moved);
      setMapOrigin("saved");
      setCurrentSaved(p);
      setShareCode(null);
      const pct = Math.round(a.confidence * 100);
      addLog({ what: `Found the saved ${p.name.toLowerCase()} in the camera view (match ${pct}%)`, source: "device_only", ms: Math.round(performance.now() - t0), sent: "Nothing" });
      if (a.confidence < 0.3) say(`I loaded your ${p.name}, but I cannot see it clearly. Point the camera at it, or map it again.`);
      else say(`${p.name} loaded from your saved panels, no internet needed. Hover a finger over it.`);
    },
    [addLog, say, resetTask],
  );

  useSavedRef.current = useSaved;

  /** Looks for a saved panel in the camera view, on the device. Returns true if one was found and loaded. */
  recogniseRef.current = () => {
    const engine = engineRef.current;
    if (!engine || !engine.video.videoWidth) return false;
    const cur = grayFrom(engine.video);
    let best: { p: SavedPanel; c: number } | null = null;
    for (const p of listLocal().slice(0, 8)) {
      const a = align(decodeGray(p.ref), cur);
      if (!best || a.confidence > best.c) best = { p, c: a.confidence };
    }
    if (best && best.c >= 0.6) {
      useSaved(best.p);
      return true;
    }
    return false;
  };

  const doShare = useCallback(async () => {
    if (!currentSaved) return;
    try {
      const code = await sharePanel(currentSaved);
      if (!code) throw new Error("no code");
      setShareCode(code);
      say(`Share code ${code.split("").join(" ")}. Type it into Fingertip on another device within a day.`);
    } catch {
      say("Sharing needs an internet connection.");
    }
  }, [currentSaved, say]);

  const doLoadCode = useCallback(async () => {
    try {
      const p = await loadShared(codeInput);
      if (!p) return say("No panel has that code, or it has expired.");
      setSaved(listLocal());
      setCodeInput("");
      await useSaved(p);
    } catch {
      say("Loading a shared panel needs an internet connection.");
    }
  }, [codeInput, say, useSaved]);

  // Steady heading: only show "Between keys" once a hand has been seen (or gone) for 600 ms.
  useEffect(() => {
    const t = setTimeout(() => setHandSteady(handSeen), 600);
    return () => clearTimeout(t);
  }, [handSeen]);

  // Blind-first: when the stage opens, focus goes straight to Talk.
  useEffect(() => {
    if (phase === "ready") talkRef.current?.focus();
  }, [phase]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (phase !== "ready") return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "BUTTON" || tag === "SUMMARY") return;
      if (e.key === " ") {
        e.preventDefault();
        talk();
      } else if (e.key === "Escape") stop();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase, talk, stop]);

  const nanoLabel =
    nano === "available"
      ? "Gemini Nano ready"
      : nano.startsWith("downloading")
        ? `Gemini Nano ${nano}`
        : nano === "downloadable"
          ? "Gemini Nano not downloaded"
          : nano === "checking"
            ? "Checking Gemini Nano"
            : "No Gemini Nano, cloud fallback";

  const tipMood: TipMood = lost
    ? "worried"
    : cheer
      ? "celebrate"
      : listening
        ? "listen"
        : busy
          ? "think"
          : steps.length
            ? "point"
            : hover
              ? "happy"
              : "idle";

  const recentSaved = [...saved].sort((a, b) => b.savedAt - a.savedAt).slice(0, 5);
  const fiveKey = map?.buttons.find((b) => /^(number\s*)?5$/i.test(b.label)) ?? map?.buttons[0];
  const taskIdeas =
    map && map.buttons.some((b) => /reheat|defrost|popcorn/i.test(b.label))
      ? ["Reheat for two minutes", ...(map.buttons.some((b) => /defrost/i.test(b.label)) ? ["Where is Defrost?"] : []), "Something quick for leftovers"]
      : [`Where is ${fiveKey ? shown(fiveKey.label) : "Start"}?`, "Describe the layout", "Mark keys with bump dots"];

  const busyText: Record<string, string> = { map: "Reading every key", plan: "Planning", describe: "Describing", understand: "Thinking" };

  return (
    <div className="page">
      <a className="skip" href="#content">
        Skip to main content
      </a>
      {phase === "ready" ? (
        <AppNav
          chips={
            <div className="chips" role="group" aria-label="Status" tabIndex={0}>
              <span className={`chip ${online ? "ok" : "warn"}`}>{online ? "Online" : "Offline"}</span>
              <span className={`chip ${nano === "available" ? "ok" : ""}`}>{nanoLabel}</span>
              {!sampleMode && <span className="chip">Hand tracking {fps} fps</span>}
              {sampleMode && <span className="chip">Your mouse is the finger</span>}
            </div>
          }
        />
      ) : (
        <LandingNav onTry={() => start(SAMPLES[0].src)} busy={phase === "loading"} />
      )}

      <main id="content" tabIndex={-1} className={`main ${phase === "ready" ? "" : "main-idle"}`}>
        {phase !== "ready" && (
          <Landing
            busy={phase === "loading"}
            onSample={() => start(SAMPLES[0].src)}
            onCamera={() => start()}
            actions={
              <>
                <button className="signal big" onClick={() => start()} disabled={phase === "loading"}>
                  {phase === "loading" ? status || "Starting" : "Start with camera"}
                </button>
                <button className="ghost-dark big" onClick={() => start(SAMPLES[0].src)} disabled={phase === "loading"}>
                  Try a sample panel
                </button>
                {footageParam && (
                  <button className="ghost-dark big" onClick={() => start(undefined, footageParam)} disabled={phase === "loading"}>
                    Run on recorded video
                  </button>
                )}
                <button className="ghost-dark big" onClick={() => start(undefined, "/samples/keypad-hand.mp4")} disabled={phase === "loading"}>
                  Try a recorded hand
                </button>
                <label className="file-btn">
                  <input
                    type="file"
                    accept="video/*"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) start(undefined, URL.createObjectURL(f));
                    }}
                  />
                  Use a video file
                </label>
              </>
            }
          />
        )}
        {phase === "ready" && <h1 className="sr-only">Fingertip, live panel</h1>}
        <section className={`stage ${phase === "ready" ? "" : "stage-hidden"}`} aria-label="Camera view" aria-hidden={phase !== "ready"}>
          <div
            className={`frame ${sampleMode ? "sample" : ""}`}
            onPointerMove={(e) => {
              const en = engineRef.current;
              if (en?.sampleMode) en.pointer = en.pointFromClient(e.clientX, e.clientY);
            }}
            onPointerLeave={() => {
              if (engineRef.current) engineRef.current.pointer = null;
            }}
          >
            <video ref={videoRef} playsInline muted aria-hidden="true" />
            <canvas ref={canvasRef} aria-hidden="true" />
            <div ref={floatRef} className="float-key" aria-hidden="true" hidden={!hover}>
              <span>{hover ? shown(hover.label) : ""}</span>
            </div>
            <span className="vf" aria-hidden="true">
              <span />
              <span />
              <span />
              <span />
            </span>
            {busy && <div className="hint scanning">{busyText[busy] ?? "Working"}</div>}
          </div>
          <div className="now">
            <div className={`now-label ${hover ? "now-key" : ""}`} aria-hidden="true" key={hover ? hover.label : "none"}>
              <span>{hover ? shown(hover.label) : !map ? "Say: map this" : handSteady ? "Between keys" : footageMode ? "Watch the finger" : "Hover a finger over the panel"}</span>
            </div>
            {caption && (
              <p className="caption">
                <span className="caption-who">Fingertip:</span> {caption}
              </p>
            )}
          </div>
        </section>

        {phase === "ready" && (
          <section className="controls" aria-label="Controls">
            <div className="talk">
              <div className="talk-top">
                <Tip ref={tipRef} mood={tipMood} size={88} className="talk-tip" />
                <p className="talk-hint">
                  {heard ? (
                    <>
                      You said: <strong>{heard}</strong>
                    </>
                  ) : (
                    <>{coarse ? "Press Talk to speak." : "Press Talk or the space bar to speak."}</>
                  )}
                </p>
              </div>
              <button ref={talkRef} className={`talk-btn ${listening ? "on" : ""}`} onClick={talk} aria-pressed={listening}>
                <span className="mic" aria-hidden="true" />
                {listening ? "Listening" : "Talk"}
              </button>
            </div>

            <ol className="flow">
              <li className={map ? "done" : "current"} aria-current={map ? undefined : "step"}>
                <div className="flow-head">
                  <span className="num">1</span>
                  <h2>Map the panel</h2>
                  {map && <span className="tag">Done</span>}
                </div>
                <div className="row">
                  <button className={map ? "" : "primary"} onClick={() => doMap(map ? "Hold the camera still. Reading every key again." : undefined)} disabled={!!busy}>
                    {busy === "map" ? "Reading" : map ? "Map again" : "Map the panel"}
                  </button>
                  {recentSaved.length > 0 && (
                    <details className="saved-list">
                      <summary>Saved panels ({recentSaved.length})</summary>
                      <ul>
                        {recentSaved.map((p) => (
                          <li key={p.id}>
                            <button onClick={() => useSaved(p)}>
                              {sentence(p.name)}
                              <span className="menu-sub">
                                {p.map.buttons.length} keys, {new Date(p.savedAt).toLocaleString([], { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </div>
              </li>
              <li className={map && !steps.length ? "current" : map ? "done" : ""} aria-current={map && !steps.length ? "step" : undefined}>
                <div className="flow-head">
                  <span className="num">2</span>
                  <h2>Explore</h2>
                </div>
                <div className="row">
                  <button onClick={doDescribe} disabled={!map || !!busy}>
                    Describe the layout
                  </button>
                  <button onClick={labelKeys} disabled={!map || !!busy}>
                    Mark keys with bump dots
                  </button>
                  <button onClick={() => readDisplayNow()} disabled={!map || !!busy}>
                    Read the display
                  </button>
                </div>
              </li>
              <li className={steps.length ? "current" : ""} aria-current={steps.length ? "step" : undefined}>
                <div className="flow-head">
                  <span className="num">3</span>
                  <h2>Do a task</h2>
                </div>
                <form
                  className="task-row"
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleUtterance(goal);
                  }}
                >
                  <input
                    aria-label="What do you want to do?"
                    value={goal}
                    onChange={(e) => setGoal(e.target.value)}
                    placeholder={taskIdeas[0]}
                    disabled={!map}
                  />
                  <button type="submit" className="primary" disabled={!map || !goal.trim() || !!busy}>
                    {busy === "plan" ? "Planning" : "Guide me"}
                  </button>
                </form>
                {map && !steps.length && (
                  <div className="chips-row" role="group" aria-label="Examples">
                    {taskIdeas.map((ex) => (
                      <button key={ex} className="chip-btn" onClick={() => handleUtterance(ex)} disabled={!!busy}>
                        {ex}
                      </button>
                    ))}
                  </div>
                )}
                {steps.length > 0 && (
                  <div className="steps">
                    <ol>
                      {steps.map((s, i) => (
                        <li key={i} className={i < stepIndex ? "done" : i === stepIndex ? "current" : ""}>
                          <span className="step-label">{stepName(s.label)}</span>
                          {i < stepIndex && <span className="tag">Pressed</span>}
                          {i === stepIndex && <span className="tag tag-now">Now</span>}
                        </li>
                      ))}
                    </ol>
                    <div className="row">
                      <button onClick={() => engineRef.current?.advance()}>I pressed it, next</button>
                      <button onClick={stop}>Stop</button>
                    </div>
                  </div>
                )}
              </li>
            </ol>

            <div className="ledger">
              <h2>What ran where</h2>
              <p className="fine">
                The camera feed stays on this device.
                {mapOrigin === "cloud" && ` Cloud Gemini (${getCloudModelName()}) saw one photo of the panel.`}
                {mapOrigin === "saved" && " This panel came from your saved panels, so nothing was sent."}
                {mapOrigin === "ready" && " This sample came with a ready-made map, so nothing was sent."}
              </p>
              <ul>
                {log.map((e) => (
                  <li key={e.id} className={`src-${e.source}`}>
                    <SourceBadge source={e.source} />
                    <span className="what">{e.what}</span>
                    {e.ms !== undefined && <span className="ms">{(e.ms / 1000).toFixed(1)}s</span>}
                    <span className="sent">Sent: {e.sent}</span>
                  </li>
                ))}
                <li className="src-device_only">
                  <SourceBadge source="device_only" />
                  <span className="what">Live finger tracking and speech</span>
                  <span className="sent">Sent: nothing</span>
                </li>
              </ul>
            </div>

            <details className="more">
              <summary>Family sharing and settings</summary>
              <div className="more-body">
                <div className="row">
                  <button onClick={doShare} disabled={!currentSaved || !online}>
                    Share this panel with family
                  </button>
                </div>
                {shareCode && (
                  <p className="code">
                    Share code <strong>{shareCode}</strong>. Type it into Fingertip on another phone or laptop within a day.
                  </p>
                )}
                <div className="task-row">
                  <input
                    aria-label="Share code from a family member"
                    inputMode="numeric"
                    maxLength={6}
                    value={codeInput}
                    onChange={(e) => setCodeInput(e.target.value.replace(/\D/g, ""))}
                    placeholder="Have a code? 6 digits"
                  />
                  <button onClick={doLoadCode} disabled={codeInput.length !== 6}>
                    Load
                  </button>
                </div>
                <div className="voice-row">
                  <label htmlFor="voice">Voice</label>
                  <select
                    id="voice"
                    className="voice-select"
                    defaultValue={currentVoice()?.voiceURI}
                    onChange={(e) => {
                      chooseVoice(e.target.value);
                      speak("This is how I will name each key. Start. Stop. Plus 30 seconds.");
                    }}
                  >
                    {listVoices().map((v) => (
                      <option key={v.voiceURI} value={v.voiceURI}>
                        {v.name}
                        {v.localService ? "" : " (needs internet)"}
                      </option>
                    ))}
                  </select>
                </div>
                <label className="toggle">
                  <input type="checkbox" checked={srMode} onChange={(e) => setSrMode(e.target.checked)} />
                  <span>
                    <strong>My screen reader speaks for me</strong>
                    <span className="toggle-sub">Fingertip still names keys under your finger. Other messages go to your screen reader.</span>
                  </span>
                </label>
                {sampleMode && (
                  <div className="row" role="group" aria-label="Sample panels">
                    {SAMPLES.map((p) => (
                      <button
                        key={p.src}
                        onClick={async () => {
                          const en = engineRef.current!;
                          await en.startSample(p.src);
                          en.setMap(null);
                          setMap(null);
                          resetTask();
                          const ready = await loadReadyRef.current(p.src);
                          say(ready ? `${p.name}, ${ready.buttons.length} keys, from a ready-made map. Move your mouse over the photo.` : `${p.name} loaded. Say: map this.`);
                        }}
                      >
                        {p.name}
                      </button>
                    ))}
                  </div>
                )}
                {!sampleMode && cameras.length > 1 && (
                  <div className="row">
                    {cameras.map((c, i) => (
                      <button
                        key={c.deviceId}
                        aria-pressed={c.deviceId === cameraId}
                        onClick={async () => {
                          setCameraId(c.deviceId);
                          await engineRef.current?.startCamera(c.deviceId);
                          engineRef.current?.setMap(null);
                          setMap(null);
                        }}
                      >
                        {c.label || `Camera ${i + 1}`}
                      </button>
                    ))}
                  </div>
                )}
                <p className="fine">
                  Sample photos: Wikimedia Commons, see <a href="https://github.com/tahcin/fingertip/blob/main/public/samples/CREDITS.md">credits</a>. Open source on{" "}
                  <a href="https://github.com/tahcin/fingertip">GitHub</a>.
                </p>
              </div>
            </details>
            {status && <p className="fine err">{status}</p>}
          </section>
        )}
      </main>
      <footer className="foot">
        <span>Fingertip, built for #BuildHybridAI with Firebase AI Logic.</span>
        <nav aria-label="Project links" className="foot-nav">
          <a href="https://github.com/tahcin/fingertip">Web app code</a>
          <a href="https://github.com/tahcin/fingertip-android">Android app</a>
        </nav>
      </footer>
      <div className="sr-only" aria-live="polite">
        {politeMsg}
      </div>
    </div>
  );
}
