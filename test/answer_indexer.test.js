import test from 'node:test';
import assert from 'node:assert/strict';
import { AnswerStore, computeTextSimilarity, parseQuizText } from '../answer_indexer.js';

test('computeTextSimilarity discriminates numbered statement combinations instead of dropping digits', () => {
  const target = 'Statements 1, 2 and 3 only.';
  const optA = 'Statements 2, 3 and 4 only.';
  const optB = 'All four statements';
  const optD = 'Statements 1 and 4 only.';

  assert.equal(computeTextSimilarity(target, target), 1.0);
  assert.ok(computeTextSimilarity(optA, target) < 0.5, `Expected < 0.5 for "${optA}" vs "${target}"`);
  assert.ok(computeTextSimilarity(optB, target) < 0.5, `Expected < 0.5 for "${optB}" vs "${target}"`);
  assert.ok(computeTextSimilarity(optD, target) < 0.5, `Expected < 0.5 for "${optD}" vs "${target}"`);
  assert.ok(computeTextSimilarity('Statements I, II and III only.', 'Statements II, III and IV only.') < 0.5);
});

test('computeTextSimilarity rejects negation flips via substring heuristic', () => {
  assert.ok(computeTextSimilarity('True', 'Not true') < 0.7);
  assert.ok(computeTextSimilarity('Encrypted', 'Not encrypted') < 0.7);
});

test('AnswerStore.matchQuestion picks exact numbered statement option regardless of shuffled order', () => {
  const store = new AnswerStore();
  store.entries = [{
    prompt: 'Consider the following statements about security mechanisms in the OSI stack. Which combination is correct? 1. Security mechanisms can be implemented at different layers of the OSI model. 2. IPSec provides security at the network layer. 3. TLS/SSL is used to secure application communication. 4. Implementing security at only one layer guarantees complete protection against all network attacks.',
    correctAnswers: ['Statements 1, 2 and 3 only.'],
    source: 'feedback.pdf'
  }];

  const liveQuestion = {
    prompt: '7. Consider the following statements about security mechanisms in the OSI stack. Which combination is correct? 1. Security mechanisms can be implemented at different layers of the OSI model. 2. IPSec provides security at the network layer. 3. TLS/SSL is used to secure application communication. 4. Implementing security at only one layer guarantees complete protection against all network attacks.',
    isMultiSelect: false,
    options: [
      { index: 0, label: 'A', text: 'Statements 2, 3 and 4 only.' },
      { index: 1, label: 'B', text: 'All four statements' },
      { index: 2, label: 'C', text: 'Statements 1, 2 and 3 only.' },
      { index: 3, label: 'D', text: 'Statements 1 and 4 only.' }
    ]
  };

  const match = store.matchQuestion(liveQuestion);
  assert.ok(match && match.matched);
  assert.deepEqual(match.selectedIndices, [2]);
});

test('AnswerStore.matchQuestion refuses ambiguous ties instead of blindly picking first option', () => {
  const store = new AnswerStore();
  store.entries = [{
    prompt: 'Which layer handles routing?',
    correctAnswers: ['Network layer'],
    source: 'notes.txt'
  }];

  const ambiguousLive = {
    prompt: 'Which layer handles routing?',
    isMultiSelect: false,
    options: [
      { index: 0, label: 'A', text: 'Network layer protocol A' },
      { index: 1, label: 'B', text: 'Network layer protocol B' }
    ]
  };

  const match = store.matchQuestion(ambiguousLive);
  assert.equal(match, null);
});

test('parseQuizText preserves numbered sub-statements under Q7 and ignores "is correct?" in prompt', () => {
  const raw = `
7. Consider the following statements about security mechanisms in the OSI stack. Which combination is correct?
1. Security mechanisms can be implemented at different layers of the OSI model.
2. IPSec provides security at the network layer.
3. TLS/SSL is used to secure application communication.
4. Implementing security at only one layer guarantees complete protection against all network attacks.
a) Statements 2, 3 and 4 only.
b) All four statements
c) Statements 1, 2 and 3 only. (Correct)
d) Statements 1 and 4 only.
`;

  const parsed = parseQuizText(raw, 'sample.txt');
  assert.equal(parsed.length, 1);
  assert.match(parsed[0].prompt, /IPSec provides security/);
  assert.deepEqual(parsed[0].correctAnswers, ['Statements 1, 2 and 3 only.']);
});
