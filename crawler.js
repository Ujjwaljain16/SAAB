import { SEL, TARGET_SUBJECTS } from './config.js';
import { normalizeScalerUrl } from './scaler_url.js';
import fs from 'fs';
import crypto from 'crypto';
import { dataPath, envNumber } from './paths.js';
import { snapshotPage } from './page_utils.js';

const CURRICULUM_CACHE_PATH = dataPath('curriculum-cache.json');
const CURRICULUM_CACHE_TTL_MS = envNumber('CURRICULUM_CACHE_TTL_MS', 2 * 60 * 1000); // default 2 min so new/changed questions show up quickly

export function parseProgressCount(text) {
  if (!text) return null;
  const match = text.replace(/\s+/g, ' ').trim().match(/(\d+)\s*\/\s*(\d+)/);
  if (!match) return null;

  const completed = Number(match[1]);
  const total = Number(match[2]);
  if (Number.isNaN(completed) || Number.isNaN(total)) return null;

  return { completed, total };
}

function makeCurriculumCacheKey(term, subjects) {
  const payload = JSON.stringify({ term, subjects });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function readCurriculumCache() {
  try {
    if (!fs.existsSync(CURRICULUM_CACHE_PATH)) return null;
    const raw = fs.readFileSync(CURRICULUM_CACHE_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.queue) || typeof parsed.updatedAt !== 'string') return null;

    const age = Date.now() - new Date(parsed.updatedAt).getTime();
    if (!Number.isFinite(age) || age > CURRICULUM_CACHE_TTL_MS) return null;

    return parsed;
  } catch {
    return null;
  }
}

function writeCurriculumCache(term, subjects, queue) {
  if (!queue || queue.length === 0) return;
  try {
    const payload = {
      version: 1,
      cacheKey: makeCurriculumCacheKey(term, subjects),
      updatedAt: new Date().toISOString(),
      term,
      subjects,
      queue
    };
    const tmp = CURRICULUM_CACHE_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
    fs.renameSync(tmp, CURRICULUM_CACHE_PATH);
  } catch {}
}

const TERM_TITLE_SEL = '.dropdown__title, .me-cc-header__main, [class*="term-title"], [data-testid*="term"]';
const TERM_TRIGGER_SEL = '.dropdown__title, .dropdown, [class*="term-selector"], [aria-haspopup="listbox"], button:has-text("SEM"), button:has-text("Term")';
const TERM_OPTION_SEL = '.dropdown__item, [role="option"], .dropdown-menu li, .dropdown-menu a, [class*="dropdown"] li, [class*="dropdown"] button';

/**
 * Selects a specific academic term on Scaler's Core Curriculum dashboard if requested
 * via `--term="..."` or `TARGET_TERM` env var. No-op when `targetTerm` is blank or already active.
 */
export async function selectTargetTerm(page, targetTerm = '', opts = {}) {
  const query = String(targetTerm || '').replace(/\s+/g, ' ').trim();
  const readActive = async () => page.evaluate((sel) => {
    const el = document.querySelector(sel);
    return (el?.innerText || '').trim().replace(/\s+/g, ' ');
  }, TERM_TITLE_SEL).catch(() => 'Current Term');

  const initialTerm = await readActive();
  if (!query) {
    return { matched: true, switched: false, activeTerm: initialTerm, availableTerms: [] };
  }

  const qLower = query.toLowerCase();
  if (initialTerm && initialTerm.toLowerCase().includes(qLower)) {
    return { matched: true, switched: false, activeTerm: initialTerm, availableTerms: [] };
  }

  // Open term switcher dropdown
  const trigger = page.locator(TERM_TRIGGER_SEL).first();
  if (!(await trigger.isVisible({ timeout: 2500 }).catch(() => false))) {
    return { matched: false, switched: false, activeTerm: initialTerm, availableTerms: [] };
  }
  await trigger.click().catch(() => {});
  await page.waitForTimeout(opts.openWaitMs ?? 400);

  const optionTexts = await page.evaluate((optSel) => {
    const els = Array.from(document.querySelectorAll(optSel));
    return els.map((el, idx) => ({
      idx,
      text: (el.innerText || '').replace(/\s+/g, ' ').trim(),
      visible: el.offsetParent !== null
    })).filter((o) => o.text && o.visible);
  }, TERM_OPTION_SEL).catch(() => []);

  const exact = optionTexts.find((o) => o.text.toLowerCase() === qLower);
  const partial = optionTexts.find((o) => o.text.toLowerCase().includes(qLower));
  const chosen = exact || partial;

  if (!chosen) {
    await page.keyboard.press('Escape').catch(() => {});
    return {
      matched: false,
      switched: false,
      activeTerm: initialTerm,
      availableTerms: optionTexts.map((o) => o.text)
    };
  }

  await page.evaluate(({ optSel, targetIdx }) => {
    const el = document.querySelectorAll(optSel)[targetIdx];
    if (el) el.click();
  }, { optSel: TERM_OPTION_SEL, targetIdx: chosen.idx }).catch(() => {});

  await page.waitForTimeout(opts.settleMs ?? 1500);
  const updatedTerm = await readActive();
  return {
    matched: true,
    switched: true,
    activeTerm: updatedTerm || chosen.text,
    availableTerms: optionTexts.map((o) => o.text)
  };
}

