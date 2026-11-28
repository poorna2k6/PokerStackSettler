// Pure settlement logic. No DOM, no storage — everything here is unit tested.

export interface Player {
  id: string;
  name: string;
  buyInCents: number;
  cashOutCents: number;
  /** chips the player handed back (only in chip-count games; cashOutCents is then chips x chip value) */
  cashOutChips?: number;
  /** what the player really handed back, kept when the app had to adjust the count to balance the table */
  typedChips?: number;
}

export interface Transfer {
  id: string;
  fromId: string;
  fromName: string;
  toId: string;
  toName: string;
  amountCents: number;
  isHouse: boolean;
}

export interface AuditPlayer extends Player {
  buyInCount: number;
  /** poker result only: chips out minus buy-ins */
  netCents: number;
  /** this player's equal share of the extra expenses (food, drinks…) */
  shareCents: number;
  /** extra expenses this player paid out of their own pocket */
  paidCents: number;
  /** what they actually settle: poker result + what they paid - their share */
  finalCents: number;
  /** money they have already handed to others / received from others since settling (see Payment) */
  paidOutCents: number;
  receivedCents: number;
  /** what is still to come after those payments: positive = still owed to them, negative = they still owe */
  remainingCents: number;
}

/** Someone who is not playing but paid for an extra expense (pizza guy, a friend who ran to the shop). */
export interface AuditGuest {
  id: string;
  name: string;
  paidCents: number;
  /** their share of expenses they were ticked on (a guest who ate too) */
  shareCents: number;
  finalCents: number;
  paidOutCents: number;
  receivedCents: number;
  remainingCents: number;
}

/** Money one person already handed to another to settle up (a part payment or a full one). */
export interface Payment {
  id: string;
  fromId: string;
  toId: string;
  cents: number;
  /** when it was recorded (ms since epoch) */
  t: number;
}
export const MAX_PAYMENTS = 60;
export const MAX_PAYMENT_CENTS = 10_000_000;

export function sanitizePayments(raw: unknown): Payment[] {
  if (!Array.isArray(raw)) return [];
  const out: Payment[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    if (out.length >= MAX_PAYMENTS) break;
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const cents = Math.round(Number(o.cents));
    const fromId = typeof o.fromId === 'string' ? o.fromId.slice(0, 120) : '';
    const toId = typeof o.toId === 'string' ? o.toId.slice(0, 120) : '';
    if (!Number.isFinite(cents) || cents <= 0 || cents > MAX_PAYMENT_CENTS || !fromId || !toId || fromId === toId) continue;
    let id = typeof o.id === 'string' && o.id ? o.id.slice(0, 64) : `pay_${out.length}`;
    while (seen.has(id)) id += '_';
    seen.add(id);
    out.push({ id, fromId, toId, cents, t: Number.isFinite(Number(o.t)) ? Math.round(Number(o.t)) : 0 });
  }
  return out;
}

/** An extra expense for the evening (food, drinks…), split equally between everyone who played. */
export interface Bill {
  id: string;
  label: string;
  cents: number;
  /** the player who paid, or… */
  payerId?: string;
  /** …the name of someone not in the player list who paid */
  guest?: string;
  /** who shares this expense: player ids and guest ids (`guest:name`). Missing = every player. */
  sharedBy?: string[];
}

export interface Audit {
  players: AuditPlayer[];
  totalBuyInCents: number;
  totalBuyInCount: number;
  totalPlayerCashOutCents: number;
  expenseCents: number;
  billsTotalCents: number;
  guests: AuditGuest[];
  totalAccountedCents: number;
  discrepancyCents: number;
  isBalanced: boolean;
  transfers: Transfer[];
}

/** Key under which a transfer's paid state is stored (amount included, so edits reset it). */
export const paidKey = (id: string, cents: number) => `${id}:${cents}`;

export type ReconcileMode = 'proRataWinners' | 'equalSplit' | 'topWinner';

export const HOUSE_ID = '__house_expense__';
export const MAX_NAME = 40;
/** Largest participant count for which the provably minimal transfer search runs. */
const EXACT_LIMIT = 18;

export const MAX_BILLS = 30;
export const MAX_GUESTS = 8;
export const MAX_BILL_CENTS = 10_000_000; // $100,000 per expense
export const GUEST_PREFIX = 'guest:';

/**
 * Parses a money value to integer cents, rounding half-up on the decimal digits
 * (so 1.005 → 101, not 100 via binary floating point). Tolerates `$`, commas and
 * spaces; anything that isn't a plain decimal number (letters, 1e3, …) is 0.
 */
