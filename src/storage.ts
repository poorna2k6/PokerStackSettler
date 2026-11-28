import { normalizeCode } from './shared';
import { sanitizeBills, sanitizePayments, sanitizeChipsPerBuyIn, sanitizeLog, sanitizeBuyIn, sanitizePaid, sanitizePlayers, sanitizeSaved, toCents, uniqueSessionIds, type SavedSession, type SessionData } from './engine';

const VAULT_KEY = 'stacksettle_pro_vault_v2';
const LIVE_KEY = 'stacksettle_live_autosave_v1';
const THEME_KEY = 'stacksettle_theme_v1';

export const THEMES = ['midnight', 'felt', 'ocean', 'light'] as const;
export type Theme = (typeof THEMES)[number];

function read(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function write(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function loadTheme(): Theme {
  try {
    const t = localStorage.getItem(THEME_KEY) as Theme | null;
    if (t && (THEMES as readonly string[]).includes(t)) return t;
  } catch { /* ignore */ }
  return 'felt';
}
export const saveTheme = (t: Theme) => write(THEME_KEY, t);

function parseShare(raw: unknown): SessionData['share'] {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const code = normalizeCode(o.code);
  const key = typeof o.hostKey === 'string' && o.hostKey.length >= 16 && o.hostKey.length <= 200 ? o.hostKey : null;
  return code && key ? { code, hostKey: key } : undefined;
}

/** Reads the live session. Also understands the v1 single-file app's format. */
export function loadLive(): SessionData | null {
  const o = read(LIVE_KEY) as Record<string, unknown> | null;
  if (!o || typeof o !== 'object') return null;
  const players = sanitizePlayers(o.players);
  // a real game that is set up but has no players yet is kept; only an empty old/demo blob is ignored
  if (players.length === 0 && o.isDemo !== false) return null;
  const legacyExpense = o.expenseDollars !== undefined ? toCents(o.expenseDollars) : 0;
  const expenseCents = o.expenseCents !== undefined ? Math.max(0, Math.round(Number(o.expenseCents)) || 0) : legacyExpense;
  const paid = sanitizePaid(o.paid);
  return {
    id: typeof o.sessionId === 'string' ? o.sessionId : typeof o.id === 'string' ? o.id : 'sess_live',
    name: String(o.sessionName ?? o.name ?? 'Poker Session').slice(0, 80),
    defaultBuyIn: sanitizeBuyIn(o.defaultBuyIn),
    chipsPerBuyIn: sanitizeChipsPerBuyIn(o.chipsPerBuyIn, sanitizeBuyIn(o.defaultBuyIn)),
    expenseCents,
    isEnded: o.isEnded === true,
    isDemo: o.isDemo === true,
    share: parseShare(o.share),
    players,
    paid,
    bills: sanitizeBills(o.bills),
    log: sanitizeLog(o.log),
    payments: sanitizePayments(o.payments),
    note: typeof o.note === 'string' ? o.note.slice(0, 240) : '',
    round: o.round === true,
    finalTtl: typeof o.finalTtl === 'number' ? o.finalTtl : undefined
  };
}

export const saveLive = (s: SessionData) =>
  write(LIVE_KEY, {
    id: s.id, name: s.name, defaultBuyIn: s.defaultBuyIn, chipsPerBuyIn: s.chipsPerBuyIn, expenseCents: s.expenseCents,
    isEnded: s.isEnded, isDemo: s.isDemo === true, share: s.share, players: s.players, paid: s.paid, bills: s.bills ?? [], log: s.log ?? [], note: s.note ?? '', finalTtl: s.finalTtl, round: s.round === true, payments: s.payments ?? []
  });

export function loadVault(): SavedSession[] {
  const raw = read(VAULT_KEY);
  if (!Array.isArray(raw)) return [];
  return uniqueSessionIds(raw.map(sanitizeSaved).filter((s): s is SavedSession => s !== null));
}
export const saveVault = (v: SavedSession[]) => write(VAULT_KEY, v);

export interface Prefs { sound: boolean; view: 'list' | 'table'; /** ask before adding a buy-in or applying a chip fix */ confirmBuyIn: boolean }
const PREFS_KEY = 'stacksettle_prefs_v1';

export function loadPrefs(): Prefs {
  const o = read(PREFS_KEY) as Partial<Prefs> | null;
  // confirmBuyIn defaults to ON (also for anyone who saved preferences before this existed)
  return { sound: o?.sound === true, view: o?.view === 'table' ? 'table' : 'list', confirmBuyIn: o?.confirmBuyIn !== false };
}
export const savePrefs = (p: Prefs) => write(PREFS_KEY, p);
