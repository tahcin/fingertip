// All model calls in Fingertip go through Firebase AI Logic.
//
// Which side runs each job, and why:
//   mapPanel     PREFER_IN_CLOUD   Finding every key and its exact box is the hardest vision job, so the
//                                  bigger cloud model does it once per appliance. The map is saved, and a saved
//                                  panel is recognised on the device later with no model call at all. With no
//                                  network and no saved map, the SDK falls back to Gemini Nano, whose boxes are
//                                  only rough, and the app says so.
//   planTask     PREFER_ON_DEVICE  "Reheat for two minutes" becomes a list of keys to press. Small and private.
//   readDisplay  PREFER_ON_DEVICE  Reads the panel's display after each press. Runs many times, so local is
//                                  faster, free and keeps the camera image of the user's home on the device.
//   describe     PREFER_ON_DEVICE  A spoken overview of the layout.
// The live loop (finger tracking, hit testing, speech) never calls a model at all.
import { getGenerativeModel, InferenceMode, Schema, type GenerativeModel, type LanguageModelCreateOptions } from "firebase/ai";
import { ai, getCloudModelName } from "./firebase";
import type { Button } from "./hittest";
import { matchKey } from "./intent";

export type Source = "on_device" | "in_cloud";

export interface PanelMap {
  name: string;
  buttons: Button[];
  display: [number, number, number, number] | null;
  source: Source;
  ms: number;
  createdAt: number;
}

const IMAGE_AND_TEXT = {
  expectedInputs: [{ type: "image" as const }, { type: "text" as const, languages: ["en"] }],
  expectedOutputs: [{ type: "text" as const, languages: ["en"] }],
};
const TEXT_ONLY = {
  expectedInputs: [{ type: "text" as const, languages: ["en"] }],
  expectedOutputs: [{ type: "text" as const, languages: ["en"] }],
};

const box = { type: "array", items: { type: "integer" }, minItems: 4, maxItems: 4 };
const mapJsonSchema = {
  type: "object",
  properties: {
    panel_name: { type: "string" },
    display_box_2d: box,
    buttons: {
      type: "array",
      items: {
        type: "object",
        properties: { label: { type: "string" }, box_2d: box },
        required: ["label", "box_2d"],
      },
    },
  },
  required: ["panel_name", "buttons"],
};
const mapCloudSchema = Schema.object({
  properties: {
    panel_name: Schema.string(),
    display_box_2d: Schema.array({ items: Schema.integer() }),
    buttons: Schema.array({
      items: Schema.object({
        properties: { label: Schema.string(), box_2d: Schema.array({ items: Schema.integer() }) },
      }),
    }),
  },
  optionalProperties: ["display_box_2d"],
});

export const MAP_PROMPT = `This is a photo of an appliance control panel. A blind person will slide a finger over it and hear the name of the button under their fingertip, so accurate positions matter more than anything else.
Step 1: give the box of the display (screen) as display_box_2d, if there is one.
Step 2: find every pressable button or touch key, including keys printed on a flat membrane or glass panel, every key of a numeric keypad, and small round or icon-only buttons near the edges. Skip dials, knobs, indicator lights and decorative text.
For each key give:
- label: the name a user would know it by, in English (translate if needed). Use the printed text; for a digit say "Number 5"; for an icon or symbol say what it does, for example "Start", "Power", "Door open", "Temperature up".
- box_2d: [ymin, xmin, ymax, xmax] normalised to 0-1000, covering the area a fingertip presses for that key. For a raised or round button, box the button itself, not the caption printed beside it. For a flat printed key, box the whole printed key shape including the text inside it.
Look carefully at the exact position of each key in the photo; boxes must line up with the keys and must not overlap.
Return one entry per physical key, in reading order (top to bottom, then left to right). Also give panel_name, a short description of the appliance.`;

function hintPrompt(labels: string[]) {
  return `${MAP_PROMPT}
This panel was mapped before and has these keys: ${labels.join("; ")}. Find each of them.`;
}

let cache: Record<string, GenerativeModel> = {};

export function resetModels() {
  cache = {};
}

function model(key: string, make: () => GenerativeModel) {
  return (cache[key] ??= make());
}

