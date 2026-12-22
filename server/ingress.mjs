// Authenticate the private frontend before accepting its client address. The
// client network it returns only supplies rate limits, never application ownership.
import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { problem } from './store.mjs';

function validSecret(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
    && Buffer.from(value, 'base64url').toString('base64url') === value;
}

// The deployed API (configFromEnv) requires the secret. A configuration built in
// code without one (the local run, tests) rate-limits by the direct socket peer.
export function validateTrustedIngressConfig(config, { secretRequired = false } = {}) {
  if (config.trustedIngressSecret !== undefined && !validSecret(config.trustedIngressSecret)
      || secretRequired && config.trustedIngressSecret === undefined) {
    throw new TypeError('Invalid trusted ingress configuration.');
  }
  return config;
}

function singleHeader(req, name) {
  const values = req.headersDistinct[name];
  return values?.length === 1 && typeof values[0] === 'string' ? values[0] : null;
}

// An IPv4 address, or the /64 of an IPv6 address: one subscriber usually holds a
// whole /64, so single IPv6 addresses do not tell clients apart.
function clientNetwork(value) {
  if (typeof value !== 'string' || value.length > 45 || !/^[0-9a-fA-F:.]+$/.test(value)) return null;
  const family = isIP(value);
  if (family === 4) return value;
  if (family !== 6) return null;
  // WHATWG serialization canonicalizes zero compression and hexadecimal case.
  const normalized = new URL(`http://[${value}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(normalized);
  if (!mapped) {
    const [head, tail] = normalized.split('::').map(part => part ? part.split(':') : []);
    const groups = tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
    return `${groups.slice(0, 4).join(':')}::/64`;
  }
  const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

// The /48 around an IPv6 /64, which one customer can hold in full; an IPv4 address
// stands for itself.
export const clientSite = network => network.endsWith('::/64') ? `${network.slice(0, -5).split(':').slice(0, 3).join(':')}::/48` : network;

export function createTrustedIngress(config) {
  validateTrustedIngressConfig(config);
  if (config.trustedIngressSecret === undefined) return req => clientNetwork(req.socket.remoteAddress) ?? 'unknown';
  const expected = Buffer.from(config.trustedIngressSecret);
  return req => {
    const supplied = singleHeader(req, 'x-justup-ingress');
    if (!validSecret(supplied) || !timingSafeEqual(expected, Buffer.from(supplied))) throw problem('forbidden', 403);
    const network = clientNetwork(singleHeader(req, 'x-justup-client-ip'));
    if (network === null) throw problem('forbidden', 403);
    return network;
  };
}
