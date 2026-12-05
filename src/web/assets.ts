import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

function asset(filename: string) {
  // Preserve the checked-in bytes. The digest changes only when the asset does.
  const bytes = readFileSync(`assets/${filename}`);
  const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  return { bytes, src: `/assets/${filename}?v=${digest}`, contentType: 'image/png' };
}

export const LOGO = asset('chert-logo.png');
export const PREVIEW = asset('nomi-preview.png');
export const PREVIEW_SIZE = { width: 894, height: 644 } as const;
export const ASSETS = new Map([
  ['/assets/chert-logo.png', LOGO],
  ['/assets/nomi-preview.png', PREVIEW],
]);

export const ASSET_CACHE = 'public, max-age=31536000, immutable';
