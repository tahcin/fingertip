import { useCallback, useEffect, useRef, useState } from "react";
import { Engine } from "./engine";
import { mapPanel, planTask, readDisplay, describePanel, onDeviceState, prepareOnDevice, type PanelMap, type Source } from "./lib/ai";
import { loadRemoteConfig, getCloudModelName } from "./lib/firebase";
import { unlockAudio, speak, earcon } from "./lib/audio";
import type { Button } from "./lib/hittest";
import { grayFrom, encodeGray, decodeGray, align, moveBox } from "./lib/align";
import { listLocal, savePanel, syncFromCloud, sharePanel, loadShared, type SavedPanel } from "./lib/store";

type Phase = "welcome" | "loading" | "ready";

const SAMPLES = [
  { src: "/samples/microwave-sharp-r309.jpg", name: "Sharp microwave" },
  { src: "/samples/microwave-panasonic-sd69.jpg", name: "Panasonic microwave" },
  { src: "/samples/microwave-sharp-silver.jpg", name: "Silver microwave" },
  { src: "/samples/washer-heran.jpg", name: "Washing machine" },
  { src: "/samples/elevator-panel.jpg", name: "Lift panel" },
];

interface LogEntry {
  id: number;
  what: string;
  source: Source | "device_only";
  ms?: number;
  sent: string;
}

const SAVED_KEY = "fingertip.lastMap";

function loadSaved(): PanelMap | null {
  try {
    const s = localStorage.getItem(SAVED_KEY);
    return s ? (JSON.parse(s) as PanelMap) : null;
  } catch {
    return null;
  }
}

function SourceBadge({ source }: { source: LogEntry["source"] }) {
  const label = source === "in_cloud" ? "Cloud Gemini" : source === "on_device" ? "Gemini Nano, on device" : "On device, no model";
  return <span className={`badge badge-${source}`}>{label}</span>;
}

