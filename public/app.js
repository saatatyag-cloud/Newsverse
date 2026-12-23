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
  retry.style.cssText = "margin-left:10px;padding:7px 11px;border-radius:7px;border:1px solid #ffffff55;background:transparent;color:white;cursor:pointer";
  retry.addEventListener("click", () => runRequest(lastRequest));
  box.appendChild(retry);
  grid.appendChild(box);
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
  visible.forEach((a, index) => {
    const card = document.createElement("article");
    card.className = "story";
    card.style.animationDelay = `${Math.min(index * 40, 320)}ms`;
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
    link.textContent = "Read source ↗";
    foot.append(source, link);
    card.append(meta, title, summary, foot);
    grid.appendChild(card);
  });
}
async function runRequest(request) {
  lastRequest = request;
  loading(request.mode === "latest" ? "Searching the web for today's stories…" :
    request.date ? `Looking for news around ${request.date}…` : "Searching for matching stories…");
  try {
    const params = new URLSearchParams();
    if (request.q) params.set("q", request.q);
    if (request.date) params.set("date", request.date);
    if (category !== "all") params.set("category", category);
    const endpoint = request.mode === "latest" ? "/api/news" : `/api/search?${params}`;
    const response = await fetch(endpoint);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "The news service returned an error.");
    articles = Array.isArray(data.articles) ? data.articles : [];
    updated.textContent = `Updated ${data.updated || "just now"}`;
    heading.textContent = request.date ? "Stories from your date" : request.q ? "Search results" : "Top stories";
    render();
  } catch (err) { showError(err.message || "Something went wrong."); }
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
runRequest({ mode: "latest", q: "", date: "" });
