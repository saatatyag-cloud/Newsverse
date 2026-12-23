const grid = document.getElementById("stories");
const statusBox = document.getElementById("status");
const count = document.getElementById("count");
const updated = document.getElementById("updated");
const heading = document.getElementById("heading");
const queryInput = document.getElementById("query");
const dateInput = document.getElementById("date");
const categoryNav = document.getElementById("categories");
let articles = [];
let category = "all";
let lastRequest = { mode: "latest", q: "", date: "" };
let loadingMore = false;

document.getElementById("today").textContent =
  new Intl.DateTimeFormat(undefined, { weekday:"long", month:"long", day:"numeric", year:"numeric" }).format(new Date());

function loading(message) {
  statusBox.hidden = false;
  statusBox.replaceChildren();
  const spinner = document.createElement("span");
  spinner.className = "spinner";
  const label = document.createElement("span");
  label.textContent = message;
  statusBox.append(spinner, label);
  grid.replaceChildren();
  count.textContent = "";
}
function showError(message) {
  statusBox.hidden = true;
  grid.replaceChildren();
  const box = document.createElement("div");
  box.className = "error";
  box.textContent = message;
  const retry = document.createElement("button");
  retry.textContent = " Try again";
  retry.addEventListener("click", () => runRequest(lastRequest));
  box.appendChild(retry);
  grid.appendChild(box);
}
function makeCard(a, index) {
  const card = document.createElement("article");
  card.className = "story";
  card.style.animationDelay = `${Math.min(index * 35, 280)}ms`;
  const meta = document.createElement("div");
  meta.className = "story-meta";
  const tag = document.createElement("span");
  tag.className = "tag";
  tag.textContent = a.category || "News";
  meta.appendChild(tag);
  if (a.importance === "top") {
    const badge = document.createElement("span");
    badge.className = "top-tag";
    badge.textContent = "✦ TOP STORY";
    meta.appendChild(badge);
  }
  const title = document.createElement("h3");
  title.textContent = a.title;
  const summary = document.createElement("p");
  summary.textContent = a.summary;
  const foot = document.createElement("div");
  foot.className = "story-foot";
  const source = document.createElement("span");
  source.className = "source";
  const strong = document.createElement("strong");
  strong.textContent = a.source || "Source";
  source.appendChild(strong);
  if (a.published) source.append(` · ${a.published}`);
  const link = document.createElement("a");
  link.href = a.url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = "Original source ↗";
  const readMore = document.createElement("button");
  readMore.className = "read-more";
  readMore.type = "button";
  readMore.textContent = "Read more +";
  const details = document.createElement("div");
  details.className = "story-details";
  details.hidden = true;
  readMore.addEventListener("click", () => expandStory(a, details, readMore));
  foot.append(source, readMore, link);
  card.append(meta, title, summary, foot, details);
  return card;
}

