require("dotenv").config();
const express = require("express");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const MODEL = "openai/gpt-oss-20b";

app.use(express.json({ limit: "20kb" }));
app.use(express.static(path.join(__dirname, "public"), { index: false }));

// Shared in-memory cache: one Groq result can serve many visitors.
// Latest briefings stay fresh for 20 minutes; searches for 10 minutes.
const newsCache = new Map();
const CACHE_TTL = 20 * 60 * 1000;
const SEARCH_CACHE_TTL = 10 * 60 * 1000;
const STALE_TTL = 24 * 60 * 60 * 1000;
const inFlight = new Map();
const recentRequests = new Map();
// Pause all new Groq calls after a provider rate-limit response.
const keyCooldowns = new Map();
function keyWaitMs(apiKeys) {
  const now = Date.now();
  const waits = apiKeys.map(key => Math.max(0, (keyCooldowns.get(key) || 0) - now));
  return waits.length ? Math.min(...waits.filter(ms => ms > 0), Infinity) : 0;
}
function usableKeys(apiKeys) {
  const now = Date.now();
  return apiKeys.filter(key => (keyCooldowns.get(key) || 0) <= now);
}
function markKeyLimited(apiKey, delay) {
  keyCooldowns.set(apiKey, Date.now() + delay);
}

function retryDelayMs(message, data) {
  const retryAfter = Number(data?.error?.retry_after || data?.retry_after);
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1000, 24 * 60 * 60 * 1000);
  const match = String(message || "").match(/try again in\s+(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?/i);
  if (match) {
    const ms = ((Number(match[1] || 0) * 3600) + (Number(match[2] || 0) * 60) + Number(match[3] || 0)) * 1000;
    if (ms > 0) return Math.min(ms, 24 * 60 * 60 * 1000);
  }
  return 60 * 1000;
}

function limitRequests(req, res, next) {
  const ip = req.ip || "unknown";
  const now = Date.now();
  const recent = (recentRequests.get(ip) || []).filter(t => now - t < 60 * 60 * 1000);
  if (recent.length >= 25) {
    return res.status(429).json({ error: "Too many requests. Please wait before trying again." });
  }
  recent.push(now);
  recentRequests.set(ip, recent);
  next();
}

function parseJson(text) {
  const clean = String(text || "").replace(/```json/gi, "").replace(/```/g, "").trim();
  try { return JSON.parse(clean); } catch {}
  const start = clean.indexOf("{");
  const end = clean.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try { return JSON.parse(clean.slice(start, end + 1)); } catch {}
  }
  return null;
}

function cacheKey({ query, date, category, exclude = "" }) {
  return [query.toLowerCase(), date, category.toLowerCase(), exclude].join("|");
}

function sendCached(res, entry, cached = true) {
  res.set("X-NEWSVERSE-CACHE", cached ? "HIT" : "STALE");
  return res.json({ ...entry.data, cached, stale: !cached });
}

app.get("/api/news", limitRequests, (req, res) =>
  getNews({ query: "", date: "", category: "all", exclude: "" }, res));

app.get("/api/more", limitRequests, (req, res) => {
  const exclude = String(req.query.exclude || "").slice(0, 1800);
  return getNews({ query: "Find additional recent stories that are different from the stories already shown", date: "", category: "all", exclude }, res);
});


