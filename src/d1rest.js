// Talks to the Cloudflare D1 database from outside Cloudflare (the GitHub sync job),
// through Cloudflare's HTTP API. Needs an API token with "D1: Edit" permission.

export async function d1(env, sql, params = []) {
  const base = env.TEST_CF_API_BASE || 'https://api.cloudflare.com/client/v4';
  const url = `${base}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/d1/database/${env.D1_DATABASE_ID}/query`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql, params }),
    });
    if (res.status === 429 || res.status >= 500) { await new Promise((r) => setTimeout(r, 2000 * (attempt + 1))); continue; }
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.success === false) throw new Error(`Database error (${res.status}): ${JSON.stringify(j.errors || j).slice(0, 400)}`);
    return (j.result && j.result[0] && j.result[0].results) || [];
  }
  throw new Error('Cloudflare database API unavailable; try again later');
}

/** Inserts many rows with as few calls as D1 allows (at most 100 bound values per statement). */
export async function insertMany(env, table, columns, rows, { orIgnore = false } = {}) {
  const per = Math.max(1, Math.floor(100 / columns.length));
  for (let i = 0; i < rows.length; i += per) {
    const chunk = rows.slice(i, i + per);
    const ph = chunk.map(() => `(${columns.map(() => '?').join(',')})`).join(',');
    await d1(env, `INSERT ${orIgnore ? 'OR IGNORE ' : ''}INTO ${table} (${columns.join(',')}) VALUES ${ph}`, chunk.flat());
  }
}
