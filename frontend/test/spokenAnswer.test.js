import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import spokenAnswer from '../src/spokenAnswer.js';

const examples = JSON.parse(readFileSync(new URL('../../voice-service/tests/spoken_answers.json', import.meta.url)));

for (const [sentence, answer] of examples) {
  test(`"${sentence}" means ${answer === null ? 'nothing yet' : answer ? 'yes' : 'no'}`, () => {
    assert.equal(spokenAnswer(sentence), answer);
  });
}
