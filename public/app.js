// Peak Sensibility: front end
// Flow: pick up to 3 models → ask → answers arrive side by side → adopt one →
// the adopted answer becomes the shared conversation history for follow-ups.

const MAX_MODELS = 3;
const $ = (sel) => document.querySelector(sel);
const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem("ps." + k)) ?? d; } catch { return d; } },
  set: (k, v) => localStorage.setItem("ps." + k, JSON.stringify(v)),
};
const reduceMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

const state = {
  models: [],                                   // [{id, tier, name, vendor, color, model, enabled}]
  selected: new Set(store.get("selected", [])), // ids to ask (max 3)
  history: [],                                  // adopted conversation only
  pending: null,                                // { id, question, answers: {id: {status, text, ms, error}} }
  pickerOpen: true,
  profile: store.get("profile", { name: "", email: "", bio: "", style: "", photo: "", since: Date.now() }),
  stats: store.get("stats", { asked: 0, adopted: {} }),
  log: store.get("log", []),                    // past questions + adopted answers (shown in the profile panel)
};
if (!store.get("profile")) store.set("profile", state.profile);
// GPT-OSS used to be stored under the id "groq": carry old stats and history over
if (state.stats.adopted.groq) {
  state.stats.adopted.gptoss = (state.stats.adopted.gptoss || 0) + state.stats.adopted.groq;
  delete state.stats.adopted.groq;
  store.set("stats", state.stats);
}
if (state.log.some((x) => x.by === "groq")) {
  state.log.forEach((x) => { if (x.by === "groq") x.by = "gptoss"; });
  store.set("log", state.log);
}

