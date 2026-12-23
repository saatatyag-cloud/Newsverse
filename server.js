require("dotenv").config();
const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const MODEL = "openai/gpt-oss-20b";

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
  const readyKeys = usableKeys(apiKeys);
  if (!readyKeys.length) {
    const waitSeconds = Math.max(1, Math.ceil(keyWaitMs(apiKeys) / 1000));
    res.set("Retry-After", String(waitSeconds));
    return res.status(429).json({ error: `All configured Groq keys are cooling down. Please try again in about ${Math.ceil(waitSeconds / 60)} minute(s).`, retryAfterSeconds: waitSeconds });
  }
  const apiKeys = [
    process.env.GROQ_API_KEY, process.env.GROQ_API_KEY_2, process.env.GROQ_API_KEY_3,
    process.env.GROQ_API_KEY_4, process.env.GROQ_API_KEY_5, process.env.GROQ_API_KEY_6
  ].filter(Boolean);
  if (!apiKeys.length) return res.status(503).json({ error: "The news service is not configured." });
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

app.get("*", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.listen(PORT, () => console.log(`NEWSVERSE running at http://localhost:${PORT}`));