export function toCents(val: unknown): number {
  const str = typeof val === 'number' ? (Number.isFinite(val) ? String(val) : '') : String(val ?? '');
  // A comma is either a thousands separator (1,234.50) or a decimal comma (10,50); anything else is not guessed at.
  let t = str.replace(/[$\s]/g, '');
  if (t.includes(',')) {
    if (/^-?\d{1,3}(,\d{3})+(\.\d*)?$/.test(t)) t = t.replace(/,/g, '');
    else if (/^-?\d+,\d{1,2}$/.test(t)) t = t.replace(',', '.');
    else return 0;
  }
  const m = /^(-?)(\d*)(?:\.(\d*))?$/.exec(t);
  if (!m || (m[2] === '' && !m[3])) return 0;
  const whole = Number(m[2] || '0');
  const frac = (m[3] ?? '').padEnd(3, '0');
  let cents = whole * 100 + Number(frac.slice(0, 2)) + (Number(frac[2]) >= 5 ? 1 : 0);
  if (!Number.isFinite(cents) || cents > Number.MAX_SAFE_INTEGER) return 0;
  if (m[1]) cents = -cents;
  return cents === 0 ? 0 : cents;
}

/** "$100", "$1.50", "$0.25" */
export const MAX_CHIPS_PER_BUYIN = 100000;
export const MAX_CHIP_COUNT = 1_000_000_000;

/**
 * What one chip is worth in whole cents, or null when the chips do not divide the buy-in evenly (for example
 * $10 over 30 chips is 33.33 cents). Whole cents keep every payout exact: no rounding anywhere.
 */
export function chipRateCents(unitDollars: number, chipsPerBuyIn: number): number | null {
  const unit = toCents(unitDollars);
  if (!Number.isInteger(chipsPerBuyIn) || chipsPerBuyIn < 1 || chipsPerBuyIn > MAX_CHIPS_PER_BUYIN) return null;
  return unit > 0 && unit % chipsPerBuyIn === 0 ? unit / chipsPerBuyIn : null;
}

export function sanitizeChipsPerBuyIn(v: unknown, unitDollars?: number): number | undefined {
  // only a real number (not true / [40] / '40abc'), and, when the buy-in is known, one that gives a whole-cent chip
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,6}$/.test(v) ? Number(v) : NaN;
  if (!(Number.isInteger(n) && n >= 1 && n <= MAX_CHIPS_PER_BUYIN)) return undefined;
  return unitDollars !== undefined && chipRateCents(unitDollars, n) === null ? undefined : n;
}

export const safeChipCount = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.min(MAX_CHIP_COUNT, Math.max(0, Math.round(n))) : 0;
};

export interface ChipLine { id: string; name: string; issued: number; returned: number; buyInCents: number; valueCents: number; netCents: number }
export interface ChipSummary {
  rateCents: number;
  perBuyIn: number;
  lines: ChipLine[];
  issued: number;
  returned: number;
  /** chips the house keeps (rake) */
  rakeChips: number;
  /** returned + rake - issued: 0 when every chip is accounted for; negative = chips missing */
  diff: number;
}

/** Chip counts for a chip-count game: how many chips each player was given and handed back, and what that is worth. */
export function chipSummary(players: Player[], unitDollars: number, perBuyIn: number, rakeCents = 0): ChipSummary | null {
  const rate = chipRateCents(unitDollars, perBuyIn);
  if (rate === null) return null;
  const lines = players.map(p => {
    const issued = Math.round(Math.max(0, p.buyInCents) / rate);
    const returned = p.cashOutChips !== undefined ? safeChipCount(p.cashOutChips) : Math.round(Math.max(0, p.cashOutCents) / rate);
    return { id: p.id, name: p.name, issued, returned, buyInCents: Math.max(0, p.buyInCents), valueCents: returned * rate, netCents: returned * rate - Math.max(0, p.buyInCents) };
  });
  const issued = lines.reduce((a, l) => a + l.issued, 0);
  const returned = lines.reduce((a, l) => a + l.returned, 0);
  const rakeChips = Math.round(Math.max(0, rakeCents) / rate);
  return { rateCents: rate, perBuyIn, lines, issued, returned, rakeChips, diff: returned + rakeChips - issued };
}

export function formatUnit(dollars: number): string {
  const digits = Number.isInteger(dollars) ? 0 : 2;
  return `$${dollars.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function formatCurrency(cents: number, showSign = false): string {
  const sign = cents < 0 ? '-' : showSign && cents > 0 ? '+' : '';
  const abs = (Math.abs(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${sign}$${abs}`;
}

export function unitCentsFor(stdBuyInDollars: number): number {
  return Math.max(1, toCents(stdBuyInDollars || 100));
}

export function buyInCount(buyInCents: number, stdBuyInDollars: number): number {
  return Math.round((buyInCents / unitCentsFor(stdBuyInDollars)) * 10) / 10;
}

export function formatBuyInCount(count: number): string {
  return Number.isInteger(count) ? `${count}x` : `${count.toFixed(1)}x`;
}

function cleanName(name: unknown): string {
  const s = (typeof name === 'string' || typeof name === 'number' ? String(name) : '').trim().slice(0, MAX_NAME);
  return s || 'Player';
}

interface Node {
  id: string;
  name: string;
  /** positive = is owed, negative = owes */
  net: number;
  isHouse: boolean;
}

function makeTransfer(from: Node, to: Node, amountCents: number): Transfer {
  return {
    id: `${from.id}->${to.id}`,
    fromId: from.id,
    fromName: from.name,
    toId: to.id,
    toName: to.name,
    amountCents,
    isHouse: to.isHouse
  };
}