// ---------- Helpers ----------
const icon = (name, cls = "i") => `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const modelById = (id) => state.models.find((m) => m.id === id);
const initials = (name) => name.trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove("show"), 3500);
}

function shake(el) {
  el.classList.remove("shake");
  void el.offsetWidth; // restart the animation
  el.classList.add("shake");
}

// Markdown would eat the backslashes in \[ \] and \( \), so pull the maths out first,
// render the Markdown, then put the maths back and let KaTeX draw it.
const MATH_RE = /\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$(?!\s)[^$\n]+?(?<!\s)\$/g;
const escapeHTML = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function renderMarkdown(el, text) {
  const math = [];
  const md = (text || "").replace(MATH_RE, (m) => `@@MATH${math.push(m) - 1}@@`);
  const html = marked.parse(md).replace(/@@MATH(\d+)@@/g, (_, i) => escapeHTML(math[i]));
  el.innerHTML = DOMPurify.sanitize(html);
  renderMathInElement(el, {
    delimiters: [
      { left: "$$", right: "$$", display: true },
      { left: "\\[", right: "\\]", display: true },
      { left: "$", right: "$", display: false },
      { left: "\\(", right: "\\)", display: false },
    ],
    throwOnError: false,
  });
}

function button(label, cls, onClick, iconName) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "btn " + cls;
  b.innerHTML = (iconName ? icon(iconName) : "") + "<span></span>";
  b.querySelector("span").textContent = label;
  b.onclick = onClick;
  return b;
}

function badge(m, size = "") {
  const b = document.createElement("span");
  b.className = `mono ${size}`.trim();
  b.setAttribute("aria-hidden", "true");
  if (m.logo) {
    const img = document.createElement("img");
    img.src = m.logo;
    img.alt = "";
    img.width = img.height = 20;
    img.onerror = () => { b.textContent = m.name[0]; };
    b.appendChild(img);
  } else {
    b.textContent = m.name[0];
  }
  return b;
}

function paintAvatar(el) {
  const p = state.profile;
  el.innerHTML = "";
  if (p.photo) {
    const img = document.createElement("img");
    img.src = p.photo;
    img.alt = "";
    el.appendChild(img);
  } else if (p.name.trim()) {
    el.textContent = initials(p.name);
  } else {
    el.innerHTML = icon("user");
  }
}

// ---------- Model picker ----------
function tile(m, i) {
  const on = state.selected.has(m.id);
  const t = document.createElement("button");
  t.type = "button";
  t.className = "route";
  t.style.setProperty("--i", i);
  t.setAttribute("aria-pressed", on);
  if (!m.enabled) t.setAttribute("aria-disabled", "true");
  t.innerHTML = `
    <span class="r-text"><strong></strong><small></small></span>
    <span class="state">${icon(m.enabled ? "check" : "lock")}</span>`;
  t.prepend(badge(m));
  t.querySelector("strong").textContent = m.name;
  t.querySelector("small").textContent = m.enabled ? m.vendor : "Coming soon";
  t.setAttribute("aria-label", `${m.name}, ${m.enabled ? m.vendor : "coming soon"}`);
  t.onclick = () => toggleModel(m, t);
  return t;
}

function toggleModel(m, el) {
  if (!m.enabled) {
    shake(el);
    return toast(`${m.name} is coming soon.`);
  }
  if (state.selected.has(m.id)) {
    state.selected.delete(m.id);
  } else {
    if (state.selected.size >= MAX_MODELS) {
      shake(el);
      return toast(`You can pick up to ${MAX_MODELS} models. Remove one first.`);
    }
    state.selected.add(m.id);
  }
  store.set("selected", [...state.selected]);
  renderModels(false);
  // keep keyboard focus on the same tile after re-render
  document.querySelector(`.route[data-id="${m.id}"]`)?.focus();
}

function renderModels(animate = true) {
  const all = [...state.models].sort((a, b) => b.enabled - a.enabled);
  for (const [box, list] of [[$("#models"), all]]) {
    box.classList.toggle("animate", animate);
    box.innerHTML = "";
    list.forEach((m, i) => {
      const t = tile(m, i);
      t.dataset.id = m.id;
      const li = document.createElement("li");
      if (!m.enabled) li.className = "locked";
      li.appendChild(t);
      box.appendChild(li);
    });
    // On phones, "Coming soon" models fold behind one button so the working ones fit on screen
    const locked = list.filter((m) => !m.enabled).length;
    if (locked) {
      const li = document.createElement("li");
      li.className = "more-toggle";
      const open = $("#picker").classList.contains("show-all");
      li.appendChild(button(open ? "Hide coming soon" : `+ ${locked} coming soon`, "line small", () => {
        $("#picker").classList.toggle("show-all");
        renderModels(false);
      }));
      box.appendChild(li);
    }
  }

  const n = state.selected.size;
  const c = $("#counter");
  c.textContent = `${n}/${MAX_MODELS}`;
  c.setAttribute("aria-label", `${n} of ${MAX_MODELS} selected`);
  c.classList.toggle("full", n === MAX_MODELS);
  $(".ask-label").textContent = n ? `Ask ${n}` : "Ask";
  renderPickerMode();
}

// Before the first question the full grid shows; afterwards it folds into a summary bar.
const wide = matchMedia("(min-width: 1024px)");
function renderPickerMode() {
  const chatStarted = state.history.length > 0 || state.pending;
  const open = wide.matches || !chatStarted || state.pickerOpen;
  $("#pickerBody").hidden = !open;
  $("#pickerSummary").hidden = open;
  $("#counter").hidden = !open || (chatStarted && !wide.matches);
  const toggle = $("#pickerToggle");
  toggle.hidden = wide.matches || !chatStarted;
  toggle.textContent = open ? "Done" : "Change";
  toggle.setAttribute("aria-expanded", open);
  $("#pickerTitle").textContent = open ? "Choose your routes" : "Your routes";

  const sum = $("#pickerSummary");
  sum.innerHTML = "";
  for (const id of state.selected) {
    const m = modelById(id);
    if (!m) continue;
    const pill = document.createElement("span");
    pill.className = "pill";
    pill.innerHTML = `<span></span>`;
    pill.prepend(badge(m, "xs"));
    pill.lastChild.textContent = m.name;
    sum.appendChild(pill);
  }
}
wide.addEventListener("change", renderPickerMode);
$("#pickerToggle").onclick = () => {
  state.pickerOpen = !state.pickerOpen;
  renderPickerMode();
};

// ---------- Empty state ----------
function renderEmpty() {
  $("#empty").hidden = state.history.length > 0 || Boolean(state.pending);
}

// ---------- Conversation ----------
function renderThread() {
  const box = $("#thread");
  box.innerHTML = "";
  if (state.pending) return;
  for (const msg of state.history.slice(-2)) {
    const div = document.createElement("div");
    div.className = `msg ${msg.role}`;
    if (msg.role === "assistant") {
      const m = modelById(msg.by);
      div.innerHTML = `<div class="tag">Adopted · <span class="who"></span></div><div class="body"></div>`;
      div.querySelector(".who").textContent = m?.name || msg.by;
      if (m) div.querySelector(".tag").prepend(badge(m, "xs"));
      renderMarkdown(div.querySelector(".body"), msg.content);
    } else {
      div.textContent = msg.content;
    }
    box.appendChild(div);
  }
}

function renderAnswers() {
  const box = $("#answers");
  const p = state.pending;
  updateAskButton();
  if (!p) { box.innerHTML = ""; delete box.dataset.q; return; }

  // Build the question bubble and grid once, then update cards in place
  if (box.dataset.q !== String(p.id)) {
    box.innerHTML = "";
    box.dataset.q = p.id;
    const q = document.createElement("div");
    q.className = "msg user";
    if (p.image) {
      const img = document.createElement("img");
      img.className = "q-photo";
      img.src = p.image;
      img.alt = "Photo sent with the question";
      q.appendChild(img);
    }
    q.appendChild(document.createTextNode(p.question));
    const grid = document.createElement("div");
    grid.className = "grid";
    box.append(q, grid);
  }
  const grid = box.querySelector(".grid");

  Object.entries(p.answers).forEach(([id, a], i) => {
    const m = modelById(id);
    const card = grid.querySelector(`[data-id="${id}"]`);
    const key = a.status + (a.v || "");
    if (card && card.dataset.key === key) return; // nothing changed

    const fresh = document.createElement("article");
    fresh.className = `card ${a.status}`;
    fresh.dataset.id = id;
    fresh.dataset.key = key;
    fresh.style.setProperty("--i", i);
    fresh.setAttribute("aria-busy", a.status === "loading" || a.status === "streaming");
    fresh.innerHTML = `
      <header>
        <strong></strong>
        <span class="route-no">ROUTE ${String(i + 1).padStart(2, "0")}</span>
      </header>
      <div class="meta"><span class="model"></span><span class="time">${a.ms ? (a.ms / 1000).toFixed(1) + " s" : a.status === "loading" ? "connecting…" : a.status === "streaming" ? "writing…" : ""}</span></div>
      <div class="body"></div>
      <footer></footer>`;
    fresh.setAttribute("aria-label", `Answer from ${m.name}`);
    fresh.querySelector("header").prepend(badge(m, "sm"));
    fresh.querySelector("strong").textContent = m.name;
    fresh.querySelector(".model").textContent = m.model;
    const body = fresh.querySelector(".body");
    const footer = fresh.querySelector("footer");

    if (a.status === "streaming") {
      renderMarkdown(body, a.text);
    } else if (a.status === "loading") {
      body.innerHTML = `<div class="progress" aria-hidden="true"><span></span></div><p class="thinking"></p>`;
      body.querySelector(".thinking").textContent = `${m.name} is writing an answer…`;
    } else if (a.status === "error") {
      body.innerHTML = `<div class="error-box">${icon("alert")}<div><strong>${m.name} couldn't answer</strong><p></p></div></div>`;
      body.querySelector("p").textContent = a.error;
      footer.append(button("Try again", "line small", () => ask(id), "retry"));
    } else {
      body.classList.add("reveal");
      renderMarkdown(body, a.text);
      const copy = button("Copy", "line small", async () => {
        await navigator.clipboard.writeText(a.text);
        copy.querySelector("use").setAttribute("href", "#i-check");
        copy.querySelector("span").textContent = "Copied";
        setTimeout(() => {
          copy.querySelector("use").setAttribute("href", "#i-copy");
          copy.querySelector("span").textContent = "Copy";
        }, 1800);
      }, "copy");
      footer.append(
        copy,
        button("Listen", "line small listen", (e) => speak(e.currentTarget, body), "speaker"),
        button("Retry", "line small", () => ask(id), "retry"),
        button("Adopt", "primary small", () => adopt(id, fresh), "flag"),
      );
      footer.lastChild.setAttribute("aria-label", `Adopt ${m.name}'s answer`);
    }
    if (card) { fresh.classList.add("no-enter"); card.replaceWith(fresh); } else grid.appendChild(fresh);
  });
}

