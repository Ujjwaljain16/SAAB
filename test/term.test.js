import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser } from './helpers/browser.js';
import { selectTargetTerm } from '../crawler.js';

let browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

function makeCurriculumDom(initialTerm = 'SEM 5 (Term 2)') {
  return `
  <html><body>
    <div class="me-cc-header__main">
      <button type="button" class="dropdown__title" id="termBtn" aria-haspopup="listbox">${initialTerm}</button>
      <ul id="termMenu" role="listbox" style="display:none;">
        <li class="dropdown__item" role="option" data-term="SEM 5 (Term 2)">SEM 5 (Term 2)</li>
        <li class="dropdown__item" role="option" data-term="SEM 4 (Term 1)">SEM 4 (Term 1)</li>
        <li class="dropdown__item" role="option" data-term="SEM 3 (Term 2)">SEM 3 (Term 2)</li>
      </ul>
    </div>
    <script>
      const btn = document.getElementById('termBtn');
      const menu = document.getElementById('termMenu');
      btn.addEventListener('click', () => {
        menu.style.display = menu.style.display === 'none' ? 'block' : 'none';
      });
      menu.querySelectorAll('[role="option"]').forEach((opt) => {
        opt.addEventListener('click', () => {
          btn.textContent = opt.dataset.term;
          menu.style.display = 'none';
        });
      });
    </script>
  </body></html>`;
}

test('selectTargetTerm switches active term when matching dropdown option exists and handles missing/no-op terms', async () => {
  const page = await browser.newPage();
  await page.setContent(makeCurriculumDom('SEM 5 (Term 2)'));

  // Blank term -> no-op
  const noop = await selectTargetTerm(page, '', { openWaitMs: 20, settleMs: 20 });
  assert.equal(noop.matched, true);
  assert.equal(noop.switched, false);
  assert.equal(noop.activeTerm, 'SEM 5 (Term 2)');

  // Partial match to another term -> clicks dropdown and switches
  const switched = await selectTargetTerm(page, 'SEM 4', { openWaitMs: 30, settleMs: 30 });
  assert.equal(switched.matched, true);
  assert.equal(switched.switched, true);
  assert.equal(switched.activeTerm, 'SEM 4 (Term 1)');

  // Already on SEM 4 -> no duplicate click needed
  const already = await selectTargetTerm(page, 'SEM 4', { openWaitMs: 20, settleMs: 20 });
  assert.equal(already.matched, true);
  assert.equal(already.switched, false);

  // Unknown term -> matched false + reports available terms cleanly
  const missing = await selectTargetTerm(page, 'SEM 99', { openWaitMs: 30, settleMs: 20 });
  assert.equal(missing.matched, false);
  assert.equal(missing.switched, false);
  assert.ok(missing.availableTerms.includes('SEM 5 (Term 2)'));

  await page.close();
});
