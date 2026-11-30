// Fast, deterministic understanding of common commands. Anything this cannot match goes to Gemini Nano.
import type { Button } from "./hittest";
import type { Intent } from "./ai";
import { parseDuration } from "./plan";

const DIGIT_WORDS: Record<string, string> = { zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9" };

function norm(s: string) {
  return s.toLowerCase().replace(/number\s*/g, "").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
}

/** Finds the key whose label best matches a spoken name ("start", "the 5", "plus thirty seconds"). */
export function matchKey(spoken: string, buttons: Button[]): Button | null {
  let q = norm(spoken).replace(/^(the|a|an)\s+/, "").replace(/\s+(button|key)$/, "");
  if (DIGIT_WORDS[q]) q = DIGIT_WORDS[q];
  let best: Button | null = null;
  let bestScore = 0;
  for (const b of buttons) {
    const l = norm(b.label);
    let s = 0;
    if (l === q) s = 3;
    else if (l.split(" ").includes(q) || l.startsWith(q + " ")) s = 2;
    else if (q.length > 2 && l.includes(q)) s = 1.5;
    else {
      const qw = q.split(" ").filter((w) => w.length > 2);
      const hits = qw.filter((w) => l.includes(w)).length;
      if (qw.length && hits) s = hits / qw.length;
    }
    if (s > bestScore) {
      bestScore = s;
      best = b;
    }
  }
  return bestScore >= 1 ? best : null;
}

export function quickIntent(text: string, buttons: Button[]): { intent: Intent; key?: Button; goal?: string } | null {
  const t = text.toLowerCase().trim();
  if (/^(stop|cancel|quiet|pause|never mind)\b/.test(t)) return { intent: "stop" };
  if (/^(help|what can i (say|do))/.test(t)) return { intent: "help" };
  if (/^(repeat|say (that|it) again|again|what did you say)/.test(t)) return { intent: "repeat" };
  if (/(display|screen|what does it (say|show)|what.*showing)/.test(t)) return { intent: "read_display" };
  if (/(bump dot|label (my|the) (keys|buttons)|mark (my|the) (keys|buttons)|stick(er)?s? on)/.test(t)) return { intent: "label" };
  if (/^(map|scan|read the (panel|buttons|keys)|map (it|this)|look again)/.test(t)) return { intent: "map" };
  if (/^(describe|what is on|what's on|what keys|layout)/.test(t)) return { intent: "describe" };
  if (/^(list|read out|name) (all )?(the )?(keys|buttons)/.test(t)) return { intent: "list" };
  const find = t.match(/^(where is|where's|where are|find|take me to|go to|show me|point me to)\s+(.+)$/);
  if (find) {
    const key = matchKey(find[2], buttons);
    if (key) return { intent: "find", key };
  }
  if (parseDuration(t) !== null) return { intent: "guide", goal: text };
  // "make popcorn", "defrost", "beverage please": a request that names a programme key goes straight to it.
  const words = norm(t).split(" ").filter((w) => w.length >= 4);
  for (const b of buttons) {
    if (/^(number\s*)?\d$/i.test(b.label.trim())) continue;
    const lw = norm(b.label).split(" ").filter((w) => w.length >= 4 && !["start", "stop", "clear", "time", "power", "level"].includes(w));
    // Every distinctive word of the key must be said ("frozen pizza", not just "frozen"), else Nano decides.
    if (lw.length && lw.every((w) => words.includes(w) || words.includes(w.replace(/s$/, "")) || words.includes(w + "s")))
      return { intent: "find", key: b, goal: text };
  }
  return null;
}
