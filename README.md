# Pulse

**Démo en ligne : https://womanintech-spec.github.io/platform-pulse/**

![Tests](https://github.com/WomaninTech-spec/platform-pulse/actions/workflows/pages.yml/badge.svg)

**La météo des plateformes, comparée à l'habituel.** Un tableau de bord qui ne se contente pas d'afficher « 182 ms » : il compare chaque mesure à ce qui est normal à la même heure, donne un état clair (opérationnel, à surveiller, dégradé, critique) et explique en une phrase pourquoi.

Démonstration autonome en HTML et JavaScript, sans dépendance ni serveur. Toutes les données sont simulées : six plateformes fictives, neuf services, des incidents qu'on peut déclencher soi-même.

![Vue d'ensemble pendant un incident simulé](docs/img/apercu.png)

## Ce que ça montre

| Onglet | Ce qu'on y trouve |
|---|---|
| Vue d'ensemble | Une phrase de verdict, puis une tuile par plateforme : latence p95 sur 6 h avec la bande de l'habituel, disponibilité, charge, alertes, les raisons de l'état et les 8 derniers jours. Le journal des changements d'état en dessous. |
| Détail | Les signaux sur 12 h, les services (parcours métier et socle technique) heure par heure sur 24 h avec leurs seuils, les alertes ouvertes, et une sourdine d'une heure par signal. |
| Rapport | Le résumé des 24 dernières heures, calculé avec les mêmes règles que l'écran, et un bouton qui le copie en texte brut pour un canal ou un mail. |
| Notifications | L'abonnement de canaux de discussion fictifs, et les messages qu'ils auraient reçus. |
| Méthode | Toutes les règles, affichées depuis la configuration du moteur. |

Le menu « Simuler un incident » déclenche quatre scénarios : base de données saturée, erreurs 5xx après un déploiement, rafale de trafic d'un partenaire, trafic qui n'arrive plus. « Accélérer » fait défiler une mesure de 5 minutes toutes les 0,6 seconde.

![Détail d'une plateforme](docs/img/detail.png)

## Les choix qui comptent

**Comparer à l'habituel plutôt qu'à un seuil fixe.** 300 ms peut être normal à 15 h et anormal à 4 h. Pour chaque fenêtre de 15 minutes, Pulse regarde le même créneau sur les 7 derniers jours du même type (jours ouvrés entre eux, week-ends entre eux), écarte le jour le plus bas et le plus haut, et garde une médiane et une bande. Une latence est dégradée si elle sort de la bande et vaut au moins 1,5 fois la médiane, critique à 2 fois.

**Séparer ce qui est grave de ce qui est inhabituel.** Une charge multipliée par 4 n'est pas une panne : elle passe « à surveiller », jamais « dégradée ». Une chute brutale du trafic, elle, est signalée, car c'est souvent le premier signe que les requêtes n'arrivent plus.

**Ne pas juger sur trop peu.** Sous 1 000 requêtes dans la fenêtre, un pourcentage de disponibilité ne veut rien dire et Pulse ne le juge pas. Avec moins de 3 jours d'historique, pas d'habituel, pas de jugement.

**Toujours dire pourquoi.** Chaque état vient avec ses raisons, chiffrées. La note de santé sur 100 est une simple somme de pénalités, documentée.

**Des notifications sans bruit.** Un canal reçoit un message quand l'état change et que le nouvel état se confirme sur 2 mesures de suite, puis un message de retour à la normale avec la durée. Un signal qui oscille autour d'un seuil ne déclenche pas de rafale.

**Une sourdine qui expire.** Un problème connu peut être mis en sourdine pendant une heure : il reste visible, en gris, mais ne compte plus. La sourdine expire seule pour qu'on ne l'oublie pas.

## Architecture

```
src/
  engine.js    règles, simulation et calculs, sans accès au DOM (navigateur et Node)
  app.js       horloge simulée, rendu et interactions
  index.html   structure et styles, thème clair et sombre
tests/
  engine.test.mjs   14 tests des règles avec le lanceur intégré de Node
```

La simulation est déterministe : une mesure dépend seulement de la plateforme et de l'instant, ce qui rend chaque règle testable. L'interface construit le DOM sans `innerHTML` pour les données, la sourdine et les abonnements restent en mémoire ou dans le navigateur, et l'application fonctionne en ouvrant simplement `src/index.html`.

## Lancer

```bash
# l'application
open src/index.html        # ou double-clic sur le fichier

# les tests (Node 18 ou plus)
node --test tests/*.test.mjs
```

## Pour aller plus loin dans la vraie vie

Les signaux d'entrée viendraient des journaux du répartiteur de charge (latence et codes HTTP), les indicateurs de services des métriques des bases, files et clusters, et les alertes de l'outil de supervision. Le moteur ne change pas : seules les fonctions qui produisent les points de mesure sont à remplacer.

Lectures publiques qui ont inspiré ces choix : le livre *Site Reliability Engineering* de Google (les quatre signaux dorés, la gestion des alertes), *The Site Reliability Workbook* (alerter sur les symptômes, éviter la fatigue d'alerte).

## Sécurité

**[Rapport d'audit de sécurité (PDF)](docs/securite/audit-securite-2026-12.pdf)**, décembre 2026 : audit en boîte blanche de ce projet et de son projet jumeau, de la cartographie de la surface d'attaque jusqu'au contre-test des corrections.

- 0 vulnérabilité critique ou haute, 0 injection XSS aboutie sur 13 tentatives.
- 10 constats (1 moyen, 5 faibles, 4 informatifs), dont 6 corrigés ou atténués : revalidation du stockage navigateur, CSP, actions GitHub épinglées par empreinte, permissions CI au plus juste, branche principale protégée.
- Une section décrit la démarche pour une version avec serveur, cloud et Kubernetes.

## Licence

© 2026 Barbara Teslar, seule propriétaire de ce projet.

- **Code** (`src/`, `tests/`, `.github/workflows/`) : [PolyForm Noncommercial 1.0.0](LICENSE). Usage non commercial autorisé (personnel, étude, recherche, enseignement) ; tout usage commercial demande une licence commerciale.
- **Textes et captures** (ce README et `docs/img/`) : [CC BY-NC-ND 4.0](docs/LICENSE-CC-BY-NC-ND-4.0.md). Partage autorisé en citant l'autrice, sans usage commercial ni version modifiée.
- **Licence commerciale** : sur demande, [contact via GitHub](https://github.com/WomaninTech-spec).