// Disable the Ask button while answers are still coming in (no double submits)
function updateAskButton() {
  const busy = Boolean(state.pending && Object.values(state.pending.answers).some((a) => a.status === "loading" || a.status === "streaming"));
  const b = $("#askBtn");
  b.disabled = busy;
  b.setAttribute("aria-busy", busy);
}

// ---------- Actions ----------
async function ask(id) {
  const p = state.pending;
  if (p.image && !modelById(id)?.vision) {
    p.answers[id] = { status: "error", error: `${modelById(id)?.name || "This model"} can't read photos. Its answer is skipped for this question.` };
    return renderAnswers();
  }
  p.answers[id] = { status: "loading", text: "" };
  renderAnswers();

  const history = [
    ...state.history.map(({ role, content }) => ({ role, content })),
    { role: "user", content: p.question },
  ];
  const set = (val) => { if (state.pending === p) { p.answers[id] = val; renderAnswers(); } };
  try {
    const res = await fetch("/api/ask", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: id, history, style: state.profile.style, ...(p.image && { image: p.image }) }),
      signal: p.ctrl.signal,
    });
    // Errors (rate limit, unknown model…) come back as plain JSON
    if (!res.ok || !(res.headers.get("content-type") || "").includes("text/event-stream")) {
      const data = await res.json().catch(() => ({}));
      return set({ status: "error", error: data.error || `HTTP ${res.status}` });
    }
    // Answers stream in as Server-Sent Events: start → delta… → done | error
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let cut;
      while ((cut = buf.indexOf("\n\n")) !== -1) {
        const block = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        const event = (block.match(/^event: (.*)$/m) || [])[1];
        const data = JSON.parse((block.match(/^data: (.*)$/m) || [, "{}"])[1]);
        if (state.pending !== p) return;
        const a = p.answers[id];
        if (event === "delta") {
          a.text += data.t;
          if (a.status !== "streaming") { a.status = "streaming"; renderAnswers(); }
          paintStream(id);
        } else if (event === "done") {
          return set({ status: "done", text: a.text, ms: data.ms, v: Date.now() });
        } else if (event === "error") {
          return set({ status: "error", error: data.error });
        }
      }
    }
    // stream ended without "done": keep whatever arrived
    const a = p.answers[id];
    if (a.text) set({ status: "done", text: a.text, v: Date.now() });
    else set({ status: "error", error: "The connection closed before an answer arrived. Try again." });
  } catch (err) {
    if (err.name === "AbortError") return; // user asked something new
    set({ status: "error", error: navigator.onLine ? err.message : "You're offline. Reconnect and try again." });
  }
}

