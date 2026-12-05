const ERROR_MARKERS = ['<<ERROR>>', '<<HTTP_ERROR>>'];

// Keep an incomplete marker buffered so it can never reach speech, even when
// the upstream splits it at an arbitrary byte boundary.
function markerSuffixLength(text) {
  let length = 0;
  for (const marker of ERROR_MARKERS) {
    for (let n = 1; n < marker.length; n += 1) {
      if (text.endsWith(marker.slice(0, n))) length = Math.max(length, n);
    }
  }
  return length;
}

export async function* phrasesFromStream(body, { maxCharacters = 50_000, phraseCharacters = 240 } = {}) {
  if (!body) throw new Error('missing_stream');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  let received = 0;
  let substantive = false;
  const accept = (chunk) => {
    received += chunk.length;
    if (received > maxCharacters) throw new Error('reply_too_large');
    pending += chunk;
    if (ERROR_MARKERS.some((marker) => pending.includes(marker))) throw new Error('upstream_generation_failed');
  };
  const takePhrase = () => {
    const safe = pending.slice(0, pending.length - markerSuffixLength(pending));
    // A punctuation boundary followed by whitespace avoids splitting decimals.
    let end = safe.search(/[.!?]["'”’)]*\s/u);
    // Cap phrases by length even when a long sentence arrives in one chunk, so
    // phrase size never depends on upstream chunking or exceeds the receiver limit.
    if (end >= 0 && end < phraseCharacters) {
      end += safe.slice(end).match(/^[.!?]["'”’)]*\s/u)[0].length;
    } else if (safe.length > phraseCharacters) {
      end = safe.lastIndexOf(' ', phraseCharacters);
      if (end < Math.floor(phraseCharacters / 2)) {
        end = phraseCharacters;
        // Avoid cutting a surrogate pair in unusually long unbroken text.
        if (/[\uD800-\uDBFF]/u.test(safe[end - 1])) end -= 1;
      }
    } else return null;
    const phrase = pending.slice(0, end).trim();
    pending = pending.slice(end);
    return phrase;
  };
  for await (const bytes of body) {
    accept(typeof bytes === 'string' ? bytes : decoder.decode(bytes, { stream: true }));
    let phrase;
    while ((phrase = takePhrase()) !== null) {
      if (phrase) { substantive = true; yield phrase; }
    }
  }
  accept(decoder.decode());
  if (markerSuffixLength(pending)) throw new Error('truncated_error_marker');
  const tail = pending.trim();
  if (tail) { substantive = true; yield tail; }
  if (!substantive) throw new Error('empty_reply');
}