async function expandStory(article, panel, button) {
  if (!panel.hidden) {
    panel.hidden = true;
    button.textContent = "Read more +";
    return;
  }
  if (panel.dataset.loaded === "true") {
    panel.hidden = false;
    button.textContent = "Read less −";
    return;
  }
  button.disabled = true;
  button.textContent = "Loading…";
  panel.hidden = false;
  panel.replaceChildren();
  const loadingText = document.createElement("p");
  loadingText.className = "detail-loading";
  loadingText.textContent = "Researching this story and preparing a fuller explanation…";
  panel.appendChild(loadingText);
  try {
    const params = new URLSearchParams({ title: article.title, source: article.source || "", url: article.url });
    const response = await fetch(`/api/story?${params}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not load the full story.");
    panel.replaceChildren();
    const label = document.createElement("div");
    label.className = "detail-label";
    label.textContent = "THE STORY, EXPLAINED";
    panel.appendChild(label);
    (data.paragraphs || []).forEach(text => {
      const p = document.createElement("p");
      p.textContent = text;
      panel.appendChild(p);
    });
    if (data.keyPoints && data.keyPoints.length) {
      const sub = document.createElement("h4");
      sub.textContent = "Key points";
      panel.appendChild(sub);
      const list = document.createElement("ul");
      data.keyPoints.forEach(point => {
        const li = document.createElement("li");
        li.textContent = point;
        list.appendChild(li);
      });
      panel.appendChild(list);
    }
    const note = document.createElement("small");
    note.className = "detail-disclaimer";
    note.textContent = "An AI-generated explanation based on available reporting, not the publisher’s full article. Use Original source to read the publisher’s report.";
    panel.appendChild(note);
    panel.dataset.loaded = "true";
    button.textContent = "Read less −";
  } catch (err) {
    panel.replaceChildren();
    const error = document.createElement("p");
    error.className = "detail-error";
    error.textContent = err.message || "Could not load this story.";
    panel.appendChild(error);
    button.textContent = "Try again";
  } finally {
    button.disabled = false;
  }
}

function render() {
  statusBox.hidden = true;
  const visible = category === "all" ? articles : articles.filter(a => a.category === category);
  count.textContent = `${visible.length} ${visible.length === 1 ? "STORY" : "STORIES"}`;
  grid.replaceChildren();
  if (!visible.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "No stories in this category. Try another category or refresh.";
    grid.appendChild(empty);
    return;
  }
  visible.forEach((a, index) => grid.appendChild(makeCard(a, index)));
  const moreWrap = document.createElement("div");
  moreWrap.className = "more-wrap";
  const more = document.createElement("button");
  more.className = "more-button";
  more.disabled = loadingMore;
  more.textContent = loadingMore ? "Finding more stories…" : "More news ↓";
  more.addEventListener("click", loadMore);
  moreWrap.appendChild(more);
  grid.appendChild(moreWrap);
}
async function runRequest(request) {
  lastRequest = request;
  loading(request.mode === "latest" ? "Getting the latest news briefing…" :
    request.date ? `Looking for news around ${request.date}…` : "Searching for matching stories…");
  try {
    const params = new URLSearchParams();
    if (request.q) params.set("q", request.q);
    if (request.date) params.set("date", request.date);
    if (category !== "all") params.set("category", category);
    const endpoint = request.mode === "latest" ? "/api/news" : `/api/search?${params}`;
    const response = await fetch(endpoint, { cache: "no-store" });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "The news service returned an error.");
    articles = Array.isArray(data.articles) ? data.articles : [];
    updated.textContent = `Updated ${data.updated || "just now"}`;
    heading.textContent = request.date ? "Stories from your date" : request.q ? "Search results" : "Top stories";
    render();
  } catch (err) { showError(err.message || "Something went wrong."); }
}
async function loadMore() {
  if (loadingMore) return;
  loadingMore = true;
  render();
  try {
    const exclude = articles.map(a => a.title).join(" | ").slice(0, 1800);
    const response = await fetch(`/api/more?exclude=${encodeURIComponent(exclude)}`, { cache: "no-store" });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not load more news.");
    const known = new Set(articles.map(a => a.title.toLowerCase()));
    const fresh = (data.articles || []).filter(a => !known.has(String(a.title).toLowerCase()));
    articles = articles.concat(fresh);
    if (data.updated) updated.textContent = `More stories checked ${data.updated}`;
    if (!fresh.length) {
      const note = document.createElement("p");
      note.className = "more-note";
      note.textContent = "No additional distinct stories were found right now. Try again later.";
      grid.appendChild(note);
    }
  } catch (err) {
    const note = document.createElement("p");
    note.className = "more-note";
    note.textContent = err.message || "Could not load more news.";
    grid.appendChild(note);
  } finally {
    loadingMore = false;
    render();
  }
}
function setCategory(next) {
  category = next;
  categoryNav.querySelectorAll("button").forEach(b => b.classList.toggle("selected", b.dataset.category === category));
  if (articles.length) render();
}
categoryNav.addEventListener("click", e => {
  const button = e.target.closest("button[data-category]");
  if (button) setCategory(button.dataset.category);
});
document.getElementById("searchForm").addEventListener("submit", e => {
  e.preventDefault();
  const q = queryInput.value.trim();
  const date = dateInput.value;
  if (!q && !date) {
    category = "all";
    setCategory("all");
    return runRequest({ mode: "latest", q: "", date: "" });
  }
  runRequest({ mode: "search", q, date });
});
document.getElementById("refresh").addEventListener("click", () => runRequest(lastRequest));
// Every visit requests a fresh briefing from the server; server-side caching prevents
// unnecessary repeated Groq calls and protects the free-tier quota.
runRequest({ mode: "latest", q: "", date: "" });


// Daily email newsletter signup.
const newsletterForm = document.getElementById("newsletterForm");
if (newsletterForm) {
  const newsletterStatus = document.getElementById("newsletterStatus");
  const newsletterButton = newsletterForm.querySelector("button");
  newsletterForm.addEventListener("submit", async event => {
    event.preventDefault();
    const email = document.getElementById("newsletterEmail").value.trim();
    newsletterStatus.textContent = "Adding your subscription…";
    newsletterStatus.className = "newsletter-status";
    newsletterButton.disabled = true;
    try {
      const response = await fetch("/api/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not subscribe right now.");
      newsletterStatus.textContent = data.message || "You're subscribed!";
      newsletterStatus.classList.add("success");
      newsletterForm.reset();
    } catch (error) {
      newsletterStatus.textContent = error.message || "Could not subscribe right now.";
      newsletterStatus.classList.add("error");
    } finally {
      newsletterButton.disabled = false;
    }
  });
}