// Re-render a streaming answer at most once per animation frame
const painting = new Set();
function paintStream(id) {
  if (painting.has(id)) return;
  painting.add(id);
  requestAnimationFrame(() => {
    painting.delete(id);
    const a = state.pending?.answers[id];
    const body = document.querySelector(`#answers .card[data-id="${id}"] .body`);
    if (a && body && a.status === "streaming") renderMarkdown(body, a.text);
  });
}

function adopt(id, cardEl) {
  const p = state.pending;
  state.stats.adopted[id] = (state.stats.adopted[id] || 0) + 1;
  store.set("stats", state.stats);

  cardEl.classList.add("chosen");
  cardEl.closest(".grid").querySelectorAll(".card:not(.chosen)").forEach((c) => c.classList.add("dismiss"));
  setTimeout(() => {
    state.history.push({ role: "user", content: p.image ? `${p.question}\n[I attached a photo with this question]` : p.question });
    state.history.push({ role: "assistant", content: p.answers[id].text, by: id });
    state.log.unshift({ q: (p.image ? "📷 " : "") + p.question, a: p.answers[id].text.slice(0, 6000), by: id, t: Date.now() });
    state.log = state.log.slice(0, 50);
    store.set("log", state.log);
    state.pending = null;
    renderThread();
    renderAnswers();
    renderEmpty();
    $("#thread").lastElementChild?.classList.add("arrive");
    $("#thread").lastElementChild?.scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "start" });
    $("#question").focus({ preventScroll: true });
    toast(`Adopted ${modelById(id)?.name}'s answer`);
  }, reduceMotion() ? 0 : 450);
}

