/* ==========================================================================
   Nova — /api/chat  (Vercel Edge Function)
   --------------------------------------------------------------------------
   A tiny streaming proxy so a public deployment can use AI without exposing
   the API key in the browser.

   Environment variables (set in Vercel → Project → Settings → Environment
   Variables, or in .env for `vercel dev`):

     GEMINI_API_KEY       – free key from https://aistudio.google.com/apikey
     OPENROUTER_API_KEY   – or a key from https://openrouter.ai/keys
     AI_PROVIDER          – optional: "gemini" or "openrouter" (which one wins
                            if both keys are set)
     GEMINI_MODEL         – optional, default "gemini-flash-latest"
     OPENROUTER_MODEL     – optional, default "openrouter/free"

   Endpoints:
     GET  /api/chat  → { ok, provider, model }  (used by the site to detect
                        that Server AI is available)
     POST /api/chat  → plain-text stream of the assistant's reply

   This file is written for Vercel's Edge runtime (Web Fetch API + streams).
   ========================================================================== */

export const config = { runtime: 'edge' };

const DEFAULT_SYSTEM_PROMPT =
  'You are Nova, a friendly, sharp and helpful AI assistant. ' +
  'Answer clearly and concisely. Use Markdown when it helps (short paragraphs, lists, code blocks with language tags). ' +
  'If you are unsure about something, say so instead of inventing facts.';

const MAX_MESSAGES = 24;
const MAX_MESSAGE_CHARS = 8000;
const MAX_TOTAL_CHARS = 48000;
const MAX_SYSTEM_CHARS = 1000;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function trimEnv(name) {
  return String(process.env[name] || '').trim();
}

function getConfig() {
  const forced = trimEnv('AI_PROVIDER').toLowerCase();
  const geminiKey = trimEnv('GEMINI_API_KEY');
  const openrouterKey = trimEnv('OPENROUTER_API_KEY');

  const gemini = geminiKey
    ? { provider: 'gemini', key: geminiKey, model: trimEnv('GEMINI_MODEL') || 'gemini-flash-latest' }
    : null;
  const openrouter = openrouterKey
    ? { provider: 'openrouter', key: openrouterKey, model: trimEnv('OPENROUTER_MODEL') || 'openrouter/free' }
    : null;

  if (forced === 'openrouter') return openrouter || gemini;
  if (forced === 'gemini') return gemini || openrouter;
  return gemini || openrouter;
}

function cleanMessages(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];

  for (const m of raw.slice(-MAX_MESSAGES)) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    if (typeof m.content !== 'string') continue;
    const content = m.content.slice(0, MAX_MESSAGE_CHARS);
    if (!content.trim()) continue;
    out.push({ role: m.role, content });
  }

  // Trim oldest turns if the conversation is very large.
  let total = out.reduce((sum, m) => sum + m.content.length, 0);
  while (total > MAX_TOTAL_CHARS && out.length > 1) {
    total -= out[0].content.length;
    out.shift();
  }

  // Gemini expects the conversation to start with a user turn.
  while (out.length && out[0].role !== 'user') out.shift();
  return out;
}

/* --- Extract text deltas from each provider's SSE events --- */

function geminiExtract(data) {
  if (data && data.error) throw new Error(data.error.message || 'Gemini reported an error.');
  const candidate = data && data.candidates && data.candidates[0];
  if (!candidate) return '';
  const parts = (candidate.content && candidate.content.parts) || [];
  let text = '';
  for (const part of parts) {
    if (typeof part.text === 'string' && !part.thought) text += part.text;
  }
  return text;
}

function openRouterExtract(data) {
  if (data && data.error) {
    throw new Error(typeof data.error === 'string' ? data.error : data.error.message || 'OpenRouter reported an error.');
  }
  const choice = data && data.choices && data.choices[0];
  if (!choice) return '';
  const delta = choice.delta || choice.message || {};
  return typeof delta.content === 'string' ? delta.content : '';
}

/* --- Convert the provider's SSE stream into a plain-text stream --- */

