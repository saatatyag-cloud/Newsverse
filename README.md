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


## Daily email newsletter
The homepage includes a signup form. Subscribers are stored in a Resend Audience; NEWSVERSE does not store email addresses in its temporary server filesystem.

### One-time setup
1. Create a Resend account and verify a sending domain you control. The sender address in `BRIEFING_FROM_EMAIL` must use that verified domain.
2. Create a Resend Audience and copy its audience ID.
3. In Render → your NEWSVERSE service → Environment, add:
   - `RESEND_API_KEY`: your private Resend API key.
   - `RESEND_AUDIENCE_ID`: the audience ID from Resend.
   - `BRIEFING_FROM_EMAIL`: for example, `NEWSVERSE <briefing@your-verified-domain.com>`.
   - `BRIEFING_CRON_SECRET`: a long random secret.
   - `UNSUBSCRIBE_SECRET`: a different long random secret.
   - `PUBLIC_SITE_URL`: `https://newsverse-eae9.onrender.com`.
4. In GitHub → Settings → Secrets and variables → Actions, add the repository secret `BRIEFING_CRON_SECRET` with the exact same value as Render, and the repository variable `RENDER_BRIEFING_URL` with `https://newsverse-eae9.onrender.com`.
5. The workflow in `.github/workflows/daily-briefing.yml` calls the protected endpoint every day at 01:30 UTC (7:00 AM India time). You can also run it manually from the Actions tab.

The newsletter remains unavailable until the Resend settings are configured. Do not commit API keys or secrets. Only send to people who deliberately subscribe; each email includes an unsubscribe link. Resend may require sender-domain verification before it will deliver to arbitrary recipients.
