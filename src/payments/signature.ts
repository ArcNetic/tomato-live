import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '../errors.js';

const invalid = (message: string) => new AppError(401, 'INVALID_SIGNATURE', message);

/** HMAC-SHA256(secret, "<t>.<raw body>") as lowercase hex. */
export function computeSignature(secret: string, t: string | number, rawBody: Buffer | string): string {
  return createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex');
}

/** Builds a header value, e.g. for tests and the simulator. */
export function signatureHeader(secret: string, rawBody: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${computeSignature(secret, t, rawBody)}`;
}

/**
 * Verify `X-Signature: t=<unix seconds>,v1=<hex hmac>`.
 *  1. The header must parse and contain t and at least one v1.
 *  2. t must be within toleranceSec of now. This stops an attacker replaying an
 *     old captured request (the event-id check stops recent replays).
 *  3. The HMAC is computed over the RAW body bytes exactly as received, and
 *     compared in constant time so timing doesn't leak how many bytes matched.
 */
export function verifySignature(
  header: string | undefined,
  rawBody: Buffer,
  secret: string,
  toleranceSec: number,
  nowSec = Math.floor(Date.now() / 1000),
): void {
  if (!header) throw invalid('Missing X-Signature header');

  let t: string | undefined;
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't') t = v;
    else if (k === 'v1') v1.push(v);
  }
  if (!t || !/^\d+$/.test(t) || v1.length === 0) throw invalid('Malformed X-Signature header');

  if (Math.abs(nowSec - Number(t)) > toleranceSec) {
    throw invalid('Signature timestamp is outside the allowed window (possible replay)');
  }

  const expected = Buffer.from(computeSignature(secret, t, rawBody), 'hex');
  const matches = v1.some((sig) => {
    if (!/^[0-9a-fA-F]+$/.test(sig)) return false;
    const given = Buffer.from(sig, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!matches) throw invalid('Signature does not match');
}