const storyDetailsCache = new Map();
app.get("/api/story", limitRequests, async (req, res) => {
  const title = String(req.query.title || "").slice(0, 220).trim();
  const source = String(req.query.source || "").slice(0, 100).trim();
  const url = String(req.query.url || "").slice(0, 700).trim();
  if (!title || !/^https:\/\//i.test(url)) {
    return res.status(400).json({ error: "A valid story title and source URL are required." });
  }
  const cacheKey = title.toLowerCase() + "|" + url;
  const cached = storyDetailsCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return res.json({ ...cached.data, cached: true });
  const apiKeys = [
    process.env.GROQ_API_KEY, process.env.GROQ_API_KEY_2, process.env.GROQ_API_KEY_3,
    process.env.GROQ_API_KEY_4, process.env.GROQ_API_KEY_5, process.env.GROQ_API_KEY_6
  ].filter(Boolean);
  if (!apiKeys.length) return res.status(503).json({ error: "The news service is not configured." });
  const readyKeys = usableKeys(apiKeys);
  if (!readyKeys.length) {
    const waitSeconds = Math.max(1, Math.ceil(keyWaitMs(apiKeys) / 1000));
    res.set("Retry-After", String(waitSeconds));
    return res.status(429).json({ error: `All configured Groq keys are cooling down. Please try again in about ${Math.ceil(waitSeconds / 60)} minute(s).`, retryAfterSeconds: waitSeconds });
  }
  try {
    const prompt = `Research this news story using browser search: "${title}" from ${source}. Original source link: ${url}.
Write a detailed but concise news explainer in your own words. Do not copy the publisher's article or reproduce copyrighted text. Do not invent facts. Use 3 to 5 short paragraphs and 3 key points. Clearly distinguish confirmed facts from uncertainty. Include relevant context and why it matters. If you cannot verify details, say so.
Return ONLY valid JSON: {"paragraphs":["..."],"keyPoints":["..."],"updated":"..."}.`;
    const body = JSON.stringify({
      model: MODEL,
      messages: [
        { role: "system", content: "You are a careful, neutral news explainer. Search for reliable reporting and write original summaries, never reproduce full articles." },
        { role: "user", content: prompt }
      ],
      tools: [{ type: "browser_search" }],
      tool_choice: "required",
      temperature: 0.2,
      max_completion_tokens: 1800
    });
    let response, data, lastAuthError, lastRateLimit;
    for (const apiKey of readyKeys) {
      response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body
      });
      const raw = await response.text();
      try { data = JSON.parse(raw); } catch { throw Object.assign(new Error("Groq returned an unexpected response."), { status: 502 }); }
      if (response.ok) break;
      const message = data?.error?.message || "Groq could not complete the request.";
      if (response.status === 401 || response.status === 403) { lastAuthError = message; continue; }
      if (response.status === 429) {
        // Try the next configured credential: it may belong to a separate Groq
        // organisation with its own quota. Same-organisation keys will still 429.
        const delay = retryDelayMs(message, data);
        markKeyLimited(apiKey, delay);
        lastRateLimit = { message, delay };
        continue;
      }
      throw Object.assign(new Error(message), { status: 502 });
    }
    if (!response?.ok) {
      if (lastRateLimit) {
        const waitMs = keyWaitMs(apiKeys);
        throw Object.assign(new Error(`All configured Groq keys are rate-limited. Please try again in about ${Math.ceil(waitMs / 60000)} minute(s).`), { status: 429 });
      }
      throw Object.assign(new Error(lastAuthError || "All configured Groq keys were rejected."), { status: 502 });
    }
    const parsed = parseJson(data?.choices?.[0]?.message?.content || "");
    if (!parsed || !Array.isArray(parsed.paragraphs)) throw Object.assign(new Error("Could not prepare the full news explainer."), { status: 502 });
    const result = {
      paragraphs: parsed.paragraphs.filter(x => typeof x === "string").slice(0, 5).map(x => x.slice(0, 1200)),
      keyPoints: Array.isArray(parsed.keyPoints) ? parsed.keyPoints.filter(x => typeof x === "string").slice(0, 3).map(x => x.slice(0, 300)) : [],
      updated: String(parsed.updated || new Date().toLocaleString()).slice(0, 100)
    };
    storyDetailsCache.set(cacheKey, { data: result, expiresAt: Date.now() + 30 * 60 * 1000 });
    return res.json(result);
  } catch (err) {
    console.error("Story detail request failed:", err.message);
    return res.status(err.status || 502).json({ error: err.message || "Could not load this story." });
  }
});

app.get("/api/search", limitRequests, (req, res) => {
  const query = String(req.query.q || "").slice(0, 180).trim();
  const date = String(req.query.date || "").slice(0, 10);
  const category = String(req.query.category || "all").slice(0, 30);
  if (!query && !date) return res.status(400).json({ error: "Enter a topic or select a date." });
  return getNews({ query, date, category }, res);
});

