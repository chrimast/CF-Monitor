// Convert only client-side fields from SBX's validated share links.
function xrayOutbound(node, tag) {
  const { scheme, server, port, user, query } = node;
  if (scheme !== 'vless' || query.get('security') !== 'reality') return null;
  const type = query.get('type');
  if (!['tcp', 'raw', 'xhttp'].includes(type)) return null;
  const encryption = query.get('encryption') || 'none';
  const flow = query.get('flow');
  const streamSettings = {
    network: type === 'tcp' ? 'raw' : type,
    security: 'reality',
    realitySettings: {
      serverName: query.get('sni'), fingerprint: query.get('fp') || 'chrome',
      password: query.get('pbk'), shortId: query.get('sid') || ''
    }
  };
  if (type === 'xhttp') {
    const extra = JSON.parse(query.get('extra') || '{}');
    streamSettings.xhttpSettings = {
      mode: query.get('mode') || 'stream-one', path: query.get('path') || '/',
      ...(typeof extra?.xPaddingBytes === 'string' ? { extra: { xPaddingBytes: extra.xPaddingBytes } } : {})
    };
  }
  return { tag, protocol: 'vless', settings: {
    vnext: [{ address: server, port, users: [{ id: user, encryption, ...(flow ? { flow } : {}) }] }]
  }, streamSettings };
}

function singBoxOutbound(node, tag) {
  const { scheme, server, port, user, query } = node;
  const base = { tag, server, server_port: port };
  const tls = { enabled: true, server_name: query.get('sni') };
  if (scheme === 'hysteria2') {
    const password = query.get('obfs-password');
    return { ...base, type: 'hysteria2', password: user, tls,
      ...(password && query.get('obfs') === 'salamander' ? { obfs: { type: 'salamander', password } } : {}) };
  }
  if (query.get('security') !== 'reality') return null;
  tls.utls = { enabled: true, fingerprint: query.get('fp') || 'chrome' };
  tls.reality = { enabled: true, public_key: query.get('pbk'), short_id: query.get('sid') || '' };
  if (scheme === 'anytls') {
    const outbound = { ...base, type: 'anytls', password: user, tls };
    for (const key of ['idle_session_check_interval', 'idle_session_timeout']) {
      if (query.has(key)) outbound[key] = query.get(key);
    }
    if (query.has('min_idle_session')) outbound.min_idle_session = Number(query.get('min_idle_session'));
    return outbound;
  }
  if (scheme !== 'vless' || !['tcp', 'raw'].includes(query.get('type')) ||
      ![null, 'none'].includes(query.get('encryption'))) return null;
  const flow = query.get('flow');
  return { ...base, type: 'vless', uuid: user, ...(flow ? { flow } : {}), tls };
}

export function sbxClientConfig(links, format) {
  const convert = format === 'xray' ? xrayOutbound : singBoxOutbound;
  const outbounds = links.flatMap((link, index) => {
    try {
      const url = new URL(link);
      const server = url.hostname.replace(/^\[|\]$/g, '');
      const port = Number(url.port);
      if (!server || port < 1 || port > 65535 || !url.username || url.password) return [];
      const name = decodeURIComponent(url.hash.slice(1).replaceAll('+', ' '));
      const outbound = convert({ scheme: url.protocol.slice(0, -1), server, port,
        user: decodeURIComponent(url.username), query: url.searchParams }, `${index + 1}. ${name || server}`);
      return outbound ? [outbound] : [];
    } catch {
      return [];
    }
  });
  return { outbounds };
}
