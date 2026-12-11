import { SEL } from './config.js';
import { purgeBotWidgets } from './page_utils.js';

async function setMonacoValue(page, code) {
  return page.evaluate((src) => {
    try {
      const monaco = window.monaco;
      if (!monaco?.editor?.getModels) return false;

      const models = monaco.editor.getModels();
      if (!models || models.length === 0) return false;

      models[0].setValue(src);
      return true;
    } catch {
      return false;
    }
  }, code).catch(() => false);
}

async function pasteIntoEditor(page, code) {
  await page.evaluate((src) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', src);
    const editor = document.querySelector('.monaco-editor textarea');
    if (editor) {
      editor.focus();
      editor.dispatchEvent(new ClipboardEvent('paste', {
        clipboardData: dt,
        bubbles: true,
        cancelable: true
      }));
    }
  }, code);
  await new Promise(r => setTimeout(r, 200));
}

function sanitizeFeedback(text) {
  return (text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 4000);
}

function extractFocusedFeedback(bodyText) {
  const text = bodyText || '';
  const patterns = [
    /Compilation\s+Error[\s\S]{0,1800}/i,
    /Runtime\s+Error[\s\S]{0,1800}/i,
    /Wrong\s+Answer[\s\S]{0,1800}/i,
    /Error![\s\S]{0,1800}/i,
    /Main\.java:[\s\S]{0,1800}/i,
    /Final\s+Verdict[\s\S]{0,800}/i
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match && match[0]) {
      return sanitizeFeedback(match[0]);
    }
  }

  const testOutputMatch = text.match(/Test\s+Output\s*[:-]?[\s\S]*$/i);
  return sanitizeFeedback(testOutputMatch ? testOutputMatch[0] : text);
}

async function waitForVerdict(page, timeoutMs = 55000) {
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    const snapshot = await page.evaluate(() => {
      // 1. Check if the judge is still actively evaluating (circular loader or "Please wait while we are evaluating")
      const statusContainer = document.querySelector('.cr-submission-status-container, [class*="submission-status"]');
      const statusText = (statusContainer?.innerText || '').replace(/\s+/g, ' ').trim();
      const statusLower = statusText.toLowerCase();
      const isEvaluating = Boolean(
        statusContainer?.querySelector('.circular-loader, [class*="loader"], [class*="spinner"]') ||
        /please wait while we are evaluating|evaluating|judging|submitting/.test(statusLower)
      );

      // 2. Read verdict ONLY from judge/result containers — NEVER from Monaco editor code, sidebar, or problem statement!
      const judgeNodes = Array.from(document.querySelectorAll(
        '.cr-submission-status-container, .cr-p-judge-container, [class*="submission-status"], [class*="judge-result"], [class*="test-result"]'
      ));
      let judgeText = judgeNodes
        .map((el) => (el.innerText || '').trim())
        .filter(Boolean)
        .join('\n')
        .replace(/\s+/g, ' ')
        .trim();

      // Fallback for simplified mock DOMs that lack Scaler's .cr-submission-status-container
      if (!judgeText) {
        const clone = document.body?.cloneNode(true);
        if (clone) {
          clone.querySelectorAll('.monaco-editor, .ug-sidebar, .sidebar, nav, .cr-p-statement, .tour-guide, [class*="Companion-module_root"], [class*="SolveBot"]').forEach((el) => el.remove());
          judgeText = (clone.innerText || '').replace(/\s+/g, ' ').trim();
        }
      }

      const lower = judgeText.toLowerCase();
      const finalVerdictMatch = judgeText.match(/Final\s+Verdict\s*[:-]?\s*([^\n]+)/i);
      const finalVerdict = finalVerdictMatch ? (finalVerdictMatch[1] || '').trim() : '';

      const solvedBadge = Array.from(document.querySelectorAll('.cr-p-heading .status-tag-2--success'))
        .some((el) => /\bsolved\b|\baccepted\b/i.test(el.innerText || ''));

      const failureSignals = [
        'wrong answer',
        'compilation error',
        'compile error',
        'runtime error',
        'time limit exceeded',
        'memory limit exceeded',
        'syntax error',
        'error in your sql syntax',
        'unknown column',
        'exception',
        'failed'
      ];

      const hasFailureSignal = !isEvaluating && failureSignals.some((s) => lower.includes(s));
      const hasCorrectVerdict = !isEvaluating && (/correct\s+answer/i.test(finalVerdict) || solvedBadge);
      const hasAccepted = !isEvaluating && (lower.includes('all test cases passed') || /\baccepted\b/i.test(lower));

      return {
        isEvaluating,
        hasFailureSignal,
        hasCorrectVerdict,
        hasAccepted,
        finalVerdict,
        feedbackText: judgeText
      };
    });

    if (snapshot.isEvaluating) {
      await page.waitForTimeout(300);
      continue;
    }

    if (snapshot.hasCorrectVerdict || snapshot.hasAccepted) {
      return {
        status: 'pass',
        verdict: snapshot.finalVerdict || 'Correct Answer',
        feedback: extractFocusedFeedback(snapshot.feedbackText)
      };
    }

    if (snapshot.hasFailureSignal || (snapshot.finalVerdict && !/correct\s+answer/i.test(snapshot.finalVerdict))) {
      return {
        status: 'fail',
        verdict: snapshot.finalVerdict || 'Failed',
        feedback: extractFocusedFeedback(snapshot.feedbackText)
      };
    }

    await page.waitForTimeout(250);
  }

  const fallbackText = await page.locator('.cr-submission-status-container, [class*="submission-status"]').first().innerText().catch(() => '');
  return {
    status: 'timeout',
    verdict: 'Timeout waiting for verdict',
    feedback: extractFocusedFeedback(fallbackText)
  };
}

