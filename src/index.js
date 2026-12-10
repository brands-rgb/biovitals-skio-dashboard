import { verifySessionToken } from './auth.js';
import { runSync, recompute } from './sync.js';
import { familyList } from './skumap.js';
import { renderPage } from './page.js';
import D3 from '../node_modules/d3/dist/d3.min.js';

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

export default {
  async fetch(request, env, ctx) {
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

    if (request.method === 'GET' && url.pathname === '/api/data') {
      const [ds, log, map] = await db.batch([
        db.prepare('SELECT name, json, computed_at FROM datasets'),
        db.prepare('SELECT started_at, finished_at, ok, message FROM sync_log ORDER BY id DESC LIMIT 5'),
        db.prepare('SELECT sku, family, bottles, updated_at FROM sku_map ORDER BY updated_at DESC'),
      ]);
      const data = Object.fromEntries(ds.results.map((r) => [r.name, JSON.parse(r.json)]));
      const computedAt = ds.results.length ? ds.results[0].computed_at : null;
      return json({ computed_at: computedAt, data, sync: log.results, manual_map: map.results,
        families: [...new Set([...familyList(), ...map.results.map((r) => r.family).filter(Boolean)])].sort(),
        dev: env.DEV_SKIP_AUTH === '1' && ['localhost', '127.0.0.1'].includes(url.hostname) });
    }

    if (request.method === 'POST' && url.pathname === '/api/sku-map') {
      const b = await request.json().catch(() => null);
      if (!b || typeof b.sku !== 'string' || !b.sku.trim()) return json({ error: 'sku is required' }, 400);
      const family = b.family ? String(b.family).trim().slice(0, 80) : null; // empty = not a product
      const bottles = family ? Math.max(1, Math.min(100, parseInt(b.bottles, 10) || 1)) : null;
      await db.prepare(`INSERT INTO sku_map (sku, family, bottles, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(sku) DO UPDATE SET family=excluded.family, bottles=excluded.bottles, updated_at=excluded.updated_at, updated_by=excluded.updated_by`)
        .bind(b.sku.trim(), family, bottles, new Date().toISOString(), String(user.sub || '')).run();
      await recompute(env);
      return json({ ok: true });
    }

    if (request.method === 'POST' && url.pathname === '/api/sku-map/delete') {
      const b = await request.json().catch(() => null);
      if (!b || typeof b.sku !== 'string') return json({ error: 'sku is required' }, 400);
      await db.prepare('DELETE FROM sku_map WHERE sku = ?').bind(b.sku).run();
      await recompute(env);
      return json({ ok: true });
    }

    if (request.method === 'POST' && url.pathname === '/api/recompute') {
      return json({ ok: true, computed_at: await recompute(env) });
    }

    if (request.method === 'POST' && url.pathname === '/api/sync') {
      // Short wait here; a long first export finishes in the hourly scheduled run.
      try { return json(await runSync(env, { maxWaitMs: 20000 })); }
      catch (e) { return json({ ok: false, error: String(e.message || e) }, 500); }
    }

    return json({ error: 'Not found' }, 404);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runSync(env, { maxWaitMs: 12 * 60 * 1000 }));
  },
};
