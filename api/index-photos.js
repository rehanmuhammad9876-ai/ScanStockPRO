export const maxDuration = 60;

const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const SB = (process.env.SUPABASE_URL || '').trim().replace(/\/$/, '');
const KEY = (
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE__ROLE_KEY ||
  process.env.SUPABASE_ROLE_KEY ||
  ''
).trim();
const headers = {
  apikey: KEY,
  'Content-Type': 'application/json'
};

async function deskripsikan(produk) {
  const urls = produk.image_url.split(',').map(s => s.trim()).filter(Boolean).slice(0, 3);
  const parts = [{
    text: `Describe this product from its photos for visual search matching.
Product name: ${produk.name}
Category: ${produk.category || '-'}
Write one detailed English description covering: product type, shape, all colors and color variants shown, material, characters or animals, visible text or brand, packaging, size impression, and distinctive features.
Use simple common words a person would use to describe the photo. No markdown.`
  }];

  for (const url of urls) {
    const r = await fetch(url);
    if (!r.ok) continue;
    const buf = Buffer.from(await r.arrayBuffer());
    parts.push({
      inline_data: {
        mime_type: r.headers.get('content-type') || 'image/jpeg',
        data: buf.toString('base64')
      }
    });
  }
  if (parts.length === 1) throw new Error('foto tidak bisa diunduh');

  const r = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': process.env.GEMINI_API_KEY
      },
      body: JSON.stringify({ contents: [{ parts }] })
    }
  );
  const j = await r.json();
  if (!r.ok) throw new Error(j.error?.message || 'Gemini error');
  return j.candidates[0].content.parts.map(p => p.text || '').join(' ').trim();
}

export default async function handler(req, res) {
  if (req.method === 'GET') {
    res.setHeader('Content-Type', 'text/html');
    return res.send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<body style="font-family:sans-serif;background:#111;color:#eee;padding:20px">
<h3>Index Foto Produk</h3>
<input id="pin" type="password" placeholder="PIN Admin" style="width:100%;padding:12px;font-size:16px">
<button id="btn" style="width:100%;padding:14px;margin-top:10px;font-size:16px">MULAI</button>
<pre id="log"></pre>
<script>
const log = m => document.getElementById('log').textContent += m + '\\n';
document.getElementById('btn').onclick = async () => {
  const pin = document.getElementById('pin').value;
  document.getElementById('btn').disabled = true;
  while (true) {
    log('Memproses...');
let r, j;
try {
  r = await fetch(location.pathname, { method:'POST', headers:{'x-admin-pin':pin} });
  j = await r.json();
} catch (e) {
  log('ERROR jaringan/timeout: ' + e.message);
  break;
}
    if (!r.ok) { log('ERROR: ' + (j.error || r.status)); break; }
    log('Diproses: ' + j.diproses + ' | Sisa: ' + j.sisa);
    j.gagal.forEach(g => log('Gagal ' + g.sku + ': ' + g.error));
    if (j.sisa === 0 || j.diproses === 0) { log('SELESAI'); break; }
  }
};
<\/script></body>`);
  }

  if (req.headers['x-admin-pin'] !== process.env.ADMIN_PIN) {
    return res.status(401).json({ error: 'PIN salah' });
  }

  const r = await fetch(
    `${SB}/rest/v1/products?select=id,sku,name,category,image_url&image_url=not.is.null&ai_description=is.null&limit=1`,
    { headers }
  );
  const produk = await r.json();
  if (!r.ok) return res.status(500).json({ error: JSON.stringify(produk) });

  const gagal = [];
  let diproses = 0;

  for (const p of produk) {
    try {
      const deskripsi = await deskripsikan(p);
      const u = await fetch(`${SB}/rest/v1/products?id=eq.${p.id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          ai_description: deskripsi,
          ai_indexed_at: new Date().toISOString()
        })
      });
      if (!u.ok) throw new Error(await u.text());
      diproses++;
    } catch (e) {
      gagal.push({ sku: p.sku, error: e.message });
      // Tandai biar tidak looping di produk yang sama
      await fetch(`${SB}/rest/v1/products?id=eq.${p.id}`, {
        method: 'PATCH', headers,
        body: JSON.stringify({ ai_description: '', ai_indexed_at: new Date().toISOString() })
      });
    }
  }

  const c = await fetch(
    `${SB}/rest/v1/products?select=id&image_url=not.is.null&ai_description=is.null`,
    { headers: { ...headers, Prefer: 'count=exact', Range: '0-0' } }
  );
  const sisa = Number((c.headers.get('content-range') || '/0').split('/')[1]) || 0;

  res.json({ diproses, gagal, sisa });
}