function mapper() {
  return model("map", () =>
    getGenerativeModel(ai, {
      mode: InferenceMode.PREFER_IN_CLOUD,
      inCloudParams: {
        model: getCloudModelName(),
        generationConfig: { responseMimeType: "application/json", responseSchema: mapCloudSchema, temperature: 0 },
      },
      onDeviceParams: { createOptions: IMAGE_AND_TEXT, promptOptions: { responseConstraint: mapJsonSchema } },
    }),
  );
}

function local(key: string, createOptions: LanguageModelCreateOptions = TEXT_ONLY, responseConstraint?: object) {
  return model(key, () =>
    getGenerativeModel(ai, {
      mode: InferenceMode.PREFER_ON_DEVICE,
      inCloudParams: {
        model: getCloudModelName(),
        generationConfig: responseConstraint ? { responseMimeType: "application/json" } : undefined,
      },
      onDeviceParams: {
        createOptions,
        promptOptions: responseConstraint ? { responseConstraint } : undefined,
      },
    }),
  );
}

/** Call from a click: downloads Gemini Nano if Chrome needs to. */
export async function prepareOnDevice(onProgress?: (p: number) => void) {
  await mapper().initializeDeviceModel(onProgress);
}

let warmed = false;

export async function onDeviceState(): Promise<string> {
  const LM = (self as unknown as { LanguageModel?: { availability: (o: object) => Promise<string> } }).LanguageModel;
  if (!LM) return "unavailable";
  try {
    const a = await LM.availability(IMAGE_AND_TEXT);
    // Load Nano into memory in the background so the first real request does not pay for it.
    if (a === "available" && !warmed) {
      warmed = true;
      setTimeout(() => warmUpOnDevice().catch(() => undefined), 1500);
    }
    return a;
  } catch {
    return "unavailable";
  }
}

function parse<T>(text: string): T {
  const t = text.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  return JSON.parse(t) as T;
}

const clamp = (v: number) => Math.min(1, Math.max(0, v / 1000));
function toBox(b: number[] | undefined): [number, number, number, number] | null {
  if (!b || b.length !== 4) return null;
  const [a, b2, c, d] = b.map(clamp);
  const y0 = Math.min(a, c), y1 = Math.max(a, c), x0 = Math.min(b2, d), x1 = Math.max(b2, d);
  if (y1 - y0 < 0.005 || x1 - x0 < 0.005) return null;
  return [y0, x0, y1, x1];
}

export async function mapPanel(jpegBase64: string, knownLabels?: string[]): Promise<PanelMap> {
  const t0 = performance.now();
  const r = await mapper().generateContent([
    { type: "inlineData" as const, inlineData: { mimeType: "image/jpeg", data: jpegBase64 } },
    knownLabels?.length ? hintPrompt(knownLabels) : MAP_PROMPT,
  ]);
  const out = parse<{ panel_name: string; display_box_2d?: number[]; buttons: { label: string; box_2d: number[] }[] }>(
    r.response.text(),
  );
  const seen = new Map<string, number>();
  const buttons: Button[] = [];
  for (const b of out.buttons || []) {
    const bx = toBox(b.box_2d);
    const label = (b.label || "").trim();
    if (!bx || !label) continue;
    const n = (seen.get(label) || 0) + 1;
    seen.set(label, n);
    buttons.push({ id: `${label}#${n}`, label: n > 1 ? `${label} ${n}` : label, box: bx });
  }
  return {
    name: out.panel_name || "Control panel",
    buttons,
    display: toBox(out.display_box_2d),
    source: (r.response.inferenceSource as Source) || "in_cloud",
    ms: Math.round(performance.now() - t0),
    createdAt: Date.now(),
  };
}

