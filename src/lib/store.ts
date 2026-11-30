// Saved panels. Each map lives on this device first (localStorage), so it works offline,
// and is also synced to Firestore under the user's anonymous account, so it survives a cleared
// browser and can be shared with a family member by a six-digit code.
// What is stored: the button names and boxes, and a 160x90 greyscale thumbnail used to recognise
// the panel again. Never a colour photo of the home.
import { getAuth, signInAnonymously, type User } from "firebase/auth";
import {
  initializeFirestore,
  persistentLocalCache,
  doc,
  setDoc,
  getDoc,
  getDocs,
  collection,
  serverTimestamp,
  type Firestore,
} from "firebase/firestore";
import { app } from "./firebase";
import type { PanelMap } from "./ai";

export interface SavedPanel {
  id: string;
  name: string;
  map: PanelMap;
  ref: string; // base64 greyscale thumbnail
  savedAt: number;
}

const KEY = "fingertip.panels.v1";

let db: Firestore | null = null;
let userP: Promise<User | null> | null = null;

function firestore() {
  if (!db) db = initializeFirestore(app, { localCache: persistentLocalCache() });
  return db;
}

function user(): Promise<User | null> {
  if (!userP) {
    const auth = getAuth(app);
    userP = (auth.currentUser ? Promise.resolve(auth.currentUser) : signInAnonymously(auth).then((c) => c.user)).catch(() => null);
  }
  return userP;
}

export function listLocal(): SavedPanel[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) || "[]") as SavedPanel[];
  } catch {
    return [];
  }
}

function writeLocal(list: SavedPanel[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(0, 20)));
  } catch {
    /* storage full or blocked */
  }
}

export async function savePanel(p: SavedPanel): Promise<void> {
  // One entry per panel name: a newer map of the same panel replaces the older one.
  const list = listLocal().filter((x) => x.id !== p.id && x.name.toLowerCase() !== p.name.toLowerCase());
  writeLocal([p, ...list]);
  try {
    const u = await user();
    if (!u) return;
    await setDoc(doc(firestore(), "users", u.uid, "panels", p.id), { ...p, map: JSON.stringify(p.map), updated: serverTimestamp() });
  } catch {
    /* offline: Firestore queues the write */
  }
}

/** Pulls panels saved under this anonymous account (for example after the browser cache was cleared). */
export async function syncFromCloud(): Promise<SavedPanel[]> {
  try {
    const u = await user();
    if (!u) return listLocal();
    const snap = await getDocs(collection(firestore(), "users", u.uid, "panels"));
    const remote = snap.docs.map((d) => {
      const v = d.data();
      return { id: v.id, name: v.name, map: JSON.parse(v.map), ref: v.ref, savedAt: v.savedAt } as SavedPanel;
    });
    const local = listLocal();
    const merged = [...local];
    for (const r of remote) if (!merged.find((l) => l.id === r.id)) merged.push(r);
    merged.sort((a, b) => b.savedAt - a.savedAt);
    writeLocal(merged);
    return merged;
  } catch {
    return listLocal();
  }
}

/** Shares a panel with a six-digit code a family member can type on another device. */
export async function sharePanel(p: SavedPanel): Promise<string | null> {
  const u = await user();
  if (!u) return null;
  const code = String(Math.floor(100000 + Math.random() * 900000));
  await setDoc(doc(firestore(), "shares", code), { owner: u.uid, name: p.name, map: JSON.stringify(p.map), ref: p.ref, savedAt: p.savedAt, created: serverTimestamp() });
  return code;
}

export async function loadShared(code: string): Promise<SavedPanel | null> {
  await user();
  let s;
  try {
    s = await getDoc(doc(firestore(), "shares", code.trim()));
  } catch (e) {
    // Rules deny unknown or expired codes.
    if ((e as { code?: string }).code === "permission-denied") return null;
    throw e;
  }
  if (!s.exists()) return null;
  const v = s.data();
  const p: SavedPanel = { id: `shared-${code}`, name: v.name, map: JSON.parse(v.map), ref: v.ref, savedAt: v.savedAt };
  writeLocal([p, ...listLocal().filter((x) => x.id !== p.id)]);
  return p;
}
