# Reteller

Upload a book, get a detailed retelling back as a new epub.

**[▶ Open the live app](https://reteller-delta.vercel.app)** — bring your own API key.

## Features

- **epub / fb2 / txt in** — drop in a book file, no account needed
- **Configurable retelling** — detail level, style, spoilers on or off, and output language
- **epub out** — download the retelling as a proper ebook for your reader
- **Bring your own key** — use your own (free) Gemini API key; it stays in your browser and is never sent to a server of mine
- **Installable PWA** — works like an app on phone and desktop

## Tech stack

- [React 18](https://react.dev) + [TypeScript](https://www.typescriptlang.org)
- [Vite](https://vite.dev) for dev and build
- [Lucide](https://lucide.dev) icons
- PWA manifest, deployed on [Vercel](https://vercel.com)

## Run locally

```bash
git clone https://github.com/Makeray/reteller.git
cd reteller
npm install
npm run dev
```

Then open the URL Vite prints (usually <http://localhost:5173>) and paste your own API key in the app.

Production build:

```bash
npm run build
```

---

Built by [Dmitry Usenko](https://github.com/Makeray).