export async function planTask(goal: string, map: PanelMap, cloud = false): Promise<{ steps: Button[]; say: string; source: Source }> {
  const labels = map.buttons.map((b) => b.label);
  const schema = {
    type: "object",
    properties: {
      steps: { type: "array", items: { type: "string" }, maxItems: 12 },
      say: { type: "string" },
    },
    required: ["steps", "say"],
  };
  const m = cloud
    ? getGenerativeModel(ai, {
        mode: InferenceMode.ONLY_IN_CLOUD,
        inCloudParams: {
          model: getCloudModelName(),
          generationConfig: {
            responseMimeType: "application/json",
            temperature: 0,
            responseSchema: Schema.object({
              properties: { steps: Schema.array({ items: Schema.enumString({ enum: labels }) }), say: Schema.string() },
            }),
          },
        },
      })
    : model("plan", () =>
        getGenerativeModel(ai, {
          mode: InferenceMode.PREFER_ON_DEVICE,
          inCloudParams: { model: getCloudModelName(), generationConfig: { responseMimeType: "application/json", temperature: 0 } },
          onDeviceParams: { createOptions: TEXT_ONLY, promptOptions: { responseConstraint: schema } },
        }),
      );
  const r = await m.generateContent(`A blind person is using a ${map.name}. Its keys are: ${labels.join("; ")}.
They want to: "${goal}".
How appliances usually work:
- To cook or run for a set time on a microwave, type the time on the number keys (2 minutes = 2, 0, 0; 90 seconds = 1, 3, 0 or 9, 0) and then press Start. If there is a key named like "Time cook", "Cook time" or "Timer", press it first.
- Use preset keys (Popcorn, Defrost, Auto cook, Beverage) only when the person asks for that food or function.
- Use "Plus 30 seconds" or "Express" keys only when the person asks for 30 second steps or a quick start.
- To stop or cancel, press the Stop or Cancel key.
Return "steps": the keys to press, in order, using only the key names listed. Return "say": one short sentence telling them the plan, for example "Press Time cook, then 2, 0, 0, then Start." If it cannot be done with these keys, return no steps and explain why in "say".`);
  const out = parse<{ steps: string[]; say: string }>(r.response.text());
  const steps = (out.steps || [])
    .map((l) => map.buttons.find((b) => b.label === l) ?? matchKey(l, map.buttons))
    .filter((b): b is Button => !!b);
  return { steps, say: out.say || "", source: (r.response.inferenceSource as Source) || "on_device" };
}

export async function readDisplay(jpegBase64: string): Promise<{ text: string; source: Source; ms: number }> {
  const t0 = performance.now();
  const m = local("display", IMAGE_AND_TEXT);
  const r = await m.generateContent([
    { type: "inlineData" as const, inlineData: { mimeType: "image/jpeg", data: jpegBase64 } },
    "This is the display of an appliance, cleaned up so only the lit marks remain, as black on white. Say exactly what it shows, in a few words, for a blind person (for example \"2:00, two minutes\" or \"Power level 8\"). Seven-segment displays have faint unlit segments that look like 8s: read only the bright, lit digits. If it is blank, say \"The display is blank\". If you cannot read it with confidence, say \"I cannot read the display clearly\". Never guess.",
  ]);
  return {
    text: r.response.text().trim(),
    source: (r.response.inferenceSource as Source) || "on_device",
    ms: Math.round(performance.now() - t0),
  };
}

export async function describePanel(map: PanelMap): Promise<{ text: string; source: Source }> {
  const rows = map.buttons
    .map((b) => `${b.label} at ${Math.round(((b.box[1] + b.box[3]) / 2) * 100)}% from left, ${Math.round(((b.box[0] + b.box[2]) / 2) * 100)}% from top`)
    .join("\n");
  const m = local("describe");
  const r = await m.generateContent(`Describe this ${map.name} to a blind person in 3 short sentences: how many keys, how they are grouped (rows, a number pad, a column), and where the most important keys are (Start, Stop). Use plain directions like "top left" and "bottom right".
Keys:
${rows}`);
  return { text: r.response.text().trim(), source: (r.response.inferenceSource as Source) || "on_device" };
}

export type Intent = "map" | "guide" | "find" | "read_display" | "describe" | "list" | "stop" | "help" | "repeat" | "label" | "unknown";

