import { useEffect, useRef, useState, type ReactNode } from "react";
import { gsap } from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { Tip, type TipMood } from "./Tip";

gsap.registerPlugin(ScrollTrigger);

const KEYS = ["Popcorn", "Defrost", "Reheat", "Power", "1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "Stop", "Start"];
/** The tour the panel plays on its own until the visitor moves over it: a real "reheat for two minutes" sequence. */
const TOUR = ["Reheat", "2", "0", "0", "Start"];

function reduced() {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** A tiny click, made in the browser. Off until the visitor turns sound on. */
function useClick() {
  const ctx = useRef<AudioContext | null>(null);
  return () => {
    try {
      ctx.current ??= new AudioContext();
      const c = ctx.current;
      const o = c.createOscillator();
      const g = c.createGain();
      o.type = "triangle";
      o.frequency.value = 1320;
      g.gain.setValueAtTime(0.0001, c.currentTime);
      g.gain.exponentialRampToValueAtTime(0.12, c.currentTime + 0.005);
      g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + 0.07);
      o.connect(g).connect(c.destination);
      o.start();
      o.stop(c.currentTime + 0.08);
    } catch {
      /* no audio */
    }
  };
}

function GlassPanel() {
  const [sound, setSound] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const fingerRef = useRef<HTMLSpanElement>(null);
  const [active, setActive] = useState<string | null>(null);
  const [playing, setPlaying] = useState(() => !reduced());
  const [readout, setReadout] = useState("Reheat");
  const [disp, setDisp] = useState("12:00");
  const [announce, setAnnounce] = useState("");
  const buf = useRef("");
  const activeRef = useRef<string | null>(null);
  const click = useClick();
  const soundRef = useRef(sound);
  useEffect(() => {
    soundRef.current = sound;
  }, [sound]);

  const light = (k: string | null) => {
    if (k === activeRef.current) return;
    activeRef.current = k;
    setActive(k);
    if (k) {
      setReadout(k);
      if (/^\d$/.test(k)) {
        buf.current = (buf.current + k).replace(/^0+/, "").slice(-4);
        const d = buf.current.padStart(3, "0");
        setDisp(`${Number(d.slice(0, -2))}:${d.slice(-2)}`);
      } else if (k === "Stop") {
        buf.current = "";
        setDisp("0:00");
      } else if (k !== "Start") {
        buf.current = "";
        setDisp(k.toUpperCase());
      }
      if (soundRef.current) click();
    }
  };

  const placeFinger = (k: string, animate: boolean, done?: () => void) => {
    const panel = panelRef.current;
    const finger = fingerRef.current;
    const el = panel?.querySelector<HTMLElement>(`[data-key="${k}"]`);
    if (!el || !finger) return;
    const x = el.offsetLeft + el.offsetWidth * 0.62;
    const y = el.offsetTop + el.offsetHeight * 0.66;
    gsap.killTweensOf(finger);
    if (animate && !reduced()) gsap.to(finger, { x, y, duration: 0.9, ease: "power3.inOut", onComplete: done });
    else {
      gsap.set(finger, { x, y });
      done?.();
    }
  };

  // The demo: a yellow finger drifts key to key, as if someone were setting two minutes. Stops when you take over or press Pause.
  useEffect(() => {
    placeFinger(activeRef.current ?? TOUR[0], false, () => light(activeRef.current ?? TOUR[0]));
    if (!playing) return;
    let i = 0;
    const t = setInterval(() => {
      i = (i + 1) % TOUR.length;
      placeFinger(TOUR[i], true, () => light(TOUR[i]));
    }, 1900);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing]);

  const onMove = (e: React.PointerEvent) => {
    const panel = panelRef.current;
    if (!panel) return;
    if (playing) setPlaying(false);
    const r = panel.getBoundingClientRect();
    gsap.killTweensOf(fingerRef.current);
    gsap.set(fingerRef.current, { x: e.clientX - r.left, y: e.clientY - r.top });
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-key]");
    light(el?.dataset.key ?? null);
  };

  const onKey = (e: React.KeyboardEvent) => {
    const cols = 4;
    const cur = Math.max(0, KEYS.indexOf(activeRef.current ?? KEYS[0]));
    const moves: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols };
    let next = -1;
    if (e.key in moves) next = cur + moves[e.key];
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = KEYS.length - 1;
    else return;
    e.preventDefault();
    if (next < 0 || next >= KEYS.length) {
      setAnnounce(`Edge of the panel. ${KEYS[cur]}.`);
      return;
    }
    if (playing) setPlaying(false);
    const k = KEYS[next];
    placeFinger(k, true);
    light(k);
    setAnnounce(k);
  };

  return (
    <div className="glass-wrap">
      <div
        ref={panelRef}
        className="glass"
        role="group"
        tabIndex={0}
        aria-roledescription="demo panel"
        aria-label="Try it here: a flat microwave panel with 16 keys you cannot feel. Use the arrow keys to move between keys and hear each one named."
        onPointerMove={onMove}
        onPointerDown={onMove}
        onPointerLeave={() => light(null)}
        onKeyDown={onKey}
        onFocus={() => {
          if (playing) setPlaying(false);
          setAnnounce(activeRef.current ?? readout);
        }}
      >
        <div className="glass-display" aria-hidden="true">
          <span>{disp}</span>
        </div>
        <div className="glass-keys" aria-hidden="true">
          {KEYS.map((k) => (
            <span key={k} data-key={k} className={`gk ${active === k ? "gk-on" : ""}`}>
              <span className="gk-print">{k}</span>
            </span>
          ))}
        </div>
        <span ref={fingerRef} className="glass-finger" aria-hidden="true" />
      </div>
      <div className="sr-only" aria-live="assertive" aria-atomic="true">
        {announce}
      </div>
      <div className="readout" aria-hidden="true">
        <Tip mood={active ? "point" : "idle"} size={92} className="readout-tip" />
        <div>
          <div key={readout} className="readout-word">
            {readout}
          </div>
          <p className="readout-say">Said out loud the moment a finger reaches it.</p>
        </div>
      </div>
      <div className="glass-tools">
        <button type="button" className="pill-dark" onClick={() => setPlaying((p) => !p)} aria-pressed={!playing}>
          <span className={playing ? "ico-pause" : "ico-play"} aria-hidden="true" />
          {playing ? "Pause the demo" : "Play the demo"}
        </button>
        <button type="button" className="pill-dark" role="switch" aria-checked={sound} onClick={() => setSound((v) => !v)}>
          <span className="switch" aria-hidden="true" />
          Key clicks
        </button>
      </div>
    </div>
  );
}