$("#askForm").addEventListener("submit", (e) => {
  e.preventDefault();
  stopListening();
  const question = $("#question").value.trim() || (state.image ? "What's in this photo? Explain it." : "");
  if (!question) return $("#question").focus();
  if (!state.selected.size) {
    state.pickerOpen = true;
    renderPickerMode();
    return toast("Pick at least one model first.");
  }
  if (state.pending && Object.values(state.pending.answers).some((a) => a.status === "done")
      && !confirm("You haven't adopted an answer yet. Discard these answers and ask a new question?")) return;

  state.pending?.ctrl.abort();
  state.stats.asked++;
  store.set("stats", state.stats);
  state.pending = { id: Date.now(), question, image: state.image, answers: {}, ctrl: new AbortController() };
  setPhoto(null);
  state.pickerOpen = false;
  for (const id of state.selected) state.pending.answers[id] = { status: "loading" };
  $("#question").value = "";
  autoGrow();
  renderPickerMode();
  renderEmpty();
  renderThread();
  renderAnswers();
  $("#answers").scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "start" });
  for (const id of state.selected) ask(id);
});

const autoGrow = () => {
  const q = $("#question");
  q.style.height = "auto";
  q.style.height = Math.min(q.scrollHeight, 180) + "px";
};
$("#question").addEventListener("input", autoGrow);
$("#question").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $("#askForm").requestSubmit();
  }
});

$("#newChat").onclick = () => {
  state.pending?.ctrl.abort();
  if ("speechSynthesis" in window) { speechSynthesis.cancel(); resetSpeakBtn(); }
  setPhoto(null);
  state.history = [];
  state.pending = null;
  state.pickerOpen = true;
  renderThread();
  renderAnswers();
  renderPickerMode();
  renderEmpty();
  toast("New chat started");
  $("#question").focus();
};

// ---------- Profile ----------
function renderProfile() {
  const p = state.profile;
  paintAvatar($("#headerAvatar"));
  paintAvatar($("#profileAvatar"));
  $("#pName").textContent = p.name || "Guest";
  $("#pSince").textContent = "Member since " + new Date(p.since).toLocaleDateString(undefined, { month: "long", year: "numeric" });
  $("#fName").value = p.name;
  $("#fEmail").value = p.email;
  $("#fBio").value = p.bio;
  $("#fStyle").value = p.style;
  renderStats();
}

function renderStats() {
  const { asked, adopted } = state.stats;
  const total = Object.values(adopted).reduce((a, b) => a + b, 0);
  const ranked = Object.entries(adopted).sort((a, b) => b[1] - a[1]);
  $("#sAsked").textContent = asked;
  $("#sAdopted").textContent = total;
  $("#sFav").textContent = ranked.length ? modelById(ranked[0][0])?.name || ranked[0][0] : "—";

  const bars = $("#bars");
  bars.innerHTML = ranked.length ? "" : `<p class="muted">Adopt a few answers to see which AI you trust most.</p>`;
  for (const [id, n] of ranked) {
    const m = modelById(id);
    const row = document.createElement("div");
    row.className = "bar";
    row.setAttribute("role", "listitem");
    row.style.setProperty("--w", `${Math.round((n / total) * 100)}%`);
    row.innerHTML = `<span class="b-name"></span><span class="b-track" aria-hidden="true"><span class="b-fill"></span></span><span class="b-n"></span>`;
    row.querySelector(".b-name").textContent = m?.name || id;
    row.querySelector(".b-n").textContent = n;
    row.setAttribute("aria-label", `${m?.name || id}: ${n} adopted`);
    bars.appendChild(row);
  }
}

