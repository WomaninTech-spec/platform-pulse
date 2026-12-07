// Tests du moteur, sans dépendance : node --test tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const E = createRequire(import.meta.url)("../src/engine.js");

const A = Date.UTC(2026, 10, 18, 14, 0); // un mercredi, 14 h UTC
const P = E.PLATFORMS.find(p => p.id === "eu-west");
const DAYS = 22;

function history(episodes = []) {
  return E.createHistory(P, A, DAYS, episodes);
}

test("la génération est reproductible", () => {
  const a = history(), b = history();
  assert.deepEqual(a.p95.slice(-50), b.p95.slice(-50));
  assert.equal(a.load.length, DAYS * E.STEPS_PER_DAY);
});

test("sans incident, une semaine de production reste opérationnelle presque tout le temps", () => {
  const h = history(), last = E.lastIndex(h);
  let bad = 0, total = 0;
  for (let i = last - 7 * E.STEPS_PER_DAY; i <= last; i++, total++) if (E.evaluate(h, i).level !== "ok") bad++;
  assert.ok(bad / total < 0.01, `trop de faux positifs : ${bad} sur ${total}`);
});

test("l'habituel compare les jours ouvrés entre eux", () => {
  const h = history(), i = E.lastIndex(h);
  const b = E.baseline(h, "load", i, E.CONFIG.windowSteps);
  assert.equal(b.days, E.CONFIG.baselineDays);
  assert.ok(b.min <= b.median && b.median <= b.max);
});

test("une latence multipliée par 2,6 passe en critique", () => {
  const eps = [{ platform: P.id, from: A - 20 * 60000, to: A + 60000, latency: 2.6 }];
  const e = E.evaluate(history(eps), E.lastIndex(history(eps)));
  assert.equal(e.sig.latency.level, "crit");
  assert.equal(e.level, "crit");
  assert.match(e.reasons[0].text, /Latence p95/);
});

test("une latence x1,6 est dégradée, pas critique", () => {
  const eps = [{ platform: P.id, from: A - 20 * 60000, to: A + 60000, latency: 1.6 }];
  const h = history(eps);
  assert.equal(E.evaluate(h, E.lastIndex(h)).sig.latency.level, "warn");
});

test("des erreurs 5xx font tomber la disponibilité sous le seuil critique", () => {
  const eps = [{ platform: P.id, from: A - 20 * 60000, to: A + 60000, errors: 60 }];
  const h = history(eps), e = E.evaluate(h, E.lastIndex(h));
  assert.equal(e.sig.availability.level, "crit");
  assert.ok(e.sig.availability.now < P.sloCrit);
});

test("une charge x5 est à surveiller, jamais dégradée à elle seule", () => {
  const eps = [{ platform: P.id, from: A - 20 * 60000, to: A + 60000, load: 5 }];
  const h = history(eps), e = E.evaluate(h, E.lastIndex(h));
  assert.equal(e.sig.load.level, "watch");
  assert.equal(e.level, "watch");
});

test("une chute de trafic est signalée", () => {
  const eps = [{ platform: P.id, from: A - 20 * 60000, to: A + 60000, load: 0.08 }];
  const h = history(eps), e = E.evaluate(h, E.lastIndex(h));
  assert.equal(e.sig.load.level, "watch");
  assert.match(e.reasons[0].text, /n'arrive peut-être plus/);
});

test("un signal en sourdine ne compte plus dans l'état ni dans la santé", () => {
  const eps = [{ platform: P.id, from: A - 20 * 60000, to: A + 60000, latency: 2.6 }];
  const h = history(eps), i = E.lastIndex(h);
  const e = E.evaluate(h, i, { muted: { [P.id + ":latency"]: A + 3600000 } });
  assert.equal(e.level, "ok");
  assert.equal(e.score, 100);
  assert.equal(e.reasons[0].level, "muted");
});

test("une alerte P1 rend la plateforme critique", () => {
  const h = history(), i = E.lastIndex(h);
  const e = E.evaluate(h, i, { alerts: [{ platform: P.id, prio: "P1", title: "test", since: A }] });
  assert.equal(e.level, "crit");
  assert.equal(e.score, 100 - E.CONFIG.penalty.crit);
});

test("la notification attend deux vérifications de suite, à l'aller comme au retour", () => {
  const n = E.createNotifier();
  const subs = [{ channel: "#astreinte", types: ["degraded"], platforms: [P.id] }];
  const ev = level => ({ [P.id]: { level, reasons: [{ level, text: "raison" }] } });
  assert.equal(n.step(subs, ev("warn"), 1).length, 0);
  const sent = n.step(subs, ev("warn"), 2);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "warn");
  assert.equal(n.step(subs, ev("ok"), 3).length, 0);
  assert.equal(n.step(subs, ev("warn"), 4).length, 0, "un retour isolé à la normale ne déclenche rien");
  assert.equal(n.step(subs, ev("ok"), 5).length, 0);
  assert.equal(n.step(subs, ev("ok"), 6)[0].to, "ok");
});

test("un canal abonné aux seules dégradations ignore « à surveiller »", () => {
  const n = E.createNotifier();
  const subs = [{ channel: "#astreinte", types: ["degraded"], platforms: [P.id] }];
  const ev = { [P.id]: { level: "watch", reasons: [] } };
  n.step(subs, ev, 1);
  assert.equal(n.step(subs, ev, 2).length, 0);
});

test("les services suivent les épisodes et les seuils", () => {
  const eps = [{ platform: P.id, from: A - 600000, to: A + 600000, service: "pg", indicator: "conn", svcLevel: "crit" }];
  const s = E.servicesAt(P, A, eps).find(x => x.svc.id === "pg");
  assert.equal(s.level, "crit");
  assert.equal(s.hours.length, 24);
});

test("le bandeau des 8 jours voit un incident passé", () => {
  const eps = [{ platform: P.id, from: A - 3 * E.DAY_MS, to: A - 3 * E.DAY_MS + 3600000, latency: 2.6 }];
  const h = history(eps), strip = E.dayStrip(h, E.lastIndex(h), eps);
  assert.equal(strip.length, 8);
  assert.ok(strip.some(d => d.level === "crit"));
});
