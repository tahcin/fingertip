// Voice input. Uses Chrome's on-device speech recognition when it is installed, so what the person says
// stays on the device; otherwise Chrome's standard speech service.
interface SRResultEvent {
  results: { [i: number]: { [j: number]: { transcript: string }; isFinal: boolean }; length: number };
}
interface SR {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  continuous: boolean;
  processLocally?: boolean;
  onresult: ((e: SRResultEvent) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  start(): void;
  stop(): void;
}
interface SRStatic {
  new (): SR;
  available?: (o: { langs: string[]; processLocally: boolean }) => Promise<string>;
  install?: (o: { langs: string[]; processLocally: boolean }) => Promise<boolean>;
}

export interface Listener {
  supported: boolean;
  listen(): Promise<{ text: string; onDevice: boolean }>;
  stop(): void;
}

export function createListener(lang = "en-US"): Listener {
  const Ctor = ((self as unknown as { SpeechRecognition?: SRStatic }).SpeechRecognition ??
    (self as unknown as { webkitSpeechRecognition?: SRStatic }).webkitSpeechRecognition) as SRStatic | undefined;
  let current: SR | null = null;
  let local = false;

  // Ask Chrome for on-device recognition, and install it in the background if it can be downloaded.
  if (Ctor?.available) {
    Ctor.available({ langs: [lang], processLocally: true })
      .then((a) => {
        if (a === "available") local = true;
        else if (a === "downloadable" && Ctor.install) Ctor.install({ langs: [lang], processLocally: true }).then((ok) => (local = !!ok)).catch(() => undefined);
      })
      .catch(() => undefined);
  }

  return {
    supported: !!Ctor,
    stop() {
      current?.stop();
    },
    listen() {
      return new Promise((resolve) => {
        if (!Ctor) return resolve({ text: "", onDevice: false });
        const r = new Ctor();
        current = r;
        r.lang = lang;
        r.interimResults = false;
        r.maxAlternatives = 1;
        r.continuous = false;
        const useLocal = local;
        if (useLocal) {
          try {
            r.processLocally = true;
          } catch {
            /* older Chrome */
          }
        }
        let text = "";
        r.onresult = (e) => {
          for (let i = 0; i < e.results.length; i++) text += e.results[i][0].transcript;
        };
        r.onerror = () => undefined;
        r.onend = () => {
          current = null;
          resolve({ text: text.trim(), onDevice: useLocal });
        };
        try {
          r.start();
        } catch {
          resolve({ text: "", onDevice: false });
        }
      });
    },
  };
}