function renderHistory() {
  const box = $("#history");
  box.innerHTML = "";
  $("#clearHistory").hidden = state.log.length === 0;
  if (!state.log.length) {
    box.innerHTML = `<p class="muted">Questions you've answered will be saved here.</p>`;
    return;
  }
  for (const item of state.log) {
    const m = modelById(item.by);
    const d = document.createElement("details");
    d.className = "h-item";
    d.innerHTML = `<summary><span class="h-q"></span><span class="h-meta"></span></summary><div class="body"></div>`;
    d.querySelector(".h-q").textContent = item.q;
    d.querySelector(".h-meta").textContent = `${m?.name || item.by} · ${new Date(item.t).toLocaleDateString(undefined, { day: "numeric", month: "short" })}`;
    d.addEventListener("toggle", () => { if (d.open && !d.dataset.done) { renderMarkdown(d.querySelector(".body"), item.a); d.dataset.done = 1; } });
    box.appendChild(d);
  }
}
$("#clearHistory").onclick = () => {
  if (!confirm("Delete your saved question history? This can't be undone.")) return;
  state.log = [];
  store.set("log", state.log);
  renderHistory();
  toast("History cleared");
};

// Drawer: opens as a dialog, traps Tab focus inside, returns focus to the avatar on close
let lastFocus = null;
function openProfile() {
  lastFocus = document.activeElement;
  renderProfile();
  renderHistory();
  $("#drawer").hidden = false;
  $("#drawer").classList.remove("closing");
  $("#overlay").hidden = false;
  $("#profileBtn").setAttribute("aria-expanded", "true");
  $("#closeProfile").focus();
}
function closeProfile() {
  const d = $("#drawer");
  if (d.hidden) return;
  $("#profileBtn").setAttribute("aria-expanded", "false");
  $("#overlay").hidden = true;
  const done = () => { d.hidden = true; d.classList.remove("closing"); };
  if (reduceMotion()) done();
  else { d.classList.add("closing"); setTimeout(done, 240); }
  (lastFocus || $("#profileBtn")).focus();
}
$("#profileBtn").onclick = openProfile;
$("#closeProfile").onclick = closeProfile;
$("#overlay").onclick = closeProfile;
document.addEventListener("keydown", (e) => {
  if ($("#drawer").hidden) return;
  if (e.key === "Escape") return closeProfile();
  if (e.key !== "Tab") return;
  const f = [...$("#drawer").querySelectorAll("button, input, select, textarea")].filter((el) => !el.disabled);
  const first = f[0], last = f[f.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});

// Validate email when the user leaves the field, not on every keystroke
function checkEmail() {
  const input = $("#fEmail");
  const bad = input.value.trim() !== "" && !input.checkValidity();
  input.setAttribute("aria-invalid", bad);
  $("#emailErr").hidden = !bad;
  return !bad;
}
$("#fEmail").addEventListener("blur", checkEmail);

$("#profileForm").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!checkEmail()) return $("#fEmail").focus();
  Object.assign(state.profile, {
    name: $("#fName").value.trim(),
    email: $("#fEmail").value.trim(),
    bio: $("#fBio").value.trim(),
    style: $("#fStyle").value,
  });
  store.set("profile", state.profile);
  renderProfile();
  toast("Profile saved");
});

// Photo: shrink to 160px so it fits comfortably in local storage
$("#photoInput").addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const img = new Image();
  img.onload = () => {
    const size = 160, c = document.createElement("canvas");
    c.width = c.height = size;
    const s = Math.min(img.width, img.height);
    c.getContext("2d").drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, size, size);
    state.profile.photo = c.toDataURL("image/jpeg", 0.85);
    store.set("profile", state.profile);
    renderProfile();
    URL.revokeObjectURL(img.src);
    toast("Photo updated");
  };
  img.onerror = () => toast("That file isn't an image we can read. Try a JPG or PNG.");
  img.src = URL.createObjectURL(file);
});

$("#resetStats").onclick = () => {
  if (!confirm("Reset your question and adoption stats? This can't be undone.")) return;
  state.stats = { asked: 0, adopted: {} };
  store.set("stats", state.stats);
  renderStats();
  toast("Stats reset");
};

// ---------- Photo: camera or file ----------
// Photos are shrunk to at most 1280px and JPEG-compressed before sending (fast uploads, lower cost)
function shrinkToDataUrl(source, w, h) {
  const scale = Math.min(1, 1280 / Math.max(w, h));
  const c = document.createElement("canvas");
  c.width = Math.round(w * scale);
  c.height = Math.round(h * scale);
  c.getContext("2d").drawImage(source, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.85);
}