async function getNews({ query, date, category, exclude = "" }, res) {
  const request = { query, date, category, exclude };
  const key = cacheKey(request);
  const now = Date.now();
  const cached = newsCache.get(key);

  if (cached && cached.expiresAt > now) {
    return sendCached(res, cached, true);
  }

  // If several visitors request the same briefing together, make one Groq call.
  if (inFlight.has(key)) {
    try {
      const data = await inFlight.get(key);
      return res.json({ ...data, cached: true, stale: false });
    } catch (err) {
      if (cached && cached.staleUntil > Date.now()) return sendCached(res, cached, false);
      return res.status(err.status || 502).json({ error: err.message || "Groq could not complete the request." });
    }
  }

  // Keep multiple credentials for account/key maintenance. Only try another key
  // for authentication/permission failures; never rotate keys after a quota 429.
  const apiKeys = [
    process.env.GROQ_API_KEY,
    process.env.GROQ_API_KEY_2,
    process.env.GROQ_API_KEY_3,
    process.env.GROQ_API_KEY_4,
    process.env.GROQ_API_KEY_5,
    process.env.GROQ_API_KEY_6
  ].filter(Boolean);
  if (!apiKeys.length) return res.status(503).json({ error: "The server owner must add at least GROQ_API_KEY." });

  const readyKeys = usableKeys(apiKeys);
  if (!readyKeys.length) {
    if (cached && cached.staleUntil > now) return sendCached(res, cached, false);
    const waitSeconds = Math.max(1, Math.ceil(keyWaitMs(apiKeys) / 1000));
    res.set("Retry-After", String(waitSeconds));
    return res.status(429).json({ error: `All configured Groq keys are cooling down. Please try again in about ${Math.ceil(waitSeconds / 60)} minute(s).`, retryAfterSeconds: waitSeconds });
  }

  const task = (async () => {
    const when = date
      ? `Find news published on or around ${date}. Clearly label any result outside that date.`
      : "Find the latest available news from today and the previous 24 hours.";
    const topic = query
      ? `Search for news specifically about: "${query}".`
      : "Find the most important current news across major topics.";
    const categoryPrompt = category !== "all"
      ? `Prioritize the ${category} category.`
      : "Cover World, India, Technology, Science, Sports, Business, and Entertainment.";
    const excludePrompt = exclude
      ? `Do NOT repeat or rephrase these already displayed headlines; find different stories: ${exclude}`
      : "";

    const prompt = `You are NEWSVERSE's neutral news research assistant. Use browser search to find real, current reporting from credible publishers. ${when} ${topic} ${categoryPrompt}

Return ONLY valid JSON in this structure:
{
  "headline": "Short briefing headline",
  "updated": "Human-readable date or date range",
  "articles": [
    {
      "title": "Factual headline",
      "summary": "One concise neutral sentence in original wording.",
      "category": "World",
      "source": "Publisher name",
      "url": "Full https URL to the original story",
      "published": "Publication date if known, otherwise empty",
      "importance": "top"
    }
  ]
}
Return 6-8 distinct stories. Allowed categories: World, India, Technology, Science, Sports, Business, Entertainment. Never invent facts, publishers, dates, or URLs. Include only stories with a credible source and https URL. Prefer direct article links. If reliable results are limited, return fewer.`;

    const requestBody = JSON.stringify({
      model: MODEL,
      messages: [
        { role: "system", content: "You are a careful, neutral news researcher. Return only the compact JSON requested." },
        { role: "user", content: prompt }
      ],
      tools: [{ type: "browser_search" }],
      tool_choice: "required",
      temperature: 0.2,
      max_completion_tokens: 2500
    });

    let response;
    let data;
    let lastAuthError;
    let lastRateLimit;
    for (const apiKey of readyKeys) {
      response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${apiKey}`,
          "Content-Type": "application/json"
        },
        body: requestBody
      });

      const raw = await response.text();
      try { data = JSON.parse(raw); }
      catch {
        throw Object.assign(new Error("Groq returned an unexpected response. Please try again later."), { status: 502 });
      }

      if (response.ok) break;

      const message = data?.error?.message || "Groq could not complete the request.";
      if (response.status === 401 || response.status === 403) {
        lastAuthError = message;
        continue; // A credential-specific failure may be fixed by another configured key.
      }
      if (response.status === 429) {
        // A later key may belong to a different Groq organisation and have quota.
        // If all keys share one organisation, each will return 429 and we cool down.
        const delay = retryDelayMs(message, data);
        markKeyLimited(apiKey, delay);
        lastRateLimit = { message, retryDelayMs: delay };
        continue;
      }
      throw Object.assign(new Error(message), { status: 502 });
    }

    if (!response?.ok) {
      if (lastRateLimit) {
        throw Object.assign(new Error(lastRateLimit.message || "All configured Groq keys are rate-limited."), {
          status: 429,
          retryDelayMs: lastRateLimit.retryDelayMs
        });
      }
      throw Object.assign(new Error(lastAuthError || "All configured Groq keys were rejected."), { status: 502 });
    }

    const message = data?.choices?.[0]?.message;
    const parsed = parseJson(message?.content || "");
    if (!parsed || !Array.isArray(parsed.articles)) {
      throw Object.assign(new Error("The news response could not be formatted. Please refresh."), { status: 502 });
    }

    const categories = ["World", "India", "Technology", "Science", "Sports", "Business", "Entertainment"];
    const articles = parsed.articles
      .filter(a => a && typeof a.title === "string" && typeof a.summary === "string"
        && typeof a.url === "string" && /^https:\/\//i.test(a.url))
      .slice(0, 8)
      .map((a, i) => ({
        id: `${Date.now()}-${i}`,
        title: a.title.slice(0, 220),
        summary: a.summary.slice(0, 450),
        category: categories.includes(a.category) ? a.category : "World",
        source: String(a.source || "Source").slice(0, 90),
        url: a.url,
        published: String(a.published || "").slice(0, 60),
        importance: a.importance === "top" ? "top" : "normal"
      }));

    return {
      headline: String(parsed.headline || "Your news briefing").slice(0, 160),
      updated: String(parsed.updated || new Date().toLocaleString()).slice(0, 100),
      articles,
      mode: date ? "historical" : query ? "search" : "latest"
    };
  })();

  inFlight.set(key, task);
  try {
    const result = await task;
    const ttl = query || date ? SEARCH_CACHE_TTL : CACHE_TTL;
    newsCache.set(key, { data: result, expiresAt: Date.now() + ttl, staleUntil: Date.now() + STALE_TTL });
    return res.json({ ...result, cached: false, stale: false });
  } catch (err) {
    console.error("News request failed:", err.message);
    if (cached && cached.staleUntil > Date.now()) {
      return sendCached(res, cached, false);
    }
    if (err.status === 429) {
      const waitSeconds = Math.max(1, Math.ceil(keyWaitMs(apiKeys) / 1000));
      res.set("Retry-After", String(waitSeconds));
      return res.status(429).json({
        error: `NEWSVERSE has reached Groq's temporary usage limit. Your saved news will remain available when cached; please try again in about ${waitSeconds} seconds.`,
        retryAfterSeconds: waitSeconds
      });
    }
    return res.status(err.status || 502).json({ error: err.message || "Could not reach Groq. Check the server connection and try again." });
  } finally {
    inFlight.delete(key);
  }
}



