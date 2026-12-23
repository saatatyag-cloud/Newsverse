require("dotenv").config();
const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const MODEL = "openai/gpt-oss-20b";
app.use(express.static(path.join(__dirname, "public")));

const recentRequests = new Map();
function limitRequests(req, res, next) {
  const ip = req.ip || "unknown";
  const now = Date.now();
  const recent = (recentRequests.get(ip) || []).filter(t => now - t < 60 * 60 * 1000);
  if (recent.length >= 25) return res.status(429).json({ error: "Too many requests. Please wait before trying again." });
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

app.get("/api/news", limitRequests, (req, res) =>
  getNews({ query: "", date: "", category: "all" }, res));

app.get("/api/search", limitRequests, (req, res) => {
  const query = String(req.query.q || "").slice(0, 180).trim();
  const date = String(req.query.date || "").slice(0, 10);
  const category = String(req.query.category || "all").slice(0, 30);
  if (!query && !date) return res.status(400).json({ error: "Enter a topic or select a date." });
  return getNews({ query, date, category }, res);
});

async function getNews({ query, date, category }, res) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return res.status(503).json({ error: "The server owner must add the GROQ_API_KEY environment variable." });

  const when = date
    ? `Find news published on or around ${date}. Clearly label any result outside that date.`
    : "Find the latest available news from today and the previous 24 hours.";
  const topic = query
    ? `Search for news specifically about: "${query}".`
    : "Find important current news across major topics.";
  const categoryPrompt = category !== "all"
    ? `Prioritize the ${category} category.`
    : "Cover World, India, Technology, Science, Sports, Business, and Entertainment.";

  const prompt = `You are NEWSVERSE's neutral news research assistant. Use browser search to find real, current reporting from credible publishers. ${when} ${topic} ${categoryPrompt}

Return ONLY valid JSON, no markdown, in exactly this structure:
{
  "headline": "Short briefing headline",
  "updated": "Human-readable date or date range",
  "articles": [
    {
      "title": "Factual headline",
      "summary": "A neutral 2-3 sentence summary in original wording.",
      "category": "World",
      "source": "Publisher name",
      "url": "Full https URL to the original story",
      "published": "Publication date if known, otherwise empty",
      "importance": "top"
    }
  ]
}
Use 8-12 distinct stories if reliable results allow. Allowed categories: World, India, Technology, Science, Sports, Business, Entertainment. Never invent facts, publishers, dates, or URLs. Include only stories with a credible source and https URL. Prefer direct article links. If results are limited, return fewer.`;

  try {
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: "system", content: "You are a careful, neutral news researcher. Return exactly the JSON requested." },
          { role: "user", content: prompt }
        ],
        tools: [{ type: "browser_search" }],
        tool_choice: "required",
        temperature: 0.2,
        max_completion_tokens: 5000
      })
    });

    const data = await response.json();
    if (!response.ok) {
      const message = data?.error?.message || "Groq could not complete the request.";
      return res.status(response.status === 429 ? 429 : 502).json({ error: message });
    }

    const message = data?.choices?.[0]?.message;
    const parsed = parseJson(message?.content || "");
    if (!parsed || !Array.isArray(parsed.articles)) {
      return res.status(502).json({ error: "The news response could not be formatted. Please refresh." });
    }

    const categories = ["World", "India", "Technology", "Science", "Sports", "Business", "Entertainment"];
    const articles = parsed.articles
      .filter(a => a && typeof a.title === "string" && typeof a.summary === "string"
        && typeof a.url === "string" && /^https:\/\//i.test(a.url))
      .slice(0, 15)
      .map((a, i) => ({
        id: `${Date.now()}-${i}`,
        title: a.title.slice(0, 220),
        summary: a.summary.slice(0, 700),
        category: categories.includes(a.category) ? a.category : "World",
        source: String(a.source || "Source").slice(0, 90),
        url: a.url,
        published: String(a.published || "").slice(0, 60),
        importance: a.importance === "top" ? "top" : "normal"
      }));

    res.json({
      headline: String(parsed.headline || "Your news briefing").slice(0, 160),
      updated: String(parsed.updated || new Date().toLocaleString()).slice(0, 100),
      articles,
      mode: date ? "historical" : query ? "search" : "latest"
    });
  } catch (err) {
    console.error("News request failed:", err.message);
    res.status(500).json({ error: "Could not reach Groq. Check the server connection and try again." });
  }
}

app.get("*", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.listen(PORT, () => console.log(`NEWSVERSE running at http://localhost:${PORT}`));