function setPhoto(dataUrl) {
  state.image = dataUrl;
  $("#attach").hidden = !dataUrl;
  $("#attachImg").src = dataUrl || "";
  if (dataUrl) {
    const noVision = [...state.selected].map(modelById).filter((m) => m && !m.vision).map((m) => m.name);
    if (noVision.length) toast(`${noVision.join(", ")} can't read photos and will skip this question.`);
    $("#question").focus();
  }
}
$("#attachRemove").onclick = () => setPhoto(null);

let camStream = null, camFacing = "environment", camLastFocus = null;
async function startCamera() {
  stopCamera();
  const msg = $("#camMsg");
  msg.hidden = true;
  $("#camShoot").disabled = true;
  try {
    camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: camFacing, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
    $("#camVideo").srcObject = camStream;
    $("#camShoot").disabled = false;
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
    $("#camFlip").hidden = cams.length < 2;
  } catch (err) {
    msg.hidden = false;
    msg.textContent = err.name === "NotAllowedError"
      ? "Camera access was blocked. Allow the camera in your browser's site settings, or choose a photo instead."
      : "No camera was found. You can choose a photo instead.";
  }
}
function stopCamera() {
  camStream?.getTracks().forEach((t) => t.stop());
  camStream = null;
}
function openCamera() {
  if (!navigator.mediaDevices?.getUserMedia) return $("#fileInput").click(); // no camera API: pick a file
  camLastFocus = document.activeElement;
  $("#camModal").hidden = false;
  $("#camShoot").focus();
  startCamera();
}
function closeCamera() {
  stopCamera();
  $("#camModal").hidden = true;
  (camLastFocus || $("#camBtn")).focus();
}
$("#camBtn").onclick = openCamera;
$("#camClose").onclick = closeCamera;
$("#camModal").addEventListener("click", (e) => { if (e.target.id === "camModal") closeCamera(); });
$("#camModal").addEventListener("keydown", (e) => { if (e.key === "Escape") closeCamera(); });
$("#camFlip").onclick = () => { camFacing = camFacing === "environment" ? "user" : "environment"; startCamera(); };
$("#camShoot").onclick = () => {
  const v = $("#camVideo");
  if (!v.videoWidth) return;
  setPhoto(shrinkToDataUrl(v, v.videoWidth, v.videoHeight));
  closeCamera();
  toast("Photo added. Ask your question about it.");
};
$("#camUpload").onclick = () => { closeCamera(); $("#fileInput").click(); };
$("#fileInput").addEventListener("change", (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  if (!file.type.startsWith("image/")) return toast("That file isn't an image. Try a JPG or PNG.");
  const img = new Image();
  img.onload = () => { setPhoto(shrinkToDataUrl(img, img.naturalWidth, img.naturalHeight)); URL.revokeObjectURL(img.src); };
  img.onerror = () => toast("That photo couldn't be opened. Try a JPG or PNG.");
  img.src = URL.createObjectURL(file);
});
// paste a screenshot straight into the question box
$("#question").addEventListener("paste", (e) => {
  const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith("image/"));
  if (!item) return;
  e.preventDefault();
  const img = new Image();
  img.onload = () => { setPhoto(shrinkToDataUrl(img, img.naturalWidth, img.naturalHeight)); URL.revokeObjectURL(img.src); };
  img.src = URL.createObjectURL(item.getAsFile());
});

// ---------- Voice input: speak your question ----------
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null, recBase = "";
function stopListening() {
  if (rec) { rec.onend = null; rec.stop(); rec = null; }
  $("#micBtn").setAttribute("aria-pressed", "false");
  $("#micBtn").classList.remove("live");
}
if (Recognition) {
  $("#micBtn").hidden = false;
  $("#micBtn").onclick = () => {
    if (rec) return stopListening();
    rec = new Recognition();
    rec.lang = navigator.language || "en-US";
    rec.interimResults = true;
    rec.continuous = true;
    recBase = $("#question").value.trim();
    rec.onresult = (e) => {
      let finalText = "", interim = "";
      for (const r of e.results) (r.isFinal ? (finalText += r[0].transcript) : (interim += r[0].transcript));
      $("#question").value = [recBase, finalText + interim].filter(Boolean).join(" ").trim();
      autoGrow();
    };
    rec.onerror = (e) => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") toast("Microphone access was blocked. Allow it in your browser's site settings.");
      else if (e.error === "no-speech") toast("Didn't catch that. Tap the mic and try again.");
      stopListening();
    };
    rec.onend = () => stopListening();
    rec.start();
    $("#micBtn").setAttribute("aria-pressed", "true");
    $("#micBtn").classList.add("live");
    toast("Listening… tap the mic again to stop.");
  };
}

