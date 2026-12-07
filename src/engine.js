/*
 * Pulse : moteur de la météo des plateformes.
 * Tout est déterministe et sans dépendance : les mêmes entrées donnent toujours le même résultat,
 * ce qui permet de tester chaque règle (voir tests/engine.test.mjs).
 * Les données sont simulées : plateformes, services et chiffres sont fictifs.
 */
(function (root) {
  "use strict";

  const STEP_MIN = 5;
  const STEP_MS = STEP_MIN * 60000;
  const HOUR_MS = 3600000;
  const DAY_MS = 24 * HOUR_MS;
  const STEPS_PER_DAY = DAY_MS / STEP_MS;

  /* Toutes les règles au même endroit : l'onglet Méthode les affiche telles quelles. */
  const CONFIG = {
    windowSteps: 3,              // fenêtre observée : 3 pas de 5 min, soit 15 min
    baselineDays: 7,             // « l'habituel » : le même créneau sur les 7 derniers jours du même type
    baselineMinDays: 3,          // en dessous, on ne juge pas
    latency: { warn: 1.5, crit: 2.0, floorMs: 60 },
    minRequests: 1000,           // en dessous, trop peu de requêtes pour juger la disponibilité
    load: { up: 3, down: 0.3, minUsual: 50 },
    confirmChecks: 2,            // une notification part après 2 vérifications de suite dans le même état
    penalty: { watch: 6, warn: 18, crit: 40 },
    sliceSteps: 3                // le rapport et les jours sont jugés par tranches de 15 min
  };

  const LEVELS = ["ok", "watch", "warn", "crit"];
  const STATE_LABEL = { ok: "Opérationnel", watch: "À surveiller", warn: "Dégradé", crit: "Critique" };
  const rank = l => Math.max(0, LEVELS.indexOf(l));
  const worst = list => list.reduce((a, b) => (rank(b) > rank(a) ? b : a), "ok");

  /* Plateformes fictives. tz : décalage horaire local, pour que les pics tombent aux bonnes heures. */
  const PLATFORMS = [
    { id: "eu-west", tier: "prod", region: "Europe de l'Ouest", tz: 1, load: 9000, p95: 170, err: 0.0004, noise: 0.18, weekend: 0.75, slo: 99.9, sloCrit: 99.5, night: 0.08, peaks: [[11, 0.7, 2.5], [15, 1, 2.5], [21, 0.8, 2]] },
    { id: "us-east", tier: "prod", region: "Amérique du Nord", tz: -5, load: 5200, p95: 140, err: 0.0004, noise: 0.2, weekend: 0.8, slo: 99.9, sloCrit: 99.5, night: 0.1, peaks: [[12, 0.9, 3], [19, 1, 2.5]] },
    { id: "ap-southeast", tier: "prod", region: "Asie-Pacifique", tz: 8, load: 1400, p95: 220, err: 0.0003, noise: 0.3, weekend: 0.7, slo: 99.9, sloCrit: 99.5, night: 0.12, peaks: [[13, 1, 3], [20, 0.7, 2]] },
    { id: "recette", tier: "nonprod", region: "Europe de l'Ouest", tz: 1, load: 900, p95: 300, err: 0.001, noise: 0.45, weekend: 0.3, slo: 99, sloCrit: 98, night: 0.05, peaks: [[10, 1, 2], [15, 0.9, 2]] },
    { id: "preprod", tier: "nonprod", region: "Europe de l'Ouest", tz: 1, load: 450, p95: 260, err: 0.001, noise: 0.4, weekend: 0.3, slo: 99, sloCrit: 98, night: 0.05, peaks: [[11, 1, 2.5], [16, 0.8, 2]] },
    { id: "demo", tier: "nonprod", region: "Europe de l'Ouest", tz: 1, load: 60, p95: 200, err: 0.002, noise: 0.5, weekend: 0.2, slo: 99, sloCrit: 98, night: 0.05, peaks: [[14, 1, 3]] }
  ];

  /* Services suivis sur chaque plateforme. usual : valeur habituelle ; warn / crit : seuils (plus haut = pire). */
  const SERVICES = [
    { id: "orders", group: "flux", name: "Commandes", ind: [
      { id: "fail", name: "Commandes en échec", unit: "%", usual: 0.4, warn: 1, crit: 3 },
      { id: "delay", name: "Délai de prise en compte", unit: "s", usual: 2, warn: 10, crit: 30 }] },
    { id: "payment", group: "flux", name: "Paiement", ind: [
      { id: "tech", name: "Refus pour erreur technique", unit: "%", usual: 0.2, warn: 1, crit: 2.5 },
      { id: "psp", name: "p95 du prestataire", unit: "ms", usual: 650, warn: 1500, crit: 3000 }] },
    { id: "catalog", group: "flux", name: "Catalogue", ind: [
      { id: "fresh", name: "Fraîcheur de l'index", unit: "min", usual: 3, warn: 15, crit: 45 },
      { id: "imports", name: "Imports en erreur", unit: "", usual: 1, warn: 10, crit: 40 }] },
    { id: "shipping", group: "flux", name: "Expédition", ind: [
      { id: "labels", name: "Étiquettes en erreur", unit: "%", usual: 0.3, warn: 2, crit: 5 },
      { id: "eta", name: "p95 du calcul de délai", unit: "ms", usual: 120, warn: 400, crit: 900 }] },
    { id: "k8s", group: "socle", name: "Kubernetes", ind: [
      { id: "restarts", name: "Pods en redémarrage", unit: "", usual: 1, warn: 5, crit: 15 },
      { id: "notready", name: "Nœuds non prêts", unit: "", usual: 0, warn: 1, crit: 3 },
      { id: "pending", name: "Pods en attente", unit: "", usual: 0, warn: 3, crit: 10 }] },
    { id: "pg", group: "socle", name: "PostgreSQL", ind: [
      { id: "conn", name: "Connexions utilisées", unit: "%", usual: 45, warn: 80, crit: 95 },
      { id: "repl", name: "Retard de réplication", unit: "s", usual: 0.5, warn: 10, crit: 60 },
      { id: "disk", name: "Disque le plus plein", unit: "%", usual: 58, warn: 80, crit: 90 }] },
    { id: "kafka", group: "socle", name: "Kafka", ind: [
      { id: "lag", name: "Retard du groupe le plus lent", unit: "msg", usual: 1200, warn: 50000, crit: 200000 },
      { id: "urp", name: "Partitions sous-répliquées", unit: "", usual: 0, warn: 1, crit: 5 }] },
    { id: "redis", group: "socle", name: "Redis", ind: [
      { id: "thread", name: "Thread principal", unit: "cœur", usual: 0.35, warn: 0.7, crit: 0.9 },
      { id: "mem", name: "Mémoire utilisée", unit: "%", usual: 52, warn: 85, crit: 95 }] },
    { id: "search", group: "socle", name: "OpenSearch", ind: [
      { id: "rejected", name: "Recherches rejetées", unit: "/min", usual: 0, warn: 10, crit: 100 },
      { id: "heap", name: "Heap JVM", unit: "%", usual: 62, warn: 85, crit: 92 }] }
  ];

  /* Scénarios qu'on peut déclencher depuis l'interface. */
  const SCENARIOS = [
    { id: "db", label: "Base de données saturée", platform: "eu-west", min: 45, latency: 2.6, service: "pg", indicator: "conn", svcLevel: "crit",
      alert: { prio: "P2", title: "Connexions PostgreSQL au-dessus de 90 %", delayMin: 10 } },
    { id: "deploy", label: "Erreurs 5xx après un déploiement", platform: "us-east", min: 30, errors: 60, service: "orders", indicator: "fail", svcLevel: "crit",
      alert: { prio: "P1", title: "Taux de 5xx au-dessus de 2 % sur l'API", delayMin: 5 } },
    { id: "burst", label: "Rafale de trafic d'un partenaire", platform: "ap-southeast", min: 60, load: 5, latency: 1.3, service: "kafka", indicator: "lag", svcLevel: "warn" },
    { id: "drop", label: "Le trafic n'arrive plus", platform: "eu-west", min: 30, load: 0.08 }
  ];

  /* Épisodes de départ, relatifs à l'instant de lancement A, pour que l'historique ait du relief. */
  function defaultEpisodes(A) {
    const H = HOUR_MS, D = DAY_MS, M = 60000;
    return [
      { platform: "ap-southeast", from: A - 6 * D - 3 * H, to: A - 6 * D - 2 * H, latency: 2.4, label: "Pool de connexions saturé" },
      { platform: "ap-southeast", from: A - 5 * D - 9 * H, to: A - 5 * D - 8.5 * H, errors: 20, label: "Déploiement annulé" },
      { platform: "us-east", from: A - 2 * D - 5 * H, to: A - 2 * D - 4.25 * H, latency: 1.8, label: "Nœud lent" },
      { platform: "eu-west", from: A - 4 * D + 2 * H, to: A - 4 * D + 2.5 * H, errors: 12, label: "Erreurs sur un service amont" },
      { platform: "preprod", from: A - D - 6 * H, to: A - D - 5 * H, latency: 2.2, label: "Test de charge" },
      { platform: "eu-west", from: A - 80 * M, to: A - 50 * M, service: "redis", indicator: "thread", svcLevel: "warn", label: "Pic sur le cache" },
      { platform: "recette", from: A - 35 * M, to: A + 50 * M, load: 4.2, label: "Campagne de tests de charge" },
      { platform: "preprod", from: A - 5 * H, to: A + 30 * D, alert: { prio: "P3", title: "Certificat TLS qui expire dans 12 jours", delayMin: 0 }, label: "Certificat à renouveler" }
    ];
  }

  /* ---------- Aléa reproductible ---------- */
  function rng(seed) {
    let s = seed | 0;
    return function () {
      s = (s + 0x6d2b79f5) | 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function seedOf(str) {
    let h = 2166136261;
    for (let k = 0; k < str.length; k++) { h ^= str.charCodeAt(k); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }

  /* ---------- Génération des signaux ---------- */
  function activeEffects(episodes, pid, ts) {
    return episodes.filter(e => e.platform === pid && ts >= e.from && ts < e.to);
  }

  /* Un point de mesure de 5 min : charge (req/min), p95 (ms), requêtes et erreurs 5xx. */
  function point(p, ts, effects) {
    const r = rng(seedOf(p.id) ^ Math.floor(ts / STEP_MS));
    const hour = (((ts / HOUR_MS + p.tz) % 24) + 24) % 24;
    const dow = new Date(ts + p.tz * HOUR_MS).getUTCDay();
    const wk = dow === 0 || dow === 6 ? p.weekend : 1;
    const shape = p.night + p.peaks.reduce((a, [h, amp, w]) => a + amp * Math.exp(-((hour - h) ** 2) / (2 * w * w)), 0);
    let load = p.load * shape * wk * (1 + (r() - 0.5) * p.noise);
    let lat = p.p95 * (0.85 + 0.3 * Math.min(1.3, shape)) * (1 + (r() - 0.5) * p.noise * 0.8);
    if (r() < 0.004) lat *= 1.8;
    let rate = p.err * (0.4 + 1.2 * r());
    for (const e of effects || []) {
      if (e.load) load *= e.load;
      if (e.latency) lat *= e.latency;
      if (e.errors) rate = Math.min(0.5, rate * e.errors);
    }
    const req = Math.max(0, Math.round(load * STEP_MIN));
    const err = Math.min(req, Math.floor(req * rate + r()));
    return { load: Math.round(load), p95: Math.round(lat), req, err };
  }

  function createHistory(p, endTs, days, episodes) {
    const n = days * STEPS_PER_DAY;
    const h = { p, start: endTs - (n - 1) * STEP_MS, load: [], p95: [], req: [], err: [] };
    for (let i = 0; i < n; i++) appendPoint(h, episodes, h.start + i * STEP_MS);
    return h;
  }
  function appendPoint(h, episodes, ts) {
    const t = ts == null ? tsAt(h, h.load.length) : ts;
    const pt = point(h.p, t, activeEffects(episodes, h.p.id, t));
    h.load.push(pt.load); h.p95.push(pt.p95); h.req.push(pt.req); h.err.push(pt.err);
    return h.load.length - 1;
  }
  const tsAt = (h, i) => h.start + i * STEP_MS;
  const lastIndex = h => h.load.length - 1;
  const indexOf = (h, ts) => Math.round((ts - h.start) / STEP_MS);

  /* ---------- Mesures ---------- */
  function avg(arr, i, n) {
    let s = 0, c = 0;
    for (let k = i - n + 1; k <= i; k++) if (k >= 0 && k < arr.length) { s += arr[k]; c++; }
    return c ? s / c : NaN;
  }
  function sum(arr, a, b) {
    let s = 0;
    for (let k = Math.max(0, a); k <= b && k < arr.length; k++) s += arr[k];
    return s;
  }
  function availOver(h, a, b) {
    const req = sum(h.req, a, b), err = sum(h.err, a, b);
    return { pct: req ? 100 * (1 - err / req) : 100, req, err };
  }
  function median(sorted) {
    const m = sorted.length >> 1;
    return sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
  }

  /* Jour ouvré ou week-end, à l'heure locale de la plateforme. */
  function isWeekend(p, ts) { const d = new Date(ts + p.tz * HOUR_MS).getUTCDay(); return d === 0 || d === 6; }

  /* L'habituel : la même fenêtre, à la même heure, sur les jours précédents du même type
     (jours ouvrés entre eux, week-ends entre eux), jusqu'à CONFIG.baselineDays valeurs. */
  function baseline(h, key, i, n) {
    const arr = h[key], we = isWeekend(h.p, tsAt(h, i)), v = [];
    for (let d = 1; d <= 21 && v.length < CONFIG.baselineDays; d++) {
      const j = i - d * STEPS_PER_DAY;
      if (j - n + 1 < 0) break;
      if (isWeekend(h.p, tsAt(h, j)) === we) v.push(avg(arr, j, n));
    }
    if (v.length < CONFIG.baselineMinDays) return null;
    v.sort((a, b) => a - b);
    // Avec 5 jours ou plus, on écarte le jour le plus bas et le plus haut : un incident passé ne doit pas élargir l'habituel.
    const t = v.length >= 5 ? 1 : 0;
    return { min: v[t], max: v[v.length - 1 - t], median: median(v), days: v.length };
  }

  /* ---------- Formats ---------- */
  const nf = (v, d = 0) => Number(v).toLocaleString("fr-FR", { minimumFractionDigits: d, maximumFractionDigits: d });
  const fmtMs = v => (v >= 1000 ? nf(v / 1000, 1) + " s" : nf(v) + " ms");
  const fmtPct = (v, d = 2) => nf(v, d) + " %";
  const fmtLoad = v => (v >= 10000 ? nf(v / 1000) + " k" : v >= 1000 ? nf(v / 1000, 1) + " k" : nf(v));
  const fmtRatio = r => "x" + nf(r, 1);
  function fmtValue(v, unit) {
    const d = Math.abs(v) < 10 && v % 1 ? (Math.abs(v) < 1 ? 2 : 1) : 0;
    const s = unit === "msg" && v >= 1000 ? fmtLoad(v) : nf(v, d);
    return unit && unit !== "msg" ? (unit.startsWith("/") ? s + " " + unit : s + " " + unit) : unit === "msg" ? s + " msg" : s;
  }
  function fmtDuration(min) {
    min = Math.round(min);
    if (min < 60) return min + " min";
    const h = Math.floor(min / 60), m = min % 60;
    return h + " h" + (m ? " " + String(m).padStart(2, "0") : "");
  }

  /* ---------- Services ---------- */
  function indicatorLevel(ind, v) { return v >= ind.crit ? "crit" : v >= ind.warn ? "warn" : "ok"; }

  /* Valeur d'un indicateur pour une heure donnée (heure absolue = ts / 1 h). */
  function indicatorValue(p, svc, ind, hourAbs, episodes) {
    const r = rng(seedOf(p.id + "/" + svc.id + "/" + ind.id) ^ hourAbs);
    const x = r();
    let v = ind.usual * (0.8 + 0.4 * r());
    if (x < 0.0004) v = ind.crit * 1.1;
    else if (x < 0.002) v = Math.max(v, ind.warn * 1.05);
    const from = hourAbs * HOUR_MS, to = from + HOUR_MS;
    for (const e of episodes || []) {
      if (e.platform === p.id && e.service === svc.id && e.indicator === ind.id && e.from < to && e.to > from) {
        v = Math.max(v, e.svcLevel === "crit" ? ind.crit * 1.15 : ind.warn * 1.1);
      }
    }
    return ind.unit === "%" ? Math.min(v, 99.5) : v;
  }

  /* État des services à l'instant ts, avec 24 h d'historique heure par heure. */
  function servicesAt(p, ts, episodes, muted) {
    const hourNow = Math.floor(ts / HOUR_MS);
    const visible = episodes ? episodes.filter(e => e.from <= ts) : [];
    return SERVICES.map(svc => {
      const inds = svc.ind.map(ind => {
        const hours = [];
        for (let k = 23; k >= 0; k--) {
          const ha = hourNow - k;
          const v = indicatorValue(p, svc, ind, ha, k === 0 ? visible.filter(e => e.to > ts) : visible);
          hours.push({ hourAbs: ha, value: v, level: indicatorLevel(ind, v) });
        }
        const now = hours[23];
        return { ind, hours, value: now.value, level: now.level };
      });
      const hours = inds[0].hours.map((_, k) => worst(inds.map(x => x.hours[k].level)));
      const isMuted = muted && (muted[p.id + ":svc:" + svc.id] || 0) > ts;
      return { svc, inds, hours, level: worst(inds.map(x => x.level)), muted: !!isMuted, okPct: (100 * hours.filter(l => l === "ok").length) / hours.length };
    });
  }

  /* Alertes ouvertes à l'instant ts. */
  function alertsAt(episodes, ts) {
    return episodes
      .filter(e => e.alert && ts >= e.from + (e.alert.delayMin || 0) * 60000 && ts < e.to)
      .map(e => ({ platform: e.platform, prio: e.alert.prio, title: e.alert.title, since: e.from + (e.alert.delayMin || 0) * 60000 }));
  }

  /* ---------- Évaluation d'une plateforme ---------- */
  function evaluate(h, i, ctx) {
    ctx = ctx || {};
    const p = h.p, n = CONFIG.windowSteps, ts = tsAt(h, i), muted = ctx.muted || {};
    const reasons = [], sig = {};
    const isMuted = key => (muted[p.id + ":" + key] || 0) > ts;
    function add(key, level, text) {
      if (level === "ok") return;
      if (isMuted(key)) { reasons.push({ level: "muted", key, from: level, text }); return; }
      reasons.push({ level, key, text });
    }

    // Latence p95 : anormale si au-dessus de tout ce qu'on a vu à cette heure ET nettement au-dessus de la médiane
    const lat = avg(h.p95, i, n), latB = baseline(h, "p95", i, n);
    const latRatio = latB ? lat / latB.median : 1;
    let ll = "ok";
    if (latB && lat >= CONFIG.latency.floorMs && lat > latB.max) {
      if (latRatio >= CONFIG.latency.crit) ll = "crit";
      else if (latRatio >= CONFIG.latency.warn) ll = "warn";
    }
    sig.latency = { now: lat, base: latB, ratio: latRatio, level: ll, muted: isMuted("latency") };
    if (latB) add("latency", ll, "Latence p95 à " + fmtMs(lat) + ", " + fmtRatio(latRatio) + " l'habituel à cette heure (" + fmtMs(latB.min) + " à " + fmtMs(latB.max) + ")");

    // Disponibilité : part des requêtes sans erreur 5xx, comparée à l'objectif de la plateforme
    const win = availOver(h, i - n + 1, i);
    let al = "ok";
    const judged = win.req >= CONFIG.minRequests;
    if (judged) { if (win.pct < p.sloCrit) al = "crit"; else if (win.pct < p.slo) al = "warn"; }
    const wa = i - 7 * STEPS_PER_DAY;
    sig.availability = { now: win.pct, req: win.req, err: win.err, judged, level: al, muted: isMuted("availability"),
      weekAgo: wa - n + 1 >= 0 ? availOver(h, wa - n + 1, wa).pct : null };
    if (ctx.full) sig.availability.d7 = availOver(h, i - 7 * STEPS_PER_DAY + 1, i).pct;
    add("availability", al, "Disponibilité à " + fmtPct(win.pct) + ", sous " + (al === "crit" ? "le seuil critique de " + fmtPct(p.sloCrit, 1) : "l'objectif de " + fmtPct(p.slo, 1)));

    // Charge : seulement « à surveiller », car un trafic inhabituel n'est pas une panne en soi
    const ld = avg(h.load, i, n), ldB = baseline(h, "load", i, n);
    const ldRatio = ldB ? ld / ldB.median : 1;
    let ldl = "ok";
    if (ldB && ldB.median >= CONFIG.load.minUsual && (ldRatio >= CONFIG.load.up || ldRatio <= CONFIG.load.down)) ldl = "watch";
    sig.load = { now: ld, base: ldB, ratio: ldRatio, level: ldl, muted: isMuted("load") };
    if (ldl === "watch") add("load", "watch", ldRatio >= 1
      ? "Charge " + fmtRatio(ldRatio) + " par rapport à l'habituel à cette heure"
      : "Charge tombée à " + nf(ldRatio * 100) + " % de l'habituel : le trafic n'arrive peut-être plus");

    // Alertes de supervision : P1 critique, P2 dégradé, P3 à surveiller
    const alerts = (ctx.alerts || []).filter(a => a.platform === p.id);
    for (const a of alerts) {
      const lv = a.prio === "P1" ? "crit" : a.prio === "P2" ? "warn" : "watch";
      reasons.push({ level: lv, key: "alert", text: "Alerte " + a.prio + " ouverte : " + a.title });
    }
    sig.alerts = alerts;

    // Services : un service critique dégrade la plateforme, un service dégradé la met à surveiller
    for (const s of ctx.services || []) {
      if (s.level === "ok") continue;
      const bad = s.inds.filter(x => x.level !== "ok").sort((a, b) => rank(b.level) - rank(a.level))[0];
      const text = s.svc.name + " : " + bad.ind.name.toLowerCase() + " à " + fmtValue(bad.value, bad.ind.unit) +
        " (seuil " + fmtValue(bad.level === "crit" ? bad.ind.crit : bad.ind.warn, bad.ind.unit) + ")";
      const lv = s.level === "crit" ? "warn" : "watch";
      if (s.muted) reasons.push({ level: "muted", key: "svc:" + s.svc.id, from: lv, text });
      else reasons.push({ level: lv, key: "svc:" + s.svc.id, text });
    }

    const active = reasons.filter(r => r.level !== "muted");
    active.sort((a, b) => rank(b.level) - rank(a.level));
    const level = worst(active.map(r => r.level));
    const score = Math.max(0, 100 - active.reduce((s, r) => s + CONFIG.penalty[r.level], 0));
    return { platform: p, ts, level, label: STATE_LABEL[level], score, sig, reasons: active.concat(reasons.filter(r => r.level === "muted")) };
  }

  /* Services à un instant passé, mis en cache par heure (ils évoluent heure par heure). */
  function servicesByHour(p, episodes) {
    const cache = {};
    return ts => {
      const k = Math.floor(ts / HOUR_MS);
      return cache[k] || (cache[k] = servicesAt(p, ts, episodes).filter(s => s.level !== "ok"));
    };
  }

  /* ---------- Les 8 derniers jours en un coup d'œil ---------- */
  function dayStrip(h, iNow, episodes, days) {
    days = days || 8;
    const nowTs = tsAt(h, iNow);
    const d0 = new Date(nowTs); d0.setHours(0, 0, 0, 0);
    const out = [], svc = servicesByHour(h.p, episodes);
    for (let d = days - 1; d >= 0; d--) {
      const start = new Date(d0); start.setDate(d0.getDate() - d);
      const end = new Date(start); end.setDate(start.getDate() + 1);
      const counts = { ok: 0, watch: 0, warn: 0, crit: 0 };
      const a = Math.max(CONFIG.windowSteps - 1, indexOf(h, start.getTime()) + CONFIG.sliceSteps - 1);
      const b = Math.min(iNow, indexOf(h, end.getTime()) - 1);
      for (let i = a; i <= b; i += CONFIG.sliceSteps) {
        const t = tsAt(h, i);
        const e = evaluate(h, i, { alerts: alertsAt(episodes, t).filter(x => x.prio !== "P3"), services: svc(t) });
        counts[e.level]++;
      }
      const level = counts.crit ? "crit" : counts.warn ? "warn" : "ok";
      out.push({ date: start, level, counts, slices: counts.ok + counts.watch + counts.warn + counts.crit });
    }
    return out;
  }

  /* ---------- Rapport des 24 dernières heures ---------- */
  function summarize24h(h, iNow, episodes) {
    const a = iNow - STEPS_PER_DAY + 1;
    const av = availOver(h, a, iNow);
    const p95s = h.p95.slice(Math.max(0, a), iNow + 1).slice().sort((x, y) => x - y);
    let worstSlice = null;
    const minutes = { ok: 0, watch: 0, warn: 0, crit: 0 }, svc = servicesByHour(h.p, episodes);
    for (let i = a + CONFIG.sliceSteps - 1; i <= iNow; i += CONFIG.sliceSteps) {
      const t = tsAt(h, i);
      const e = evaluate(h, i, { alerts: alertsAt(episodes, t), services: svc(t) });
      minutes[e.level] += CONFIG.sliceSteps * STEP_MIN;
      const lat = e.sig.latency.now;
      if (!worstSlice || lat > worstSlice.p95) worstSlice = { p95: lat, ts: tsAt(h, i) };
    }
    return { availability: av.pct, requests: av.req, errors: av.err, p95Median: p95s.length ? median(p95s) : NaN, worstSlice, minutes };
  }

  /* ---------- Notifications avec confirmation ---------- */
  /* Un canal reçoit un message quand l'état d'une plateforme change ET que le nouvel état
     se confirme sur CONFIG.confirmChecks vérifications de suite. Même règle pour le retour à la normale. */
  function createNotifier() {
    const mem = {};
    return {
      mem,
      step(subs, evals, ts) {
        const out = [];
        for (const s of subs) {
          for (const pid of s.platforms) {
            const e = evals[pid];
            if (!e) continue;
            const relevant = e.level === "warn" || e.level === "crit" ? s.types.includes("degraded") : e.level === "watch" ? s.types.includes("watch") : false;
            const eff = relevant ? e.level : "ok";
            const k = s.channel + "|" + pid;
            const m = mem[k] || (mem[k] = { notified: "ok", pending: null, count: 0, since: ts });
            if (eff === m.notified) { m.pending = null; m.count = 0; continue; }
            if (m.pending === eff) m.count++; else { m.pending = eff; m.count = 1; }
            if (m.count >= CONFIG.confirmChecks) {
              out.push({ channel: s.channel, platform: pid, ts, from: m.notified, to: eff, minutes: (ts - m.since) / 60000,
                reasons: e.reasons.filter(r => r.level !== "muted").map(r => r.text) });
              m.notified = eff; m.since = ts; m.pending = null; m.count = 0;
            }
          }
        }
        return out;
      }
    };
  }

  function notificationText(n) {
    if (n.to === "ok") return "Retour à la normale sur " + n.platform + " après " + fmtDuration(n.minutes) + ".";
    const head = STATE_LABEL[n.to] + " sur " + n.platform;
    const first = n.reasons[0] ? " : " + n.reasons[0] : "";
    const k = n.reasons.length - 1;
    const more = k === 1 ? " (et 1 autre signal)" : k > 1 ? " (et " + k + " autres signaux)" : "";
    return head + first + more + ". Prochain message quand l'état change.";
  }

  const api = {
    STEP_MIN, STEP_MS, HOUR_MS, DAY_MS, STEPS_PER_DAY, CONFIG, LEVELS, STATE_LABEL, PLATFORMS, SERVICES, SCENARIOS,
    rank, worst, rng, seedOf, point, createHistory, appendPoint, tsAt, lastIndex, indexOf, avg, availOver, baseline,
    evaluate, isWeekend, servicesByHour, servicesAt, alertsAt, indicatorLevel, dayStrip, summarize24h, createNotifier, notificationText,
    defaultEpisodes, activeEffects, nf, fmtMs, fmtPct, fmtLoad, fmtRatio, fmtValue, fmtDuration
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.PulseEngine = api;
})(typeof self !== "undefined" ? self : this);
