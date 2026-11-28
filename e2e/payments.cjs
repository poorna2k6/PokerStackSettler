// Payments already made between players (partial or full) change the balances and the who-pays-whom list.
const { chromium, devices } = require('playwright');
const ok = (n, c, x = '') => console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? '  ' + x : ''));
const B = process.env.BASE || 'http://localhost:4174/';
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ ...devices['iPhone 13'] });
  await ctx.addInitScript(() => { try { localStorage.setItem('stacksettle_prefs_v1', JSON.stringify({ sound: false, view: 'list', confirmBuyIn: false })); } catch {} });
  const p = await ctx.newPage();
  const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto(B); await p.waitForTimeout(600);
  await p.click('text=Start fresh'); await p.waitForTimeout(500);
  await p.fill('input[aria-label="Chips per buy-in"]', '100'); await p.fill('input[aria-label="Real money per buy-in in dollars"]', '100');
  await p.click('.sheet button:has-text("Start the game")'); await p.waitForTimeout(600);
  for (const n of ['Ann', 'Bob', 'Cy']) { await p.fill('input[aria-label="New player name"]', n); await p.click('text=Add & next player'); await p.waitForTimeout(250); }
  await p.keyboard.press('Escape'); await p.waitForTimeout(400);
  const cash = p.locator('input[aria-label$="chips handed back"]');
  await cash.nth(0).fill('150'); await cash.nth(0).press('Tab'); await cash.nth(1).fill('70'); await cash.nth(1).press('Tab'); await cash.nth(2).fill('80'); await cash.nth(2).press('Tab'); await p.waitForTimeout(400);
  await p.click('button.new-btn.ghost'); await p.waitForTimeout(400); await p.click('.sheet button:has-text("Start sharing")'); await p.waitForTimeout(1200);
  const code = await p.evaluate(() => JSON.parse(localStorage.getItem('stacksettle_live_autosave_v1')).share.code);
  await p.keyboard.press('Escape'); await p.waitForTimeout(400);
  await p.click('button:has-text("End & settle")'); await p.waitForTimeout(400); await p.click('.sheet button:has-text("No extra expenses")'); await p.waitForTimeout(500);
  await p.click('.sheet button:has-text("End session")'); await p.waitForTimeout(1200);
  let t = await p.locator('body').innerText();
  ok('before: Bob pays Ann $30 and Cy pays Ann $20', /Bob pays Ann/.test(t) && /\$30\.00/.test(t) && /Cy pays Ann/.test(t));
  await p.click('button:has-text("Record a part payment")'); await p.waitForTimeout(500);
  ok('sheet offers the payments still to make', /Bob → Ann/.test(await p.locator('.sheet').innerText()));
  await p.click('.sheet button[aria-label^="Fill in: Bob pays Ann"]'); await p.waitForTimeout(300);
  await p.fill('input[aria-label="Amount paid in dollars"]', '12'); await p.waitForTimeout(200);
  const sum = await p.locator('.sheet').innerText();
  ok('sheet explains what is still to pay', /\$18\.00 still to pay/.test(sum), sum.match(/Bob paid Ann[^\n]*/)?.[0]);
  await p.click('.sheet button:has-text("Save payment")'); await p.waitForTimeout(900);
  t = await p.locator('body').innerText();
  ok('Bob now pays Ann only $18', /Bob pays Ann/.test(t) && /\$18\.00/.test(t) && !/Bob pays Ann\s*\$30/.test(t));
  ok('payments list shows Bob paid Ann $12', /Bob paid Ann/.test(t) && /\$12\.00/.test(t));
  // viewer
  const vc = await b.newContext({ ...devices['iPhone 13'] }); const v = await vc.newPage(); await v.goto(B + '#/v/' + code); await v.waitForTimeout(2000);
  const vt = await v.locator('body').innerText();
  ok('viewer shows the payment and the remaining $18', /Payments already made/i.test(vt) && /Bob paid Ann/.test(vt) && /\$18\.00/.test(vt));
  // full payment of the rest
  await p.click('button:has-text("Record a part payment")'); await p.waitForTimeout(500);
  await p.click('.sheet button[aria-label^="Fill in: Bob pays Ann"]'); await p.waitForTimeout(300);
  await p.click('.sheet button:has-text("Save payment")'); await p.waitForTimeout(900);
  t = await p.locator('body').innerText();
  ok('after Bob paid in full he no longer owes', !/Bob pays Ann/.test(t) && /Cy pays Ann/.test(t));
  // delete the first payment: Bob owes again
  await p.click('button[aria-label^="Delete the payment of $12.00"]'); await p.waitForTimeout(400);
  await p.click('.sheet button:has-text("Delete")'); await p.waitForTimeout(800);
  t = await p.locator('body').innerText();
  ok('deleting a payment puts the balance back ($12)', /Bob pays Ann/.test(t) && /\$12\.00/.test(t));
  // reload keeps payments
  await p.reload(); await p.waitForTimeout(800);
  await p.click('.tab:has-text("Settle")'); await p.waitForTimeout(500);
  t = await p.locator('body').innerText();
  ok('payments survive a reload', /Bob paid Ann/.test(t));
  // backup: download .txt, restore it from Settings: the payments must come back
  await p.click('.tab:has-text("Settle")'); await p.waitForTimeout(400);
  const [dl] = await Promise.all([p.waitForEvent('download'), p.click('button:has-text("Download .txt")')]);
  const path = await dl.path();
  await p.click('.tab:has-text("Settings")'); await p.waitForTimeout(400);
  await p.setInputFiles('input[type=file]', path); await p.waitForTimeout(600);
  const restoreBtn = p.locator('.sheet button:has-text("Restore"), button:has-text("Restore")');
  if (await restoreBtn.count()) { await restoreBtn.first().click(); await p.waitForTimeout(900); }
  await p.click('.tab:has-text("Settle")'); await p.waitForTimeout(600);
  t = await p.locator('body').innerText();
  ok('payments come back after restoring a .txt backup', /Bob paid Ann/.test(t) && /\$18\.00/.test(t), t.match(/Bob paid[^\n]*/)?.[0]);
  ok('no page errors', errs.length === 0, errs.join(';'));
  await b.close();
})();
