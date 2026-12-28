
import {
  timingSafeEqual,
  createHmac
} from 'node:crypto';
import {
  db, json, isAdmin, adminToken,
  requireEnv, errorMessage,
  createPinHash, verifyPinHash
} from '../lib/server.js';
const fields = [
  'id', 'sku', 'barcode', 'name', 'category',
  'price', 'stock', 'location',
  'image_url', 'description', 'synonyms'
];
function getLoginIpHash(req) {
  const forwarded = req.headers['x-forwarded-for'];
  const ip = req.headers['x-real-ip'] ||
    (typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : null) ||
    req.socket?.remoteAddress ||
    '127.0.0.1';

  return createHmac(
    'sha256',
    process.env.SESSION_SECRET
  )
    .update(String(ip).trim())
    .digest('hex');
}
export default async function handler(req, res) {
  if (!requireEnv()) {
    return json(res, 500, {
      error: 'Server belum dikonfigurasi.'
    });
  }

  try {
    const body = req.body || {};

    const { action } = req.method === 'GET'
      ? req.query
      : body;
   // LOGIN ADMIN + MIGRASI PIN + PROTEKSI BRUTE-FORCE
if (req.method === 'POST' && action === 'login') {
  const ipHash = getLoginIpHash(req);

  if (!ipHash) {
    return json(res, 503, {
      error: 'Identitas koneksi tidak tersedia. Coba kembali.'
    });
  }

  // Cek apakah IP sedang diblokir (dengan fallback aman jika fungsi RPC belum dibuat)
  try {
    const { data: blocked, error: blockError } = await db
      .rpc('admin_login_is_blocked', {
        p_ip_hash: ipHash
      });

    if (!blockError && blocked === true) {
      return json(res, 429, {
        error: 'Terlalu banyak percobaan PIN salah. Coba lagi 15 menit kemudian.'
      });
    }
  } catch (e) {
    console.warn('RPC admin_login_is_blocked tidak aktif:', e.message);
  }

  const pin = String(body.pin || '');
  const adminPin = String(process.env.ADMIN_PIN || '');

  let valid = false;

  // Baca hash PIN dari database
  const { data: security, error: readError } = await db
    .from('admin_security')
    .select('pin_hash')
    .eq('id', 1)
    .maybeSingle();

  if (readError) throw readError;

  // Verifikasi hash yang sudah tersimpan
  if (security?.pin_hash) {
    if (pin && pin.length <= 100) {
      valid = await verifyPinHash(
        pin,
        security.pin_hash
      );
    }
  } else {
    // Migrasi pertama dari ADMIN_PIN Vercel
    if (pin && pin.length <= 100 && adminPin) {
      const a = Buffer.from(pin);
      const b = Buffer.from(adminPin);

      const legacyValid =
        a.length === b.length &&
        timingSafeEqual(a, b);

      if (legacyValid) {
        const pinHash = await createPinHash(pin);

        const { error: insertError } = await db
          .from('admin_security')
          .insert({
            id: 1,
            pin_hash: pinHash
          });

        if (!insertError) {
          valid = true;
        } else {
          // Antisipasi login bersamaan
          const { data: latest, error: latestError } =
            await db
              .from('admin_security')
              .select('pin_hash')
              .eq('id', 1)
              .maybeSingle();

          if (latestError) throw latestError;

          if (latest?.pin_hash) {
            valid = await verifyPinHash(
              pin,
              latest.pin_hash
            );
          } else {
            throw insertError;
          }
        }
      }
    }
  }

  // Jika PIN salah, catat percobaan
  if (!valid) {
    try {
      const { data: failureData, error: failureError } =
        await db.rpc('record_admin_login_failure', {
          p_ip_hash: ipHash
        });

      if (!failureError && failureData) {
        const failure = Array.isArray(failureData)
          ? failureData[0]
          : failureData;

        if (failure?.blocked_until) {
          return json(res, 429, {
            error: '5 kali PIN salah. Login diblokir sementara selama 15 menit.'
          });
        }
      }
    } catch (e) {
      console.warn('RPC record_admin_login_failure tidak aktif:', e.message);
    }

    return json(res, 401, {
      error: 'PIN admin salah.'
    });
  }

  // PIN benar: hapus penghitung kesalahan
  try {
    await db.rpc('reset_admin_login_attempts', {
      p_ip_hash: ipHash
    });
  } catch (e) {
    console.warn('RPC reset_admin_login_attempts tidak aktif:', e.message);
  }

  return json(res, 200, {
    token: await adminToken()
  });
}
    // GANTI PIN ADMIN
if (req.method === 'POST' && action === 'change-pin') {
  if (!(await isAdmin(req))) {
    return json(res, 403, {
      error: 'Akses admin diperlukan.'
    });
  }

  const { oldPin, newPin, confirmPin } = body;

  if (
    typeof oldPin !== 'string' ||
    typeof newPin !== 'string' ||
    typeof confirmPin !== 'string' ||
    !oldPin ||
    !newPin ||
    !confirmPin
  ) {
    return json(res, 400, {
      error: 'Semua kolom PIN wajib diisi.'
    });
  }

  if (newPin !== confirmPin) {
    return json(res, 400, {
      error: 'PIN baru dan konfirmasi tidak sama.'
    });
  }

  if (oldPin === newPin) {
    return json(res, 400, {
      error: 'PIN baru harus berbeda dari PIN lama.'
    });
  }

  const { data: security, error: readError } = await db
    .from('admin_security')
    .select('pin_hash')
    .eq('id', 1)
    .maybeSingle();

  if (readError) throw readError;

  if (!security || !security.pin_hash) {
    return json(res, 500, {
      error: 'Data keamanan PIN admin tidak ditemukan.'
    });
  }

  const validOldPin = await verifyPinHash(
    oldPin,
    security.pin_hash
  );

  if (!validOldPin) {
    return json(res, 401, {
      error: 'PIN lama salah.'
    });
  }

  const newHash = await createPinHash(newPin);

  const { error: updateError } = await db
    .from('admin_security')
    .update({
      pin_hash: newHash,
      updated_at: new Date().toISOString()
    })
    .eq('id', 1);

  if (updateError) throw updateError;

  return json(res, 200, {
    message: 'PIN admin berhasil diganti.'
  });
}
    // ==================================
// UPDATE GALERI FOTO PRODUK
// ==================================

if (req.method === 'POST' && action === 'update-photos') {
if (!(await isAdmin(req))) {
    return json(res, 401, {
      error: 'Akses admin diperlukan.'
    });
  }

  const { id, image_url } = body;

  if (!id) {
    return json(res, 400, {
      error: 'ID produk tidak ditemukan.'
    });
  }

  if (
    typeof image_url !== 'string' ||
    image_url.length > 5000
  ) {
    return json(res, 400, {
      error: 'Data URL foto tidak valid atau terlalu panjang.'
    });
  }

  const { data, error } = await db
    .from('products')
    .update({
      image_url: image_url
    })
    .eq('id', id)
    .select('id, sku, image_url')
    .maybeSingle();

  if (error) throw error;

  if (!data) {
    return json(res, 404, {
      error: 'Produk tidak ditemukan.'
    });
  }

  return json(res, 200, {
    success: true,
    product: data
  });
}
    // TAMBAH / UPDATE PRODUK — VALIDASI INPUT
if (req.method === 'POST' && action === 'upsert') {
    if (!(await isAdmin(req))) {
    return json(res, 401, {
      error: 'Akses admin diperlukan.'
    });
  }
  const rows = Array.isArray(body.products)
    ? body.products
    : body.product
      ? [body.product]
      : [];

  if (!rows.length || rows.length > 500) {
    return json(res, 400, {
      error: 'Jumlah data tidak valid.'
    });
  }

  const clean = [];

  for (const p of rows) {
    if (
      !p ||
      typeof p !== 'object' ||
      Array.isArray(p)
    ) {
      return json(res, 400, {
        error: 'Format data produk tidak valid.'
      });
    }

    const out = {};

    // Ambil hanya field yang diizinkan
    for (const field of fields) {
      if (p[field] !== undefined) {
        out[field] = p[field];
      }
    }

    if (out.id && typeof out.id === 'string' && out.id.trim()) {
      out.id = out.id.trim();
    } else {
      delete out.id;
    }

    // Validasi SKU dan nama
    if (
      typeof out.sku !== 'string' &&
      typeof out.sku !== 'number'
    ) {
      return json(res, 400, {
        error: 'SKU tidak valid.'
      });
    }

    if (
      typeof out.name !== 'string' ||
      !out.name.trim()
    ) {
      return json(res, 400, {
        error: 'Nama barang wajib diisi.'
      });
    }

    out.sku = String(out.sku).trim();
    out.name = out.name.trim();

    if (!out.sku || out.sku.length > 100) {
      return json(res, 400, {
        error: 'SKU kosong atau terlalu panjang.'
      });
    }

    if (out.name.length > 300) {
      return json(res, 400, {
        error: 'Nama barang terlalu panjang.'
      });
    }

    // Validasi field teks
    const textLimits = {
      barcode: 100,
      category: 150,
      location: 150,
      image_url: 5000,
      description: 5000
    };

    for (const [field, max] of Object.entries(textLimits)) {
      if (out[field] === undefined || out[field] === null) {
        continue;
      }

      if (
        typeof out[field] !== 'string' &&
        typeof out[field] !== 'number'
      ) {
        return json(res, 400, {
          error: `Format ${field} tidak valid.`
        });
      }

      out[field] = String(out[field]).trim();

      if (out[field].length > max) {
        return json(res, 400, {
          error: `${field} terlalu panjang.`
        });
      }
    }

    // Validasi harga
    const price = out.price === '' ? 0 : (out.price ?? 0);

    if (
      price === '' ||
      !Number.isFinite(Number(price)) ||
      Number(price) < 0 ||
      Number(price) > 1000000000000
    ) {
      return json(res, 400, {
        error: 'Harga produk tidak valid.'
      });
    }

    out.price = Number(price);

    // Validasi stok
    const stock = out.stock === '' ? 0 : (out.stock ?? 0);

    if (
      stock === '' ||
      !Number.isFinite(Number(stock)) ||
      !Number.isInteger(Number(stock)) ||
      Number(stock) < 0 ||
      Number(stock) > 1000000000
    ) {
      return json(res, 400, {
        error: 'Jumlah stok tidak valid.'
      });
    }

    out.stock = Number(stock);

    // Validasi sinonim pencarian
    if (out.synonyms !== undefined && out.synonyms !== null) {
      if (Array.isArray(out.synonyms)) {
        if (
          out.synonyms.length > 50 ||
          out.synonyms.some(
            s => typeof s !== 'string' || s.length > 100
          )
        ) {
          return json(res, 400, {
            error: 'Sinonim produk tidak valid.'
          });
        }
      } else if (
        typeof out.synonyms !== 'string' ||
        out.synonyms.length > 2000
      ) {
        return json(res, 400, {
          error: 'Sinonim produk tidak valid.'
        });
      }
    }

    clean.push(out);
  }

  const { error } = await db
    .from('products')
    .upsert(clean, {
      onConflict: 'sku'
    });

  if (error) throw error;

  return json(res, 200, {
    success: true,
    imported: clean.length
  });
}
    

    // ==================================
    // PERUBAHAN STOK
    // ==================================

    if (req.method === 'PATCH' && action === 'stock') {
      if (!(await isAdmin(req))) {
  return json(res, 401, {
    error: 'Akses admin diperlukan.'
  });
}
      const {
        id,
        change,
        reason,
        actor
      } = body;

      if (
        !Number.isInteger(change) ||
        !change ||
        Math.abs(change) > 100000
      ) {
        return json(res, 400, {
          error: 'Perubahan stok tidak valid.'
        });
      }

      let updatedProduct = null;

      try {
        const { data, error } = await db.rpc(
          'change_product_stock',
          {
            product_uuid: id,
            stock_delta: change,
            log_reason: String(
              reason || 'Penyesuaian stok'
            ).slice(0, 200),
            log_actor: String(
              actor || 'Admin'
            ).slice(0, 80)
          }
        );

        if (!error && data) {
          updatedProduct = data;
        } else if (error) {
          throw error;
        }
      } catch (rpcErr) {
        console.warn('RPC change_product_stock tidak tersedia, fallback direct update:', rpcErr.message);
        const { data: current, error: getErr } = await db
          .from('products')
          .select('id, stock')
          .eq('id', id)
          .single();

        if (getErr || !current) {
          return json(res, 404, { error: 'Produk tidak ditemukan.' });
        }

        const newStock = Math.max(0, (current.stock || 0) + change);
        const { data: directUpdate, error: updErr } = await db
          .from('products')
          .update({ stock: newStock })
          .eq('id', id)
          .select('*')
          .single();

        if (updErr) throw updErr;
        updatedProduct = directUpdate;

        try {
          await db.from('stock_logs').insert({
            product_id: id,
            change,
            reason: String(reason || 'Penyesuaian stok').slice(0, 200),
            actor: String(actor || 'Admin').slice(0, 80)
          });
        } catch (_) {}
      }

      return json(res, 200, {
        product: updatedProduct
      });
    }

    // ==================================
    // HAPUS PRODUK
    // ==================================

if (req.method === 'DELETE') {
  if (!(await isAdmin(req))) {
    return json(res, 401, {
      error: 'Akses admin diperlukan.'
    });
  }

  const { id } = req.query;

  if (!id) {
    return json(res, 400, {
      error: 'ID tidak ditemukan.'
    });
  }

  const { error } = await db
    .from('products')
    .delete()
    .eq('id', id);

  if (error) throw error;

  return json(res, 200, {
    success: true
  });
}
    // PENCARIAN KANDIDAT BUAT SCAN FOTO
if (req.method === 'POST' && action === 'candidates') {
  const rawKeywords = Array.isArray(body.keywords) ? body.keywords : [];
  const brand = typeof body.brand === 'string' ? body.brand.trim() : '';

  // Pecah keyword jadi kata-kata bersih
  const tokens = [...new Set(
    [...rawKeywords, brand]
      .join(' ')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(t => t.length >= 3)
  )].slice(0, 8);

  if (!tokens.length) {
    return json(res, 200, { products: [] });
  }

  // Cari per kata, bukan frasa persis
    const orFilter = tokens
    .flatMap(t => [
      `name.ilike.%${t}%`,
      `ai_description.ilike.%${t}%`
    ])
    .join(',');

    const kolom = 'id, sku, barcode, name, category, price, stock, location, image_url, description, synonyms, ai_description';

  // Barang berfoto diambil duluan, jangan sampai ketendang batas limit
  const { data: berfoto, error: errFoto } = await db
    .from('products')
    .select(kolom)
    .or(orFilter)
    .not('image_url', 'is', null)
    .neq('image_url', '')
    .limit(300);

  if (errFoto) throw errFoto;

  const { data: sisanya, error } = await db
    .from('products')
    .select(kolom)
    .or(orFilter)
    .limit(300);

  if (error) throw error;

  const gabungan = [];
  const skuTerlihat = new Set();
  for (const p of [...(berfoto || []), ...(sisanya || [])]) {
    if (skuTerlihat.has(p.sku)) continue;
    skuTerlihat.add(p.sku);
    gabungan.push(p);
  }

    const stem = (w) => w
    .replace(/ies$/, 'y')
    .replace(/(ses|xes|zes|ches|shes)$/, (m) => m.slice(0, -2))
    .replace(/s$/, '');

    const score = (p) => {
    const name = (p.name || '').toLowerCase();
        const desc = `${p.ai_description || ''} ${p.description || ''}`.toLowerCase();
    const syn = (Array.isArray(p.synonyms)
      ? p.synonyms.join(' ')
      : String(p.synonyms || '')).toLowerCase();
    const words = name.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).map(stem);
    const descWords = `${desc} ${syn}`.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).map(stem);
    let s = 0;
    for (const t of tokens) {
      if (words.includes(stem(t))) s += 3;
      else if (descWords.includes(stem(t))) s += 2;
      else if (name.includes(t) || desc.includes(t) || syn.includes(t)) s += 1;
    }
    if (brand && name.includes(brand.toLowerCase())) s += 5;
    else if (brand && desc.includes(brand.toLowerCase())) s += 3;
    if (p.image_url) s += 3;
    return s;
  };

  let ranked = gabungan
    .map(p => ({ ...p, _score: score(p) }))
    .filter(p => p._score > 0)
    .sort((a, b) =>
      b._score - a._score ||
      (b.image_url ? 1 : 0) - (a.image_url ? 1 : 0) ||
      (b.stock || 0) - (a.stock || 0)
    );

  // Perluas dari lokasi yang paling ngumpul
  const locCount = {};
  for (const p of ranked.slice(0, 30)) {
    const prefix = (p.location || '').slice(0, 4);
    if (prefix.length === 4) locCount[prefix] = (locCount[prefix] || 0) + 1;
  }
  const topLoc = Object.entries(locCount).sort((a, b) => b[1] - a[1])[0];

  if (topLoc && topLoc[1] >= 3) {
    const { data: neighbors } = await db
      .from('products')
      .select('id, sku, barcode, name, category, price, stock, location, image_url, description, synonyms')
      .ilike('location', `${topLoc[0]}%`)
      .limit(150);

    const seen = new Set(ranked.map(p => p.sku));
    for (const p of neighbors || []) {
      if (!seen.has(p.sku)) {
        const s = score(p);
        if (s > 0) ranked.push({ ...p, _score: s });
      }
    }
    ranked.sort((a, b) => b._score - a._score);
  }

  return json(res, 200, { products: ranked.slice(0, 50) });
}
        // GET: membaca daftar barang
    if (req.method === 'GET') {
      if (action === 'logs') {
        const { id } = req.query;
        if (!id) return json(res, 400, { error: 'ID produk diperlukan.' });

        try {
          const { data: logs, error: logErr } = await db
            .from('stock_logs')
            .select('*')
            .eq('product_id', id)
            .order('created_at', { ascending: false })
            .limit(50);

          if (!logErr && logs) {
            return json(res, 200, { logs });
          }
        } catch (_) {}

        return json(res, 200, { logs: [] });
      }

      const q = String(req.query.q || '')
        .replace(/[^\p{L}\p{N}\s-]/gu, '')
        .trim()
        .slice(0, 80);

      const category = String(req.query.category || '').trim();
      const location = String(req.query.location || '').trim();
      const stockFilter = String(req.query.stock || '').trim();

      const pageNum = Number(req.query.page);
      const page = Number.isInteger(pageNum) && pageNum >= 0
        ? Math.min(pageNum, 100000)
        : 0;

      const limitNum = Number(req.query.limit);
      const limit = Number.isInteger(limitNum) && limitNum > 0
        ? Math.min(limitNum, 200)
        : 30;

      let query = db
        .from('products')
        .select('*')
        .order('name')
        .range(page * limit, (page * limit) + limit - 1);

      if (q) {
        query = query.or(
          `name.ilike.%${q}%,sku.ilike.%${q}%,barcode.ilike.%${q}%,description.ilike.%${q}%`
        );
      }

      if (category) {
        query = query.eq('category', category);
      }

      if (location) {
        query = query.eq('location', location);
      }

      if (stockFilter === 'empty') {
        query = query.eq('stock', 0);
      } else if (stockFilter === 'low') {
        query = query.gte('stock', 1).lte('stock', 4);
      } else if (stockFilter === 'safe') {
        query = query.gte('stock', 5);
      }

      const { data, error } = await query;

      if (error) {
        console.error('PRODUCTS GET ERROR:', error);
        return json(res, 500, {
          error: 'Gagal mengambil data barang.'
        });
      }

      return json(res, 200, {
        products: data || []
      });
    }

    return json(res, 405, {
      error: 'Metode tidak didukung.'
    });

  } catch (error) {
    console.error('PRODUCTS API ERROR:', error);

    return json(res, 400, {
      error: errorMessage(error)
    });
  }
}
