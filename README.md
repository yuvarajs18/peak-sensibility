# ⛰ Peak Sensibility

Ask one question and get answers from Claude, ChatGPT, Gemini, Grok and DeepSeek side by side.
Each model answers in its own style. You pick the one that makes the most sense to you, and that
answer becomes the shared context for your next question.

## Quick start

```bash
cp .env.example .env      # then paste in the API keys you have (one is enough)
npm start                 # opens on http://localhost:3000
```

Requires Node.js 20.11 or newer. There are no npm dependencies.

## How it works

1. **Ask:** your question goes to every selected model in parallel (`POST /api/ask`, one request per model).
2. **Compare:** answers appear as cards as they arrive, rendered with Markdown and LaTeX math.
3. **Adopt:** click **Adopt this answer**. The question and the chosen answer are added to the history.
4. **Follow up:** every model sees the same adopted history, so the conversation follows the answers you picked.

## Adding another model

Any OpenAI-compatible API (Mistral, Groq, Together, OpenRouter, local Ollama, and others) is one line
in the `PROVIDERS` list in `server.js`:

```js
{ id: "mistral", name: "Mistral", vendor: "Mistral AI", color: "#fa520f", keyEnv: "MISTRAL_API_KEY",
  model: "mistral-large-latest", call: openAICompatible("https://api.mistral.ai/v1", "MISTRAL_API_KEY") },
```

## Files

| File | Purpose |
|---|---|
| `server.js` | HTTP server, `.env` loader, one adapter per provider |
| `public/index.html` | Page layout |
| `public/app.js` | Ask, compare, adopt, follow-up logic |
| `public/style.css` | Styling (light and dark) |
