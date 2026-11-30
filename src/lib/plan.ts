// Code checks every plan before a blind person is guided through it. The model proposes; these rules decide.
import type { Button } from "./hittest";

const WORDS: Record<string, number> = {
  zero: 0, one: 1, a: 1, an: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, forty: 40, "forty-five": 45, fifty: 50, sixty: 60, ninety: 90, half: 0.5,
};

function num(tok: string): number | null {
  if (/^\d+(\.\d+)?$/.test(tok)) return parseFloat(tok);
  return tok in WORDS ? WORDS[tok] : null;
}

/** "reheat for two minutes" -> 120, "90 seconds" -> 90, "1 minute 30" -> 90, "half a minute" -> 30. */
export function parseDuration(text: string): number | null {
  const toks = text.toLowerCase().replace(/[^a-z0-9.\- ]/g, " ").split(/\s+/).filter(Boolean);
  let total = 0;
  let found = false;
  for (let i = 0; i < toks.length; i++) {
    const n = num(toks[i]);
    if (n === null) continue;
    const unit = toks[i + 1] === "and" || toks[i + 1] === "a" ? toks[i + 2] : toks[i + 1];
    if (unit && /^min/.test(unit)) { total += n * 60; found = true; }
    else if (unit && /^sec/.test(unit)) { total += n; found = true; }
    else if (found && i === toks.length - 1) { total += n; } // "1 minute 30"
  }
  return found && total > 0 ? Math.round(total) : null;
}

/** Digits a microwave expects for a duration: 120 s -> "200", 90 s -> "130", 30 s -> "30". */
export function durationDigits(seconds: number): string {
  const m = Math.floor(seconds / 60), s = seconds % 60;
  return m > 0 ? `${m}${String(s).padStart(2, "0")}` : String(s);
}

const isDigitKey = (b: Button) => /^(number\s*)?\d$/i.test(b.label.trim());
const digitOf = (b: Button) => b.label.replace(/\D/g, "");
const isStart = (b: Button) => /\bstart\b/i.test(b.label);
const isClock = (b: Button) => /\b(clock|timer|kitchen timer)\b/i.test(b.label) && !/cook/i.test(b.label);
const isTimeCook = (b: Button) => /(time\s*cook|cook\s*time|cook\s*timer)/i.test(b.label);

export interface Check {
  ok: boolean;
  problems: string[];
}

/** Rules for timed cooking tasks. Other tasks pass if every step is a real key and Start (if any) is last. */
export function checkPlan(goal: string, steps: Button[]): Check {
  const problems: string[] = [];
  if (!steps.length) problems.push("no steps");
  const startAt = steps.findIndex(isStart);
  if (startAt >= 0 && startAt !== steps.length - 1) problems.push("Start is not the last key");
  const secs = parseDuration(goal);
  if (secs !== null) {
    if (steps.some(isClock)) problems.push("it uses the Clock key, which sets the time of day");
    const typed = steps.filter(isDigitKey).map(digitOf).join("");
    if (typed !== durationDigits(secs)) problems.push(`it types ${typed || "no digits"} instead of ${durationDigits(secs)}`);
    if (startAt < 0) problems.push("it never presses Start");
  }
  return { ok: problems.length === 0, problems };
}

/** A safe plan built by code alone for timed cooking, used if both models fail the check. */
export function rulePlan(goal: string, buttons: Button[]): Button[] | null {
  const secs = parseDuration(goal);
  if (secs === null) return null;
  const out: Button[] = [];
  const tc = buttons.find(isTimeCook);
  if (tc) out.push(tc);
  for (const d of durationDigits(secs)) {
    const key = buttons.find((b) => isDigitKey(b) && digitOf(b) === d);
    if (!key) return null;
    out.push(key);
  }
  const start = buttons.find(isStart);
  if (!start) return null;
  out.push(start);
  return out;
}