function sseToTextStream(upstream, extract) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  return new ReadableStream({
    async start(controller) {
      const reader = upstream.body.getReader();
      let buffer = '';

      const send = (text) => {
        if (text) controller.enqueue(encoder.encode(text));
      };

      const handleLine = (line) => {
        line = line.replace(/\r$/, '');
        if (!line.startsWith('data:')) return;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') return;
        let data;
        try {
          data = JSON.parse(payload);
        } catch (e) {
          return;
        }
        try {
          send(extract(data));
        } catch (err) {
          send('\n\n⚠ ' + (err && err.message ? err.message : 'The AI service reported an error.'));
        }
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let newline;
          while ((newline = buffer.indexOf('\n')) !== -1) {
            handleLine(buffer.slice(0, newline));
            buffer = buffer.slice(newline + 1);
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) handleLine(buffer);
      } catch (e) {
        send('\n\n⚠ The connection to the AI service was interrupted. Please try again.');
      } finally {
        try {
          controller.close();
        } catch (e) {}
        try {
          reader.releaseLock();
        } catch (e) {}
      }
    },
    cancel() {
      try {
        upstream.body.cancel();
      } catch (e) {}
    },
  });
}

async function upstreamError(upstream) {
  let detail = '';
  try {
    const text = await upstream.text();
    try {
      const data = JSON.parse(text);
      const err = data && data.error;
      detail = typeof err === 'string' ? err : (err && err.message) || '';
    } catch (e) {
      detail = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    }
  } catch (e) {}
  detail = String(detail || '').slice(0, 300);

  const status = upstream.status;
  let message;
  if (status === 429) {
    message = 'The shared AI key is rate-limited right now. Please wait a moment and try again.';
  } else if (status === 401 || status === 403) {
    message = 'The server AI key was rejected. Check the API key in your hosting environment settings.';
  } else if (status === 400) {
    message = 'The AI request was rejected.' + (detail ? ' ' + detail : '');
  } else if (status === 404) {
    message = 'The configured AI model was not found. Check the model name in your hosting environment settings.';
  } else {
    message = 'The AI service returned an error (' + status + ').' + (detail ? ' ' + detail : '');
  }

  return jsonResponse({ error: message }, status === 429 ? 429 : 502);
}

/* --- Main handler --- */

export default async function handler(request) {
  const config = getConfig();

  if (request.method === 'GET') {
    if (!config) return jsonResponse({ ok: false, error: 'Server AI is not configured.' }, 503);
    return jsonResponse({ ok: true, provider: config.provider, model: config.model });
  }

  if (request.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed.' }, 405);
  }

  if (!config) {
    return jsonResponse(
      { error: 'Server AI is not configured yet. Add GEMINI_API_KEY or OPENROUTER_API_KEY in your hosting environment.' },
      503
    );
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ error: 'Invalid JSON body.' }, 400);
  }
  if (!body || typeof body !== 'object') {
    return jsonResponse({ error: 'Invalid request.' }, 400);
  }

  const messages = cleanMessages(body.messages);
  if (!messages.length || messages[messages.length - 1].role !== 'user') {
    return jsonResponse({ error: 'Send at least one user message.' }, 400);
  }

  const custom = typeof body.system === 'string' ? body.system.trim().slice(0, MAX_SYSTEM_CHARS) : '';
  const system = DEFAULT_SYSTEM_PROMPT + (custom ? '\n\nExtra instructions from the user: ' + custom : '');

  const headers = {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Content-Type-Options': 'nosniff',
  };

  try {
    let upstream;
    let extract;

    if (config.provider === 'gemini') {
      const model = config.model.replace(/^models\//, '');
      const url =
        'https://generativelanguage.googleapis.com/v1beta/models/' +
        encodeURIComponent(model) +
        ':streamGenerateContent?alt=sse&key=' +
        encodeURIComponent(config.key);

      upstream = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: messages.map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
          })),
          systemInstruction: { parts: [{ text: system }] },
          generationConfig: { temperature: 0.8, maxOutputTokens: 8192 },
        }),
        signal: request.signal,
      });
      extract = geminiExtract;
    } else {
      const origin = request.headers.get('origin') || 'https://nova-ai.local';
      upstream = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + config.key,
          'HTTP-Referer': origin,
          'X-Title': 'Nova AI Assistant',
        },
        body: JSON.stringify({
          model: config.model,
          messages: [{ role: 'system', content: system }, ...messages],
          stream: true,
          temperature: 0.8,
        }),
        signal: request.signal,
      });
      extract = openRouterExtract;
    }

    if (!upstream.ok) return upstreamError(upstream);
    if (!upstream.body) {
      return jsonResponse({ error: 'The AI service returned an empty response.' }, 502);
    }

    return new Response(sseToTextStream(upstream, extract), { status: 200, headers });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return new Response('', { status: 499 });
    }
    return jsonResponse(
      { error: 'Could not reach the AI service. Check the server configuration and try again.' },
      502
    );
  }
}
