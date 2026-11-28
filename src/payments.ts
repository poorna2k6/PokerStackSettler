// "Record a payment": money one person already handed to another, in part or in full.
import { h, haptic, openSheet, confirmSheet, toast } from './dom';
import { formatCurrency, paymentCounts, paymentName, paidKey, toCents } from './engine';
import { addPayment, audit, removePayment, state } from './state';
import { group } from './ui';

const HOUSE = '__house_expense__';

/** Opens the form. `pre` fills in a payment that is still to be made (tap one of the suggestions, then change the amount if it was only part). */
export function openPaymentSheet(pre?: { fromId: string; toId: string; cents: number }) {
  if (document.querySelector('.sheet[aria-label="Record a payment"]')) return;
  openSheet('Record a payment', close => {
    const a = audit();
    const people = [
      ...a.players.map(p => ({ id: p.id, name: p.name })),
      ...a.guests.map(g => ({ id: g.id, name: `${g.name} (not playing)` })),
      ...(a.transfers.some(t => t.isHouse) ? [{ id: HOUSE, name: 'House' }] : [])
    ];
    let from = pre?.fromId ?? '';
    let to = pre?.toId ?? '';
    const amount = h('input', { attrs: { type: 'text', inputmode: 'decimal', placeholder: '0.00', autocomplete: 'off', 'aria-label': 'Amount paid in dollars' } });
    amount.value = pre ? (pre.cents / 100).toFixed(2) : '';
    const error = h('p', { class: 'bad small', attrs: { role: 'alert' } });
    const summary = h('p', { class: 'paid-by small', attrs: { 'aria-live': 'polite' } });
    const fromRow = h('div', { class: 'seg-row wrap', attrs: { role: 'radiogroup', 'aria-label': 'Who paid' } });
    const toRow = h('div', { class: 'seg-row wrap', attrs: { role: 'radiogroup', 'aria-label': 'Who received it' } });
    const keep = (box: HTMLElement, redraw: () => void) => {
      const i = [...box.children].indexOf(document.activeElement as Element);
      redraw();
      if (i >= 0) (box.children[i] as HTMLElement | undefined)?.focus();
    };
    const chipRow = (box: HTMLElement, current: () => string, set: (id: string) => void, skip: () => string) => {
      const draw = () => box.replaceChildren(...people.filter(p => p.id !== skip()).map(p => {
        const on = current() === p.id;
        return h('button', { class: `chip ${on ? 'on' : ''}`, text: `${on ? '✓ ' : ''}${p.name}`, attrs: { role: 'radio', 'aria-checked': on }, on: { click: () => { set(p.id); redrawAll(); } } });
      }));
      return () => keep(box, draw);
    };
    const drawFrom = chipRow(fromRow, () => from, id => { from = id; if (to === id) to = ''; }, () => '');
    const drawTo = chipRow(toRow, () => to, id => { to = id; }, () => from);
    const drawSummary = () => {
      error.textContent = '';
      const cents = toCents(amount.value);
      const t = a.transfers.find(x => x.fromId === from && x.toId === to);
      const back = a.transfers.find(x => x.fromId === to && x.toId === from);
      summary.textContent = !from || !to
        ? 'Pick who paid and who received it.'
        : `${paymentName(a, from)} paid ${paymentName(a, to)} ${cents > 0 ? formatCurrency(cents) : '…'}${
          t ? ` · they owed ${formatCurrency(t.amountCents)}${cents > 0 && cents < t.amountCents ? ` — ${formatCurrency(t.amountCents - cents)} still to pay` : cents === t.amountCents ? ' — fully paid ✓' : cents > t.amountCents ? ` — ${formatCurrency(cents - t.amountCents)} MORE than they owed, so ${paymentName(a, to)} will owe it back` : ''}`
          : cents > 0 ? ` · ${paymentName(a, from)} didn’t owe ${paymentName(a, to)} anything${back ? ' (it is the other way round)' : ''}, so this changes who owes whom` : ''}`;
    };
    function redrawAll() { drawFrom(); drawTo(); drawSummary(); }
    amount.addEventListener('input', drawSummary);
    // transfers already ticked as paid are not "still to pay"
    const open = a.transfers.filter(t => !state.session.paid[paidKey(t.id, t.amountCents)]);
    const suggestions = open.length === 0 ? [] : open.slice(0, 12).map(t => h('button', {
      class: 'row action', attrs: { 'aria-label': `Fill in: ${t.fromName} pays ${t.toName} ${formatCurrency(t.amountCents)}` },
      on: { click: () => { from = t.fromId; to = t.toId; amount.value = (t.amountCents / 100).toFixed(2); redrawAll(); amount.focus(); } }
    }, h('span', { class: 'grow', text: `${t.fromName} → ${t.toName}` }), h('span', { class: 'mono', text: formatCurrency(t.amountCents) })));
    const submit = () => {
      const err = addPayment(from, to, toCents(amount.value));
      if (err) { error.textContent = err; return; }
      haptic();
      toast('Payment recorded');
      close();
    };
    amount.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
    redrawAll();
    // the keyboard must not cover the choices: start on the first person, not on the amount
    requestAnimationFrame(() => (fromRow.firstElementChild as HTMLElement | null)?.focus({ preventScroll: true }));
    return h('div', { class: 'sheet-body' },
      h('p', { class: 'muted small', text: 'Use this when someone paid only PART of what they owed, or paid someone other than the person listed. If a listed payment was paid in full, just tap it on the Settle tab instead. Don’t do both.' }),
      ...(suggestions.length ? [h('div', { class: 'section-title' }, h('span', { text: 'Still to pay — tap to fill in' })), group(...suggestions)] : []),
      h('div', { class: 'section-title' }, h('span', { text: 'Who paid?' })), fromRow,
      h('div', { class: 'section-title' }, h('span', { text: 'Who received it?' })), toRow,
      group(h('label', { class: 'row field' }, h('span', { text: 'Amount ($)' }), amount)),
      summary, error,
      h('button', { class: 'btn primary block', text: 'Save payment', on: { click: submit } }),
      h('button', { class: 'btn plain block', text: 'Cancel', on: { click: close } }));
  });
}

/** The list of payments already made, with a way to take a mistake back. */
export function paymentList(): HTMLElement | null {
  const a = audit();
  const list = state.session.payments ?? [];
  if (list.length === 0) return null;
  return group(...list.map(p => h('div', { class: 'row' },
    h('span', { class: 'grow' },
      h('strong', { text: `${paymentName(a, p.fromId)} paid ${paymentName(a, p.toId)}` }),
      paymentCounts(a, p)
        ? h('div', { class: 'muted small', text: p.t ? new Date(p.t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '' })
        : h('div', { class: 'bad small', text: '⚠️ Does not count: that person or the house cut is no longer in this game. Delete it.' })),
    h('span', { class: 'mono', text: formatCurrency(p.cents) }),
    h('button', { class: 'icon-btn small', text: '✕', attrs: { 'aria-label': `Delete the payment of ${formatCurrency(p.cents)} from ${paymentName(a, p.fromId)} to ${paymentName(a, p.toId)}` },
      on: { click: () => confirmSheet({ title: 'Delete this payment?', message: `${paymentName(a, p.fromId)} → ${paymentName(a, p.toId)} · ${formatCurrency(p.cents)}\n\nThe balances go back to what they were before it.`, confirmLabel: 'Delete', destructive: true, onConfirm: () => removePayment(p.id) }) } })
  )));
}