/** Largest-debtor-to-largest-creditor settlement of a set of nodes. */
function greedySettle(nodes: Node[]): Transfer[] {
  const debtors = nodes.filter(n => n.net < 0).map(n => ({ n, left: -n.net }));
  const creditors = nodes.filter(n => n.net > 0).map(n => ({ n, left: n.net }));
  const order = (a: { n: Node; left: number }, b: { n: Node; left: number }) =>
    b.left - a.left || a.n.name.localeCompare(b.n.name) || a.n.id.localeCompare(b.n.id);
  debtors.sort(order);
  creditors.sort(order);

  const out: Transfer[] = [];
  let d = 0;
  let c = 0;
  while (d < debtors.length && c < creditors.length) {
    const amt = Math.min(debtors[d].left, creditors[c].left);
    if (amt > 0) out.push(makeTransfer(debtors[d].n, creditors[c].n, amt));
    debtors[d].left -= amt;
    creditors[c].left -= amt;
    if (debtors[d].left === 0) d++;
    if (creditors[c].left === 0) c++;
  }
  return out;
}

/**
 * Settlement with the fewest payments. Transfers needed = people − independent
 * zero-sum groups, so we find the maximum number of disjoint zero-sum subsets
 * (bitmask DP, exact up to EXACT_LIMIT people) and settle each group greedily.
 * Above the limit it falls back to plain greedy.
 */
export function settleNodes(nodes: Node[]): Transfer[] {
  const active = nodes.filter(n => n.net !== 0);
  const n = active.length;
  if (n === 0) return [];
  if (n > EXACT_LIMIT) return greedySettle(active);

  const size = 1 << n;
  const sum = new Int32Array(size);
  for (let m = 1; m < size; m++) {
    const low = m & -m;
    sum[m] = sum[m ^ low] + active[31 - Math.clz32(low)].net;
  }
  const best = new Int16Array(size);
  const prev = new Int8Array(size).fill(-1);
  for (let m = 1; m < size; m++) {
    let bestVal = -1;
    let bestBit = -1;
    for (let i = 0; i < n; i++) {
      if (!(m & (1 << i))) continue;
      const v = best[m ^ (1 << i)];
      if (v > bestVal) {
        bestVal = v;
        bestBit = i;
      }
    }
    best[m] = bestVal + (sum[m] === 0 ? 1 : 0);
    prev[m] = bestBit;
  }

  // Walk back to recover an ordering, then cut it wherever the running sum is zero.
  const order: number[] = [];
  for (let m = size - 1; m > 0; m ^= 1 << prev[m]) order.push(prev[m]);
  order.reverse();

  const groups: Node[][] = [];
  let current: Node[] = [];
  let running = 0;
  for (const idx of order) {
    current.push(active[idx]);
    running += active[idx].net;
    if (running === 0) {
      groups.push(current);
      current = [];
    }
  }
  if (current.length) groups.push(current);
  return groups.flatMap(greedySettle);
}

/** Splits `total` cents over `n` people exactly: everyone gets the floor, the first few get one cent more. */
export function splitEvenly(total: number, n: number): number[] {
  if (n <= 0) return [];
  const base = Math.floor(total / n);
  const extra = total - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < extra ? 1 : 0));
}

/**
 * Rounds everyone's amount to whole dollars while keeping the total at exactly zero: everyone goes down to the
 * dollar, then the missing dollars go to the people who lost the most cents by rounding down.
 */
export function roundToDollars(nets: number[]): number[] {
  const floor = nets.map(n => Math.floor(n / 100) * 100);
  let units = Math.round(-floor.reduce((a, b) => a + b, 0) / 100);
  const order = nets.map((n, i) => ({ i, rem: n - floor[i] })).sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (const o of order) { if (units <= 0) break; floor[o.i] += 100; units--; }
  return floor.map(v => v + 0); // turns -0 into 0
}