function MapArt() {
  return (
    <svg viewBox="0 0 240 160" className="art art-map" aria-hidden="true">
      <rect x="40" y="20" width="160" height="124" rx="12" className="a-panel" />
      <rect x="56" y="34" width="128" height="22" rx="4" className="a-disp" />
      {[0, 1, 2].map((r) => [0, 1, 2].map((c) => <rect key={`${r}${c}`} x={56 + c * 45} y={66 + r * 24} width="38" height="17" rx="4" className="a-box" />))}
      <path d="M22 18 V8 H32 M208 8 H218 V18 M218 142 V152 H208 M32 152 H22 V142" className="a-corner" />
    </svg>
  );
}

function ExploreArt() {
  return (
    <svg viewBox="0 0 240 160" className="art art-explore" aria-hidden="true">
      <rect x="40" y="20" width="160" height="124" rx="12" className="a-panel" />
      {[0, 1, 2].map((r) =>
        [0, 1, 2].map((c) => (
          <rect key={`${r}${c}`} x={56 + c * 45} y={34 + r * 34} width="38" height="26" rx="5" className={r === 1 && c === 1 ? "a-key a-key-on" : "a-key"} />
        )),
      )}
      <circle cx="128" cy="80" r="9" className="a-finger" />
      <path d="M150 58 Q160 70 150 82" className="a-wave" />
      <path d="M160 50 Q174 70 160 90" className="a-wave a-wave2" />
    </svg>
  );
}

function TaskArt() {
  const keys = ["Reheat", "2", "0", "0", "Start"];
  return (
    <svg viewBox="0 0 240 160" className="art art-task" aria-hidden="true">
      {keys.map((k, i) => (
        <g key={i} className="a-step" transform={`translate(${20 + (i % 3) * 72} ${i < 3 ? 34 : 92})`}>
          <rect width="58" height="36" rx="8" className={i === 4 ? "a-chip a-chip-now" : "a-chip"} />
          <text x="29" y="23" textAnchor="middle">
            {k}
          </text>
        </g>
      ))}
    </svg>
  );
}

