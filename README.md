# Nova — AI Assistant Website

A polished, no-build AI chat website: chat UI, streaming replies, markdown + code blocks, chat history, light/dark theme, and mobile support — all in plain HTML/CSS/JS, plus one tiny Vercel serverless function to keep API keys secret.

## Files

```
nova-ai/
├─ index.html      Page structure (chat UI + settings modal)
├─ styles.css      Theme, layout, animations, responsive styles
├─ app.js          Chat logic, markdown renderer, providers, storage
├─ api/chat.js     Secure streaming proxy (Vercel Edge Function)
├─ package.json    Tells Vercel the function uses ES modules
└─ README.md       This file
```

## Try it right now (no setup)

Double-click `index.html`. It opens in **Demo mode** — the UI works fully, with sample replies.

To get real answers without deploying anything:

1. Get a free **Google Gemini** key: https://aistudio.google.com/apikey (or an **OpenRouter** key: https://openrouter.ai/keys)
2. Click **Settings** in the sidebar.
3. Pick **Google Gemini** (or OpenRouter), paste the key, and click **Save settings**.

Your key is stored only in this browser's `localStorage` and is sent directly to the provider. There is no backend in this mode.

## The four modes

| Mode | Needs | Key lives | Best for |
| --- | --- | --- | --- |
| **Demo** | Nothing | — | Trying the UI |
| **Google Gemini** | Your key | Browser only | Personal use, quick start |
| **OpenRouter** | Your key | Browser only | Trying many models (free ones too) |
| **Server AI** | Deploy + env var | Server (secret) | A public website |

> ⚠️ **Never put an API key in `index.html`, `styles.css` or `app.js`.** Anyone can view those files. For a public site, use **Server AI**.

### Free keys

- **Google Gemini:** https://aistudio.google.com/apikey — free tier is limited but fine for testing/personal chats. Default model: `gemini-flash-latest`.
- **OpenRouter:** https://openrouter.ai/keys — free models exist with daily limits. Default model: `openrouter/free` (auto-picks an available free model). Free model names change often; you can type any model ID from https://openrouter.ai/models.

## Deploy with Server AI (Vercel)

### Option A — GitHub + Vercel dashboard (no tools needed)

1. Create a GitHub repository and upload the **contents of the `nova-ai` folder** (so `index.html` is at the repo root).
2. Go to https://vercel.com/new, import the repo.
3. Framework preset: **Other**. Build command: leave empty. Output directory: leave empty. Click **Deploy**.
4. In the project: **Settings → Environment Variables**, add:
   - `GEMINI_API_KEY` = your Gemini key (or `OPENROUTER_API_KEY` instead)
   - optional: `AI_PROVIDER` = `gemini` or `openrouter` (only needed if both keys are set)
   - optional: `GEMINI_MODEL` / `OPENROUTER_MODEL`
5. **Redeploy** (Deployments → ⋯ → Redeploy) so the function picks up the new env vars.
6. Open your site. It starts in **Server AI** mode automatically — no key needed in the browser.

### Option B — Vercel CLI

Install Node.js 18+ first, then from the `nova-ai` folder:

```bash
npx vercel
npx vercel env add GEMINI_API_KEY
npx vercel --prod
```

### How Server AI works

- `GET /api/chat` returns `{ ok: true, provider, model }` when a key is configured. The site calls this on load; if it succeeds, the **Server AI** option appears in Settings.
- `POST /api/chat` takes `{ messages, system }`, calls Gemini or OpenRouter from the server, and streams **plain text** back to the page.
- The browser never sees the key.

### Before sharing a public link

The server key is shared by everyone who uses your site. To avoid surprises:

- Keep an eye on usage in Google AI Studio / OpenRouter.
- Add your own simple rate limit or password if it gets popular.
- Never commit `.env` files or keys to GitHub.

## Run locally with the proxy (optional)

Needs Node.js 18+:

```bash
cd nova-ai
echo "GEMINI_API_KEY=your_key_here" > .env
npx vercel dev
```

Then open the local URL it prints. Without Node.js, just open `index.html` directly — everything except Server AI works.

## Customizing

| What | Where |
| --- | --- |
| Name ("Nova") and tagline | `index.html` (title, brand, welcome) and `DEFAULT_SYSTEM_PROMPT` in `app.js` + `api/chat.js` |
| Colors, fonts, gradients | CSS variables at the top of `styles.css` (`:root` = dark, `[data-theme="light"]` = light) |
| Suggestion cards | `#suggestions` buttons in `index.html` |
| Default behavior | `DEFAULT_SYSTEM_PROMPT` in `app.js` (browser modes) and `api/chat.js` (Server AI); users can add personal instructions in Settings |
| Free model lists | `GEMINI_MODELS` / `OPENROUTER_MODELS` near the top of `app.js` |
| Max message length | `maxlength` on `#input` in `index.html` and `MAX_CHARS` in `app.js` |

## What gets saved (and where)

- **Chats:** `localStorage["nova.chats.v1"]` — stays on the device, never uploaded anywhere except as conversation context to the AI provider when you send a message.
- **Settings (provider, keys, theme, custom instructions):** `localStorage["nova.settings.v1"]`.
- Clearing site data or using a different browser starts fresh.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| "API key was rejected" | Re-copy the key in Settings. Make sure it's enabled for the API and has no extra spaces. |
| "Couldn't reach the AI service" | Check internet. Some networks/browsers block direct provider calls — use Server AI or another browser. |
| Gemini says quota exceeded | Free-tier daily limit reached. Wait, use another model, or switch provider. |
| OpenRouter model not found | Free model IDs change. Try `openrouter/free` or pick a current free model from openrouter.ai/models. |
| Server AI option missing | `api/chat.js` isn't deployed or no env var is set. Check env vars, then redeploy. |
| Server AI "key was rejected" after deploy | The env var is wrong or you didn't redeploy after adding it. |
| Replies look like samples | You're in Demo mode. Pick a real provider in Settings. |

## Ideas for v2

- Voice input / read-aloud replies
- Image uploads (Gemini supports images)
- Shareable chat links (requires a database such as Vercel KV / Supabase)
- Sign-in and usage limits for a public launch
- Export chat as Markdown