export function solve(
  players: Player[],
  expenseCents = 0,
  stdBuyInDollars = 100,
  bills: Bill[] = [],
  roundPayments = false,
  payments: Payment[] = []
): Audit {
  const unit = unitCentsFor(stdBuyInDollars);
  const clean: AuditPlayer[] = players.map(p => {
    const bi = Math.max(0, Math.round(p.buyInCents || 0));
    const co = Math.max(0, Math.round(p.cashOutCents || 0));
    return {
      id: p.id,
      name: cleanName(p.name),
      buyInCents: bi,
      cashOutCents: co,
      buyInCount: Math.round((bi / unit) * 10) / 10,
      netCents: co - bi,
      shareCents: 0,
      paidCents: 0,
      finalCents: co - bi,
      paidOutCents: 0,
      receivedCents: 0,
      remainingCents: co - bi
    };
  });

  // Extra expenses: split equally between the players; whoever paid gets it back. Nobody's poker result changes.
  const validBills = bills.filter(b => b && Number.isFinite(b.cents) && b.cents > 0);
  const billsTotalCents = validBills.reduce((a, b) => a + Math.round(b.cents), 0);
  const guestMap = new Map<string, AuditGuest>();
  const byName = new Map(clean.map(p => [p.name.trim().toLowerCase(), p]));
  for (const b of validBills) {
    const cents = Math.round(b.cents);
    const player = (b.payerId ? clean.find(p => p.id === b.payerId) : undefined)
      ?? (b.guest ? byName.get(b.guest.trim().toLowerCase()) : undefined);
    if (player) { player.paidCents += cents; continue; }
    const name = cleanName(b.guest || 'Someone else');
    const key = name.toLowerCase();
    const g = guestMap.get(key) ?? { id: `${GUEST_PREFIX}${key}`, name, paidCents: 0, shareCents: 0, finalCents: 0, paidOutCents: 0, receivedCents: 0, remainingCents: 0 };
    g.paidCents += cents;
    guestMap.set(key, g);
  }
  const guests = [...guestMap.values()];
  // Bills shared by everyone are pooled and split together; a bill with a chosen list is split between just those people.
  // a player who has the same name as a guest IS that guest (e.g. added later), so the guest's old id still counts for them
  const people: { id: string; alias?: string; add: (c: number) => void }[] = [
    ...clean.map(p => ({ id: p.id, alias: `${GUEST_PREFIX}${p.name.trim().toLowerCase()}`, add: (c: number) => { p.shareCents += c; } })),
    ...guests.map(g => ({ id: g.id, add: (c: number) => { g.shareCents += c; } }))
  ];
  let pooled = 0;
  for (const b of validBills) {
    const cents = Math.round(b.cents);
    const chosen = b.sharedBy?.length ? people.filter(x => b.sharedBy!.includes(x.id) || (x.alias !== undefined && b.sharedBy!.includes(x.alias))) : [];
    if (chosen.length === 0) { pooled += cents; continue; }
    splitEvenly(cents, chosen.length).forEach((c, i) => chosen[i].add(c));
  }
  splitEvenly(pooled, clean.length).forEach((c, i) => { clean[i].shareCents += c; });
  clean.forEach(p => { p.finalCents = p.netCents + p.paidCents - p.shareCents; });
  guests.forEach(g => { g.finalCents = g.paidCents - g.shareCents; });

  const totalBuyInCents = clean.reduce((a, p) => a + p.buyInCents, 0);
  const totalPlayerCashOutCents = clean.reduce((a, p) => a + p.cashOutCents, 0);
  const validExpense = Math.max(0, Math.round(expenseCents || 0));
  const totalAccountedCents = totalPlayerCashOutCents + validExpense;
  const discrepancyCents = totalAccountedCents - totalBuyInCents;

  const isBalancedChips = (ps: AuditPlayer[], exp: number) => ps.reduce((a, p) => a + p.cashOutCents - p.buyInCents, 0) + exp === 0;
  const nodes: Node[] = [
    ...clean.map(p => ({ id: p.id, name: p.name, net: p.finalCents, isHouse: false })),
    ...guests.map(g => ({ id: g.id, name: g.name, net: g.finalCents, isHouse: false }))
  ];
  if (validExpense > 0) {
    nodes.push({ id: HOUSE_ID, name: 'House / Expense Pot', net: validExpense, isHouse: true });
  }
  // Payments already made: the person who paid owes that much less, the person who received is owed that much less.
  const byId = new Map(nodes.map(n => [n.id, n]));
  const holder = new Map<string, { paidOutCents: number; receivedCents: number }>([...clean, ...guests].map(x => [x.id, x]));
  // a person known as a guest who later joined as a player is the same person
  const playerByName = new Map(clean.map(p => [`${GUEST_PREFIX}${p.name.trim().toLowerCase()}`, p.id]));
  const resolveId = (id: string) => (byId.has(id) ? id : playerByName.get(id) ?? id);
  for (const pay of payments) {
    const fromId = resolveId(pay.fromId);
    const toId = resolveId(pay.toId);
    const from = byId.get(fromId);
    const to = byId.get(toId);
    if (!from || !to || !(pay.cents > 0) || from === to) continue;
    from.net += pay.cents;
    to.net -= pay.cents;
    const hf = holder.get(fromId); if (hf) hf.paidOutCents += pay.cents;
    const ht = holder.get(toId); if (ht) ht.receivedCents += pay.cents;
  }
  for (const x of [...clean, ...guests]) x.remainingCents = byId.get(x.id)?.net ?? x.finalCents;
  if (roundPayments && isBalancedChips(clean, validExpense)) {
    const r = roundToDollars(nodes.map(n => n.net));
    nodes.forEach((n, i) => { n.net = r[i]; });
  }

  return {
    players: clean,
    totalBuyInCents,
    totalBuyInCount: Math.round((totalBuyInCents / unit) * 10) / 10,
    totalPlayerCashOutCents,
    expenseCents: validExpense,
    billsTotalCents,
    guests,
    totalAccountedCents,
    discrepancyCents,
    isBalanced: discrepancyCents === 0,
    transfers: settleNodes(nodes)
  };
}

/**
 * The chip fixes for a chip-count game: the same pro-rata / equal / top-winner rules, but applied to chip COUNTS, so
 * every player still ends up with a whole number of chips and exact money (chips x chip value).
 */
