import crypto from 'node:crypto';
import { config } from './config.js';

// secret_key = HMAC_SHA256(key = "WebAppData", message = <bot_token>)
// Derived once at startup rather than per request.
const secretKey = crypto.createHmac('sha256', 'WebAppData').update(config.botToken).digest();

export class AuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AuthError';
  }
}

/**
 * Verify the `initData` query string a Mini App receives from Telegram and
 * return the authenticated user.
 *
 * Only the `hash` field is removed from the data-check-string. `signature`, if
 * present, stays in - it is excluded only by the Ed25519 third-party flow,
 * which this does not implement.
 */
export function verifyInitData(initData) {
  if (typeof initData !== 'string' || initData.length === 0) {
    throw new AuthError('missing initData');
  }

  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) throw new AuthError('initData has no hash');
  params.delete('hash');

  const checkString = [...params.entries()]
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join('\n');

  const expected = crypto.createHmac('sha256', secretKey).update(checkString).digest();
  let provided;
  try {
    provided = Buffer.from(hash, 'hex');
  } catch {
    throw new AuthError('initData hash is not valid hex');
  }
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
    throw new AuthError('initData signature mismatch');
  }

  const authDate = Number(params.get('auth_date'));
  if (!Number.isFinite(authDate)) throw new AuthError('initData has no auth_date');
  const age = Math.floor(Date.now() / 1000) - authDate;
  if (age > config.initDataMaxAgeSeconds) throw new AuthError('initData expired');

  let user;
  try {
    user = JSON.parse(params.get('user') ?? 'null');
  } catch {
    throw new AuthError('initData user is not valid JSON');
  }
  if (!user || typeof user.id !== 'number') throw new AuthError('initData has no user');

  return {
    id: user.id,
    firstName: user.first_name ?? '',
    username: user.username ?? null,
  };
}

/**
 * Express middleware. The Mini App sends `Authorization: tma <initData>`.
 */
export function requireTelegramAuth(req, res, next) {
  const header = req.get('authorization') ?? '';
  const [scheme, ...rest] = header.split(' ');
  const initData = rest.join(' ');

  if (scheme?.toLowerCase() === 'tma' && initData) {
    try {
      req.user = verifyInitData(initData);
      return next();
    } catch (error) {
      if (!(error instanceof AuthError)) throw error;
      return res.status(401).json({ error: error.message });
    }
  }

  if (config.allowDevAuth) {
    req.user = { id: config.devUserId, firstName: 'Dev', username: null };
    return next();
  }

  return res.status(401).json({ error: 'missing Authorization: tma <initData>' });
}
