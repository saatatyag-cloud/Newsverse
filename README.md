# NEWSVERSE

A responsive news dashboard with AI-generated summaries and live web research using the Groq API's Browser Search tool.

## Features
- Loads a current news briefing automatically when opened.
- World, India, Technology, Science, Sports, Business, and Entertainment categories.
- Search by topic and choose a date to find historical coverage.
- Short AI summaries and links to original publishers.
- Refresh button, animated cards, and responsive mobile layout.
- API key stays on the server, never in browser code.

## Run on Windows
1. Install Node.js 18 or newer from https://nodejs.org/.
2. Download this repository as a ZIP and extract it.
3. Copy `.env.example` to `.env`.
4. Open `.env` and set `GROQ_API_KEY` to your own private Groq key. Optional additional keys can be set as `GROQ_API_KEY_2` through `GROQ_API_KEY_6`.
5. Open Command Prompt in this folder and run:

   ```bash
   npm install
   npm start
   ```

6. Open http://localhost:3000.

## Deploy
This project includes `render.yaml` as a deployment blueprint for a Node web service. Connect the repository to Render and add `GROQ_API_KEY` as a private environment variable. Optional credentials can be added as `GROQ_API_KEY_2` through `GROQ_API_KEY_6`. NEWSVERSE tries another configured key only for authentication/permission failures; it does not switch keys after a 429 quota response because Groq limits are shared at the organisation level. Do not commit `.env` or paste keys into HTML/JavaScript.

GitHub Pages alone cannot run this Node backend. A separate backend host is required for the live news feed.

## Notes
The server uses `openai/gpt-oss-20b` with Groq's `browser_search` tool. Current reporting requires web search; model knowledge alone is not a live news feed. Historical coverage depends on what publishers and search indexes retain. Groq usage limits and terms apply. AI summaries may contain errors; check the original sources for important information.