/** Turns what the person said into an action. Runs on Gemini Nano when available; the words stay on the device. */
export async function understand(
  utterance: string,
  labels: string[],
  panelName = "appliance",
): Promise<{ intent: Intent; key: string | null; goal: string; steps: string[]; say: string; source: Source; ms: number; handoff: string }> {
  const t0 = performance.now();
  const schema = {
    type: "object",
    properties: {
      intent: { type: "string", enum: ["map", "guide", "find", "read_display", "describe", "list", "stop", "help", "repeat", "unknown"] },
      key: { type: "string" },
      goal: { type: "string" },
      steps: { type: "array", items: { type: "string" }, maxItems: 12 },
      say: { type: "string" },
    },
    required: ["intent", "key", "goal", "steps", "say"],
  };
  // Cached so the SDK keeps the Nano session (and the model in memory) between calls.
  const m = model("understand", () =>
    getGenerativeModel(ai, {
      mode: InferenceMode.PREFER_ON_DEVICE,
      inCloudParams: { model: getCloudModelName(), generationConfig: { responseMimeType: "application/json", temperature: 0 } },
      onDeviceParams: { createOptions: TEXT_ONLY, promptOptions: { responseConstraint: schema } },
    }),
  );
  const prompt = `A blind person is talking to Fingertip, an app that reads the buttons of a ${panelName} through the camera.
${labels.length ? `The panel's keys are: ${labels.join("; ")}.` : "No panel has been mapped yet."}
They said: "${utterance}"
Pick one intent:
- "map": read or scan the panel ("map this", "scan", "what's in front of me", "read the buttons again")
- "find": guide the finger to one key ("where is start", "take me to defrost", "find the 5"); put the key in "key"
- "guide": do a task that needs several keys ("reheat for two minutes", "defrost", "set it to 90 seconds"); put the task in "goal"
- "read_display": read the screen ("what does the display say", "what's on the screen")
- "describe": describe the layout ("what's on this panel", "describe it")
- "list": list all the keys
- "stop": stop or cancel guidance
- "repeat": say that again
- "help": what can I say
- "unknown": anything else
For "guide", also return "steps": the keys to press in order (only listed key names) and "say": one short sentence with the plan. Use preset keys (Popcorn, Defrost, Beverage) only for that food or function; to cook for a time, type the digits then Start; never use the Clock key for cooking.
Return JSON with "intent", "key" (one of the listed keys, or "none"), "goal" (the task in their words, or ""), "steps" (empty unless guide) and "say".`;
  // Nano first. If it has not answered in 8 seconds (a busy or slow device), cloud Gemini takes over.
  const cloud = model("understand-cloud", () =>
    getGenerativeModel(ai, {
      mode: InferenceMode.ONLY_IN_CLOUD,
      inCloudParams: { model: getCloudModelName(), generationConfig: { responseMimeType: "application/json", temperature: 0 } },
    }),
  );
  let handoff = "";
  const nanoCall = m.generateContent(prompt);
  const r = await Promise.race([
    nanoCall,
    new Promise<Awaited<typeof nanoCall>>((resolve, reject) =>
      setTimeout(() => {
        if (!navigator.onLine) return nanoCall.then(resolve, reject);
        handoff = "Gemini Nano took longer than 8 seconds, so cloud Gemini answered";
        cloud.generateContent(prompt).then(resolve, () => nanoCall.then(resolve, reject));
      }, 8000),
    ),
  ]);
  const out = parse<{ intent: Intent; key: string; goal: string; steps: string[]; say: string }>(r.response.text());
  return {
    intent: out.intent || "unknown",
    key: out.key && !/^none$/i.test(out.key.trim()) ? out.key : null,
    handoff,
    goal: out.goal || utterance,
    steps: out.steps || [],
    say: out.say || "",
    source: (r.response.inferenceSource as Source) || "on_device",
    ms: Math.round(performance.now() - t0),
  };
}

/** Loads Gemini Nano into memory early (a tiny prompt), so the first real request is quick. */
export async function warmUpOnDevice(): Promise<number> {
  const t0 = performance.now();
  const m = model("understand-warm", () =>
    getGenerativeModel(ai, { mode: InferenceMode.ONLY_ON_DEVICE, onDeviceParams: { createOptions: TEXT_ONLY } }),
  );
  await m.generateContent("Reply with OK.");
  return Math.round(performance.now() - t0);
}
