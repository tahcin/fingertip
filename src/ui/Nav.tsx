import { useEffect, useRef, useState, type ReactNode } from "react";
import { Tip } from "./Tip";

const LINKS = [
  { id: "problem", label: "The problem" },
  { id: "how", label: "How it works" },
  { id: "where", label: "What runs where" },
  { id: "apps", label: "Get the apps" },
];

function Brand({ href }: { href: string }) {
  return (
    <a className="brand" href={href}>
      <span className="mark" aria-hidden="true">
        <Tip mood="idle" size={34} />
      </span>
      <span>Fingertip</span>
    </a>
  );
}

/** Landing navigation: section links with the active one marked, a Try it button, and a disclosure menu on small screens. */
export function LandingNav({ onTry, busy }: { onTry: () => void; busy: boolean }) {
  const [active, setActive] = useState<string | null>(null);
  const [scrolled, setScrolled] = useState(false);
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 8);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    const els = LINKS.map((l) => document.getElementById(l.id)).filter((e): e is HTMLElement => !!e);
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) if (e.isIntersecting) setActive(e.target.id);
      },
      { rootMargin: "-45% 0px -50% 0px" },
    );
    els.forEach((e) => io.observe(e));
    const onTop = () => {
      if (window.scrollY < window.innerHeight * 0.5) setActive(null);
    };
    window.addEventListener("scroll", onTop, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("scroll", onTop);
      io.disconnect();
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    sheetRef.current?.querySelector<HTMLElement>("a, button")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        toggleRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const links = (onClick?: () => void) =>
    LINKS.map((l) => (
      <li key={l.id}>
        <a href={`#${l.id}`} aria-current={active === l.id ? "true" : undefined} onClick={onClick}>
          {l.label}
        </a>
      </li>
    ));

  return (
    <header className={`top top-dark nav ${scrolled ? "nav-scrolled" : ""}`}>
      <Brand href="#top" />
      <nav aria-label="Sections" className="nav-links">
        <ul>{links()}</ul>
      </nav>
      <div className="nav-right">
        <button type="button" className="signal nav-cta" onClick={onTry} disabled={busy}>
          Try it
        </button>
        <button
          ref={toggleRef}
          type="button"
          className="nav-toggle"
          aria-expanded={open}
          aria-controls="nav-sheet"
          onClick={() => setOpen((o) => !o)}
        >
          <span className={`burger ${open ? "burger-x" : ""}`} aria-hidden="true">
            <span />
            <span />
          </span>
          Menu
        </button>
      </div>
      <div id="nav-sheet" ref={sheetRef} className="nav-sheet" hidden={!open}>
        <nav aria-label="Sections, menu">
          <ul>{links(() => setOpen(false))}</ul>
        </nav>
      </div>
    </header>
  );
}

/** Slim bar for the live app: brand, a way home, and the status chips. */
export function AppNav({ chips }: { chips: ReactNode }) {
  return (
    <header className="top nav-app">
      <Brand href="/" />
      <nav aria-label="Site" className="nav-app-links">
        <a href="/">Back to home</a>
      </nav>
      {chips}
    </header>
  );
}