// Newsletter subscriptions are stored in a Resend Audience, not on the
// Render filesystem (which may be ephemeral between deploys/restarts).
const RESEND_API = "https://api.resend.com";
function resendHeaders() {
  return { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" };
}
function escapeHtml(value) {
  return String(value || "").replace(/[&<>"']/g, ch => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[ch]);
}
function unsubscribeToken(contactId, email) {
  return crypto.createHmac("sha256", process.env.UNSUBSCRIBE_SECRET)
    .update(`${contactId}:${email.toLowerCase()}`).digest("hex");
}
function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
let cachedAudienceId = process.env.RESEND_AUDIENCE_ID || "";
let audienceSetupPromise = null;
async function getAudienceId() {
  if (cachedAudienceId) return cachedAudienceId;
  if (audienceSetupPromise) return audienceSetupPromise;
  audienceSetupPromise = (async () => {
    const listResponse = await fetch(`${RESEND_API}/audiences?limit=100`, { headers: resendHeaders() });
    const listData = await listResponse.json().catch(() => ({}));
    if (!listResponse.ok) throw new Error("Resend could not list audiences. Use a Full access API key.");
    const existing = (Array.isArray(listData.data) ? listData.data : []).find(item => item.name === "NEWSVERSE Subscribers");
    if (existing?.id) {
      cachedAudienceId = existing.id;
      return cachedAudienceId;
    }
    const createResponse = await fetch(`${RESEND_API}/audiences`, {
      method: "POST", headers: resendHeaders(),
      body: JSON.stringify({ name: "NEWSVERSE Subscribers" })
    });
    const createData = await createResponse.json().catch(() => ({}));
    if (!createResponse.ok || !createData.id) {
      throw new Error(String(createData.message || createData.error || "Resend could not create the NEWSVERSE Subscribers audience."));
    }
    cachedAudienceId = createData.id;
    return cachedAudienceId;
  })();
  try {
    return await audienceSetupPromise;
  } finally {
    audienceSetupPromise = null;
  }
}
function newsletterConfigReady() {
  return Boolean(process.env.RESEND_API_KEY);
}

app.post("/api/subscribe", limitRequests, async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    return res.status(400).json({ error: "Enter a valid email address." });
  }
  if (!newsletterConfigReady()) {
    return res.status(503).json({ error: "Email subscriptions are being set up. Please try again later." });
  }
  try {
    const audienceId = await getAudienceId();
    const response = await fetch(`${RESEND_API}/audiences/${encodeURIComponent(audienceId)}/contacts`, {
      method: "POST", headers: resendHeaders(),
      body: JSON.stringify({ email, unsubscribed: false })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = String(data.message || data.error || "");
      if (/already exists|already been taken/i.test(message)) {
        return res.json({ message: "This email is already subscribed to the daily briefing." });
      }
      console.error("Newsletter subscription failed:", response.status, message);
      return res.status(502).json({ error: "We couldn't subscribe this address right now. Please try again later." });
    }
    return res.status(201).json({ message: "You're subscribed! Your first NEWSVERSE briefing will arrive at the next scheduled send." });
  } catch (err) {
    console.error("Newsletter subscription request failed:", err.message);
    return res.status(502).json({ error: "The email service is temporarily unavailable." });
  }
});

app.get("/api/unsubscribe", async (req, res) => {
  const contactId = String(req.query.id || "").slice(0, 120);
  const email = String(req.query.email || "").trim().toLowerCase().slice(0, 254);
  const token = String(req.query.token || "").slice(0, 128);
  if (!contactId || !email || !token || !process.env.UNSUBSCRIBE_SECRET || !newsletterConfigReady()
      || !safeEqual(token, unsubscribeToken(contactId, email))) {
    return res.status(400).send("This unsubscribe link is invalid or expired.");
  }
  try {
    const audienceId = await getAudienceId();
    const response = await fetch(`${RESEND_API}/audiences/${encodeURIComponent(audienceId)}/contacts/${encodeURIComponent(contactId)}`, {
      method: "PATCH", headers: resendHeaders(),
      body: JSON.stringify({ unsubscribed: true })
    });
    if (!response.ok) {
      console.error("Newsletter unsubscribe failed:", response.status);
      return res.status(502).send("We couldn't process your request right now. Please try again later.");
    }
    return res.send("<main style='font:16px Arial;max-width:560px;margin:12vh auto;padding:24px;color:#172033'><h1>You're unsubscribed</h1><p>You won't receive future NEWSVERSE daily briefings at this address.</p></main>");
  } catch (err) {
    console.error("Newsletter unsubscribe request failed:", err.message);
    return res.status(502).send("The email service is temporarily unavailable. Please try again later.");
  }
});

// Called by the scheduled GitHub Action. The secret must be configured in
// Render and GitHub Actions; never put it in browser code or commit it.
app.post("/api/admin/send-daily-briefing", async (req, res) => {
  const expected = process.env.BRIEFING_CRON_SECRET;
  const supplied = String(req.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!expected || !safeEqual(supplied, expected)) {
    return res.status(401).json({ error: "Unauthorized." });
  }
  if (!newsletterConfigReady() || !process.env.BRIEFING_FROM_EMAIL || !process.env.UNSUBSCRIBE_SECRET) {
    return res.status(503).json({ error: "Newsletter email settings are incomplete." });
  }
  const siteUrl = String(process.env.PUBLIC_SITE_URL || "").replace(/\/$/, "");
  if (!/^https:\/\//i.test(siteUrl)) {
    return res.status(503).json({ error: "PUBLIC_SITE_URL must be the HTTPS address of the NEWSVERSE website." });
  }
  try {
    const newsResponse = await fetch(`${siteUrl}/api/news`);
    const briefing = await newsResponse.json();
    if (!newsResponse.ok || !Array.isArray(briefing.articles) || !briefing.articles.length) {
      throw new Error("The latest news briefing is not available.");
    }
    let contacts = [];
    let after = "";
    for (let page = 0; page < 20; page++) {
      const query = new URLSearchParams({ limit: "100" });
      if (after) query.set("after", after);
      const audienceId = await getAudienceId();
      const response = await fetch(`${RESEND_API}/audiences/${encodeURIComponent(audienceId)}/contacts?${query}`, {
        headers: resendHeaders()
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error("Could not retrieve newsletter subscribers from the email service.");
      const batch = Array.isArray(data.data) ? data.data : [];
      contacts.push(...batch.filter(contact => contact.email && contact.id && !contact.unsubscribed));
      if (!data.has_more || !batch.length) break;
      after = batch[batch.length - 1].id;
    }

    const dateLabel = new Date().toLocaleDateString("en-IN", {
      timeZone: "Asia/Kolkata", weekday: "long", day: "numeric", month: "long", year: "numeric"
    });
    const articleHtml = briefing.articles.map((article, index) => {
      const title = escapeHtml(article.title);
      const summary = escapeHtml(article.summary);
      const source = escapeHtml(article.source);
      const category = escapeHtml(article.category);
      const url = /^https:\/\//i.test(article.url || "") ? escapeHtml(article.url) : "";
      return `<tr><td style="padding:18px 0;border-bottom:1px solid #e8ebf1"><div style="font-size:11px;color:#16866d;font-weight:bold;text-transform:uppercase;letter-spacing:1px">${category}</div><h2 style="font:600 18px/1.4 Arial,sans-serif;margin:8px 0;color:#172033">${index + 1}. ${title}</h2><p style="font:14px/1.65 Arial,sans-serif;color:#596579;margin:0 0 8px">${summary}</p><a href="${url}" style="font:12px Arial,sans-serif;color:#315fce;text-decoration:none">Read original source ↗</a><div style="font:11px Arial,sans-serif;color:#7b8495;margin-top:7px">${source}</div></td></tr>`;
    }).join("");
    let sent = 0, failed = 0;
    for (const contact of contacts) {
      const token = unsubscribeToken(contact.id, contact.email);
      const unsubscribeUrl = `${siteUrl}/api/unsubscribe?id=${encodeURIComponent(contact.id)}&email=${encodeURIComponent(contact.email)}&token=${token}`;
      const html = `<!doctype html><html><body style="margin:0;background:#f5f7fb;padding:24px 10px"><table role="presentation" style="width:100%;max-width:640px;margin:auto;background:#fff;border:1px solid #e8ebf1;border-radius:12px;padding:28px;font-family:Arial,sans-serif"><tr><td><div style="font-size:12px;letter-spacing:2px;color:#315fce;font-weight:bold">NEWSVERSE · DAILY BRIEFING</div><h1 style="font-size:28px;color:#172033;margin:12px 0 4px">The world, in focus.</h1><p style="font-size:13px;color:#667085;margin:0 0 18px">${escapeHtml(dateLabel)} · Your daily news digest</p><table role="presentation" style="width:100%;border-collapse:collapse">${articleHtml}</table><p style="font-size:12px;line-height:1.6;color:#7b8495;margin-top:24px">AI-generated summaries may contain mistakes. Follow the original source for important details.</p><p style="font-size:11px;color:#8993a5;border-top:1px solid #e8ebf1;padding-top:16px">You received this because you subscribed to NEWSVERSE. <a href="${unsubscribeUrl}" style="color:#315fce">Unsubscribe</a>.</p></td></tr></table></body></html>`;
      try {
        const sendResponse = await fetch(`${RESEND_API}/emails`, {
          method: "POST", headers: resendHeaders(),
          body: JSON.stringify({
            from: process.env.BRIEFING_FROM_EMAIL,
            to: [contact.email],
            subject: `NEWSVERSE Daily Briefing — ${dateLabel}`,
            html
          })
        });
        if (sendResponse.ok) sent++;
        else {
          failed++;
          const errorData = await sendResponse.json().catch(() => ({}));
          console.error("Briefing email send failed:", sendResponse.status, errorData.message || errorData.error || "Unknown error");
        }
      } catch (err) {
        failed++;
        console.error("Briefing email send failed:", err.message);
      }
    }
    return res.json({ ok: true, subscribers: contacts.length, sent, failed, date: dateLabel });
  } catch (err) {
    console.error("Daily briefing job failed:", err.message);
    return res.status(502).json({ error: err.message || "Could not send the daily briefing." });
  }
});

app.get("*", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.listen(PORT, () => console.log(`NEWSVERSE running at http://localhost:${PORT}`));
