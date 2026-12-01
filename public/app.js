// The ad review page. Reads ads/ through the local API; stars takes and keeps checked claims.
// It makes no paid calls: the next paid step is shown as a command to run.

const $ = (sel, root = document) => root.querySelector(sel);
let ad = null;

async function api(path, body) {
  const res = await fetch(path, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `The server answered ${res.status}.`);
  return data;
}

const media = (file, v) => `/ads/${ad.id}/${file}${v ? `?v=${encodeURIComponent(v)}` : ""}`;
const show = (id) => ["#empty", "#failed", "#review"].forEach((s) => ($(s).hidden = s !== id));
const fail = (msg) => {
  $("#failed-text").textContent = msg;
  show("#failed");
};

function nextStep() {
  const id = ad.id;
  const esc = (t) => t.replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
  const cmd = (c) => `<code>npm run ad -- ${esc(c)}</code>`;
  const bad = ad.script.claims.filter((c) => !c.supported && !c.accepted).length;
  const noTakes = ad.beats.filter((b) => !b.takes.some((t) => t.file)).length;
  const unstarred = ad.beats.filter((b) => !b.starred).length;
  if (bad) return `${bad} ${bad === 1 ? "claim is" : "claims are"} not on the product page. Check the page and keep it, or write a new script: ${cmd(`plan ${ad.product.source} --rewrite`)}`;
  if (noTakes) return `Next: see the price, then make the takes. ${cmd(`takes ${id} --dry-run`)} then ${cmd(`takes ${id}`)}`;
  if (unstarred) return `Star one take per beat that matches the product photo. ${unstarred} to go.`;
  if (!ad.voice) return `All beats starred. Next: ${cmd(`voice ${id}`)}, ${cmd(`music ${id}`)}, then ${cmd(`cut ${id}`)}. Or a silent draft now: ${cmd(`cut ${id} --silent`)}`;
  if (!ad.cut || ad.cut.silent) return `Next: ${ad.music ? "" : `${cmd(`music ${id}`)}, then `}${cmd(`cut ${id}`)}`;
  return "The cut is below. Starring a different take or changing a line needs a new cut.";
}

function renderClaims() {
  const list = $("#claims");
  if (!ad.script.claims.length) {
    list.replaceChildren(Object.assign(document.createElement("li"), { textContent: "The voice makes no factual claims." }));
    return;
  }
  list.replaceChildren(
    ...ad.script.claims.map((c, i) => {
      const li = document.createElement("li");
      li.append(document.createTextNode(c.text));
      const quote = document.createElement("span");
      quote.className = "quote";
      quote.textContent = c.quote ? `Page: "${c.quote}"` : "No quote given.";
      const state = document.createElement("span");
      state.className = `state${c.supported || c.accepted ? "" : " bad"}`;
      state.textContent = c.supported ? "On the page" : c.accepted ? "Kept after checking" : "Not found on the page";
      li.append(quote, state);
      if (!c.supported && !c.accepted) {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = "I checked the page: keep it";
        b.addEventListener("click", async () => {
          b.disabled = true;
          try {
            ad = await api(`/api/ads/${ad.id}/accept`, { claim: i + 1 });
            render();
          } catch (x) {
            state.textContent = x.message;
            b.disabled = false;
          }
        });
        li.append(b);
      }
      return li;
    }),
  );
}