// ---------- Voice output: read an answer aloud ----------
function speakableText(body) {
  const clone = body.cloneNode(true);
  // Replace each formula with simple spoken words from its LaTeX source
  clone.querySelectorAll(".katex").forEach((k) => {
    const tex = k.querySelector("annotation")?.textContent || k.textContent;
    const said = tex
      .replace(/\\frac\{([^}]*)\}\{([^}]*)\}/g, "$1 over $2")
      .replace(/\^\{?2\}?/g, " squared").replace(/\^\{?3\}?/g, " cubed").replace(/\^\{?([^}\s]+)\}?/g, " to the power $1")
      .replace(/\\sqrt\{([^}]*)\}/g, "square root of $1").replace(/\\(times|cdot)/g, " times ").replace(/\\pm/g, " plus or minus ")
      .replace(/\\[a-zA-Z]+/g, " ").replace(/[{}]/g, "").replace(/-/g, " minus ").replace(/=/g, " equals ");
    k.replaceWith(document.createTextNode(` ${said} `));
  });
  clone.querySelectorAll("pre").forEach((p) => p.replaceWith(document.createTextNode(" (code block) ")));
  return clone.innerText.replace(/\s+/g, " ").trim();
}
let speakingBtn = null;
function resetSpeakBtn() {
  if (!speakingBtn) return;
  speakingBtn.querySelector("use").setAttribute("href", "#i-speaker");
  speakingBtn.querySelector("span").textContent = "Listen";
  speakingBtn = null;
}
function speak(btn, body) {
  if (!("speechSynthesis" in window)) return toast("Your browser can't read answers aloud.");
  const wasThis = speakingBtn === btn;
  speechSynthesis.cancel();
  resetSpeakBtn();
  if (wasThis) return; // second tap stops
  const u = new SpeechSynthesisUtterance(speakableText(body));
  u.lang = navigator.language || "en-US";
  u.rate = 1;
  u.onend = u.onerror = () => { if (speakingBtn === btn) resetSpeakBtn(); };
  speakingBtn = btn;
  btn.querySelector("use").setAttribute("href", "#i-stop");
  btn.querySelector("span").textContent = "Stop";
  speechSynthesis.speak(u);
}

// Short placeholder on narrow screens so it never wraps in the question box
const narrow = matchMedia("(max-width: 480px)"), tiny = matchMedia("(max-width: 360px)");
const setPlaceholder = () => {
  $("#question").placeholder = tiny.matches ? "Ask…" : narrow.matches ? "Ask anything…" : "Ask anything, or tap the mic or camera…";
};
narrow.addEventListener("change", setPlaceholder);
tiny.addEventListener("change", setPlaceholder);
setPlaceholder();

// ---------- Boot ----------
(async () => {
  renderProfile();
  if (location.protocol === "file:") {
    $("#models").innerHTML = `<p class="warn">Don't open this file directly. Run <code>npm start</code>, then open <a href="http://localhost:3000">http://localhost:3000</a>.</p>`;
    return;
  }
  try {
    state.models = await fetch("/api/models").then((r) => r.json());
  } catch {
    $("#models").innerHTML = `<p class="warn">Can't reach the server. Check that <code>npm start</code> is running, then reload.</p>`;
    return;
  }

  // Keep only valid saved picks; otherwise preselect the first 3 models that work
  const usable = new Set(state.models.filter((m) => m.enabled).map((m) => m.id));
  state.selected = new Set([...state.selected].filter((id) => usable.has(id)).slice(0, MAX_MODELS));
  if (!state.selected.size) state.models.filter((m) => m.enabled).slice(0, MAX_MODELS).forEach((m) => state.selected.add(m.id));
  store.set("selected", [...state.selected]);
  renderModels(true);
  renderEmpty();

  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
})();
