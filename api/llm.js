// Vercel serverless function: proxies "Ask the Compass" requests to Google Gemini.
// The API key stays on the server (Vercel environment variable GEMINI_API_KEY).
const hits = new Map(); // best-effort per-IP rate limit (per warm instance)
const LIMIT = Number(process.env.RATE_LIMIT || 40), WINDOW_MS = 10 * 60 * 1000;

function limited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < WINDOW_MS);
  arr.push(now); hits.set(ip, arr);
  return arr.length > LIMIT;
}

async function callGemini(model, key, body) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}

// Normalise citation markers to [D] / [n] and drop markdown bold, so the page can render them
function cleanText(t) {
  return String(t || '').replace(/\*\*/g, '').replace(/\[([^\[\]]{1,80})\]/g, (m, inner) => {
    const parts = inner.split(/[,،;]/).map(x => x.trim());
    const out = [];
    for (const x of parts) {
      if (/^\d{1,3}$/.test(x)) out.push(x);
      else if (/^(D|dashboard\b.*|لوحة.*|بيانات اللوحة.*)$/i.test(x)) out.push('D');
      else return m;
    }
    return '[' + [...new Set(out)].join(', ') + ']';
  });
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST only' }); return; }
  const key = process.env.GEMINI_API_KEY;
  if (!key) { res.status(503).json({ error: 'AI is not configured on this server' }); return; }
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (limited(ip)) { res.status(429).json({ error: 'Too many requests. Wait a few minutes.' }); return; }

  let p = req.body;
  if (typeof p === 'string') { try { p = JSON.parse(p); } catch (e) { p = null; } }
  const msgs = p && Array.isArray(p.messages) ? p.messages : null;
  if (!msgs || !msgs.length || msgs.length > 30) { res.status(400).json({ error: 'Bad request' }); return; }
  const total = msgs.reduce((n, m) => n + String(m.content || '').length, 0);
  if (total > 600000) { res.status(413).json({ error: 'Request too large' }); return; }

  const contents = msgs.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: String(m.content || '') }] }));
  const generationConfig = { temperature: 0.3, maxOutputTokens: p.tier === 'complex' ? 12000 : 4000 };
  if (p.json) generationConfig.responseMimeType = 'application/json';

  // quick + default (chat, keywords, shorten/rephrase): fast model; complex (reports, regenerate): stronger model with low thinking
  const fast = process.env.GEMINI_MODEL_FAST || 'gemini-3.5-flash-lite';
  const strong = process.env.GEMINI_MODEL || 'gemini-3.7-flash';
  const primary = p.tier === 'complex' ? strong : fast;
  const models = [primary, 'gemini-3.6-flash', 'gemini-2.5-flash'].filter((m, i, a) => a.indexOf(m) === i);
  if (p.tier === 'complex') generationConfig.thinkingConfig = { thinkingLevel: 'low' };

  try {
    for (const model of models) {
      let { status, d } = await callGemini(model, key, { contents, generationConfig });
      if (status === 400 && generationConfig.thinkingConfig) { delete generationConfig.thinkingConfig; ({ status, d } = await callGemini(model, key, { contents, generationConfig })); }
      if (status === 404) continue; // model name not available: try the next one
      if (status === 429) { res.status(429).json({ error: 'The AI quota is used up for now. Try again later.' }); return; }
      if (status >= 400) { res.status(502).json({ error: (d.error && d.error.message) || ('Gemini error ' + status) }); return; }
      const text = ((d.candidates && d.candidates[0] && d.candidates[0].content && d.candidates[0].content.parts) || []).map(x => x.text || '').join('');
      res.status(200).json({ text: cleanText(text), model });
      return;
    }
    res.status(502).json({ error: 'No Gemini model is available for this key' });
  } catch (e) {
    res.status(502).json({ error: 'Could not reach Gemini' });
  }
};