function renderBeat(beat, n) {
  const li = $("#beat-template").content.firstElementChild.cloneNode(true);
  $(".line", li).textContent = beat.voice;
  $(".motion", li).textContent = `Motion: ${beat.motion}. Starts from ${beat.source.startsWith("stills/") ? "a generated still" : "the product photo"}.`;
  const frame = document.createElement("img");
  frame.src = media(beat.frame, ad.script.hash + beat.source);
  frame.alt = `Start frame for beat ${n}`;
  $(".frame", li).prepend(frame);
  const group = $(".takes", li);
  group.setAttribute("aria-label", `Takes for beat ${n}`);
  for (const t of beat.takes) {
    const fig = $("#take-template").content.firstElementChild.cloneNode(true);
    const video = $("video", fig);
    const ready = Boolean(t.file) && (t.status === "done" || t.status === "cached");
    const input = $("input", fig);
    input.name = `beat-${n}`;
    input.value = String(t.take);
    input.checked = beat.starred === t.take;
    input.disabled = !ready;
    fig.classList.toggle("starred", beat.starred === t.take);
    const label = $("span", fig);
    if (ready) {
      video.src = media(t.file);
      video.setAttribute("aria-label", `Beat ${n}, take ${t.take}`);
      label.textContent = `Take ${t.take}${beat.starred === t.take ? ", starred" : ""}`;
    } else {
      fig.classList.add("pending");
      video.remove();
      const box = document.createElement("img");
      box.src = frame.src;
      box.alt = "";
      fig.prepend(box);
      label.textContent = t.status === "failed" || t.status === "skipped" ? `Take ${t.take}: ${t.error ?? t.status}` : `Take ${t.take}: ${t.status}`;
      if (t.error) label.classList.add("error");
    }
    input.addEventListener("change", async () => {
      try {
        ad = await api(`/api/ads/${ad.id}/star`, { beat: n, take: t.take });
        render();
      } catch (x) {
        label.textContent = x.message;
      }
    });
    group.append(fig);
  }
  $(".takes-note", li).textContent = beat.takes.length ? "Star the take whose product matches the photo exactly: shape, colour, label." : "No takes yet.";
  return li;
}

function render() {
  show("#review");
  document.title = `${ad.product.title}: ad review`;
  const slot = $("#product-photo-slot");
  if (!slot.firstChild || slot.firstChild.dataset.src !== ad.photos[0]) {
    const img = document.createElement("img");
    img.src = media(ad.photos[0]);
    img.dataset.src = ad.photos[0];
    img.alt = `Product photo: ${ad.product.title}`;
    slot.replaceChildren(img);
  }
  $("#title").textContent = ad.product.title;
  $("#price").textContent = ad.product.price ?? "No price on the page";
  $("#source").textContent = `From ${ad.product.source.replace(/^.*\/(samples|ads)\//, "$1/")}`;
  $("#paid").textContent = `Paid for this ad so far: $${ad.paidUsd.toFixed(3)}. Script by ${ad.script.model}.`;
  renderClaims();
  $("#next").innerHTML = nextStep();
  $("#beats").replaceChildren(...ad.beats.map((b, i) => renderBeat(b, i + 1)));
  $("#closing").textContent = ad.script.closing;
  const cut = ad.cut;
  $("#cut-section").hidden = !cut;
  if (cut) {
    const v = $("#cut");
    const src = media(cut.file, cut.createdAt);
    if (v.dataset.src !== src) {
      v.src = src;
      v.dataset.src = src;
    }
    $("#cut-meta").textContent = `${cut.seconds.toFixed(1)} s${cut.silent ? ", silent draft (no voice or music)" : ""}. Made ${new Date(cut.createdAt).toLocaleString()}.`;
  }
}

async function open(id) {
  try {
    ad = await api(`/api/ads/${encodeURIComponent(id)}`);
  } catch (x) {
    return fail(x.message);
  }
  history.replaceState(null, "", `/?ad=${encodeURIComponent(id)}`);
  render();
}

(async () => {
  let ads;
  try {
    ({ ads } = await api("/api/ads"));
  } catch (x) {
    return fail(x.message);
  }
  if (!ads.length) return show("#empty");
  const wanted = new URLSearchParams(location.search).get("ad");
  const pick = $("#pick");
  if (ads.length > 1) {
    pick.hidden = false;
    pick.replaceChildren(...ads.map((a) => Object.assign(document.createElement("option"), { value: a.id, textContent: a.title, selected: a.id === wanted })));
    pick.addEventListener("change", () => open(pick.value));
  }
  open(ads.some((a) => a.id === wanted) ? wanted : ads[0].id);
})();