export function reconcileChips(players: Player[], rakeCents: number, mode: ReconcileMode, unitDollars: number, perBuyIn: number): Player[] {
  const sum = chipSummary(players, unitDollars, perBuyIn, rakeCents);
  if (!sum || sum.diff === 0) return players;
  const pseudo: Player[] = sum.lines.map(l => ({ id: l.id, name: l.name, buyInCents: l.issued, cashOutCents: l.returned }));
  const fixed = reconcile(pseudo, sum.rakeChips, mode, 1);
  return players.map((p, i) => ({
    ...p,
    // remember what was really typed, so the adjustment is never hidden from the player
    ...(fixed[i].cashOutCents !== sum.lines[i].returned ? { typedChips: p.typedChips ?? sum.lines[i].returned } : {}),
    cashOutChips: fixed[i].cashOutCents,
    cashOutCents: fixed[i].cashOutCents * sum.rateCents
  }));
}

/** Returns new players whose cash-outs add up to buy-ins minus the expense pot. */
export function reconcile(
  players: Player[],
  expenseCents: number,
  mode: ReconcileMode,
  stdBuyInDollars = 100
): Player[] {
  const audit = solve(players, expenseCents, stdBuyInDollars);
  if (audit.isBalanced || players.length === 0) return players;

  const cloned = players.map(p => ({ ...p }));
  let need = -audit.discrepancyCents; // negative = remove chips
  const floor = -cloned.reduce((a, p) => a + p.cashOutCents, 0);
  if (need < floor) need = floor;

  const apply = (p: Player, delta: number): number => {
    const applied = Math.max(-p.cashOutCents, delta);
    p.cashOutCents += applied;
    return applied;
  };

  if (mode === 'topWinner') {
    let best = 0;
    for (let i = 1; i < cloned.length; i++) {
      const a = cloned[i].cashOutCents - cloned[i].buyInCents;
      const b = cloned[best].cashOutCents - cloned[best].buyInCents;
      if (a > b) best = i;
    }
    // nobody ahead: handing everything to a player who is not a winner would invent a winner, so fall through to the equal split
    if (cloned[best].cashOutCents - cloned[best].buyInCents > 0) need -= apply(cloned[best], need);
  } else if (mode === 'proRataWinners') {
    const winners = cloned.filter(p => p.cashOutCents - p.buyInCents > 0);
    const totalWin = winners.reduce((a, w) => a + (w.cashOutCents - w.buyInCents), 0);
    if (winners.length > 0) {
      let distributed = 0;
      winners.forEach((w, i) => {
        const win = w.cashOutCents - w.buyInCents;
        const desired =
          i === winners.length - 1 ? need - distributed : Math.round((need * win) / totalWin);
        distributed += apply(w, desired);
      });
      need -= distributed;
    }
  }

  // Equal split, and mop-up for whatever the other modes could not place.
  let guard = 0;
  while (need !== 0 && guard++ < 50) {
    const eligible = need > 0 ? cloned : cloned.filter(p => p.cashOutCents > 0);
    if (eligible.length === 0) break;
    // everyone gets the same whole share; the leftover units go one each to the first few, never all to one player
    const per = Math.trunc(need / eligible.length);
    const left = need - per * eligible.length;
    let used = 0;
    eligible.forEach((p, i) => { used += apply(p, per + (i < Math.abs(left) ? Math.sign(left) : 0)); });
    need -= used;
  }
  return cloned;
}

// ---------------------------------------------------------------------------
// Validation of anything that comes from storage or an imported file
// ---------------------------------------------------------------------------

const MAX_CENTS = 1_000_000_00; // $1,000,000 per player — rejects absurd/hostile values

export function safeCents(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(MAX_CENTS, Math.max(0, Math.round(n)));
}

export function sanitizePlayers(raw: unknown): Player[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: Player[] = [];
  raw.slice(0, 60).forEach((r, i) => {
    if (!r || typeof r !== 'object') return;
    const o = r as Record<string, unknown>;
    let id = typeof o.id === 'string' && o.id ? o.id.slice(0, 64) : `p_${i}`;
    while (seen.has(id)) id += '_';
    seen.add(id);
    out.push({
      id,
      name: cleanName(o.name),
      buyInCents: safeCents(o.buyInCents),
      cashOutCents: safeCents(o.cashOutCents),
      ...(o.cashOutChips !== undefined ? { cashOutChips: safeChipCount(o.cashOutChips) } : {}),
      ...(o.typedChips !== undefined ? { typedChips: safeChipCount(o.typedChips) } : {})
    });
  });
  return out;
}

