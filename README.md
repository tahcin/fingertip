# Fingertip

**Hear the button under your finger.** Fingertip makes flat touch panels (microwaves, washing machines, lift panels, printers) usable for blind and low-vision people. Point a camera at the panel once and cloud Gemini reads every key. After that, the button under your fingertip is spoken as you slide across the panel, in real time, on your own device, and it keeps working with no internet.

Live: https://fingertip.tahcin.tech (no webcam? press "Try a sample panel" and use your mouse as the finger)
Android app: https://github.com/tahcin/fingertip-android (same Firebase project; panels shared between web and phone with a six-digit code)

Built for Google's #BuildHybridAI 2026 with Firebase AI Logic hybrid inference.

## Why

At least 2.2 billion people live with a vision impairment and 43 million are blind (WHO, IAPB Vision Atlas). Appliances have moved from raised buttons to flat touch panels with no tactile cues. In Vision Australia's 2025 Home Appliance Survey of 627 people, 52% said newer appliances are less accessible than older ones, flat or unlabelled buttons were the most common barrier, and one in five could not operate some newer appliances on their own. Today the workaround is bump dots, memorising layouts, or asking a sighted person every time.

Researchers showed in 2016 that speaking the button under a finger works (VizLens, Guo et al., CMU), but it needed paid crowd workers to label every panel, which took minutes and money per panel. Fingertip replaces the crowd with one Gemini call and runs everything else on the device.

## Voice first

Press Talk (or the space bar) and speak: "map this", "where is Start?", "reheat for two minutes", "make popcorn", "what does the display say?", "describe the panel", "stop". Everything Fingertip says is also shown as a caption and sent to a polite screen-reader live region, and a "my screen reader speaks for me" setting hands announcements to the screen reader while the key under your finger is still spoken instantly. Common commands are understood by code with no model; anything else goes to Gemini Nano.

## How the hybrid split works

Each job runs where it makes sense, and the app shows on screen which side ran it and what left the device.

| Job | Where | Firebase AI Logic mode | Why |
|---|---|---|---|
| Map the panel (find every key and its box) | Cloud Gemini (`gemini-3.5-flash-lite`, set by Remote Config) | `PREFER_IN_CLOUD` | The hardest vision task, done once per appliance. One photo of the panel is the only thing that leaves the device. |
| Speak the key under the fingertip, 30 to 60 times a second | On device, no model | none | MediaPipe hand tracking, a hit test against the saved map, local speech and sounds. Instant, private, offline. |
| Understand a spoken request and plan it ("make popcorn", "set it to defrost") | Gemini Nano on device; cloud if Nano is missing or takes more than 8 seconds | `PREFER_ON_DEVICE` | One call returns the intent, the key and the plan as JSON. What you say stays on the device. |
| Check every plan before guiding | Code, on device | none | Rules catch unsafe plans (for example the Clock key, which sets the time of day, instead of cooking). A failed plan is re-planned by cloud Gemini (`ONLY_IN_CLOUD` with an enum schema of the panel's keys), and timed cooking is built by rules directly. |
| Read the display after each press | Gemini Nano on device (image input) | `PREFER_ON_DEVICE` | Runs after every key press, so local is faster, free and keeps the camera image at home. |
| Describe the layout | Gemini Nano on device | `PREFER_ON_DEVICE` | A spoken overview from the saved map. |
| Recognise a saved panel again | On device, no model | none | Edge-image alignment against a 160x90 greyscale thumbnail. "Map" checks saved panels first, so a panel mapped once works offline. |

Where it is in the code:

- `src/lib/firebase.ts`: Firebase app, App Check (reCAPTCHA Enterprise), `getAI` with `GoogleAIBackend`, Remote Config.
- `src/lib/ai.ts`: every `getGenerativeModel` call and its `InferenceMode`, prompts and schemas; each result reports `inferenceSource`.
- `src/engine.ts`: the real-time loop (tracking, hit testing, guidance) with no model calls.
- `src/lib/align.ts`: on-device recognition of saved panels.
- `src/lib/store.ts`: Firestore sync (Anonymous Auth, offline cache) and family share codes.

Other Firebase products: App Check, Remote Config, Authentication (anonymous), Cloud Firestore.

## Measured on a MacBook Air M1 (8 GB) in Chrome

- Mapping a microwave panel in the cloud: 4 to 9 seconds, 20 to 21 keys.
- Hand tracking: about 12 ms per frame (MediaPipe on the GPU), 60 fps.
- Recognising a saved panel on the device: about 0.2 seconds.
- Gemini Nano, warm, one request: about 4 to 5 seconds; slower (10 to 20 seconds and more) when the machine is busy, which is why requests hand over to the cloud after 8 seconds.
- We first saw 40 to 80 seconds per Nano request because each call created a new model object, so Chrome unloaded Nano between calls. Caching the model objects keeps the session alive.

## Run it locally

```bash
npm install
cp .env.example .env.local   # fill in your Firebase web config and App Check keys
npm run dev
```

Firebase setup: create a project on the free Spark plan, enable Firebase AI Logic with the Gemini Developer API, register a web app, enable App Check with reCAPTCHA Enterprise (add an App Check debug token for localhost), enable Anonymous Auth and Cloud Firestore, and publish the rules in `firestore.rules`.

## Gemini Nano in Chrome

Fingertip works without Gemini Nano (the hybrid calls fall back to the cloud). To see the on-device path, use desktop Chrome on a machine that meets the [hardware requirements](https://developer.chrome.com/docs/ai/get-started), open `chrome://on-device-internals` to check the model, and if needed enable `chrome://flags/#prompt-api-for-gemini-nano-multimodal-input`. The status chip in the top bar shows whether Nano is ready.

## Testing without a camera

Press "Try a sample panel". A photo of a real microwave stands in for the camera and the mouse stands in for the finger. Map it, hover over keys to hear them, type "reheat for two minutes" and follow the beeps.

## Safety and honesty

- Fingertip has been tested on sample photos of real panels and on recorded video of real hands on real panels, where hand tracking and key naming run for real. It has not yet been tested with blind users, and that is the next step.
- Hover just above a touch-sensitive panel while exploring, and press only when Fingertip says you are on the right key.
- Labels come from an AI model and can be wrong. Do not use Fingertip for anything where a wrong press is dangerous (hobs, payment terminals).

## Credits

- Sample panel photos from Wikimedia Commons: see `public/samples/CREDITS.md`.
- Hand tracking: MediaPipe Hand Landmarker (Apache 2.0).
- Prior art: VizLens (Guo et al., UIST 2016), Facade (2017), StateLens (2019).
- Built with help from AI coding assistants.

## License

Apache 2.0