export async function getQueue(page, options = {}) {
  if (!page.url().includes('/core-curriculum')) {
    console.log('Navigating to Scaler Core Curriculum dashboard...');
    await page.goto(normalizeScalerUrl('https://www.scaler.com/academy/mentee-dashboard/core-curriculum/'), { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(async () => {
      await page.goto(normalizeScalerUrl('https://www.scaler.com/academy/mentee-dashboard/core-curriculum/'), { waitUntil: 'commit', timeout: 45000 });
    });
  }
  await page.waitForTimeout(2000);

  const requestedTerm = (options.term ?? process.argv.find((a) => a.startsWith('--term='))?.split('=').slice(1).join('=') ?? process.env.TARGET_TERM ?? '').trim();
  const termResult = await selectTargetTerm(page, requestedTerm);
  if (requestedTerm && termResult.switched) {
    console.log(`[Crawler] Switched academic term to: "${termResult.activeTerm}"`);
  } else if (requestedTerm && !termResult.matched) {
    console.warn(`[Crawler] ⚠️ Requested term "${requestedTerm}" not found (active: "${termResult.activeTerm}").${termResult.availableTerms.length ? ` Available: ${termResult.availableTerms.join(', ')}` : ''}`);
  }

  // Detect current active term
  const activeTerm = termResult.activeTerm || 'Current Term';

  console.log(`\n============================================================`);
  console.log(`Academic Term: ${activeTerm || 'Active Term'}`);
  console.log(`============================================================`);

  // Auto-discover all subjects in the active term
  const discoveredSubjects = await page.evaluate(() => {
    const anchors = Array.from(document.querySelectorAll('a[href*="/core-curriculum/m/"][href*="/classes"]'));
    const seen = new Set();
    const list = [];
    for (const a of anchors) {
      const href = a.getAttribute('href') || '';
      const text = (a.innerText || '').trim().replace(/\s+/g, ' ');
      if (text && !seen.has(href)) {
        seen.add(href);
        const cleanName = text.replace(/^SUBJECT\s*-\s*\d+\s*/i, '').trim();
        list.push({
          name: cleanName || text,
          fullName: text,
          url: href.startsWith('http') ? href : `https://www.scaler.com${href}`
        });
      }
    }
    return list;
  });

  if (discoveredSubjects.length === 0) {
    console.log('No subjects found in core curriculum. Checking if already on classes list...');
    await snapshotPage(page, 'no-subjects-found');
  }

  // Filter subjects if user defined TARGET_SUBJECTS in .env
  let targetSubjects = discoveredSubjects;
  if (TARGET_SUBJECTS.length > 0) {
    targetSubjects = discoveredSubjects.filter(sub =>
      TARGET_SUBJECTS.some(t => new RegExp(t, 'i').test(sub.name) || new RegExp(t, 'i').test(sub.fullName))
    );
    console.log(`Filtered subjects by TARGET_SUBJECTS: ${targetSubjects.map(s => s.name).join(', ')}`);
  }

  console.log(`\nFound ${targetSubjects.length} subject(s) in ${activeTerm}:`);
  targetSubjects.forEach((sub, i) => {
    console.log(`  ${i + 1}. ${sub.fullName}`);
  });

  // Check cache
  const cacheKey = makeCurriculumCacheKey(activeTerm, targetSubjects.map((s) => s.name));
  const cached = readCurriculumCache();
  const isCacheBypassed = process.argv.includes('--refresh-curriculum') || process.argv.includes('--live') || process.argv.includes('--recheck') || process.argv.includes('--force');
  if (cached && cached.cacheKey === cacheKey && cached.queue.length > 0 && !isCacheBypassed) {
    console.log(`\nUsing cached curriculum queue (${cached.queue.length} classes, refreshed ${cached.updatedAt}).`);
    return cached.queue;
  }

  const queue = [];

  for (const subject of targetSubjects) {
    console.log(`\n------------------------------------------------------------`);
    console.log(`Scanning classes in: ${subject.fullName}`);
    console.log(`URL: ${subject.url}`);
    console.log(`------------------------------------------------------------`);

    await page.goto(subject.url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(SEL.classTitleLink, { timeout: 10000 }).catch(() => {});

    const classCards = await page.$$eval(SEL.classTitleLink, (anchors) =>
      anchors
        .map((anchor) => {
          const href = anchor.getAttribute('href') || '';
          const text = (anchor.textContent || '').trim();
          if (!text || !href.includes('/academy/mentee-dashboard/class/') || href.includes('/assignment') || href.includes('/homework')) {
            return null;
          }

          const match = href.match(/\/class\/(\d+)/);
          const classId = match ? match[1] : '';

          // Look for assignment and homework link specifically tied to THIS class ID
          let assignmentLink = classId ? document.querySelector(`a[href*="/class/${classId}/assignment"]`) : null;
          let homeworkLink = classId ? document.querySelector(`a[href*="/class/${classId}/homework"]`) : null;

          // Fallback to row search if class ID not present in href
          if (!assignmentLink) {
            let row = anchor.parentElement;
            let depth = 0;
            while (row && depth < 4 && row.tagName !== 'BODY') {
              if (row.querySelectorAll('a[href*="/academy/mentee-dashboard/class/"]:not([href*="/assignment"])').length > 1) {
                break; // Don't escape class card boundary
              }
              const found = row.querySelector('a[href*="/assignment"]');
              if (found) {
                assignmentLink = found;
                break;
              }
              row = row.parentElement;
              depth++;
            }
          }

          const assignmentText = (assignmentLink?.textContent || '').trim();
          const homeworkText = (homeworkLink?.textContent || '').trim();

          const cardContainer = anchor.closest('tr, [class*="session-row"], [class*="card"], [class*="item"]') || anchor.parentElement;
          const isLocked = Boolean(
            cardContainer?.querySelector('[class*="lock"], [class*="Lock"], svg[class*="lock"], i[class*="lock"]') ||
            assignmentLink?.querySelector('[class*="lock"], [class*="Lock"]') ||
            (assignmentText && (assignmentText.includes('🔒') || /lock/i.test(assignmentText))) ||
            Array.from(cardContainer?.querySelectorAll('svg') || []).some((svg) => {
              const cls = (svg.getAttribute('class') || '').toLowerCase();
              return cls.includes('lock') || /lock/i.test(svg.innerHTML || '');
            })
          );

          return {
            title: text,
            classUrl: href.startsWith('http') ? href : `https://www.scaler.com${href}`,
            assignmentText,
            homeworkText,
            isLocked
          };
        })
        .filter(Boolean)
        .reduce((uniqueCards, card) => {
          if (!uniqueCards.some(existingCard => existingCard.classUrl === card.classUrl)) {
            uniqueCards.push(card);
          }
          return uniqueCards;
        }, [])
    );

    console.log(`  Found ${classCards.length} class(es) in this subject.`);

    for (const card of classCards) {
      if (card.isLocked) {
        console.log(`    🔒 Locked: ${card.title} (${card.assignmentText || 'Locked'}) - Skipping future class`);
        continue;
      }

      const assignmentProgress = parseProgressCount(card.assignmentText);
      const hasPendingAssignment = assignmentProgress ? assignmentProgress.completed < assignmentProgress.total : false;

      if (hasPendingAssignment) {
        const pending = `Assignment ${assignmentProgress.completed}/${assignmentProgress.total}`;
        console.log(`    → Unsolved: ${card.title} (${pending})`);
        queue.push({
          classUrl: card.classUrl,
          subject: subject.name,
          pending
        });
      }
    }
  }

  console.log(`\n============================================================`);
  console.log(`Queue generation complete. Found ${queue.length} pending class(es) to solve.`);
  console.log(`============================================================\n`);

  writeCurriculumCache(activeTerm, targetSubjects.map(s => s.name), queue);
  return queue;
}
