const DEFAULT_MODELS = [...new Set([
  process.env.GEMINI_MODEL,
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite', 
  'gemini-3.1-flash-lite'
].filter(Boolean))];

const MAX_IMAGE_CHARS = 4_000_000; // ~3 MB file asli, di bawah batas body Vercel 4,5 MB
const MAX_CANDIDATES = 50;

function parseJsonSafe(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;
  const cleaned = rawText
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const jsonMatch = cleaned.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
    if (jsonMatch) {
      try {
        return JSON.parse(jsonMatch[0]);
      } catch {}
    }
    return null;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Metode tidak didukung.' });
  }

  // Opsional: kalau AI_ACCESS_TOKEN diisi di Vercel, request wajib bawa header x-ai-token
  const accessToken = process.env.AI_ACCESS_TOKEN;
  if (accessToken && req.headers['x-ai-token'] !== accessToken) {
    return res.status(401).json({ error: 'Akses ditolak.' });
  }

  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    return res.status(503).json({
      error: 'GEMINI_API_KEY belum dikonfigurasi di Vercel Settings.'
    });
  }

  try {
    const { action, image, mimeType, name, query, candidates } = req.body || {};

    const safeName = typeof name === 'string' ? name.slice(0, 200) : '';
    const safeQuery = typeof query === 'string' ? query.slice(0, 500) : '';
    const safeCandidates = Array.isArray(candidates)
      ? candidates.slice(0, MAX_CANDIDATES)
      : [];

    const prompts = {
            identify: `Identify the main product in the photo for warehouse inventory search.
The product database uses ENGLISH product names, often truncated, like "SILICONE PENCIL BAG" or "INDOOR SLIPPER".
Pattern: material + distinctive feature + product type.
Rules:
- "name" and "keywords" MUST be in English, written the way a retail product name would be.
- Read visible text on the packaging. Put the brand in "brand" exactly as printed, uppercase. If no brand is readable, use null. Never guess a brand.
- Keywords: max 6 single words or short phrases. MUST include, when visible: material (silicone, plush, stainless), pattern or motif (striped, donut, pizza, cartoon), main color (red, pink, beige), and product type.
- Include likely alternative names used in product listings, e.g. pencil case also "pencil bag", drinking bottle also "tumbler" and "flask", slippers also "sandal" and "slides".
- NEVER output generic category words as keywords: fashion, footwear, accessories, household, kitchen, stationery, toys, sports, beauty, item, product, set.
- "category" is one of: hardware, electrical, automotive, kitchen, household, beauty, fashion, stationery, craft, toys, sports, other.
Output valid JSON only:
{"name":"striped indoor slipper","brand":null,"category":"fashion","color":"red white","pattern":"striped","material":"plush","keywords":["striped","red","plush","slipper","sandal","indoor"],"ocr":[]}`,

      describe: `Buat deskripsi sangat singkat dan kategori untuk barang gudang.
Nama produk: ${safeName}.
JSON valid: {"description":"","category":"","synonyms":[]}.`,

      search: `Ubah kalimat pengguna menjadi maksimal 5 kata kunci pencarian barang gudang.
Kalimat: ${safeQuery}.
JSON valid: {"keywords":[],"category":null}.`,

            verify: `You match a PHOTO of a product against CANDIDATE product photos.
The first image is the searched photo. Each following image is labeled with its SKU.
Rules:
1. Compare visually: product type, shape, color, pattern or motif, material, printed design.
2. Same product type but different color or pattern: similarity 40-60 maximum.
3. Same type, same color family, similar pattern: 65-84.
4. Same type, same color, same pattern or printed design: 85-99.
5. Different product type: similarity 0, do not include.
6. Candidates without a labeled image below can only match by name: similarity 40 maximum.
7. Return at most 5 matches, sorted by similarity descending.
Reply with valid JSON only:
{"jenis_barang":"indoor slipper","matches":[{"sku":"...","similarity":95,"reason":"same red striped plush slipper"}]}
Candidate list:
${JSON.stringify(safeCandidates.map(c => ({ sku: c.sku, name: c.name })))}`
    };            

    if (!prompts[action]) {
      return res.status(400).json({ error: 'Jenis permintaan AI tidak dikenal.' });
    }

    if ((action === 'identify' || action === 'verify') && !image) {
      return res.status(400).json({ error: 'Foto wajib dikirim.' });
    }
    if (action === 'verify' && safeCandidates.length === 0) {
      return res.status(400).json({ error: 'Daftar produk kosong.' });
    }

    const parts = [{ text: prompts[action] }];

    if (image) {
      if (typeof image !== 'string') {
        return res.status(400).json({ error: 'Format foto tidak valid.' });
      }
      if (!/^image\/(jpeg|png|webp)$/.test(mimeType || '')) {
        return res.status(400).json({ error: 'Format foto harus JPG, PNG, atau WebP.' });
      }
      if (image.length > MAX_IMAGE_CHARS) {
        return res.status(413).json({
          error: 'Ukuran foto terlalu besar. Kompres dulu sebelum dikirim.'
        });
      }

      parts.push({
        inlineData: {
          mimeType,
          data: image.replace(/^data:image\/[a-z]+;base64,/i, '')
        }
      });
    }
    if (action === 'verify') {
      const berfoto = safeCandidates
        .filter(c => c.image_url)
        .slice(0, 10);

      for (const c of berfoto) {
        try {
          const url = String(c.image_url).split(',')[0].trim();
          const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
          if (!r.ok) continue;
          const buf = Buffer.from(await r.arrayBuffer());
          if (buf.length > 1_500_000) continue;
          parts.push({ text: `Candidate SKU ${c.sku}, name ${c.name}:` });
          parts.push({
            inlineData: {
              mimeType: r.headers.get('content-type')?.split(';')[0] || 'image/jpeg',
              data: buf.toString('base64')
            }
          });
        } catch (_) {}
      }
    }

    let result = null;
    let lastError = null;
    let sawRateLimit = false;

    for (const modelName of DEFAULT_MODELS) {
      try {
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent`;
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': key
          },
          body: JSON.stringify({
            contents: [{ parts }],
            generationConfig: {
              responseMimeType: 'application/json',
              temperature: 0.1
            }
          }),
          signal: AbortSignal.timeout(20000)
        });

        if (response.ok) {
          result = await response.json();
          break;
        }

        const errText = await response.text().catch(() => '');
        console.warn(`Gemini model ${modelName} gagal (${response.status}):`, errText);

        if (errText.includes('API_KEY_INVALID')) {
          return res.status(400).json({
            error: 'GEMINI_API_KEY tidak valid. Periksa kembali di Google AI Studio.'
          });
        }
        if (response.status === 429) {
          // Kuota per model, jadi coba model berikutnya dulu
          sawRateLimit = true;
          lastError = new Error(`HTTP 429: ${errText}`);
          continue;
        }

        lastError = new Error(`HTTP ${response.status}: ${errText}`);
      } catch (err) {
        // Termasuk timeout dari AbortSignal
        console.warn(`Gemini model ${modelName} error:`, err.message);
        lastError = err;
      }
    }

    if (!result) {
      if (sawRateLimit) {
        return res.status(429).json({
          error: 'Batas kuota Gemini tercapai. Silakan coba sebentar lagi.'
        });
      }
      throw lastError || new Error('Semua model Gemini tidak merespons.');
    }

    const candidate = result.candidates?.[0];
    const output = candidate?.content?.parts?.map(p => p.text || '').join('');

    if (!output) {
      const reason = candidate?.finishReason || result.promptFeedback?.blockReason;
      throw new Error(reason ? `EMPTY_RESPONSE:${reason}` : 'EMPTY_RESPONSE');
    }

    const parsed = parseJsonSafe(output);
    if (!parsed) {
      throw new Error('AI mengembalikan format tidak valid.');
    }

    return res.status(200).json({ result: parsed });

  } catch (error) {
    console.error('AI error:', error.message);
    return res.status(502).json({
      error: 'AI belum dapat memproses permintaan. Silakan coba lagi.'
    });
  }
}