/** Clean extra expenses from storage / a file / the network: at most MAX_BILLS, MAX_GUESTS different guests. */
export function sanitizeBills(raw: unknown): Bill[] {
  if (!Array.isArray(raw)) return [];
  const out: Bill[] = [];
  const guests = new Set<string>();
  const seen = new Set<string>();
  for (const r of raw) {
    if (out.length >= MAX_BILLS) break;
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const n = typeof o.cents === 'number' ? o.cents : Number(o.cents);
    if (!Number.isFinite(n)) continue;
    const cents = Math.min(MAX_BILL_CENTS, Math.round(n));
    if (cents <= 0) continue;
    let id = typeof o.id === 'string' && o.id ? o.id.slice(0, 64) : `b_${out.length}`;
    while (seen.has(id)) id += '_';
    const bill: Bill = { id, label: String(typeof o.label === 'string' ? o.label : 'Expense').trim().slice(0, MAX_NAME) || 'Expense', cents };
    const payerId = typeof o.payerId === 'string' && o.payerId ? o.payerId.slice(0, 64) : '';
    const guest = typeof o.guest === 'string' ? o.guest.trim().slice(0, MAX_NAME) : '';
    if (Array.isArray(o.sharedBy)) {
      const ids = [...new Set(o.sharedBy.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 80))].slice(0, 70);
      if (ids.length) bill.sharedBy = ids;
    }
    if (payerId) bill.payerId = payerId;
    else {
      const key = (guest || 'Someone else').toLowerCase();
      if (!guests.has(key) && guests.size >= MAX_GUESTS) continue;
      guests.add(key);
      bill.guest = guest || 'Someone else';
    }
    seen.add(id);
    out.push(bill);
  }
  return out;
}

export interface SessionData {
  /** chips handed out per buy-in; set at the start of a chip-count game */
  chipsPerBuyIn?: number;
  id: string;
  name: string;
  defaultBuyIn: number;
  expenseCents: number;
  isEnded: boolean;
  /** true while showing built-in demo data; demo sessions are never saved to History */
  isDemo?: boolean;
  /** present while the host is sharing a live view-only link for this session */
  share?: { code: string; hostKey: string };
  players: Player[];
  paid: Record<string, boolean>;
  /** extra expenses (food, drinks…) shared equally between the players */
  bills?: Bill[];
  /** the last few things that happened at the table, newest last (shown to viewers) */
  log?: LogEntry[];
  /** payments already made between people to settle up (partial or full) */
  payments?: Payment[];
  /** round who-pays-whom amounts to whole dollars */
  round?: boolean;
  /** a message from the host to everyone watching the live link */
  note?: string;
  /** how long the link stays alive after settling (seconds) */
  finalTtl?: number;
}

export interface LogEntry { t: number; m: string }
export const MAX_LOG = 30;
export function sanitizeLog(raw: unknown): LogEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: LogEntry[] = [];
  for (const r of raw.slice(-MAX_LOG)) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const t = Number(o.t);
    if (!Number.isFinite(t) || typeof o.m !== 'string') continue;
    out.push({ t: Math.round(t), m: o.m.slice(0, 80) });
  }
  return out;
}

export interface SavedSession {
  chipsPerBuyIn?: number;
  id: string;
  name: string;
  timestamp: string;
  status: string;
  defaultBuyIn: number;
  expenseCents: number;
  players: Player[];
  /** paid-transfer marks, so a settled game reopened from History keeps them */
  paid?: Record<string, boolean>;
  bills?: Bill[];
  round?: boolean;
  payments?: Payment[];
}

export const MIN_UNIT = 0.01;
export const MAX_UNIT = 100000;

/** Returns the unit rounded to cents, or null when it is out of range / not a number. */
export function parseBuyInUnit(v: unknown): number | null {
  const cents = toCents(v);
  const n = cents / 100;
  return n >= MIN_UNIT && n <= MAX_UNIT ? n : null;
}

export function sanitizeBuyIn(v: unknown): number {
  return parseBuyInUnit(v) ?? 100;
}

export function sanitizePaid(raw: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(0, 400)) {
      if (v === true && k.length <= 200) out[k] = true;
    }
  }
  return out;
}

export function sanitizeSaved(raw: unknown): SavedSession | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const players = sanitizePlayers(o.players);
  if (players.length === 0) return null;
  return {
    id: typeof o.id === 'string' && o.id ? o.id.slice(0, 64) : `restored_${Date.now()}`,
    name: String(o.name ?? 'Restored Session').slice(0, 80),
    timestamp: String(o.timestamp ?? '').slice(0, 32),
    status: String(o.status ?? 'Saved Snapshot').slice(0, 40),
    chipsPerBuyIn: sanitizeChipsPerBuyIn(o.chipsPerBuyIn, sanitizeBuyIn(o.defaultBuyIn)),
    defaultBuyIn: sanitizeBuyIn(o.defaultBuyIn),
    expenseCents: safeCents(o.expenseCents),
    players,
    paid: sanitizePaid(o.paid),
    bills: sanitizeBills(o.bills),
    round: o.round === true,
    payments: sanitizePayments(o.payments)
  };
}

/** Makes session ids unique within one list, so open/delete always target a single entry. */
export function uniqueSessionIds(list: SavedSession[]): SavedSession[] {
  const seen = new Set<string>();
  return list.map(s => {
    let id = s.id;
    while (seen.has(id)) id += '_';
    seen.add(id);
    return id === s.id ? s : { ...s, id };
  });
}

