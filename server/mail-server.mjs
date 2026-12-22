// Tells whether a domain can receive mail, from its public DNS records. Read when changing which sign-in mails are not
// sent. Only the runner may use it: the API's service cannot reach DNS.
import { Resolver } from 'node:dns/promises';

// A stranger chooses the domain and with it the name server, so the whole look-up has one limit.
const LIMIT_MS = 1000;
const ABSENT = ['ENOTFOUND', 'ENODATA', 'EBADNAME'];

// The returned function throws when DNS gives no usable answer in time.
export function createMailServerCheck({ resolver = new Resolver({ timeout: LIMIT_MS, tries: 1 }), limitMs = LIMIT_MS } = {}) {
  const read = (method, domain) => resolver[method](domain).catch(error => { if (ABSENT.includes(error?.code)) return []; throw error; });
  async function look(domain) {
    const servers = await read('resolveMx', domain);
    // One record without a name says that the domain takes no mail (RFC 7505).
    if (servers.length) return servers.some(({ exchange }) => exchange !== '' && exchange !== '.');
    // Without such records mail goes to the address of the domain itself (RFC 5321, 5.1).
    return (await Promise.all([read('resolve4', domain), read('resolve6', domain)])).some(addresses => addresses.length > 0);
  }
  return async domain => {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('DNS took too long.'), { code: 'ETIMEOUT' })), limitMs); });
    try { return await Promise.race([look(domain), late]); } finally { clearTimeout(timer); }
  };
}
