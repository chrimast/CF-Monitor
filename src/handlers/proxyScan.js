import { BlockList, isIP } from 'node:net';

const domains = new Set(['www.google.com', 'www.microsoft.com', 'www.bing.com',
  'www.apple.com', 'www.amazon.com', 'github.com', 'www.youtube.com', 'www.wikipedia.org']);
const blocked = new BlockList();
for (const [address, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) {
  blocked.addSubnet(address, bits, 'ipv4');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [address, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  blocked.addSubnet(address, bits, 'ipv6');
}
function publicIP(ip) {
  if (typeof ip !== 'string' || ip.includes('%')) return false;
  switch (isIP(ip)) {
    case 4: return !blocked.check(ip, 'ipv4');
    case 6: return globalV6.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6');
    default: return false;
  }
}
const normalizeName = value => typeof value === 'string' ? value.trim().toLowerCase().replace(/\.$/, '') : '';
const v4 = ip => ip.split('.').reduce((n, octet) => n * 256 + Number(octet), 0);
const inRange = (ip, target) => {
  const [base, prefix] = target.split('/');
  return isIP(ip) === 4 && (v4(ip) >>> (32 - Number(prefix))) === (v4(base) >>> (32 - Number(prefix)));
};

export function parseScanTask(input) {
  if (Object.keys(input).some(key => !['action', 'target', 'sni', 'port', 'max_candidates', 'timeout_ms', 'concurrency'].includes(key))) return null;
  const target = normalizeName(input.target);
  const [base, prefix] = target.split('/');
  const domain = domains.has(target);
  if (!domain && (!publicIP(base) || isIP(base) !== 4 || !/^2[789]$|^3[01]$/.test(prefix) ||
      target !== `${base}/${prefix}` || v4(base) % (2 ** (32 - Number(prefix))) !== 0)) return null;
  const sni = input.sni === undefined ? target : normalizeName(input.sni);
  if (input.port !== undefined && input.port !== 443 || (domain ? !domains.has(sni) : input.sni !== undefined)) return null;
  const max = input.max_candidates ?? 16;
  const timeout = input.timeout_ms ?? 2500;
  const concurrency = input.concurrency ?? Math.min(8, max);
  if ([input.max_candidates, input.timeout_ms, input.concurrency].includes(null) ||
      !Number.isInteger(max) || max < 1 || max > 16 || !Number.isInteger(timeout) || timeout < 100 || timeout > 2500 ||
      !Number.isInteger(concurrency) || concurrency < 1 || concurrency > Math.min(8, max)) return null;
  return { id: crypto.randomUUID(), action: 'reality.scan', target, ...(domain ? { sni } : {}),
    ...(input.max_candidates !== undefined ? { max_candidates: max } : {}),
    ...(input.timeout_ms !== undefined ? { timeout_ms: timeout } : {}),
    ...(input.concurrency !== undefined || max < 8 ? { concurrency } : {}) };
}

export function scanAllowed(task, publicIPv4) {
  return (task.max_candidates ?? 16) <= 16 &&
    (task.target.includes('/') ? publicIP(publicIPv4) && inRange(publicIPv4, task.target) : domains.has(task.target) && domains.has(task.sni));
}

const alpnValues = new Set(['', 'h2', 'http/1.1']);
const scanErrors = new Set(['timeout', 'tls_handshake_failed', 'tls_version_not_supported', 'dns_lookup_failed',
  'non_public_address', 'certificate_missing', 'no_public_dns_san', 'certificate_name_mismatch', 'h2_required', 'http_redirect', 'https_check_failed', 'cloudflare_cdn', 'china_site', 'ip_policy_unavailable']);
function publicDNS(name) {
  if (typeof name !== 'string' || name.length > 253 || name !== name.toLowerCase()) return false;
  return /^(?:\*\.)?(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z]{2,63}$/.test(name) &&
    !/\.(test|local|internal|localhost|invalid|example|onion|arpa)$/.test(name);
}

export function validateScanResults(rows, task) {
  if (!Array.isArray(rows) || rows.length > (task.max_candidates ?? 16)) return null;
  const results = [];
  const seen = new Set();
  for (const row of rows) {
    if (!row || row.target !== task.target || row.port !== 443 || !publicIP(row.ip) || seen.has(row.ip) ||
        (task.sni ? row.host !== task.target : row.host !== row.ip || !inRange(row.ip, task.target)) ||
        typeof row.feasible !== 'boolean') return null;
    const alpn = row.alpn ?? '';
    const error = row.error || null;
    const latency = row.latency_ms === -1 ? null : row.latency_ms;
    const san = row.san ?? [];
    if (!alpnValues.has(alpn) || (row.feasible ? error !== null || latency === null : !scanErrors.has(error)) ||
        (latency !== null && (!Number.isInteger(latency) || latency < 0 || latency > (task.timeout_ms ?? 2500))) ||
        !Array.isArray(san) || san.length > 32 || !san.every(publicDNS)) return null;
    seen.add(row.ip);
    const names = [...new Set(san)];
    const sni = row.feasible ? row.sni : undefined;
    if (row.feasible && (alpn !== 'h2' || !publicDNS(sni) || sni.startsWith('*.') || (task.sni && sni !== task.sni) ||
        !names.some(name => name === sni || (name.startsWith('*.') && name.slice(2) === sni.split('.').slice(1).join('.'))))) return null;
    const destHost = task.sni ? task.target : row.ip;
    results.push({ target: row.target, ip: row.ip, host: row.host, port: row.port, latency_ms: latency,
      feasible: row.feasible, alpn, san: names, error, sni: sni ?? '', dest: `${destHost}:443` });
  }
  return results.sort((a, b) => Number(b.feasible) - Number(a.feasible) || (a.latency_ms ?? Infinity) - (b.latency_ms ?? Infinity));
}
