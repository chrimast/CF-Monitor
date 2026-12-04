import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { Readable } from 'node:stream';

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3]
]) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]
]) blocked.addSubnet(address, prefix, 'ipv6');
const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');

function publicAddress({ address, family }, local) {
  if (!family || isIP(address) !== family) return false;
  const type = family === 4 ? 'ipv4' : 'ipv6';
  return !local.check(address, type) && !blocked.check(address, type) &&
    (family === 4 || globalIPv6.check(address, type));
}

export function createNodeSbxSourceFetch({ lookup: resolve = lookup, request: send = request } = {}) {
  return async (value, { signal, headers } = {}) => {
    const url = new URL(value);
    signal?.throwIfAborted();
    const answers = await resolve(url.hostname, { all: true });
    signal?.throwIfAborted();
    const local = new BlockList();
    for (const entry of Object.values(networkInterfaces()).flat()) {
      local.addAddress(entry.address, entry.family === 'IPv4' ? 'ipv4' : 'ipv6');
    }
    if (!answers.length || answers.some(answer => !publicAddress(answer, local))) throw new Error('Invalid source address');
    const { address, family } = answers[0];

    return new Promise((resolveResponse, reject) => {
      // Use the validated IP directly. Preserve the original Host header, TLS SNI and certificate check.
      const req = send({
        hostname: address, family, port: url.port || 443, servername: url.hostname,
        path: `${url.pathname}${url.search}`, agent: false, rejectUnauthorized: true, signal,
        headers: { Host: url.host, Accept: headers?.Accept ?? 'text/plain', 'Accept-Encoding': 'identity' },
        maxHeaderSize: 16 * 1024
      }, incoming => {
        try {
          const status = incoming.statusCode;
          if (status < 200 || status > 299 || incoming.headers['content-encoding'] && incoming.headers['content-encoding'] !== 'identity') {
            incoming.destroy();
            reject(new Error('Invalid source response'));
            return;
          }
          const body = [204, 205].includes(status) ? null : Readable.toWeb(incoming);
          if (!body) incoming.destroy();
          resolveResponse(new Response(body, { status, headers: incoming.headers }));
        } catch (error) {
          incoming.destroy();
          reject(error);
        }
      });
      req.on('error', reject);
      req.end();
    });
  };
}

export const fetchNodeSbxSource = createNodeSbxSourceFetch();
