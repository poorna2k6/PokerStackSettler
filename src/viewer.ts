// Read-only live view of a shared table. It never loads or writes the device's own session, has no
// edit controls, and holds no host key: all it can do is poll GET /api/share.
import { h, openSheet, toast } from './dom';
import { openHandsSheet } from './hands';
import { drawSettlement, sharePicture } from './picture';
import { chipSummary, formatBuyInCount, formatCurrency, formatUnit, paidKey, paymentName, solve, type ChipSummary } from './engine';
import { makeHostKey } from './keys';
import { formatCode, normalizeCode, type PublicOffer, type SharedSnapshot } from './shared';
import { THEMES, loadTheme } from './storage';
import { MAX_SEATS, amountCol, avatar, chipStack, group, header, kpi, ovalTable } from './ui';

const POLL_MS = 3000;
const THEME_COLORS: Record<(typeof THEMES)[number], string> = { midnight: '#000000', felt: '#0a3d2a', ocean: '#06182c', light: '#f2f2f7' };

type Phase = 'loading' | 'ok' | 'offline' | 'unavailable' | 'gone' | 'invalid';

export function mountViewer(rawCode: string) {
  const code = normalizeCode(rawCode);
  const theme = loadTheme();
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLORS[theme]);
  document.title = 'Live table — StackSettle';

  const app = document.getElementById('app')!;
  let snap: SharedSnapshot | null = null;
  let rev = 0;
  let phase: Phase = code ? 'loading' : 'invalid';
  let updated = '';
  let failures = 0;
  let miss404 = 0;
  let goneRetries = 0;
  let clockSkew = 0; // server time minus this phone's time, from the response's Date header
  let goneReason: 'stopped' | 'expired_or_unknown' = 'expired_or_unknown';
  let timer: number | undefined;
  // The shared link opens on the oval table; the viewer can switch to the list. In memory only: a viewer
  // never writes anything to this device.
  let view: 'table' | 'list' = 'table';
  let statusEl: HTMLElement | null = null;
  let freshEl: HTMLElement | null = null;
  let chips: ChipSummary | null = null; // chip counts of a chip-count game (null for a plain dollar game)
  const chipsOf = (id: string) => chips?.lines.find(l => l.id === id);
  const chipsWord = (n: number) => `${n.toLocaleString('en-US')} chip${n === 1 ? '' : 's'}`;
  let claims: string[] = []; // "I paid" requests waiting for the host (from the server)
  let validUntil: number | undefined;
  let lastChangeAt = Date.now(); // when this page last saw the table change (drives the slower polling)

  // "That's me": remembered for this browser tab only (sessionStorage), never in the device's saved data.
  const ME_KEY = `viewer-me:${code ?? ''}`;
  const readMe = (): string | null => { try { return sessionStorage.getItem(ME_KEY); } catch { return null; } };
  const writeMe = (id: string | null) => { try { if (id) sessionStorage.setItem(ME_KEY, id); else sessionStorage.removeItem(ME_KEY); } catch { /* ignore */ } };
  // Optional: the viewer may ask to be remembered on this phone (their choice; stored only in this browser).
  const REMEMBER_KEY = `viewer-remember:${code ?? ''}`;
  const readRemember = (): string | null => { try { return localStorage.getItem(REMEMBER_KEY); } catch { return null; } };
  const writeRemember = (id: string | null) => { try { if (id) localStorage.setItem(REMEMBER_KEY, id); else localStorage.removeItem(REMEMBER_KEY); } catch { /* ignore */ } };
  let rememberWanted = readRemember() !== null;
  let meId: string | null = readMe() ?? readRemember();

  // Hand-over: the host may offer the table to a player. Accepting only sends a request; the host confirms.
  let offer: PublicOffer | undefined;
  const CLAIM_KEY = `viewer-claim:${code ?? ''}`;
  const readClaim = (): string | null => { try { return sessionStorage.getItem(CLAIM_KEY); } catch { return null; } };
  const writeClaim = (k: string | null) => { try { if (k) sessionStorage.setItem(CLAIM_KEY, k); else sessionStorage.removeItem(CLAIM_KEY); } catch { /* ignore */ } };
  const liveOffer = () => (offer && offer.expiresAt > Date.now() ? offer : undefined);

  async function acceptOffer() {
    try {
      const { key, hash } = await makeHostKey();
      const res = await fetch(`/api/share?code=${code}&action=claim`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ keyHash: hash })
      });
      if (res.status === 200) { writeClaim(key); toast('Sent — waiting for the host to confirm'); render(); return; }
      toast(res.status === 409 ? 'Someone else already accepted — wait for the host' : 'That offer is no longer open', 'error');
    } catch (e) {
      toast((e as Error).message || 'Could not reach the server', 'error');
    }
  }

  /** "I paid": only asks the host to confirm. Nothing changes for anyone until the host approves. */
  async function sendPaid(key: string) {
    if (!code) return;
    try {
      let res = await fetch(`/api/share?code=${code}&action=paid`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key }) });
      // the table was busy for a moment (another save at the same time): try again a couple of times
      for (let i = 0; i < 2 && res.status === 409; i++) {
        await new Promise(r => setTimeout(r, 400 * (i + 1)));
        res = await fetch(`/api/share?code=${code}&action=paid`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key }) });
      }
      if (res.status === 200) { if (!claims.includes(key)) claims = [...claims, key]; toast('Sent — the host will confirm'); render(); return; }
      toast(res.status === 429 ? 'Too many requests — try again later' : 'Could not send that', 'error');
    } catch {
      toast('Could not reach the server — try again', 'error');
    }
  }

  /** After each poll: has the host confirmed (or declined) the request this tab sent? */
  async function checkClaim() {
    const key = readClaim();
    if (!key || !code) return;
    const o = liveOffer();
    if (o && o.status === 'open') { writeClaim(null); toast('The host didn’t accept — you can try again', 'error'); render(); return; }
    if (o) return; // still waiting for the host
    try {
      const res = await fetch(`/api/share?code=${code}&action=verify`, { method: 'POST', headers: { 'x-host-key': key, 'content-type': 'application/json' }, body: '{}' });
      if (res.status === 200) {
        // the host confirmed: finish as the new host in the full app
        try { sessionStorage.setItem(`takeover:${code}`, key); } catch { /* ignore */ }
        writeClaim(null);
        history.replaceState(null, '', location.pathname);
        location.reload();
      } else if (res.status === 403 || res.status === 404) {
        writeClaim(null);
        toast('The hand-over did not happen', 'error');
        render();
      }
    } catch { /* offline: next poll */ }
  }

  function offerBanner(): Node | null {
    const o = liveOffer();
    if (!o || o.kind !== 'seat' || !snap) return null;
    const name = snap.players.find(p => p.id === o.playerId)?.name ?? 'a player';
    const mine = readClaim() !== null;
    if (o.status === 'claimed' || mine) {
      return h('div', { class: 'offer-card', attrs: { role: 'status' } },
        h('strong', { text: mine ? '⏳ Waiting for the host to confirm…' : `${name} accepted — waiting for the host.` }));
    }
    return h('div', { class: 'offer-card', attrs: { role: 'alert' } },
      h('strong', { text: `🎩 The host offered the table to ${name}.` }),
      h('div', { class: 'small muted', text: 'Only the host can change buy-ins and chips. If that’s you, accept — the host will confirm.' }),
      h('button', { class: 'btn primary slim', text: `I’m ${name.length > 18 ? `${name.slice(0, 17)}…` : name} — accept`, attrs: { 'aria-label': `I’m ${name} — accept` }, on: { click: () => { void acceptOffer(); } } }));
  }

  const leave = () => { history.replaceState(null, '', location.pathname); location.reload(); };

  function body(): Node[] {
    if (phase === 'invalid') {
      return [group(h('div', { class: 'row empty', attrs: { role: 'alert' } }, h('span', { text: 'That live-game code isn’t valid. Ask the host for the link again.' })))];
    }
    if (phase === 'gone') {
      const stopped = goneReason === 'stopped';
      return [
        group(h('div', { class: 'row empty', attrs: { role: 'alert' } }, h('span', {
          text: stopped ? 'The host stopped sharing this table.' : 'We can’t find this table. If you typed the code, check it. Otherwise the host may reconnect in a moment — this page keeps trying. If it doesn’t come back, ask the host for a new link.'
        }))),
        h('button', { class: 'btn tinted block slim', text: 'Try again', on: { click: () => { phase = 'loading'; miss404 = 0; render(); void poll(); } } })
      ];
    }
    if (phase === 'unavailable' && !snap) {
      return [group(h('div', { class: 'row empty', attrs: { role: 'alert' } }, h('span', { text: 'Live sharing isn’t working right now. Please tell the host.' })))];
    }
    if (!snap) {
      return [group(h('div', { class: 'row empty' }, h('span', { text: phase === 'offline' ? 'Can’t reach the server — retrying…' : 'Loading the table…' })))];
    }
    const a = solve(snap.players, snap.expenseCents, snap.defaultBuyIn, snap.bills ?? [], snap.round === true, snap.payments ?? []);
    chips = snap.chipsPerBuyIn ? chipSummary(snap.players, snap.defaultBuyIn, snap.chipsPerBuyIn, snap.expenseCents) : null;
    const out: Node[] = [
      h('div', { class: 'demo-card view-only' },
        h('div', { class: 'grow' }, h('strong', { text: '👀 View only' }), h('span', { class: 'small', text: ' — only the host can make changes' })))
    ];
    const ob = offerBanner();
    if (ob) out.push(ob);
    if (snap.note) out.push(h('div', { class: 'note-card', attrs: { role: 'status' } }, h('strong', { text: '📝 Note from the host' }), h('span', { class: 'pre', text: snap.note })));
    out.push(h('button', { class: 'btn tinted block slim', text: '🃏 New to poker? How hands rank', on: { click: openHandsSheet } }));
    out.push(h('div', { class: 'kpis' },
      kpi('Players', String(a.players.length)),
      kpi('Pot', formatCurrency(a.totalBuyInCents), chips ? `${chipsWord(chips.issued)} given out` : `${a.totalBuyInCount} buy-in${a.totalBuyInCount === 1 ? '' : 's'}`),
      chips
        ? kpi('Chips back', chipsWord(chips.returned + chips.rakeChips), chips.diff === 0 ? 'Balanced ✓' : `${chips.diff > 0 ? '+' : '−'}${Math.abs(chips.diff).toLocaleString('en-US')} chips`, chips.diff === 0 ? 'good' : 'warn')
        : kpi('Chips out', formatCurrency(a.totalAccountedCents), a.isBalanced ? 'Balanced ✓' : formatCurrency(a.discrepancyCents, true), a.isBalanced ? 'good' : 'warn')));

    const seg = h('div', { class: 'segmented', attrs: { role: 'tablist', 'aria-label': 'Player view' } },
      ...(['table', 'list'] as const).map(m => h('button', {
        text: m === 'table' ? 'Table' : 'List', class: view === m ? 'on' : '',
        attrs: { role: 'tab', 'aria-selected': view === m },
        on: { click: () => { view = m; render(); } }
      })));
    out.push(meCard(a));
    out.push(h('div', { class: 'players-head' },
      h('span', { class: 'section-inline', text: `Players · ${formatUnit(snap.defaultBuyIn)}/buy-in`, attrs: { role: 'heading', 'aria-level': 2 } }), seg));

    const tooMany = a.players.length > MAX_SEATS;
    if (a.players.length === 0) {
      out.push(group(h('div', { class: 'row empty' }, h('span', { text: 'No players at the table yet.' }))));
    } else if (view === 'table' && !tooMany) {
      out.push(ovalTable({
        a,
        label: p => `${p.name}: ${formatBuyInCount(p.buyInCount)} in, chips ${formatCurrency(p.cashOutCents)}, net ${formatCurrency(p.netCents, true)}. Tap for details.`,
        onSeat: p => openSeatDetails({ ...p, chipsGiven: chipsOf(p.id)?.issued, chipsBack: chipsOf(p.id)?.returned }, snap!.defaultBuyIn),
        note: p => `${formatBuyInCount(p.buyInCount)} · ${formatCurrency(p.buyInCents)}`,
        hint: 'Tap a seat for details',
        highlightId: meId ?? undefined
      }));
    } else {
      if (view === 'table' && tooMany) out.push(h('div', { class: 'foot', text: `Table view fits up to ${MAX_SEATS} players — showing the list instead.` }));
      out.push(group(...a.players.map((p, i) => h('div', { class: `row player view-row ${p.id === meId ? 'me' : ''}` },
        h('div', { class: 'player-top' },
          avatar(i, p.name),
          h('div', { class: 'player-name' }, h('span', { class: 'player-name-text', text: p.name })),
          chipStack(p.buyInCount),
          h('span', { class: `net mono ${p.netCents > 0 ? 'good' : p.netCents < 0 ? 'bad' : 'muted'}`, text: formatCurrency(p.netCents, true) })),
        h('div', { class: 'view-meta mono' },
          h('span', { text: `In: ${formatBuyInCount(p.buyInCount)} · ${formatCurrency(p.buyInCents)}` }),
          h('span', { text: chipsOf(p.id) ? `Back: ${chipsWord(chipsOf(p.id)!.returned)} = ${formatCurrency(p.cashOutCents)}` : `Chips: ${formatCurrency(p.cashOutCents)}` }))))));
    }

    if (a.expenseCents > 0) {
      out.push(group(h('div', { class: 'row banner' }, h('span', { class: 'muted', text: 'Rake / expense' }), h('strong', { class: 'mono', text: formatCurrency(a.expenseCents) }))));
    }

    if (a.billsTotalCents > 0) {
      const nameOf = (b: { payerId?: string; guest?: string }) => (b.payerId && a.players.find(p => p.id === b.payerId)?.name) || b.guest || 'Someone else';
      out.push(header('Extra expenses', formatCurrency(a.billsTotalCents)));
      out.push(group(...(snap.bills ?? []).map(b => h('div', { class: 'row' },
        h('span', { class: 'grow' }, h('strong', { text: b.label }), h('div', { class: 'muted small', text: `paid by ${nameOf(b)} · ${b.sharedBy?.length ? `shared by ${b.sharedBy.length}` : 'shared by everyone'}` })),
        h('span', { class: 'mono', text: formatCurrency(b.cents) })))));
    }

    if (a.players.length >= 2 && a.isBalanced) {
      out.push(header(snap.isEnded ? 'Who pays whom' : 'Payments if settled now', a.transfers.length ? `${a.transfers.length} transfer${a.transfers.length === 1 ? '' : 's'}` : ''));
      out.push(a.transfers.length === 0
        ? group(h('div', { class: 'row empty' }, h('span', { text: (snap.payments ?? []).length ? 'Everything is paid up 🎉' : 'No payments needed 🎉' })))
        : group(...a.transfers.map(t => {
            const paid = Boolean(snap!.paid[paidKey(t.id, t.amountCents)]);
            return h('div', { class: `row transfer ${paid ? 'paid' : ''}` },
              h('span', { class: `check ${paid ? 'on' : ''}`, text: '✓', attrs: { 'aria-hidden': 'true' } }),
              h('span', { class: 'who' }, h('span', { class: 'bad', text: t.fromName }), h('span', { class: 'muted', text: ' pays ' }),
                h('span', { class: t.isHouse ? 'house' : 'good', text: t.toName }),
                paid ? h('span', { class: 'muted small', text: ' (paid)' }) : null),
              h('span', { class: 'mono amt', text: formatCurrency(t.amountCents) }));
          })));
    } else if (a.players.length >= 2) {
      out.push(group(h('div', { class: 'row banner info' }, h('span', { text: 'The host is still entering chips — payments appear once the table balances.' }))));
    }
    if ((snap.payments ?? []).length) {
      out.push(header('Payments already made', formatCurrency((snap.payments ?? []).reduce((x, p) => x + p.cents, 0))));
      out.push(group(...(snap.payments ?? []).map(p => h('div', { class: 'row' },
        h('span', { class: 'grow', text: `${paymentName(a, p.fromId)} paid ${paymentName(a, p.toId)}` }),
        h('span', { class: 'mono', text: formatCurrency(p.cents) })))));
    }
    if (a.players.length >= 2) {
      out.push(header('Standings'));
      out.push(group(...[...a.players].sort((x, y) => y.netCents - x.netCents).map((p, i) =>
        h('div', { class: `row standing ${i === 0 && p.netCents > 0 ? 'gold' : ''} ${p.id === meId ? 'me' : ''}` },
          h('span', { class: 'rank', text: i === 0 && p.netCents > 0 ? '🏆' : String(i + 1) }),
          h('span', { class: 'grow' }, p.name, h('span', { class: 'muted small mono', text: ` · ${formatBuyInCount(p.buyInCount)}` })),
          amountCol(p.netCents, a.billsTotalCents > 0 ? p.finalCents : undefined)))));
      if (a.guests.length) out.push(group(...a.guests.map(g => h('div', { class: 'row standing' }, h('span', { class: 'rank', text: '🍕' }), h('span', { class: 'grow', text: `${g.name} (not playing)` }), h('span', { class: `mono ${g.finalCents > 0 ? 'good' : g.finalCents < 0 ? 'bad' : 'muted'}`, text: formatCurrency(g.finalCents, true) })))));
    }
    const recent = (snap.log ?? []).slice(-8).reverse();
    if (recent.length) {
      out.push(header('Recent activity'));
      out.push(group(...recent.map(e => h('div', { class: 'row' },
        h('span', { class: 'grow small', text: e.m }),
        h('span', { class: 'muted small mono', text: ago(Date.now() - e.t) })))));
    }
    if (a.players.length >= 2 && a.isBalanced) {
      out.push(h('button', { class: 'btn tinted block', text: '🖼️ Save as picture', on: { click: () => sharePicture(drawSettlement(snap!.name, a, k => Boolean(snap!.paid[k])), 'settlement.png', snap!.name) } }));
    }
    return out;
  }

  function meCard(a: ReturnType<typeof solve>): Node {
    const me = a.players.find(p => p.id === meId);
    if (!me) {
      return h('button', { class: 'btn tinted block slim', text: '👤 That’s me — pick your name', on: { click: pickMe } });
    }
    const lines: Node[] = [];
    if (a.players.length >= 2 && a.isBalanced) {
      for (const t of a.transfers) {
        const paid = Boolean(snap!.paid[paidKey(t.id, t.amountCents)]);
        if (t.fromId === me.id) lines.push(h('div', { class: 'me-line' }, h('span', { class: 'bad', text: `You pay ${t.toName}` }), h('strong', { class: 'mono', text: `${formatCurrency(t.amountCents)}${paid ? ' ✓' : ''}` }),
          h('button', { class: 'link', text: 'Copy', attrs: { 'aria-label': `Copy ${(t.amountCents / 100).toFixed(2)}` }, on: { click: async () => { try { await navigator.clipboard.writeText((t.amountCents / 100).toFixed(2)); toast('Amount copied'); } catch { toast('Could not copy', 'error'); } } } }),
          ...(paid ? [] : claims.includes(paidKey(t.id, t.amountCents))
            ? [h('span', { class: 'muted small', text: '⏳ waiting for the host', attrs: { role: 'status' } })]
            : [h('button', { class: 'btn tinted slim', text: 'I paid', attrs: { 'aria-label': `I paid ${t.toName} ${formatCurrency(t.amountCents)}` }, on: { click: () => { void sendPaid(paidKey(t.id, t.amountCents)); } } })])));
        else if (t.toId === me.id) lines.push(h('div', { class: 'me-line' }, h('span', { class: 'good', text: `${t.fromName} pays you` }), h('strong', { class: 'mono', text: `${formatCurrency(t.amountCents)}${paid ? ' ✓' : ''}` })));
      }
      if (lines.length === 0) lines.push(h('div', { class: 'me-line muted', text: 'You don’t owe or receive anything.' }));
    } else {
      lines.push(h('div', { class: 'me-line muted', text: 'Your payments appear here once the table balances.' }));
    }
    if (a.billsTotalCents > 0) lines.unshift(h('div', { class: 'me-line muted small', text: `Poker ${formatCurrency(me.netCents, true)} · Expenses ${formatCurrency(me.paidCents - me.shareCents, true)} · Final ${formatCurrency(me.finalCents, true)}` }));
    return h('div', { class: 'me-card' },
      h('div', { class: 'me-head' },
        h('strong', { text: `You: ${me.name}` }),
        h('span', { class: `mono ${me.netCents > 0 ? 'good' : me.netCents < 0 ? 'bad' : 'muted'}`, text: formatCurrency(me.netCents, true) }),
        h('button', { class: 'link', text: 'Not you?', on: { click: pickMe } })),
      ...lines);
  }

  function pickMe() {
    if (!snap) return;
    const players = snap.players;
    openSheet('Which player are you?', close => h('div', { class: 'sheet-body' },
      h('p', { class: 'muted small', text: 'We’ll highlight your seat and show what you pay or receive. Only saved in this browser tab.' }),
      group(...players.map(p => h('button', { class: 'row action', on: { click: () => { writeMe(p.id); if (rememberWanted) writeRemember(p.id); meId = p.id; close(); render(); } } },
        h('span', { class: 'grow', text: p.name })))),
      h('label', { class: 'row field' }, h('span', { text: 'Remember me on this phone' }),
        h('input', { attrs: { type: 'checkbox', 'aria-label': 'Remember me on this phone', checked: rememberWanted }, on: { change: e => { rememberWanted = (e.target as HTMLInputElement).checked; if (!rememberWanted) writeRemember(null); else if (meId) writeRemember(meId); } } })),
      ...(meId ? [h('button', { class: 'btn plain block', text: 'Clear', on: { click: () => { writeMe(null); writeRemember(null); meId = null; close(); render(); } } })] : []),
      h('button', { class: 'btn plain block', text: 'Cancel', on: { click: close } })));
  }

  function openSeatDetails(p: { name: string; buyInCount: number; buyInCents: number; cashOutCents: number; netCents: number; chipsGiven?: number; chipsBack?: number }, unit: number) {
    openSheet(p.name, close => h('div', { class: 'sheet-body' },
      group(
        h('div', { class: 'row' }, h('span', { class: 'muted', text: 'Buy-ins' }), h('strong', { class: 'mono grow right', text: `${formatBuyInCount(p.buyInCount)} (${formatUnit(unit)} each)` })),
        h('div', { class: 'row' }, h('span', { class: 'muted', text: 'Total in' }), h('strong', { class: 'mono grow right', text: formatCurrency(p.buyInCents) })),
        ...(p.chipsGiven !== undefined ? [h('div', { class: 'row' }, h('span', { class: 'muted', text: 'Chips given' }), h('strong', { class: 'mono grow right', text: chipsWord(p.chipsGiven) }))] : []),
        h('div', { class: 'row' }, h('span', { class: 'muted', text: p.chipsBack !== undefined ? 'Chips handed back' : 'Chips' }), h('strong', { class: 'mono grow right', text: p.chipsBack !== undefined ? `${chipsWord(p.chipsBack)} = ${formatCurrency(p.cashOutCents)}` : formatCurrency(p.cashOutCents) })),
        h('div', { class: 'row' }, h('span', { class: 'muted', text: 'Net' }),
          h('strong', { class: `mono grow right ${p.netCents > 0 ? 'good' : p.netCents < 0 ? 'bad' : 'muted'}`, text: formatCurrency(p.netCents, true) }))),
      h('p', { class: 'muted small', text: 'View only — the host updates these numbers.' }),
      h('button', { class: 'btn primary block', text: 'Close', on: { click: close } })));
  }

  const ago = (ms: number) => {
    const m = Math.floor(ms / 60000);
    return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ${m % 60} min ago`;
  };
  /** "Host updated 3 min ago" — and a nudge when nothing has changed for a while; plus how long the link lasts. */
  const freshText = () => {
    if (!snap) return '';
    const quiet = Date.now() + clockSkew - snap.updatedAt; // the host's time is compared with the SERVER's clock, not this phone's
    const until = validUntil ? ` · link valid until ${new Date(validUntil).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}` : '';
    return `Host updated ${ago(quiet)}${quiet > 10 * 60000 && !snap.isEnded ? ' — the host may be away' : ''}${until}`;
  };

  const statusText = () =>
    phase === 'invalid' ? 'Invalid code' :
    phase === 'ok' ? `● Live · updated ${updated}` :
    phase === 'offline' ? '○ Reconnecting…' :
    phase === 'unavailable' ? '⚠️ Sharing unavailable' :
    phase === 'gone' ? (goneReason === 'stopped' ? 'Stopped' : 'Expired') : '';

  function render() {
    const lost = phase === 'gone';
    const pill = !snap ? null : h('span', { class: `pill ${lost ? 'amber' : snap.isEnded ? 'amber' : 'green'}`, text: lost ? (goneReason === 'stopped' ? 'Stopped' : 'Not found') : snap.isEnded ? 'Settled' : 'Live' });
    app.replaceChildren(
      h('main', { class: 'scroll' },
        h('div', { class: 'large-title' }, h('h1', { text: 'Live table' }), pill),
        h('div', { class: 'subtitle wrap', text: snap?.name ?? (code ? `Code ${formatCode(code)}` : '') }),
        snap ? (freshEl = h('div', { class: 'subtitle fresh', text: freshText(), attrs: { role: 'status' } })) : null,
        h('div', { class: 'view' }, ...body())),
      h('nav', { class: 'tabbar viewer-bar', attrs: { 'aria-label': 'Live view' } },
        (statusEl = h('span', { class: `viewer-status ${phase}`, text: statusText(), attrs: { role: 'status', 'aria-live': 'polite' } })),
        h('button', { class: 'link', text: 'Refresh', attrs: { 'aria-label': 'Refresh now' }, on: { click: () => { failures = 0; if (phase === 'gone') { phase = 'loading'; miss404 = 1; } void poll(); toast('Refreshing…'); } } }),
        h('button', { class: 'link', text: 'Leave', attrs: { 'aria-label': 'Leave live view' }, on: { click: leave } })));
  }

  /** Small in-page notices when something important happens while the page is open. */
  function alertChanges(a: SharedSnapshot, b: SharedSnapshot) {
    if (!a.isEnded && b.isEnded) toast('The host settled the game');
    else if (a.isEnded && !b.isEnded) toast('The host reopened the game');
    else if (b.isEnded) {
      const was = Object.keys(a.paid).length;
      const now = Object.keys(b.paid).length;
      if (now > was) toast('A payment was marked paid ✓');
    }
  }

  async function poll() {
    clearTimeout(timer);
    if (!code || phase === 'gone') return;
    let next = POLL_MS;
    try {
      const res = await fetch(`/api/share?code=${code}${rev ? `&since=${rev}` : ''}`, { cache: 'no-store' });
      if (res.status === 404) {
        // A single 404 can be a hiccup in the backend; only believe it when it repeats.
        const body = (await res.json().catch(() => ({}))) as { reason?: string };
        goneReason = body.reason === 'stopped' ? 'stopped' : 'expired_or_unknown';
        rev = 0; // a table that comes back may restart its revision numbers: ask for the full table again
        miss404 += 1;
        if (miss404 >= 2) {
          phase = 'gone'; render();
          // not stopped on purpose: the host's phone may put it back, so keep checking slowly
          if (goneReason !== 'stopped' && document.visibilityState === 'visible') {
            goneRetries += 1;
            timer = window.setTimeout(() => { phase = 'loading'; miss404 = 1; void poll(); }, Math.min(120000, 15000 * goneRetries));
          }
          return;
        }
        throw new Error('miss');
      }
      if (res.status === 503) { phase = 'unavailable'; render(); timer = window.setTimeout(poll, 30000); return; }
      if (res.status === 429) { throw new Error('rate'); }
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as { unchanged?: boolean; rev: number; snapshot?: SharedSnapshot; offer?: PublicOffer; expiresAt?: number; claims?: string[] };
      failures = 0;
      miss404 = 0;
      goneRetries = 0;
      const changed = (!data.unchanged && !!data.snapshot) || phase !== 'ok';
      if (data.expiresAt) validUntil = data.expiresAt;
      const serverDate = Date.parse(res.headers.get('date') ?? '');
      if (Number.isFinite(serverDate)) clockSkew = serverDate - Date.now();
      if (!data.unchanged) claims = Array.isArray(data.claims) ? data.claims : [];
      if (!data.unchanged && data.snapshot) {
        const before = snap;
        snap = data.snapshot; rev = data.rev; offer = data.offer;
        lastChangeAt = Date.now();
        if (before) alertChanges(before, snap);
      }
      phase = 'ok';
      updated = new Date().toTimeString().slice(0, 8);
      // An offer that has run out must disappear even though nothing else changed.
      const lapsed = !!offer && offer.expiresAt <= Date.now();
      if (lapsed) offer = undefined;
      // Only rebuild the page when something changed, so keyboard focus and open sheets are not disturbed.
      if (changed || lapsed) render();
      void checkClaim();
      if (!changed && !lapsed && statusEl) { statusEl.textContent = statusText(); statusEl.className = `viewer-status ${phase}`; }
      if (freshEl) freshEl.textContent = freshText();
      // a table nobody has touched for 5 minutes does not need a check every 3 seconds
      if (Date.now() - lastChangeAt > 5 * 60000) next = 10000;
    } catch (e) {
      failures += 1;
      phase = 'offline';
      next = (e as Error).message === 'miss' ? 2000 : Math.min(30000, POLL_MS * 2 ** Math.min(failures, 4)) * ((e as Error).message === 'rate' ? 3 : 1);
      render();
    }
    if (document.visibilityState === 'visible') timer = window.setTimeout(poll, next);
  }

  document.addEventListener('visibilitychange', () => {
    clearTimeout(timer);
    if (document.visibilityState !== 'visible') return;
    // coming back to the page: also try again if the table was missing (it may have been restored meanwhile)
    if (phase === 'gone' && goneReason !== 'stopped') { phase = 'loading'; miss404 = 1; }
    void poll();
  });
  window.addEventListener('online', () => { failures = 0; void poll(); });

  render();
  if (code) void poll();
}