export function Landing({ actions, onSample, onCamera, busy }: { actions: ReactNode; onSample: () => void; onCamera: () => void; busy: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const [endMood, setEndMood] = useState<TipMood>("wave");

  useEffect(() => {
    if (reduced() || !root.current) return;
    const ctx = gsap.context(() => {
      gsap.from(".hero-line", { yPercent: 110, duration: 1.1, ease: "power4.out", stagger: 0.09 });
      gsap.from(".hero-problem, .hero-sub, .hero-actions, .hero-facts, .hero-fine", { y: 18, opacity: 0, duration: 0.8, ease: "power3.out", delay: 0.35, stagger: 0.08 });
      gsap.from(".glass-wrap", { y: 40, opacity: 0, duration: 1.1, ease: "power3.out", delay: 0.2 });
      gsap.utils.toArray<HTMLElement>(".reveal").forEach((el) => {
        gsap.from(el, { y: 48, opacity: 0, duration: 0.9, ease: "power3.out", scrollTrigger: { trigger: el, start: "top 92%", once: true } });
      });
      gsap.from(".a-box", {
        scale: 0.4,
        opacity: 0,
        transformOrigin: "50% 50%",
        stagger: 0.06,
        duration: 0.5,
        ease: "back.out(2)",
        scrollTrigger: { trigger: ".art-map", start: "top 80%" },
      });
      gsap.from(".lane", { y: 40, opacity: 0, stagger: 0.12, duration: 0.8, ease: "power3.out", scrollTrigger: { trigger: ".lanes", start: "top 80%" } });
      gsap.from(".lane-arrow", {
        scaleX: 0,
        transformOrigin: "0 50%",
        duration: 0.8,
        ease: "power2.inOut",
        scrollTrigger: { trigger: ".lanes", start: "top 70%" },
      });
    }, root);
    return () => ctx.revert();
  }, []);

  return (
    <div className="landing" ref={root}>
      <section className="hero-x" aria-labelledby="hero-title">
        <div className="hero-x-inner">
          <div className="hero-x-copy">
            <p className="hero-problem">
              Microwaves, washing machines and lifts now have flat glass where the buttons used to be. If you are blind, there is nothing to feel, so you have
              to ask someone to press it for you.
            </p>
            <h1 id="hero-title">
              <span className="hero-mask">
                <span className="hero-line">Hear the button</span>
              </span>{" "}
              <span className="hero-mask">
                <span className="hero-line">under your finger.</span>
              </span>
            </h1>
            <p className="hero-sub">
              Point your phone's camera at the panel and hover a finger over it. Fingertip names each key out loud and guides you to the one you need.
            </p>
            <div className="hero-actions">{actions}</div>
            <p className="hero-fine">No webcam? The sample uses a photo of a real microwave and your mouse plays the finger. Headphones help.</p>
            <ul className="hero-facts" aria-label="The problem in numbers">
              <li>
                <strong>1 in 5</strong>
                <span>blind and low-vision people cannot operate some newer appliances on their own.</span>
              </li>
              <li>
                <strong>82%</strong>
                <span>name flat or unlabelled buttons as a barrier.</span>
              </li>
              <li className="hero-facts-src">
                <a href="https://employmentservices.visionaustralia.org/community/news/2026-03-30/how-brands-measure-our-accessibility-check">
                  Vision Australia Home Appliance Survey 2025
                </a>
                , 627 people in Australia and New Zealand
              </li>
            </ul>
          </div>
          <div className="hero-x-panel">
            <GlassPanel />
          </div>
        </div>
        <a className="scroll-cue" href="#how">
          <span aria-hidden="true" className="scroll-cue-dot" />
          How it works
        </a>
      </section>

      <section className="sec" id="how" aria-labelledby="how-title">
        <div className="sec-inner">
          <h2 id="how-title" className="sec-title reveal">
            The cloud reads the panel once.
            <br />
            Your phone does the rest.
          </h2>
          <ol className="how-x">
            <li className="reveal">
              <MapArt />
              <span className="how-x-num">1</span>
              <h3>Map once, in the cloud</h3>
              <p>
                Gemini reads one photo of the panel and learns every key and where it sits. The map is saved on your device, so the next visit needs no
                internet.
              </p>
            </li>
            <li className="reveal">
              <ExploreArt />
              <span className="how-x-num">2</span>
              <h3>Explore on your device</h3>
              <p>
                Finger tracking and speech run locally on every frame. The key under your finger is named before you touch it, and the video never leaves the
                phone.
              </p>
            </li>
            <li className="reveal">
              <TaskArt />
              <span className="how-x-num">3</span>
              <h3>Do a task</h3>
              <p>
                Say "reheat for two minutes". Fingertip plans the presses on the device, code checks the plan, and a beep that speeds up leads you key by key.
              </p>
            </li>
          </ol>
        </div>
      </section>

      <section className="sec sec-why" aria-labelledby="why-title">
        <div className="sec-inner why">
          <h2 id="why-title" className="sec-title reveal">
            Nothing to feel, so you have to ask. Every time.
          </h2>
          <div className="why-grid">
            <div className="why-story reveal">
              <p>
                A flat panel works like a touchscreen split into invisible regions. Without sight, the only ways in are to ask a sighted person to press it, or to
                get one to stick bump dots and braille labels on it first, and then memorise the layout.
              </p>
              <p>That only covers your own kitchen. The microwave in a hotel room, a friend's washing machine or the coffee machine at work starts from zero.</p>
              <figure className="quote">
                <blockquote>
                  <p>"It's frustrating because I've got to try and ask someone for help and I feel bad because I don't like relying on people."</p>
                </blockquote>
                <figcaption>
                  Shae, whose new microwave is touch only, speaking to{" "}
                  <a href="https://www.choice.com.au/home-and-living/kitchen/articles/modern-appliances-are-leaving-the-blind-behind">CHOICE, 2026</a>
                </figcaption>
              </figure>
            </div>
            <div className="why-side">
              <div className="stat reveal">
                <span className="stat-num">61%</span>
                <p>have modified appliances themselves to make them usable, with bump dots, braille labels or a memorised layout.</p>
              </div>
              <div className="stat reveal">
                <span className="stat-num">52%</span>
                <p>say newer appliances are less accessible than the ones they replaced. Only 19% say they got better.</p>
              </div>
              <div className="law reveal">
                <h3>No law fixes it</h3>
                <p>
                  The European Accessibility Act left household appliances out of scope, and no US accessibility law covers them. Blind people have to work around
                  every new panel themselves.
                </p>
              </div>
            </div>
          </div>
          <div className="why-src reveal">
            <h3>Sources</h3>
            <ul>
              <li>
                <a href="https://employmentservices.visionaustralia.org/community/news/2026-03-30/how-brands-measure-our-accessibility-check">
                  Vision Australia Home Appliance Survey 2025
                </a>
                , 627 people in Australia and New Zealand
              </li>
              <li>
                <a href="https://afb.org/appliance-accessibility-design-features-support-blind-low-vision-users">American Foundation for the Blind</a>, appliance
                design guidance on flat touch panels
              </li>
              <li>
                <a href="https://www.choice.com.au/home-and-living/kitchen/articles/modern-appliances-are-leaving-the-blind-behind">
                  CHOICE, Modern appliances are leaving the blind behind
                </a>
              </li>
              <li>
                <a href="https://www.edf-feph.org/newsroom-news-our-analysis-european-accessibility-act/">European Disability Forum</a>, analysis of the
                European Accessibility Act
              </li>
            </ul>
          </div>
        </div>
      </section>

      <section className="sec" aria-labelledby="where-title">
        <div className="sec-inner">
          <h2 id="where-title" className="sec-title reveal">
            What runs where, and what leaves your phone.
          </h2>
          <div className="lanes">
            <div className="lane lane-cloud">
              <span className="badge badge-in_cloud">Cloud Gemini</span>
              <h3>Reads the panel</h3>
              <ul>
                <li>Maps every key from one photo, once per panel</li>
                <li>Double-checks a plan that failed the on-device check</li>
              </ul>
              <p className="lane-sent">Sent: one photo of the panel, the key names</p>
            </div>
            <div className="lane-arrow" aria-hidden="true">
              <span className="la la-out">one photo</span>
              <span className="la la-back">the map</span>
            </div>
            <div className="phone">
              <p className="phone-name">Your phone. The camera feed never leaves it.</p>
              <div className="phone-lanes">
                <div className="lane lane-device">
                  <span className="badge badge-on_device">Gemini Nano, on device</span>
                  <h3>Understands you</h3>
                  <ul>
                    <li>Turns what you say into a plan of key presses</li>
                    <li>Reads the display after each press</li>
                    <li>Describes the layout</li>
                  </ul>
                  <p className="lane-sent">Sent: nothing</p>
                </div>
                <div className="lane lane-rules">
                  <span className="badge badge-rules">Rules, on device</span>
                  <h3>Keeps it safe and fast</h3>
                  <ul>
                    <li>Tracks your finger and names keys on every frame</li>
                    <li>Builds timed cooking plans instantly</li>
                    <li>Checks every plan before you press anything</li>
                  </ul>
                  <p className="lane-sent">Sent: nothing</p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="sec sec-end" aria-labelledby="end-title">
        <div className="sec-inner end reveal" onPointerEnter={() => setEndMood("celebrate")} onPointerLeave={() => setEndMood("wave")}>
          <Tip mood={endMood} size={132} className="end-tip" />
          <h2 id="end-title" className="end-title">
            Try it on a real microwave.
          </h2>
          <p className="end-sub">Open the sample panel, say "map this", then move your mouse over the photo as if it were your finger.</p>
          <div className="end-actions">
            <button className="signal big" onClick={onSample} disabled={busy}>
              Try a sample panel
            </button>
            <button className="ghost-dark big" onClick={onCamera} disabled={busy}>
              Start with camera
            </button>
          </div>
          <p className="end-links">
            <a href="https://github.com/tahcin/fingertip-android">Get the Android app</a>
            <a href="https://github.com/tahcin/fingertip">Read the code</a>
          </p>
        </div>
      </section>
    </div>
  );
}