export async function injectAndSubmit(page, code, { verdictTimeoutMs = 55000 } = {}) {
  if (!code) {
    console.log("No code provided to inject.");
    return { status: 'fail', verdict: 'No code generated', feedback: 'Solver returned empty code.' };
  }

  // Fast wait for editor DOM + Monaco JS API
  const editor = await page.waitForSelector(SEL.editorContainer, { timeout: 8000 }).catch(() => null);
  if (!editor) {
    return { status: 'fail', verdict: 'Editor not found', feedback: 'Code editor did not load - wrong page or session expired.' };
  }
  await page.waitForFunction(
    () => window.monaco?.editor?.getModels?.()?.length > 0,
    { timeout: 8000 }
  ).catch(() => {});

  let directSet = await setMonacoValue(page, code);

  // Fast verify Monaco content after injection
  if (directSet) {
    const actual = await page.evaluate(() => {
      const models = window.monaco?.editor?.getModels?.();
      return models?.[0]?.getValue?.() || '';
    }).catch(() => '');
    if (actual.trim() !== code.trim()) {
      directSet = false;
    }
  }

  if (!directSet) {
    // Fallback only if direct Monaco API failed
    await page.click(SEL.editorContainer).catch(() => {});
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modifier}+A`);
    await page.keyboard.press('Backspace');
    await pasteIntoEditor(page, code);
    await page.keyboard.press(`${modifier}+V`);
    await page.waitForTimeout(200);
  }

  // Dismiss optional helper modal or walkthrough tour overlay if it appears (non-blocking)
  page.locator('a:has-text("No! I clicked by mistake")').first().click().catch(() => {});
  await purgeBotWidgets(page);

  // Guard submit button — check it exists before clicking
  const submitLocator = page.locator(SEL.submitBtn).first();
  const btnVisible = await submitLocator.isVisible().catch(() => false);
  if (!btnVisible) {
    return {
      status: 'fail',
      verdict: 'Submit button not found',
      feedback: 'Submit button not visible — session may have expired or wrong page loaded.'
    };
  }
  try {
    await submitLocator.click({ timeout: 10000 });
  } catch {
    // Late tour-guide / widget overlay may have mounted right before click: purge and retry once.
    await purgeBotWidgets(page);
    await submitLocator.click();
  }

  const verdict = await waitForVerdict(page, verdictTimeoutMs);
  if (verdict.status === 'timeout') {
    console.log("Timed out waiting for submit result.");
  }

  return verdict;
}
