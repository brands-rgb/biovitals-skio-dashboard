// The dashboard's web side, sized for the Cloudflare Workers free plan:
// it serves the page and the data the daily GitHub job saved, and stores SKU mappings.
// All heavy work (fetching from Shopify and Skio, recalculating) runs in GitHub Actions.
import { verifySessionToken } from './auth.js';
import { familyList } from './skumap.js';
import { renderPage } from './page.js';
import D3 from '../node_modules/d3/dist/d3.min.js';

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/app')) {
      return new Response(renderPage(env), {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          // The page may only be shown inside this store's Shopify admin.
          'Content-Security-Policy': `frame-ancestors https://${env.SHOP_DOMAIN} https://admin.shopify.com;`,
          'Cache-Control': 'no-store',
        },
      });
    }
    if (request.method === 'GET' && url.pathname === '/d3.min.js') {
      return new Response(D3, { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=86400' } });
    }
    if (!url.pathname.startsWith('/api/')) return new Response('Not found', { status: 404 });

    const user = await verifySessionToken(request, env);
    if (!user) return json({ error: 'Open this app from your Shopify admin.' }, 401);
    const db = env.DB;

    // The computed tables: stored compressed, passed straight through (almost no CPU).
    if (request.method === 'GET' && url.pathname === '/api/dashboard') {
      const row = await db.prepare("SELECT json FROM datasets WHERE name = 'dashboard'").first();
      if (!row) return json({ computed_at: null, data: {} });
      return new Response(b64ToBytes(row.json), {
        headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Cache-Control': 'no-store' },
        encodeBody: 'manual',
      });
    }

    // Small things the page needs alongside: sync status and manual mappings.
    if (request.method === 'GET' && url.pathname === '/api/meta') {
      const [log, map] = await db.batch([
        db.prepare('SELECT started_at, finished_at, ok, message FROM sync_log ORDER BY id DESC LIMIT 5'),
        db.prepare('SELECT sku, family, bottles, updated_at FROM sku_map ORDER BY updated_at DESC'),
      ]);
      return json({ sync: log.results, manual_map: map.results,
        families: [...new Set([...familyList(), ...map.results.map((r) => r.family).filter(Boolean)])].sort(),
        repo_actions_url: env.GITHUB_ACTIONS_URL || null,
        dev: env.DEV_SKIP_AUTH === '1' && ['localhost', '127.0.0.1'].includes(url.hostname) });
    }

    if (request.method === 'POST' && url.pathname === '/api/sku-map') {
      const b = await request.json().catch(() => null);
      if (!b || typeof b.sku !== 'string' || !b.sku.trim()) return json({ error: 'sku is required' }, 400);
      const family = b.family ? String(b.family).trim().slice(0, 80) : null; // empty = not a product
      const bottles = family ? Math.max(1, Math.min(100, parseInt(b.bottles, 10) || 1)) : null;
      await db.prepare(`INSERT INTO sku_map (sku, family, bottles, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(sku) DO UPDATE SET family=excluded.family, bottles=excluded.bottles, updated_at=excluded.updated_at, updated_by=excluded.updated_by`)
        .bind(b.sku.trim().slice(0, 200), family, bottles, new Date().toISOString(), String(user.sub || '')).run();
      return json({ ok: true });
    }

    if (request.method === 'POST' && url.pathname === '/api/sku-map/delete') {
      const b = await request.json().catch(() => null);
      if (!b || typeof b.sku !== 'string') return json({ error: 'sku is required' }, 400);
      await db.prepare('DELETE FROM sku_map WHERE sku = ?').bind(b.sku).run();
      return json({ ok: true });
    }

    return json({ error: 'Not found' }, 404);
  },
};