export default function App() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<Engine | null>(null);
  const logId = useRef(0);

  const [phase, setPhase] = useState<Phase>("welcome");
  const [status, setStatus] = useState("");
  const [nano, setNano] = useState("checking");
  const [online, setOnline] = useState(navigator.onLine);
  const [map, setMap] = useState<PanelMap | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [hover, setHover] = useState<Button | null>(null);
  const [handSeen, setHandSeen] = useState(false);
  const [fps, setFps] = useState(0);
  const [steps, setSteps] = useState<Button[]>([]);
  const [stepIndex, setStepIndex] = useState(-1);
  const [goal, setGoal] = useState("");
  const [log, setLog] = useState<LogEntry[]>([]);
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([]);
  const [cameraId, setCameraId] = useState<string>("");
  const [cameraMenu, setCameraMenu] = useState(false);
  const [listening, setListening] = useState(false);
  const [announce, setAnnounce] = useState("");
  const [sampleMode, setSampleMode] = useState(false);
  const [saved, setSaved] = useState<SavedPanel[]>(() => listLocal());
  const [savedMenu, setSavedMenu] = useState(false);
  const [currentSaved, setCurrentSaved] = useState<SavedPanel | null>(null);
  const [shareCode, setShareCode] = useState<string | null>(null);
  const [codeInput, setCodeInput] = useState("");
  const readingRef = useRef(false);

  const say = useCallback((text: string, opts?: { interrupt?: boolean }) => {
    setAnnounce(text);
    speak(text, opts);
  }, []);

  const addLog = useCallback((e: Omit<LogEntry, "id">) => {
    setLog((l) => [{ ...e, id: ++logId.current }, ...l].slice(0, 12));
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

  const doMap = useCallback(
    async (reason?: string) => {
      const engine = engineRef.current;
      if (!engine || busy) return;
      setBusy("map");
      engine.cancelTask();
      setSteps([]);
      setStepIndex(-1);
      say(reason ?? "Hold the panel still. Reading every button.");
      try {
        const img = engine.snapshot(1024);
        const previous = loadSaved();
        const m = await mapPanel(img, !navigator.onLine && previous ? previous.buttons.map((b) => b.label) : undefined);
        if (!m.buttons.length) throw new Error("No buttons found");
        engine.setMap(m);
        setMap(m);
        const panel: SavedPanel = { id: `p${Date.now()}`, name: m.name, map: m, ref: encodeGray(grayFrom(engine.video)), savedAt: Date.now() };
        setCurrentSaved(panel);
        setShareCode(null);
        savePanel(panel).then(() => setSaved(listLocal()));
        try {
          localStorage.setItem(SAVED_KEY, JSON.stringify(m));
        } catch {
          /* storage may be blocked */
        }
        addLog({
          what: `Mapped ${m.buttons.length} buttons on the ${m.name.toLowerCase()}`,
          source: m.source,
          ms: m.ms,
          sent: m.source === "in_cloud" ? "One photo of the panel" : "Nothing",
        });
        earcon("mapped");
        say(`${m.name}. ${m.buttons.length} buttons found. Slide your finger over the panel.`);
      } catch (e) {
        earcon("error");
        say("I could not read the panel. Move closer, add light, and try again.");
        setStatus((e as Error).message);
      } finally {
        setBusy(null);
      }
    },
    [busy, say, addLog],
  );

  const doMapRef = useRef(doMap);
  doMapRef.current = doMap;

  const start = useCallback(async (sample?: string) => {
    setPhase("loading");
    void unlockAudio().catch(() => undefined);
    say("Starting the camera.");
    const engine = new Engine(videoRef.current!, canvasRef.current!);
    engineRef.current = engine;
    engine.events = {
      onFinger: (r) => setHandSeen(!!r),
      onButton: (b) => setHover(b),
      onFps: (f) => setFps(Math.round(f)),
      onStepReached: (i) => setStepIndex(i),
      onTaskDone: () => {
        setStepIndex(-1);
        setSteps([]);
        say("All done.");
      },
      onPressed: () => {
        // After each key press, Gemini Nano reads the display so the person knows the press landed.
        const en = engineRef.current;
        const m = en?.map;
        if (!en || !m?.display || readingRef.current) return;
        readingRef.current = true;
        setTimeout(async () => {
          try {
            const [y0, x0, y1, x1] = m.display!;
            const r = await readDisplay(en.snapshot(640, [Math.max(0, y0 - 0.02), Math.max(0, x0 - 0.02), Math.min(1, y1 + 0.02), Math.min(1, x1 + 0.02)]));
            addLog({ what: `Checked the display: "${r.text}"`, source: r.source, ms: r.ms, sent: r.source === "in_cloud" ? "A crop of the display" : "Nothing" });
            speak(`Display: ${r.text}`, { interrupt: false });
          } catch {
            /* ignore */
          } finally {
            readingRef.current = false;
          }
        }, 700);
      },
      onPanelMoved: () => doMapRef.current("The panel moved. Hold still while I map it again."),
    };
    try {
      if (sample) {
        await engine.startSample(sample);
        setSampleMode(true);
        engine.start();
        setPhase("ready");
        say("Sample panel loaded. Press Map, then move your mouse over the photo as if it were your finger.");
      } else {
        await engine.startCamera(cameraId || undefined);
        const devices = await navigator.mediaDevices.enumerateDevices();
        setCameras(devices.filter((d) => d.kind === "videoinput"));
        setStatus("Loading hand tracking");
        await engine.loadTracker();
        engine.start();
        setPhase("ready");
        say("Ready. Point the camera at the panel and press Map, or the M key.");
      }
      setStatus("");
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
  }, [cameraId, nano, say]);

  const switchCamera = useCallback(async (id: string) => {
    setCameraId(id);
    setCameraMenu(false);
    const engine = engineRef.current;
    if (engine) {
      await engine.startCamera(id);
      engine.setMap(null);
      setMap(null);
    }
  }, []);

  const runTask = useCallback(
    async (text: string) => {
      const engine = engineRef.current;
      if (!engine || !map || !text.trim() || busy) return;
      setBusy("plan");
      try {
        const t0 = performance.now();
        const plan = await planTask(text.trim(), map);
        addLog({
          what: `Planned "${text.trim()}"`,
          source: plan.source,
          ms: Math.round(performance.now() - t0),
          sent: plan.source === "in_cloud" ? "Your request and the button names" : "Nothing",
        });
        if (!plan.steps.length) {
          say(plan.say || "That cannot be done with these buttons.");
          return;
        }
        setSteps(plan.steps);
        setStepIndex(0);
        engine.setTask(plan.steps);
        say(`${plan.say} Follow the beeping to ${plan.steps[0].label}.`);
      } catch (e) {
        earcon("error");
        say("I could not plan that. Try saying it another way.");
        setStatus((e as Error).message);
      } finally {
        setBusy(null);
      }
    },
    [map, busy, say, addLog],
  );

  const doDescribe = useCallback(async () => {
    if (!map || busy) return;
    setBusy("describe");
    try {
      const t0 = performance.now();
      const d = await describePanel(map);
      addLog({ what: "Described the layout", source: d.source, ms: Math.round(performance.now() - t0), sent: d.source === "in_cloud" ? "Button names and positions" : "Nothing" });
      say(d.text);
    } catch (e) {
      setStatus((e as Error).message);
    } finally {
      setBusy(null);
    }
  }, [map, busy, say, addLog]);

  const doRead = useCallback(async () => {
    const engine = engineRef.current;
    if (!engine || !map || busy) return;
    if (!map.display) {
      say("I did not find a display on this panel.");
      return;
    }
    setBusy("read");
    try {
      const [y0, x0, y1, x1] = map.display;
      const pad = 0.02;
      const crop: [number, number, number, number] = [Math.max(0, y0 - pad), Math.max(0, x0 - pad), Math.min(1, y1 + pad), Math.min(1, x1 + pad)];
      const r = await readDisplay(engine.snapshot(640, crop));
      addLog({ what: `Read the display: "${r.text}"`, source: r.source, ms: r.ms, sent: r.source === "in_cloud" ? "A crop of the display" : "Nothing" });
      say(r.text);
    } catch (e) {
      setStatus((e as Error).message);
    } finally {
      setBusy(null);
    }
  }, [map, busy, say, addLog]);

  const useSaved = useCallback(
    async (p: SavedPanel) => {
      const engine = engineRef.current;
      setSavedMenu(false);
      if (!engine) return;
      const t0 = performance.now();
      const a = align(decodeGray(p.ref), grayFrom(engine.video));
      const moved = { ...p.map, buttons: p.map.buttons.map((b) => ({ ...b, box: moveBox(b.box, a) })), display: p.map.display ? moveBox(p.map.display, a) : null };
      engine.cancelTask();
      setSteps([]);
      setStepIndex(-1);
      engine.setMap(moved);
      setMap(moved);
      setCurrentSaved(p);
      setShareCode(null);
      const pct = Math.round(a.confidence * 100);
      addLog({ what: `Recognised the saved ${p.name.toLowerCase()} (match ${pct}%)`, source: "device_only", ms: Math.round(performance.now() - t0), sent: "Nothing" });
      if (a.confidence < 0.3) say(`I loaded your ${p.name}, but I cannot see it clearly. Point the camera at it, or map it again.`);
      else say(`${p.name} loaded from your saved panels. Slide your finger over it.`);
    },
    [addLog, say],
  );

  const doShare = useCallback(async () => {
    if (!currentSaved) return;
    try {
      const code = await sharePanel(currentSaved);
      if (!code) throw new Error("no code");
      setShareCode(code);
      say(`Share code ${code.split("").join(" ")}. Type it into Fingertip on another device.`);
    } catch {
      say("Sharing needs an internet connection.");
    }
  }, [currentSaved, say]);

  const doLoadCode = useCallback(async () => {
    try {
      const p = await loadShared(codeInput);
      if (!p) {
        say("No panel has that code.");
        return;
      }
      setSaved(listLocal());
      setCodeInput("");
      await useSaved(p);
    } catch {
      say("Loading a shared panel needs an internet connection.");
    }
  }, [codeInput, say, useSaved]);

  const cancelTask = useCallback(() => {
    engineRef.current?.cancelTask();
    setSteps([]);
    setStepIndex(-1);
    say("Stopped.");
  }, [say]);

  const listen = useCallback(() => {
    const SR = (self as unknown as { SpeechRecognition?: new () => SpeechRecognitionLike; webkitSpeechRecognition?: new () => SpeechRecognitionLike })
      .SpeechRecognition ?? (self as unknown as { webkitSpeechRecognition?: new () => SpeechRecognitionLike }).webkitSpeechRecognition;
    if (!SR) {
      say("Voice input is not available in this browser. Type the task instead.");
      return;
    }
    const rec = new SR();
    rec.lang = "en-US";
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    try {
      (rec as unknown as { processLocally: boolean }).processLocally = true;
    } catch {
      /* older Chrome */
    }
    setListening(true);
    speak("Listening.");
    rec.onresult = (ev) => {
      const text = ev.results[0][0].transcript;
      setGoal(text);
      runTask(text);
    };
    rec.onend = () => setListening(false);
    rec.onerror = () => setListening(false);
    setTimeout(() => rec.start(), 600);
  }, [runTask, say]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (phase !== "ready" || (e.target as HTMLElement)?.tagName === "INPUT") return;
      const k = e.key.toLowerCase();
      if (k === "m") doMap();
      else if (k === "d") doDescribe();
      else if (k === "r") doRead();
      else if (k === "t") listen();
      else if (k === "n" || k === " ") {
        e.preventDefault();
        engineRef.current?.advance();
      } else if (k === "escape") cancelTask();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase, doMap, doDescribe, doRead, listen, cancelTask]);

  const nanoLabel =
    nano === "available" ? "Gemini Nano ready" : nano.startsWith("downloading") ? `Gemini Nano ${nano}` : nano === "downloadable" ? "Gemini Nano not downloaded" : nano === "checking" ? "Checking Gemini Nano" : "No Gemini Nano, using cloud";

  return (
    <div className="page">
      <header className="top">
        <div className="brand">
          <span className="mark" aria-hidden="true" />
          Fingertip
        </div>
        <div className="chips" aria-label="System status">
          <span className={`chip ${online ? "ok" : "warn"}`}>{online ? "Online" : "Offline"}</span>
          <span className={`chip ${nano === "available" ? "ok" : ""}`}>{nanoLabel}</span>
          {phase === "ready" && <span className="chip">Hand tracking {fps} fps</span>}
        </div>
      </header>

      <main className="main">
        <section className="intro" hidden={phase === "ready"}>
          <h1>Hear the button under your finger.</h1>
          <p className="lede">
            Point your camera at a flat touch panel, like a microwave, washing machine or lift. Fingertip reads every button once,
            then tells you which one you are touching as you slide your finger across it, even with no internet.
          </p>
          <div className="row center">
            <button className="primary big" onClick={() => start()} disabled={phase === "loading"}>
              {phase === "loading" ? status || "Starting" : "Start camera"}
            </button>
            <button className="big" onClick={() => start(SAMPLES[0].src)} disabled={phase === "loading"}>
              Try a sample panel
            </button>
          </div>
          <p className="fine">No webcam? The sample uses a photo of a real microwave, and your mouse plays the finger.</p>
          <p className="fine">Works best with headphones. Keyboard: M map, T task, D describe, R read display, Esc stop.</p>
        </section>

        <section className={`stage ${phase === "ready" ? "" : "stage-hidden"}`} aria-label="Camera view">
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
            {phase === "ready" && !map && !busy && <div className="hint">Point the camera at the panel, then press Map</div>}
            {busy === "map" && <div className="hint scanning">Reading every button</div>}
          </div>
          <div className="now" aria-live="off">
            <div className="now-label">{hover ? hover.label : handSeen ? (map ? "Between buttons" : "Hand found") : map ? "Slide a finger over the panel" : " "}</div>
          </div>
        </section>

        {phase === "ready" && (
          <section className="controls" aria-label="Controls">
            <div className="row">
              <button className="primary" onClick={() => doMap()} disabled={!!busy}>
                {busy === "map" ? "Mapping" : map ? "Map again" : "Map the panel"}
              </button>
              <button onClick={doDescribe} disabled={!map || !!busy}>Describe layout</button>
              <button onClick={doRead} disabled={!map || !!busy}>Read display</button>
              {sampleMode && (
                <div className="dropdown">
                  <button aria-haspopup="listbox" aria-expanded={cameraMenu} onClick={() => setCameraMenu((v) => !v)}>
                    Sample panel
                  </button>
                  {cameraMenu && (
                    <ul role="listbox" className="menu">
                      {SAMPLES.map((p) => (
                        <li key={p.src} role="option" aria-selected={false}>
                          <button
                            onClick={async () => {
                              setCameraMenu(false);
                              const en = engineRef.current!;
                              await en.startSample(p.src);
                              en.setMap(null);
                              setMap(null);
                              say(`${p.name} loaded. Press Map.`);
                            }}
                          >
                            {p.name}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
              {!sampleMode && cameras.length > 1 && (
                <div className="dropdown">
                  <button aria-haspopup="listbox" aria-expanded={cameraMenu} onClick={() => setCameraMenu((v) => !v)}>
                    Camera
                  </button>
                  {cameraMenu && (
                    <ul role="listbox" className="menu">
                      {cameras.map((c, i) => (
                        <li key={c.deviceId} role="option" aria-selected={c.deviceId === cameraId}>
                          <button onClick={() => switchCamera(c.deviceId)}>{c.label || `Camera ${i + 1}`}</button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>

            <div className="saved">
              <div className="row">
                <div className="dropdown">
                  <button aria-haspopup="listbox" aria-expanded={savedMenu} onClick={() => setSavedMenu((v) => !v)} disabled={!saved.length}>
                    Saved panels{saved.length ? ` (${saved.length})` : ""}
                  </button>
                  {savedMenu && (
                    <ul role="listbox" className="menu">
                      {saved.map((p) => (
                        <li key={p.id} role="option" aria-selected={currentSaved?.id === p.id}>
                          <button onClick={() => useSaved(p)}>
                            {p.name}
                            <span className="menu-sub">{p.map.buttons.length} buttons, {new Date(p.savedAt).toLocaleDateString()}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                <button onClick={doShare} disabled={!currentSaved || !online}>Share with family</button>
              </div>
              {shareCode && (
                <p className="code" aria-live="polite">
                  Share code <strong>{shareCode}</strong>. Type it into Fingertip on another phone or laptop.
                </p>
              )}
              <div className="task-row">
                <input aria-label="Share code from a family member" inputMode="numeric" maxLength={6} value={codeInput} onChange={(e) => setCodeInput(e.target.value.replace(/\D/g, ""))} placeholder="Have a code? 6 digits" />
                <button onClick={doLoadCode} disabled={codeInput.length !== 6}>Load</button>
              </div>
            </div>

            <form
              className="task"
              onSubmit={(e) => {
                e.preventDefault();
                runTask(goal);
              }}
            >
              <label htmlFor="goal">What do you want to do?</label>
              <div className="task-row">
                <input id="goal" value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="Reheat for two minutes" disabled={!map} />
                <button type="button" onClick={listen} disabled={!map || listening}>{listening ? "Listening" : "Speak"}</button>
                <button type="submit" className="primary" disabled={!map || !goal.trim() || !!busy}>{busy === "plan" ? "Planning" : "Guide me"}</button>
              </div>
            </form>

            {steps.length > 0 && (
              <div className="steps" aria-label="Steps">
                <ol>
                  {steps.map((s, i) => (
                    <li key={i} className={i < stepIndex ? "done" : i === stepIndex ? "current" : ""}>{s.label}</li>
                  ))}
                </ol>
                <div className="row">
                  <button onClick={() => engineRef.current?.advance()}>Next step</button>
                  <button onClick={cancelTask}>Stop</button>
                </div>
              </div>
            )}

            <div className="ledger">
              <h2>What ran where</h2>
              <p className="fine">
                Finger tracking, button lookup and speech run on this device every frame and never call a model. The camera feed stays here.
                {map && map.source === "in_cloud" && ` The cloud model (${getCloudModelName()}) saw one photo of the panel.`}
              </p>
              <ul>
                <li>
                  <SourceBadge source="device_only" />
                  <span>Live finger tracking and speech</span>
                  <span className="sent">Sent: nothing</span>
                </li>
                {log.map((e) => (
                  <li key={e.id}>
                    <SourceBadge source={e.source} />
                    <span>
                      {e.what}
                      {e.ms !== undefined && <span className="ms"> {(e.ms / 1000).toFixed(1)}s</span>}
                    </span>
                    <span className="sent">Sent: {e.sent}</span>
                  </li>
                ))}
              </ul>
            </div>
            {status && <p className="fine err">{status}</p>}
          </section>
        )}
      </main>
      <div className="sr-only" aria-live="assertive">{announce}</div>
    </div>
  );
}

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: (ev: { results: { [i: number]: { [j: number]: { transcript: string } } } }) => void;
  onend: () => void;
  onerror: () => void;
  start: () => void;
}