export type ParsedBackup =
  | { kind: 'vault'; sessions: SavedSession[] }
  | { kind: 'session'; session: SavedSession };

const MARKER = 'STACKSETTLE_BACKUP_JSON:';

/** Accepts a .txt notepad backup, a vault JSON array, or a single-session JSON. */
export function parseBackup(text: string): ParsedBackup | null {
  const line = text.split(/\r?\n/).find(l => l.startsWith(MARKER));
  let data: unknown;
  try {
    data = JSON.parse(line ? line.slice(MARKER.length) : text);
  } catch {
    return null;
  }
  if (Array.isArray(data)) {
    const sessions = uniqueSessionIds(data.map(sanitizeSaved).filter((s): s is SavedSession => s !== null));
    return sessions.length ? { kind: 'vault', sessions } : null;
  }
  const session = sanitizeSaved(data);
  return session ? { kind: 'session', session } : null;
}

/** True when both people in a payment are still on this game (a payment to someone who is gone does not count). */
export function paymentCounts(audit: Audit, p: Payment): boolean {
  const known = (id: string) =>
    (id === HOUSE_ID && audit.expenseCents > 0) || audit.players.some(x => x.id === id) || audit.guests.some(g => g.id === id) ||
    (id.startsWith(GUEST_PREFIX) && audit.players.some(x => `${GUEST_PREFIX}${x.name.trim().toLowerCase()}` === id));
  return known(p.fromId) && known(p.toId);
}

/** The name to show for a person in a payment: a player, a guest, or the house. */
export function paymentName(audit: Audit, id: string): string {
  if (id === HOUSE_ID) return 'House';
  return audit.players.find(p => p.id === id)?.name ?? audit.guests.find(g => g.id === id)?.name
    ?? (id.startsWith(GUEST_PREFIX) ? audit.players.find(p => `${GUEST_PREFIX}${p.name.trim().toLowerCase()}` === id)?.name ?? id.slice(GUEST_PREFIX.length) : 'Someone');
}

export function buildNotepad(s: SavedSession | (SessionData & { timestamp?: string; status?: string })): string {
  const expense = 'expenseCents' in s ? s.expenseCents : 0;
  const audit = solve(s.players, expense, s.defaultBuyIn, s.bills ?? [], 'round' in s && s.round === true, s.payments ?? []);
  const stamp =
    ('timestamp' in s && s.timestamp) || new Date().toISOString().slice(0, 16).replace('T', ' ');
  const status =
    ('status' in s && s.status) || ('isEnded' in s && s.isEnded ? 'Completed & Settled' : 'Live Auto-Saved');
  const bar = '='.repeat(64);
  const dash = '-'.repeat(64);
  const chips = s.chipsPerBuyIn ? chipSummary(s.players, s.defaultBuyIn, s.chipsPerBuyIn, expense) : null;

  const lines = [
    bar,
    'STACKSETTLE PRO — BUY-IN & SETTLEMENT LOG',
    bar,
    `Session Name   : ${s.name || 'Poker Cash Game'}`,
    `Saved Timestamp: ${stamp}`,
    `Session Status : ${status}`,
    `1 Buy-In Unit  : ${formatUnit(s.defaultBuyIn)}`,
    ...(chips ? [`Chips          : ${chips.perBuyIn} chips per buy-in; 1 chip = ${formatCurrency(chips.rateCents)}`] : []),
    ...(audit.expenseCents > 0 ? [`Rake / Expense: ${formatCurrency(audit.expenseCents)} (paid to House / Expense Pot)`] : []),
    `Total Table Pot: ${formatCurrency(audit.totalBuyInCents)} (${formatBuyInCount(audit.totalBuyInCount)} across ${audit.players.length} players)`,
    `Table Balance  : ${audit.isBalanced ? 'BALANCED' : 'DISCREPANCY ' + formatCurrency(audit.discrepancyCents, true)}`,
    dash,
    '1. PLAYER LEDGER',
    dash,
    '#   Player               Buy-Ins   Buy-In ($)   End Chips ($)   Net'
  ];
  audit.players.forEach((p, i) => {
    lines.push(
      [
        String(i + 1).padEnd(3),
        p.name.slice(0, 19).padEnd(20),
        formatBuyInCount(p.buyInCount).padEnd(9),
        formatCurrency(p.buyInCents).padEnd(12),
        formatCurrency(p.cashOutCents).padEnd(15),
        formatCurrency(p.netCents, true)
      ].join(' ')
    );
  });
  if (audit.billsTotalCents > 0) {
    lines.push(dash, 'EXTRA EXPENSES (each split equally between the people it was shared by)', dash);
    for (const b of s.bills ?? []) {
      const payer = (b.payerId && audit.players.find(p => p.id === b.payerId)?.name) || b.guest || 'Someone else';
      lines.push(`- ${b.label}: ${formatCurrency(b.cents)} paid by ${payer}${b.sharedBy?.length ? ` (shared by ${b.sharedBy.length})` : ''}`);
    }
    lines.push(`Total: ${formatCurrency(audit.billsTotalCents)}`, '', 'Player                Poker      Paid     Share     Final');
    audit.players.forEach(p => lines.push([p.name.slice(0, 19).padEnd(20), formatCurrency(p.netCents, true).padStart(9), formatCurrency(p.paidCents).padStart(9), formatCurrency(-p.shareCents).padStart(9), formatCurrency(p.finalCents, true).padStart(9)].join(' ')));
    audit.guests.forEach(g => lines.push([`${g.name.slice(0, 15)} (guest)`.padEnd(20), ''.padStart(9), formatCurrency(g.paidCents).padStart(9), formatCurrency(-g.shareCents).padStart(9), formatCurrency(g.finalCents, true).padStart(9)].join(' ')));
  }
  if (chips) {
    lines.push(dash, 'CHIPS HANDED BACK', dash);
    chips.lines.forEach(l => lines.push(`${l.name.slice(0, 19).padEnd(20)} had ${String(l.issued).padStart(6)} chips, returned ${String(l.returned).padStart(6)} chips = ${formatCurrency(l.valueCents)} (net ${formatCurrency(l.netCents, true)})`));
    lines.push(`Total: ${chips.issued} chips given out, ${chips.returned}${chips.rakeChips ? ` + ${chips.rakeChips} rake` : ''} chips returned${chips.diff ? ` (${chips.diff > 0 ? chips.diff + ' too many' : -chips.diff + ' missing'})` : ' — all accounted for'}`);
  }
  if ((s.payments ?? []).length) {
    lines.push(dash, 'PAYMENTS ALREADY MADE', dash);
    for (const p of s.payments ?? []) lines.push(`- ${paymentName(audit, p.fromId)} paid ${paymentName(audit, p.toId)}: ${formatCurrency(p.cents)}`);
  }
  lines.push(dash, `2. WHO PAYS WHOM (${audit.transfers.length} transfers still to pay)`, dash);
  if (audit.transfers.length === 0) lines.push('* No payments needed.');
  audit.transfers.forEach((t, i) =>
    lines.push(`${i + 1}. ${t.fromName} ---> ${t.toName}: ${formatCurrency(t.amountCents)}`)
  );
  const payload = JSON.stringify({
    id: s.id,
    name: s.name,
    defaultBuyIn: s.defaultBuyIn,
    expenseCents: expense,
    chipsPerBuyIn: s.chipsPerBuyIn,
    players: s.players,
    bills: s.bills ?? [],
    round: 'round' in s && s.round === true,
    payments: s.payments ?? []
  });
  lines.push(bar, 'MACHINE RESTORE PAYLOAD (keep this line to restore into the app):', MARKER + payload, bar);
  return lines.join('\n');
}

