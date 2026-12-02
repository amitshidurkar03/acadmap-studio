const GEMINI_MODEL = 'gemini-3.5-flash-lite';
const GROQ_MODELS = { quick: 'openai/gpt-oss-20b', default: 'openai/gpt-oss-120b' };
const MAX_PROMPT_CHARS = 35000;
const HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

function json(status, payload, headers = {}) {
  return Response.json(payload, { status, headers: { ...HEADERS, ...headers } });
}

function parseItems(text) {
  const parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed?.items)) return parsed.items;
  const array = parsed && typeof parsed === 'object' && Object.values(parsed).find(Array.isArray);
  if (array) return array;
  throw new Error('AI response did not contain an array.');
}

async function requestModel(url, headers, payload, timeout) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeout)
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(new Error('AI provider request failed.'), { status: response.status });
  }
  return response.json();
}

async function askGemini(prompt, key) {
  const result = await requestModel(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
    { 'x-goog-api-key': key },
    {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.2 }
    },
    10000
  );
  const parts = result.candidates?.[0]?.content?.parts ?? [];
  return parseItems(parts.filter(part => !part.thought).map(part => part.text ?? '').join(''));
}

async function askGroq(prompt, model, key) {
  const result = await requestModel(
    'https://api.groq.com/openai/v1/chat/completions',
    { Authorization: `Bearer ${key}` },
    {
      model,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'Return a JSON object with one property, "items", containing the exact array requested.' },
        { role: 'user', content: prompt }
      ]
    },
    14000
  );
  return parseItems(result.choices?.[0]?.message?.content ?? '');
}

export default async function handler(request) {
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  const groqKey = process.env.GROQ_API_KEY?.trim();
  const gemini = Boolean(geminiKey);
  const groq = Boolean(groqKey);

  if (request.method !== 'GET' && request.method !== 'POST') {
    return json(405, { ok: false, error: 'Method not allowed.' }, { Allow: 'GET, POST' });
  }
  if (!gemini && !groq) {
    return json(503, { ok: false, gemini, groq, error: 'AI is not configured for this deploy.' });
  }
  if (request.method === 'GET') return json(200, { ok: true, gemini, groq });

  const contentType = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    return json(415, { ok: false, error: 'Send a JSON request body.' });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json(400, { ok: false, error: 'Invalid JSON request body.' });
  }
  const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
  if (!prompt) return json(400, { ok: false, error: 'Prompt is required.' });
  if (prompt.length > MAX_PROMPT_CHARS) {
    return json(413, { ok: false, error: `Prompt exceeds ${MAX_PROMPT_CHARS} characters.` });
  }

  let geminiRateLimited = false;
  let lastStatus;
  if (gemini && !(groq && body.skipGemini === true)) {
    try {
      const data = await askGemini(prompt, geminiKey);
      return json(200, { ok: true, data, provider: 'Gemini', model: GEMINI_MODEL });
    } catch (error) {
      lastStatus = error.status;
      geminiRateLimited = lastStatus === 429;
    }
  }

  if (groq) {
    const model = GROQ_MODELS[body.tier === 'quick' ? 'quick' : 'default'];
    try {
      const data = await askGroq(prompt, model, groqKey);
      return json(200, { ok: true, data, provider: 'Groq', model, geminiRateLimited });
    } catch (error) {
      lastStatus = error.status;
    }
  }

  if (lastStatus === 429) {
    return json(429, {
      ok: false, geminiRateLimited, error: 'AI usage is temporarily rate limited. Please try again shortly.'
    });
  }
  return json(502, { ok: false, geminiRateLimited, error: 'AI could not generate a response. Please try again.' });
}
