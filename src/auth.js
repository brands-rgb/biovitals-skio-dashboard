// Only staff who open the app inside this store's Shopify admin get data.
// Shopify gives the page a session token (a JWT signed with the app's client secret);
// every API call sends it and we check signature, expiry, audience and store.

const b64urlToBytes = (s) => {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};

export async function verifySessionToken(request, env) {
  // Local testing only: ignored on any real hostname, so it can't open the data in production.
  const host = new URL(request.url).hostname;
  if (env.DEV_SKIP_AUTH === '1' && (host === 'localhost' || host === '127.0.0.1')) return { sub: 'local-dev' };
  const h = request.headers.get('Authorization') || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.SHOPIFY_CLIENT_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('HMAC', key, b64urlToBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) return null;
  let p;
  try { p = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1]))); } catch { return null; }
  const now = Math.floor(Date.now() / 1000);
  if (typeof p.exp !== 'number' || p.exp < now - 5) return null;
  if (typeof p.nbf === 'number' && p.nbf > now + 5) return null;
  if (p.aud !== env.SHOPIFY_CLIENT_ID) return null;
  if (p.dest !== `https://${env.SHOP_DOMAIN}`) return null;
  return p;
}
