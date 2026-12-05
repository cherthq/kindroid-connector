import test from 'node:test';
import assert from 'node:assert/strict';
import { phrasesFromStream } from '../app/stream.mjs';

async function* chunks(values) { yield* values; }
async function collect(values, options) { return Array.fromAsync(phrasesFromStream(chunks(values), options)); }

test('streams meaningful phrases and ignores initial keepalive whitespace', async () => {
  assert.deepEqual(await collect(['  \n', 'Hello, ', 'my friend. ', 'How are you?']), ['Hello, my friend.', 'How are you?']);
});

test('UTF-8 characters survive every byte boundary', async () => {
  const bytes = Buffer.from('  Héllo 🌻. A second sentence.');
  for (let offset = 0; offset <= bytes.length; offset += 1) {
    assert.deepEqual(await collect([bytes.subarray(0, offset), bytes.subarray(offset)]), ['Héllo 🌻.', 'A second sentence.']);
  }
});

test('both error markers are recognized across every split and never spoken', async () => {
  for (const marker of ['<<ERROR>>', '<<HTTP_ERROR>>']) {
    for (let offset = 0; offset <= marker.length; offset += 1) {
      const spoken = [];
      await assert.rejects(async () => {
        for await (const phrase of phrasesFromStream(chunks(['A valid sentence. ', marker.slice(0, offset), marker.slice(offset), 'private diagnostic']))) spoken.push(phrase);
      }, /upstream_generation_failed/);
      assert.deepEqual(spoken, ['A valid sentence.']);
    }
  }
});

test('rejects truncated markers, empty replies, excessive text and invalid UTF-8', async () => {
  await assert.rejects(collect(['Answer <<HTTP_']), /truncated_error_marker/);
  await assert.rejects(collect(['  \n']), /empty_reply/);
  await assert.rejects(collect(['123456'], { maxCharacters: 5 }), /reply_too_large/);
  await assert.rejects(collect([Buffer.from([0xff])]), /encoded data/);
});

test('long unpunctuated text is segmented at word boundaries', async () => {
  const words = Array.from({ length: 100 }, () => 'word').join(' ');
  const phrases = await collect([words], { phraseCharacters: 60 });
  assert.equal(phrases.join(' '), words);
  assert.ok(phrases.length > 1);
});

test('a long sentence in one chunk splits the same as when streamed', async () => {
  const sentence = `${Array.from({ length: 2000 }, () => 'word').join(' ')}. Next.`;
  const whole = await collect([sentence]);
  const streamed = await collect(sentence.match(/.{1,20}/gs));
  assert.ok(whole.every((phrase) => phrase.length <= 240));
  assert.deepEqual(whole, streamed);
});

test('unbroken text stays within phrase bounds without breaking UTF-16 pairs', async () => {
  const text = '🌻'.repeat(1000);
  const phrases = await collect([text], { phraseCharacters: 61 });
  assert.equal(phrases.join(''), text);
  assert.ok(phrases.every((phrase) => phrase.length <= 61 && !phrase.includes('\uFFFD')));
});
