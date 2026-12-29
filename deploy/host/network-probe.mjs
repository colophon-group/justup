// Says what a program can reach. `justup-deploy check-network` and a CI test start it under the limits of a unit, because
// systemd starts a unit also when the kernel cannot enforce them, with a warning only.
import { createSocket } from 'node:dgram';
import { readdirSync } from 'node:fs';
import { connect } from 'node:net';
import { pathToFileURL } from 'node:url';

// `target` is {tcp:[host,port]}, {udp:[host,port]}, sent without connecting, or {path},
// a directory that is only listed. Answers `reached` or why not.
export function probe({ tcp, udp, path }, { timeoutMs = 3_000 } = {}) {
  return new Promise(resolve => {
    if (path) { try { readdirSync(path); resolve('reached'); } catch (error) { resolve(error.code); } return; }
    if (udp) {
      const socket = createSocket('udp4'), say = word => { socket.close(); resolve(word); };
      socket.on('error', () => {}).send('x', udp[1], udp[0], error => say(error?.code ?? 'reached'));
      return;
    }
    const socket = connect({ host: tcp[0], port: tcp[1] }), say = word => { socket.destroy(); resolve(word); };
    socket.setTimeout(timeoutMs, () => say('no answer')).on('connect', () => say('reached')).on('error', error => say(error.code));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const targets = Object.entries(JSON.parse(process.argv[2]));
  console.log(JSON.stringify(Object.fromEntries(await Promise.all(targets.map(async ([name, target]) => [name, await probe(target)])))));
}