export function buildReceipt(
  name: string,
  audit: Audit,
  paid: Record<string, boolean>,
  chips?: ChipSummary | null,
  payments: Payment[] = []
): string {
  const lines = [`♠️ ${name} — Final Settlement`, ''];
  if (payments.length) {
    lines.push('Already paid:');
    payments.forEach(p => lines.push(`✅ ${paymentName(audit, p.fromId)} ➡️ ${paymentName(audit, p.toId)}: ${formatCurrency(p.cents)}`));
    lines.push('', 'Still to pay:');
  }
  if (audit.transfers.length === 0) lines.push('No payments needed.');
  audit.transfers.forEach(t =>
    lines.push(`${paid[paidKey(t.id, t.amountCents)] ? '✅' : '⬜'} ${t.fromName} ➡️ ${t.toName}: ${formatCurrency(t.amountCents)}`)
  );
  lines.push('', 'Results:');
  [...audit.players]
    .sort((a, b) => b.netCents - a.netCents)
    .forEach(p =>
      lines.push(`• ${p.name} [${formatBuyInCount(p.buyInCount)}]: ${chips ? `${chips.lines.find(l => l.id === p.id)?.returned ?? 0} chips back = ${formatCurrency(p.cashOutCents)} → ` : ''}${formatCurrency(p.netCents, true)}${audit.billsTotalCents > 0 ? ` → ${formatCurrency(p.finalCents, true)} after food & drinks` : ''}`)
    );
  audit.guests.forEach(g => lines.push(`• ${g.name} (not playing, food & drinks): ${formatCurrency(g.finalCents, true)}`));
  return lines.join('\n');
}

export interface LeaderRow {
  name: string;
  sessions: number;
  netCents: number;
  buyInCents: number;
}

export function leaderboard(sessions: SavedSession[]): LeaderRow[] {
  const map = new Map<string, LeaderRow>();
  // only finished games count: a mid-game snapshot with no chips entered yet would look like a loss for everyone
  for (const s of sessions.filter(x => x.status.startsWith('Completed'))) {
    for (const p of s.players) {
      const key = p.name.trim().toLowerCase();
      const row = map.get(key) ?? { name: p.name, sessions: 0, netCents: 0, buyInCents: 0 };
      row.sessions += 1;
      row.netCents += p.cashOutCents - p.buyInCents;
      row.buyInCents += p.buyInCents;
      map.set(key, row);
    }
  }
  return [...map.values()].sort((a, b) => b.netCents - a.netCents);
}
