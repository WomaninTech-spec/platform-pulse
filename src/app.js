/* Pulse : interface. Toute la logique de décision est dans engine.js ; ici on simule le temps et on affiche. */
(function () {
  "use strict";
  const E = window.PulseEngine;
  const $ = id => document.getElementById(id);
  const SVG = "http://www.w3.org/2000/svg";

  /* ---------- Petits outils ---------- */
  function el(tag, props, ...kids) {
    const n = document.createElement(tag);
    if (props) for (const k in props) {
      const v = props[k];
      if (v == null || v === false) continue;
      if (k === "class") n.className = v;
      else if (k === "text") n.textContent = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? "" : v);
    }
    for (const c of kids.flat()) if (c != null && c !== false) n.append(c.nodeType ? c : document.createTextNode(String(c)));
    return n;
  }
  function svg(tag, attrs) {
    const n = document.createElementNS(SVG, tag);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    return n;
  }
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (_) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* navigation privée : on continue sans mémoire */ } }
  };
  const fmtTime = ts => new Date(ts).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
  const fmtClock = ts => new Date(ts).toLocaleString("fr-FR", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
  function fmtWhen(ts) {
    if (sameDay(ts, now)) return fmtTime(ts);
    if (sameDay(ts, now - E.DAY_MS)) return "hier " + fmtTime(ts);
    return new Date(ts).toLocaleDateString("fr-FR", { day: "numeric", month: "short" }) + " " + fmtTime(ts);
  }
  const signed = v => (v > 0 ? "+" : v < 0 ? "\u2212" : "") + E.nf(Math.abs(v)) + "\u00a0%";
  const levelWord = l => E.STATE_LABEL[l].toLowerCase();
  function toast(text) {
    const t = el("div", { class: "toast", role: "status", text });
    document.body.append(t);
    setTimeout(() => t.remove(), 3800);
  }

  /* ---------- État de la simulation ---------- */
  const HISTORY_DAYS = 22;
  const anchor = Math.floor(Date.now() / E.STEP_MS) * E.STEP_MS;
  const episodes = E.defaultEpisodes(anchor);
  const H = {};
  for (const p of E.PLATFORMS) H[p.id] = E.createHistory(p, anchor, HISTORY_DAYS, episodes);
  let now = anchor;
  const muted = {};
  const evals = {}, services = {}, strips = {};
  const journal = [];
  const messages = [];
  const notifier = E.createNotifier();
  const DEFAULT_SUBS = [
    { channel: "#astreinte-plateforme", types: ["degraded"], platforms: ["eu-west", "us-east", "ap-southeast"] },
    { channel: "#equipe-recette", types: ["degraded", "watch"], platforms: ["recette", "preprod", "demo"] }
  ];
  // Le stockage du navigateur est partagé par tous les sites de la même origine : on revalide ce qu'on relit.
  const validSub = s => s && typeof s.channel === "string" && /^#[a-z0-9][a-z0-9._-]{1,40}$/.test(s.channel)
    && Array.isArray(s.types) && s.types.length > 0 && s.types.every(t => t === "degraded" || t === "watch")
    && Array.isArray(s.platforms) && s.platforms.length > 0 && s.platforms.every(id => E.PLATFORMS.some(p => p.id === id));
  const savedSubs = store.get("pulse-subs-v1", null);
  let subs = Array.isArray(savedSubs) ? savedSubs.filter(validSub) : DEFAULT_SUBS;
  let tab = "overview", detailPid = E.PLATFORMS[0].id, editing = null;
  const expanded = new Set();
  let playing = true, fast = false, timer = null;

  function evaluateAt(p, i, svcs) {
    const ts = E.tsAt(H[p.id], i);
    return E.evaluate(H[p.id], i, { full: true, muted, alerts: E.alertsAt(episodes, ts), services: svcs });
  }

  /* Rejoue les dernières 24 h pour remplir le journal et l'historique des messages. */
  function replay() {
    const last = E.lastIndex(H[E.PLATFORMS[0].id]);
    const prev = {}, svcAt = {};
    for (const p of E.PLATFORMS) svcAt[p.id] = E.servicesByHour(p, episodes);
    for (let i = last - E.STEPS_PER_DAY + 1; i <= last; i++) {
      const step = {};
      for (const p of E.PLATFORMS) {
        const ts = E.tsAt(H[p.id], i);
        const e = E.evaluate(H[p.id], i, { alerts: E.alertsAt(episodes, ts), services: svcAt[p.id](ts) });
        step[p.id] = e;
        if (prev[p.id] && prev[p.id] !== e.level) record(p.id, prev[p.id], e, ts);
        prev[p.id] = e.level;
      }
      for (const n of notifier.step(subs, step, E.tsAt(H[E.PLATFORMS[0].id], i))) messages.push(n);
    }
  }
  function record(pid, from, e, ts) {
    journal.push({ ts, pid, from, to: e.level, text: e.reasons.find(r => r.level !== "muted")?.text || "Tous les signaux sont revenus dans l'habituel" });
  }

  function computeNow() {
    for (const p of E.PLATFORMS) {
      services[p.id] = E.servicesAt(p, now, episodes, muted);
      evals[p.id] = evaluateAt(p, E.lastIndex(H[p.id]), services[p.id]);
      const h = H[p.id], i = E.lastIndex(h), key = new Date(now).toDateString();
      if (!strips[p.id] || strips[p.id].key !== key) strips[p.id] = { key, days: E.dayStrip(h, i, episodes, 8) };
      else strips[p.id].days[7] = E.dayStrip(h, i, episodes, 1)[0];
    }
  }

  function tick() {
    const before = {};
    for (const p of E.PLATFORMS) before[p.id] = evals[p.id] && evals[p.id].level;
    now += E.STEP_MS;
    for (const p of E.PLATFORMS) E.appendPoint(H[p.id], episodes);
    computeNow();
    for (const p of E.PLATFORMS) if (before[p.id] && before[p.id] !== evals[p.id].level) record(p.id, before[p.id], evals[p.id], now);
    for (const n of notifier.step(subs, evals, now)) messages.push(n);
    if (journal.length > 400) journal.splice(0, journal.length - 400);
    if (messages.length > 200) messages.splice(0, messages.length - 200);
    render(true);
  }
  function schedule() {
    clearInterval(timer);
    if (playing) timer = setInterval(tick, fast ? 600 : 3000);
    $("pauseBtn").textContent = playing ? "Pause" : "Lecture";
    $("pauseBtn").setAttribute("aria-pressed", String(!playing));
    $("fastBtn").setAttribute("aria-pressed", String(fast));
  }

  /* ---------- Graphiques ---------- */
  /* Une courbe, la bande de l'habituel (min à max des jours précédents) et sa médiane en pointillés. */
  function spark(o) {
    const n = o.values.length, w = 300, hgt = o.height || 56;
    const all = o.values.concat(o.lo || [], o.hi || [], o.ref != null ? [o.ref] : []).filter(Number.isFinite);
    let min = o.domain ? o.domain[0] : Math.min(...all), max = o.domain ? o.domain[1] : Math.max(...all);
    if (max - min < 1e-9) { max += 1; min -= 1; }
    const pad = (max - min) * 0.08; min -= pad; max += pad;
    const x = k => (k / (n - 1)) * w, y = v => hgt - ((Math.min(max, Math.max(min, v)) - min) / (max - min)) * hgt;
    const s = svg("svg", { class: "spark", viewBox: `0 0 ${w} ${hgt}`, preserveAspectRatio: "none", role: "img", "aria-label": o.label || "" });
    if (o.lo && o.hi && o.lo.every(Number.isFinite)) {
      const top = o.hi.map((v, k) => `${x(k)},${y(v)}`), bot = o.lo.map((v, k) => `${x(k)},${y(v)}`).reverse();
      s.append(svg("polygon", { class: "band", points: top.concat(bot).join(" ") }));
    }
    if (o.mid && o.mid.every(Number.isFinite)) s.append(svg("polyline", { class: "med", points: o.mid.map((v, k) => `${x(k)},${y(v)}`).join(" "), "vector-effect": "non-scaling-stroke" }));
    if (o.ref != null) s.append(svg("line", { class: "med", x1: 0, x2: w, y1: y(o.ref), y2: y(o.ref), "vector-effect": "non-scaling-stroke" }));
    s.append(svg("polyline", { class: "line " + (o.cls || ""), points: o.values.map((v, k) => `${x(k)},${y(v)}`).join(" "), "vector-effect": "non-scaling-stroke" }));
    return s;
  }
  function seriesWithBand(h, key, points) {
    const n = E.CONFIG.windowSteps, last = E.lastIndex(h), values = [], lo = [], hi = [], mid = [];
    for (let i = last - points + 1; i <= last; i++) {
      values.push(E.avg(h[key], i, n));
      const b = E.baseline(h, key, i, n);
      lo.push(b ? b.min : NaN); hi.push(b ? b.max : NaN); mid.push(b ? b.median : NaN);
    }
    return { values, lo, hi, mid };
  }
  function availabilitySeries(h, points) {
    const n = E.CONFIG.windowSteps, last = E.lastIndex(h), values = [];
    for (let i = last - points + 1; i <= last; i++) values.push(E.availOver(h, i - n + 1, i).pct);
    return values;
  }

  /* ---------- Morceaux réutilisés ---------- */
  const pill = level => el("span", { class: "pill " + level, text: E.STATE_LABEL[level] });
  function whyList(e, max) {
    const list = el("ul", { class: "why" });
    const rs = e.reasons.slice(0, max || 99);
    if (!rs.length) list.append(el("li", { class: "calm" }, el("span", { class: "dot" }), "Rien à signaler : tous les signaux sont dans l'habituel."));
    for (const r of rs) list.append(el("li", r.level === "muted" ? { class: "calm" } : null, el("span", { class: "dot " + r.level }), r.level === "muted" ? r.text + " (en sourdine)" : r.text));
    if (e.reasons.length > rs.length) list.append(el("li", { class: "calm" }, el("span", { class: "dot muted" }), "et " + (e.reasons.length - rs.length) + " autre(s), voir le détail"));
    return list;
  }
  function dayStripEl(pid) {
    const days = strips[pid].days;
    const strip = el("div", { class: "days", role: "img", "aria-label": "État des 8 derniers jours" }, days.map(d => {
      const bad = d.counts.warn + d.counts.crit;
      const label = d.date.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric" }) + " : " +
        (d.slices ? (bad ? E.fmtDuration(bad * 15) + " hors opérationnel" : "rien à signaler") : "pas encore de données");
      return el("span", { class: d.slices ? d.level : "none", title: label });
    }));
    return el("div", null, strip, el("div", { class: "days-legend" },
      el("span", { text: days[0].date.toLocaleDateString("fr-FR", { weekday: "short", day: "numeric" }) }), el("span", { text: "8 derniers jours" }), el("span", { text: "aujourd'hui" })));
  }
  function metric(k, v, unit, s, cls) {
    return el("div", { class: "metric" }, el("div", { class: "k", text: k }),
      el("div", { class: "v" }, v, unit ? el("small", { text: " " + unit }) : null),
      el("div", { class: "s" + (cls ? " " + cls : "") }, s));
  }
  function latencySub(sig) {
    if (!sig.base) return "pas encore d'habituel";
    return "habituel " + E.fmtMs(sig.base.min) + " à " + E.fmtMs(sig.base.max) + " · " + signed((sig.ratio - 1) * 100);
  }
  function loadSub(sig) {
    if (!sig.base) return "pas encore d'habituel";
    return "habituel " + E.fmtLoad(sig.base.min) + " à " + E.fmtLoad(sig.base.max) + " · " + E.fmtRatio(sig.ratio);
  }
  function availSub(sig, p) {
    if (!sig.judged) return "trop peu de requêtes pour juger · objectif " + E.fmtPct(p.slo, 1);
    return "objectif " + E.fmtPct(p.slo, 1) + (sig.d7 != null ? " · 7 j " + E.fmtPct(sig.d7) : "");
  }
  function alertSub(alerts) {
    if (!alerts.length) return "aucune alerte ouverte";
    return alerts[0].prio + " " + alerts[0].title + (alerts.length > 1 ? " (+" + (alerts.length - 1) + ")" : "");
  }

  /* ---------- Vue d'ensemble ---------- */
  function verdict() {
    const list = E.PLATFORMS.map(p => evals[p.id]).filter(e => e.level !== "ok").sort((a, b) => E.rank(b.level) - E.rank(a.level));
    const level = list.length ? list[0].level : "ok";
    const h = H[E.PLATFORMS[0].id], i = E.lastIndex(h);
    const from = E.tsAt(h, i - E.CONFIG.windowSteps + 1), to = E.tsAt(h, i) + E.STEP_MS;
    let title;
    if (!list.length) title = "Toutes les plateformes fonctionnent normalement.";
    else {
      const names = list.map(e => e.platform.id + " (" + levelWord(e.level) + ")").join(", ");
      const rest = E.PLATFORMS.length - list.length;
      title = (list.length === 1 ? "Une plateforme demande de l'attention : " : list.length + " plateformes demandent de l'attention : ") + names + "." +
        (rest === 1 ? " L'autre va bien." : rest ? " Les " + rest + " autres vont bien." : "");
    }
    return el("div", { class: "verdict", "data-level": level, role: "status" }, el("span", { class: "bar" }),
      el("div", null, el("strong", { text: title }),
        el("p", { text: "Fenêtre de " + fmtTime(from) + " à " + fmtTime(to) + ", comparée au même créneau des " + E.CONFIG.baselineDays + " derniers jours du même type (ouvrés ou week-end). Courbes sur 6 h, bande grise : l'habituel." })));
  }
  function tile(p) {
    const e = evals[p.id], h = H[p.id], s = e.sig;
    const lat = seriesWithBand(h, "p95", 72);
    const cls = s.latency.level === "crit" ? "crit" : s.latency.level === "warn" ? "warn" : "";
    return el("button", { class: "tile", type: "button", "data-level": e.level, "aria-label": p.id + " : " + e.label + ", ouvrir le détail",
      onclick: () => { detailPid = p.id; go("detail"); } },
      el("div", { class: "tile-head" },
        el("div", null, el("h3", { text: p.id }), el("small", { text: p.region + " · " + (p.tier === "prod" ? "production" : "hors production") })),
        el("div", { style: "text-align:right;display:flex;flex-direction:column;gap:6px;align-items:flex-end" }, pill(e.level),
          el("span", { class: "score" }, "Santé ", el("b", { text: String(e.score) }), "/100"))),
      el("div", null, el("div", { class: "metric" }, el("div", { class: "k", text: "Latence p95 sur 6 h, et l'habituel" })),
        spark({ ...lat, cls, label: "Latence p95 sur 6 heures comparée à l'habituel" })),
      el("div", { class: "metrics" },
        metric("Latence p95", E.fmtMs(s.latency.now), null, latencySub(s.latency), s.latency.ratio > 1.2 ? "up" : null),
        metric("Disponibilité", s.availability.judged ? E.fmtPct(s.availability.now) : "n/a", null, availSub(s.availability, p)),
        metric("Charge", E.fmtLoad(s.load.now), "req/min", loadSub(s.load), s.load.level === "watch" ? "up" : null),
        metric("Alertes", String(s.alerts.length), null, alertSub(s.alerts))),
      whyList(e, 3),
      dayStripEl(p.id));
  }
  function journalEl(limit, since) {
    const items = journal.filter(j => !since || j.ts >= since).slice(-limit).reverse();
    return el("div", { class: "journal" }, items.length
      ? el("ol", null, items.map(j => el("li", null, el("span", { class: "num muted", text: fmtWhen(j.ts) }),
          el("span", { class: "pid" }, el("b", { text: j.pid }), pill(j.to)), el("span", { class: "txt", text: j.text }))))
      : el("p", { class: "empty", text: "Aucun changement d'état sur la période." }));
  }
  function renderOverview() {
    const prod = E.PLATFORMS.filter(p => p.tier === "prod"), non = E.PLATFORMS.filter(p => p.tier !== "prod");
    return [verdict(),
      el("section", null, el("div", { class: "sec-head" }, el("h2", { text: "Production" })), el("div", { class: "grid" }, prod.map(tile))),
      el("section", null, el("div", { class: "sec-head" }, el("h2", { text: "Hors production" })), el("div", { class: "grid" }, non.map(tile))),
      el("section", null, el("div", { class: "sec-head" }, el("h2", { text: "Ce qui a changé" }),
        el("p", { text: "Chaque changement d'état, au moment où il se produit, avec sa première raison." })), journalEl(15))];
  }

  /* ---------- Détail d'une plateforme ---------- */
  function muteButton(key, label) {
    const until = muted[key] || 0;
    if (until > now) return el("button", { class: "btn", type: "button", onclick: ev => { ev.stopPropagation(); delete muted[key]; computeNow(); render(); } }, "Sourdine jusqu'à " + fmtTime(until) + " · réactiver");
    return el("button", { class: "btn", type: "button", title: "Ne plus compter ce signal pendant 1 h", "aria-label": "Mettre " + label + " en sourdine 1 h",
      onclick: ev => { ev.stopPropagation(); muted[key] = now + E.HOUR_MS; computeNow(); render(); } }, "Sourdine 1 h");
  }
  function signalPanel(p, title, value, sub, chart, key) {
    return el("div", { class: "panel" },
      el("div", { class: "panel-head" }, el("h3", { text: title }), muteButton(p.id + ":" + key, title.toLowerCase())),
      el("div", { class: "metric" }, el("div", { class: "v", text: value }), el("div", { class: "s", text: sub })), chart);
  }
  function hoursEl(levels) { return el("div", { class: "hours" }, levels.map(l => el("i", { class: l }))); }
  function servicesTable(p, group) {
    const rows = [];
    for (const s of services[p.id].filter(x => x.svc.group === group)) {
      const key = p.id + "/" + s.svc.id, open = expanded.has(key);
      const bad = s.inds.filter(x => x.level !== "ok")[0];
      rows.push(el("tr", { class: "svc-row", tabindex: "0", "aria-expanded": String(open),
        onclick: () => { open ? expanded.delete(key) : expanded.add(key); render(); },
        onkeydown: ev => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); open ? expanded.delete(key) : expanded.add(key); render(); } } },
        el("td", null, el("span", { class: "svc-name" }, el("span", { class: "caret", text: open ? "−" : "+" }), el("span", { class: "dot " + (s.muted ? "muted" : s.level) }), s.svc.name),
          el("div", { class: "hint", text: s.inds.length + " indicateurs" + (s.muted ? " · en sourdine" : "") })),
        el("td", null, bad ? bad.ind.name + " : " + E.fmtValue(bad.value, bad.ind.unit) : el("span", { class: "muted", text: "dans l'habituel" })),
        el("td", null, hoursEl(s.hours)),
        el("td", { class: "r num", text: E.nf(s.okPct, 1) + " %" }),
        el("td", { class: "r" }, muteButton(p.id + ":svc:" + s.svc.id, s.svc.name))));
      if (open) for (const x of s.inds) {
        rows.push(el("tr", { class: "sub" },
          el("td", null, el("span", { class: "svc-name", style: "font-weight:500;padding-left:18px" }, el("span", { class: "dot " + x.level }), x.ind.name)),
          el("td", null, el("span", { class: "num", text: E.fmtValue(x.value, x.ind.unit) }), el("div", { class: "hint", text: "habituel " + E.fmtValue(x.ind.usual, x.ind.unit) + " · dégradé dès " + E.fmtValue(x.ind.warn, x.ind.unit) + " · critique dès " + E.fmtValue(x.ind.crit, x.ind.unit) })),
          el("td", null, hoursEl(x.hours.map(hh => hh.level))),
          el("td", { class: "r num", text: E.nf((100 * x.hours.filter(hh => hh.level === "ok").length) / 24, 1) + " %" }),
          el("td")));
      }
    }
    return el("div", { class: "panel scroll", style: "padding:4px 6px" }, el("table", { class: "table" },
      el("thead", null, el("tr", null, el("th", { text: "Service" }), el("th", { text: "Maintenant" }), el("th", { text: "24 h, heure par heure" }), el("th", { class: "r", text: "Heures OK" }), el("th"))),
      el("tbody", null, rows)));
  }
  function renderDetail() {
    const p = E.PLATFORMS.find(x => x.id === detailPid), e = evals[p.id], h = H[p.id], s = e.sig;
    const POINTS = 144;
    const lat = seriesWithBand(h, "p95", POINTS), load = seriesWithBand(h, "load", POINTS);
    const av = availabilitySeries(h, POINTS);
    const avMin = Math.min(p.sloCrit - 0.3, ...av.filter(Number.isFinite));
    const open = E.alertsAt(episodes, now).filter(a => a.platform === p.id);
    return [
      el("div", { class: "chips", role: "group", "aria-label": "Plateforme" }, E.PLATFORMS.map(x => el("button", { class: "btn", type: "button", "aria-pressed": String(x.id === p.id),
        onclick: () => { detailPid = x.id; go("detail"); } }, el("span", { class: "dot " + evals[x.id].level, style: "margin-right:6px" }), x.id))),
      el("div", { class: "verdict", "data-level": e.level }, el("span", { class: "bar" }), el("div", null,
        el("strong", null, p.id + " : " + e.label.toLowerCase() + ", santé " + e.score + "/100"),
        el("p", { text: p.region + " · " + (p.tier === "prod" ? "production" : "hors production") + " · objectif de disponibilité " + E.fmtPct(p.slo, 1) + " · courbes sur 12 h" }))),
      el("section", null, el("div", { class: "sec-head" }, el("h2", { text: "Pourquoi cet état" })), el("div", { class: "panel" }, whyList(e))),
      el("section", null, el("div", { class: "sec-head" }, el("h2", { text: "Signaux d'entrée" }), el("p", { text: "Ce que voient les utilisateurs, mesuré à l'entrée de la plateforme." })),
        el("div", { class: "cards3" },
          signalPanel(p, "Latence p95", E.fmtMs(s.latency.now), latencySub(s.latency), spark({ ...lat, height: 90, cls: s.latency.level === "ok" ? "" : s.latency.level, label: "Latence p95 sur 12 heures" }), "latency"),
          signalPanel(p, "Disponibilité", s.availability.judged ? E.fmtPct(s.availability.now) : "n/a", availSub(s.availability, p) + (s.availability.weekAgo != null ? " · il y a 7 j " + E.fmtPct(s.availability.weekAgo) : ""),
            spark({ values: av, ref: p.slo, domain: [avMin, 100], height: 90, cls: s.availability.level === "ok" ? "" : s.availability.level, label: "Disponibilité sur 12 heures, ligne pointillée : objectif" }), "availability"),
          signalPanel(p, "Charge", E.fmtLoad(s.load.now) + " req/min", loadSub(s.load), spark({ ...load, height: 90, label: "Charge sur 12 heures comparée à l'habituel" }), "load"))),
      el("section", null, el("div", { class: "sec-head" }, el("h2", { text: "Services" }), el("p", { text: "Clique sur une ligne pour voir ses indicateurs et leurs seuils." })),
        el("div", { class: "group-title", text: "Parcours métier" }), servicesTable(p, "flux"),
        el("div", { class: "group-title", text: "Socle technique" }), servicesTable(p, "socle")),
      el("section", null, el("div", { class: "sec-head" }, el("h2", { text: "Alertes ouvertes" })),
        el("div", { class: "panel", style: "padding:4px 6px" }, open.length ? el("table", { class: "table" },
          el("thead", null, el("tr", null, el("th", { text: "Priorité" }), el("th", { text: "Alerte" }), el("th", { text: "Depuis" }))),
          el("tbody", null, open.map(a => el("tr", null, el("td", null, el("b", { text: a.prio })), el("td", { text: a.title }), el("td", { class: "num", text: fmtWhen(a.since) })))))
          : el("p", { class: "muted", style: "padding:10px", text: "Aucune alerte ouverte sur cette plateforme." }))),
      el("section", null, el("div", { class: "sec-head" }, el("h2", { text: "Journal de " + p.id }), el("p", { text: "24 dernières heures" })),
        (() => { const keep = journal.filter(j => j.pid === p.id && j.ts >= now - E.DAY_MS); const box = el("div", { class: "journal" });
          box.append(keep.length ? el("ol", null, keep.slice().reverse().map(j => el("li", null, el("span", { class: "num muted", text: fmtWhen(j.ts) }), el("span", null, pill(j.to)), el("span", { text: j.text }))))
            : el("p", { class: "empty", text: "Aucun changement d'état sur 24 h." })); return box; })())
    ];
  }

  /* ---------- Rapport ---------- */
  function buildReport() {
    const rows = E.PLATFORMS.map(p => ({ p, e: evals[p.id], s: E.summarize24h(H[p.id], E.lastIndex(H[p.id]), episodes) }));
    const events = journal.filter(j => j.ts > now - E.DAY_MS);
    const alerts = E.alertsAt(episodes, now);
    return { rows, events, alerts };
  }
  function reportText(r) {
    const ok = r.rows.filter(x => x.e.level === "ok").length;
    const lines = ["Pulse · rapport du " + fmtClock(now) + " (24 dernières heures, données simulées)", "",
      "État actuel : " + ok + " plateforme" + (ok > 1 ? "s" : "") + " opérationnelle" + (ok > 1 ? "s" : "") + " sur " + r.rows.length + ".", ""];
    for (const x of r.rows) {
      const bad = x.s.minutes.warn + x.s.minutes.crit;
      lines.push(x.p.id + " : " + x.e.label + ". Disponibilité " + E.fmtPct(x.s.availability) + ", p95 médian " + E.fmtMs(x.s.p95Median) +
        ", pire quart d'heure " + E.fmtMs(x.s.worstSlice.p95) + " à " + fmtWhen(x.s.worstSlice.ts) + ", " + (bad ? E.fmtDuration(bad) + " hors opérationnel." : "rien à signaler."));
    }
    lines.push("", "Changements d'état :");
    if (!r.events.length) lines.push("aucun.");
    for (const j of r.events) lines.push(fmtWhen(j.ts) + " " + j.pid + " passe " + levelWord(j.to) + " : " + j.text + ".");
    lines.push("", "Alertes ouvertes :");
    if (!r.alerts.length) lines.push("aucune.");
    for (const a of r.alerts) lines.push(a.platform + " " + a.prio + " " + a.title + ", depuis " + fmtWhen(a.since) + ".");
    return lines.join("\n");
  }
  function copyText(text) {
    const done = () => toast("Rapport copié en texte brut, prêt à coller.");
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(done, () => fallback());
    else fallback();
    function fallback() {
      const t = el("textarea", { style: "position:fixed;opacity:0" }); t.value = text; document.body.append(t); t.select();
      try { document.execCommand("copy"); done(); } catch (_) { toast("Copie impossible : sélectionne le texte en bas de page."); }
      t.remove();
    }
  }
  function renderReport() {
    const r = buildReport();
    const ok = r.rows.filter(x => x.e.level === "ok").length;
    const badMin = r.rows.reduce((a, x) => a + x.s.minutes.warn + x.s.minutes.crit, 0);
    const text = reportText(r);
    return [
      el("div", { class: "sec-head", style: "justify-content:space-between" },
        el("div", null, el("h2", { text: "Rapport des 24 dernières heures" }), el("p", { class: "muted", style: "font-size:13px", text: "Généré à " + fmtClock(now) + ", recalculé à chaque mesure. Chaque plateforme est jugée par tranches de 15 min avec les mêmes règles que l'écran." })),
        el("button", { class: "btn", type: "button", onclick: () => copyText(text) }, "Copier en texte")),
      el("div", { class: "kpis" },
        el("div", { class: "kpi" }, el("b", { text: ok + " / " + r.rows.length }), el("span", { text: "plateformes opérationnelles" })),
        el("div", { class: "kpi" }, el("b", { text: String(r.events.length) }), el("span", { text: "changements d'état" })),
        el("div", { class: "kpi" }, el("b", { text: String(r.alerts.length) }), el("span", { text: "alertes ouvertes" })),
        el("div", { class: "kpi" }, el("b", { text: badMin ? E.fmtDuration(badMin) : "0" }), el("span", { text: "hors opérationnel, cumulé" }))),
      el("div", { class: "panel scroll", style: "padding:4px 6px" }, el("table", { class: "table" },
        el("thead", null, el("tr", null, ["Plateforme", "Maintenant", "Disponibilité", "p95 médian", "Pire quart d'heure", "Hors opérationnel"].map((t, k) => el("th", { class: k > 1 ? "r" : null, text: t })))),
        el("tbody", null, r.rows.map(x => el("tr", null, el("td", null, el("b", { text: x.p.id })), el("td", null, pill(x.e.level)),
          el("td", { class: "r num", text: E.fmtPct(x.s.availability) }), el("td", { class: "r num", text: E.fmtMs(x.s.p95Median) }),
          el("td", { class: "r num", text: E.fmtMs(x.s.worstSlice.p95) + " à " + fmtWhen(x.s.worstSlice.ts) }),
          el("td", { class: "r num", text: E.fmtDuration(x.s.minutes.warn + x.s.minutes.crit) })))))),
      el("section", null, el("div", { class: "sec-head" }, el("h2", { text: "Changements d'état" })), journalEl(50, now - E.DAY_MS)),
      el("section", null, el("div", { class: "sec-head" }, el("h2", { text: "Version texte" }), el("p", { text: "Ce que copie le bouton, à coller dans un canal ou un mail." })), el("pre", { class: "text", text }))
    ];
  }

  /* ---------- Notifications ---------- */
  function renderNotifications() {
    const form = el("form", { class: "form panel", novalidate: true });
    const ch = el("input", { type: "text", id: "fChannel", placeholder: "#astreinte", autocomplete: "off", spellcheck: "false" });
    const tDeg = el("input", { type: "checkbox", value: "degraded", checked: true }), tWatch = el("input", { type: "checkbox", value: "watch" });
    const boxes = {};
    const group = tier => el("fieldset", null, el("legend", { text: tier === "prod" ? "Production" : "Hors production" }),
      el("div", { class: "checks" }, E.PLATFORMS.filter(p => (p.tier === "prod") === (tier === "prod")).map(p => {
        const b = el("input", { type: "checkbox", value: p.id }); boxes[p.id] = b;
        return el("label", null, b, el("span", { class: "dot " + evals[p.id].level }), p.id);
      })));
    const err = el("p", { class: "err", role: "alert" });
    const setAll = v => Object.values(boxes).forEach(b => (b.checked = v));
    if (editing) {
      const s = subs.find(x => x.channel === editing);
      if (s) { ch.value = s.channel; tDeg.checked = s.types.includes("degraded"); tWatch.checked = s.types.includes("watch"); s.platforms.forEach(id => boxes[id] && (boxes[id].checked = true)); }
    }
    form.append(el("h2", { text: editing ? "Modifier " + editing : "Abonner un canal" }),
      el("p", { class: "hint", text: "Un canal reçoit un message quand l'état d'une plateforme change, puis un autre au retour à la normale. Pour éviter le bruit, le nouvel état doit se confirmer sur " + E.CONFIG.confirmChecks + " mesures de suite, soit " + E.CONFIG.confirmChecks * E.STEP_MIN + " minutes." }),
      el("label", { class: "f" }, "Canal", ch),
      el("fieldset", null, el("legend", { text: "Messages" }), el("div", { class: "checks", style: "grid-template-columns:1fr" },
        el("label", null, tDeg, "Dégradé ou critique"), el("label", null, tWatch, "À surveiller (trafic inhabituel, alerte P3, service limite)"))),
      el("div", { class: "hint" }, "Plateformes : ", el("a", { href: "#", onclick: ev => { ev.preventDefault(); setAll(true); } }, "toutes"), " · ", el("a", { href: "#", onclick: ev => { ev.preventDefault(); setAll(false); } }, "aucune")),
      group("prod"), group("nonprod"), err,
      el("div", { style: "display:flex;gap:8px" }, el("button", { class: "btn", type: "submit", "aria-pressed": "true" }, "Enregistrer"),
        editing ? el("button", { class: "btn", type: "button", onclick: () => { editing = null; render(); } }, "Annuler") : null));
    form.addEventListener("submit", ev => {
      ev.preventDefault();
      const channel = ch.value.trim().toLowerCase();
      const types = [tDeg, tWatch].filter(b => b.checked).map(b => b.value);
      const platforms = Object.values(boxes).filter(b => b.checked).map(b => b.value);
      if (!/^#[a-z0-9][a-z0-9._-]{1,40}$/.test(channel)) { err.textContent = "Le canal commence par # et ne contient que des lettres, chiffres, points, tirets ou soulignés."; return; }
      if (!types.length) { err.textContent = "Choisis au moins un type de message."; return; }
      if (!platforms.length) { err.textContent = "Choisis au moins une plateforme."; return; }
      subs = subs.filter(s => s.channel !== channel && s.channel !== editing).concat([{ channel, types, platforms }]);
      store.set("pulse-subs-v1", subs);
      editing = null;
      toast(channel + " enregistré. Les messages suivront les prochains changements d'état.");
      render();
    });
    return [el("div", { class: "two" }, form, el("div", { id: "notifDyn" }, notifDynamic()))];
  }
  function notifDynamic() {
    const list = messages.slice(-60).reverse();
    return [
      el("div", { class: "panel scroll", style: "padding:4px 6px" }, el("table", { class: "table" },
        el("thead", null, el("tr", null, el("th", { text: "Canal" }), el("th", { text: "Messages" }), el("th", { text: "Plateformes" }), el("th"))),
        el("tbody", null, subs.length ? subs.map(s => el("tr", null, el("td", null, el("b", { text: s.channel })),
          el("td", { text: s.types.map(t => (t === "degraded" ? "Dégradé" : "À surveiller")).join(", ") }),
          el("td", null, s.platforms.map(id => el("span", { style: "display:inline-flex;align-items:center;gap:4px;margin-right:10px;white-space:nowrap" }, el("span", { class: "dot " + evals[id].level }), id))),
          el("td", { class: "r", style: "white-space:nowrap" },
            el("button", { class: "btn", type: "button", onclick: () => { editing = s.channel; render(); } }, "Modifier"), " ",
            el("button", { class: "btn danger", type: "button", onclick: () => { subs = subs.filter(x => x !== s); store.set("pulse-subs-v1", subs); render(); } }, "Retirer"))))
          : el("tr", null, el("td", { colspan: "4", class: "muted", text: "Aucun canal abonné." }))))),
      el("div", { class: "sec-head", style: "margin-top:20px" }, el("h2", { text: "Messages envoyés" }), el("p", { text: "Simulés : rien ne part vers une vraie messagerie." })),
      el("div", { class: "msgs panel" }, list.length ? list.map(n => el("article", { class: "msg " + n.to },
        el("header", null, el("b", { text: n.channel }), el("span", { class: "num", text: fmtWhen(n.ts) })), el("p", { text: E.notificationText(n) })))
        : el("p", { class: "muted", text: "Pas encore de message. Simule un incident pour en voir arriver." }))
    ];
  }

  /* ---------- Méthode ---------- */
  function renderMethod() {
    const C = E.CONFIG, P = (t, ...k) => el("p", null, t, ...k), code = t => el("code", { text: t });
    return [el("div", { class: "prose" },
      el("h2", { text: "L'idée" }),
      P("Un tableau de bord qui dit « 182 ms » ne dit pas si c'est grave. Pulse compare chaque mesure à ce qui est habituel à la même heure, puis explique en une phrase pourquoi une plateforme change d'état. Chaque règle est écrite dans ", code("engine.js"), " et testée."),
      el("h2", { text: "L'habituel" }),
      P("Pour chaque mesure, on regarde la même fenêtre de " + C.windowSteps * E.STEP_MIN + " minutes, à la même heure, sur les " + C.baselineDays + " derniers jours du même type : les jours ouvrés entre eux, les week-ends entre eux. On en garde la médiane et une bande de valeurs normales, en écartant le jour le plus bas et le plus haut pour qu'un incident passé n'élargisse pas l'habituel. C'est la bande grise des courbes. Avec moins de " + C.baselineMinDays + " jours d'historique, on ne juge pas."),
      el("h2", { text: "Les quatre signaux d'entrée" }),
      P("Latence p95 : dégradée si elle dépasse tout ce qu'on a vu à cette heure et vaut au moins " + E.nf(C.latency.warn, 1) + " fois la médiane ; critique à " + E.nf(C.latency.crit, 1) + " fois. En dessous de " + C.latency.floorMs + " ms, on ne s'alarme pas."),
      P("Disponibilité : la part des requêtes sans erreur 5xx. Dégradée sous l'objectif de la plateforme (99,9 % en production, 99 % hors production), critique sous le seuil critique. Sous " + E.nf(C.minRequests) + " requêtes dans la fenêtre, le pourcentage ne veut rien dire et on ne juge pas."),
      P("Charge : seulement « à surveiller », jamais dégradée à elle seule, quand elle dépasse " + C.load.up + " fois l'habituel ou tombe sous " + E.nf(C.load.down * 100) + " %. Une chute brutale de trafic est souvent le premier signe que les requêtes n'arrivent plus du tout."),
      P("Alertes de supervision : une P1 rend la plateforme critique, une P2 la dégrade, une P3 la met à surveiller."),
      el("h2", { text: "Les services" }),
      P("Chaque service a des indicateurs avec un seuil dégradé et un seuil critique. Un service critique dégrade la plateforme, un service dégradé la met à surveiller. On garde 24 h d'historique heure par heure pour voir si le problème est nouveau ou chronique."),
      el("h2", { text: "La santé sur 100" }),
      P("On part de 100 et on retire " + C.penalty.watch + " points par signal à surveiller, " + C.penalty.warn + " par signal dégradé et " + C.penalty.crit + " par signal critique. L'état affiché est celui du pire signal ; la note sert à comparer deux plateformes dans le même état."),
      el("h2", { text: "La sourdine" }),
      P("Un signal connu et suivi peut être mis en sourdine pendant une heure. Il reste affiché, en gris, mais ne compte plus dans l'état ni dans la note, et la sourdine expire toute seule pour qu'on ne l'oublie pas."),
      el("h2", { text: "Les notifications" }),
      P("Un message part quand l'état change et que le nouvel état se confirme sur " + C.confirmChecks + " mesures de suite. Même règle pour le retour à la normale. On évite ainsi la rafale de messages quand un signal oscille autour d'un seuil, au prix de " + C.confirmChecks * E.STEP_MIN + " minutes de délai."),
      el("h2", { text: "Ce que Pulse ne fait pas" }),
      P("Il ne remplace ni la supervision ni l'astreinte : il résume. Les données de cette démonstration sont simulées ; dans la vraie vie, ces signaux viennent des journaux du répartiteur de charge, des métriques des bases et files, et de l'outil d'alerte."))];
  }

  /* ---------- Navigation et rendu ---------- */
  const TABS = [["overview", "Vue d'ensemble"], ["detail", "Détail"], ["report", "Rapport"], ["notifications", "Notifications"], ["method", "Méthode"]];
  function go(t) {
    tab = t;
    try { history.replaceState(null, "", "#" + t + (t === "detail" ? "/" + detailPid : "")); } catch (_) { /* aperçu sans historique */ }
    render();
    window.scrollTo(0, 0);
  }
  function renderTabs() {
    $("tabs").replaceChildren(...TABS.map(([id, label]) => el("button", { type: "button", role: "tab", "aria-selected": String(tab === id), onclick: () => go(id) }, label)));
  }
  function render(fromTick) {
    $("clock").textContent = "Simulation · " + fmtClock(now);
    renderTabs();
    if (fromTick && tab === "notifications") { const d = $("notifDyn"); if (d) d.replaceChildren(...notifDynamic()); return; }
    if (fromTick && tab === "method") return;
    const view = { overview: renderOverview, detail: renderDetail, report: renderReport, notifications: renderNotifications, method: renderMethod }[tab]();
    $("main").replaceChildren(...view);
  }

  /* ---------- Démarrage ---------- */
  for (const s of E.SCENARIOS) $("scenario").append(el("option", { value: s.id, text: s.label + " (" + s.platform + ", " + s.min + " min)" }));
  $("scenario").addEventListener("change", ev => {
    const s = E.SCENARIOS.find(x => x.id === ev.target.value);
    ev.target.value = "";
    if (!s) return;
    episodes.push({ platform: s.platform, from: now + E.STEP_MS, to: now + E.STEP_MS + s.min * 60000, load: s.load, latency: s.latency, errors: s.errors,
      service: s.service, indicator: s.indicator, svcLevel: s.svcLevel, alert: s.alert, label: s.label });
    toast("Incident simulé sur " + s.platform + " pendant " + s.min + " min. " + (playing ? "Il apparaît dès la prochaine mesure." : "Lance la lecture pour le voir arriver."));
  });
  $("pauseBtn").addEventListener("click", () => { playing = !playing; schedule(); });
  $("fastBtn").addEventListener("click", () => { fast = !fast; if (fast) playing = true; schedule(); });
  const savedTheme = store.get("pulse-theme", null);
  if (savedTheme === "light" || savedTheme === "dark") document.documentElement.dataset.theme = savedTheme;
  $("themeBtn").addEventListener("click", () => {
    const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.dataset.theme = dark ? "light" : "dark";
    store.set("pulse-theme", document.documentElement.dataset.theme);
  });
  const m = /^#(overview|detail|report|notifications|method)(?:\/([\w-]+))?$/.exec(location.hash);
  if (m) { tab = m[1]; if (m[2] && E.PLATFORMS.some(p => p.id === m[2])) detailPid = m[2]; }

  replay();
  computeNow();
  render();
  schedule();
  window.__pulse = { tick, go, get now() { return now; } }; // pour les tests et les captures
})();
