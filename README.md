# Suivi — panneau (PWA iPhone)

Le moteur d'analyse tourne **dans Safari**, en Python compile en WebAssembly.
Aucun serveur, aucun compte, aucune donnee qui sort du telephone.

## Mise en ligne (5 minutes, gratuit, sans maintenance)

Une PWA a besoin d'une URL **https** : iOS refuse d'installer un service worker
depuis un `file://`. « Pas de serveur » ne veut pas dire « pas d'URL » — mais
un hebergement statique n'est pas un serveur : rien a mettre a jour, rien a
surveiller, rien qui tombe.

1. **Decompresse `suivi-pwa.zip`** — l'arborescence compte, ne recopie pas les
   fichiers un par un.
2. Cree un depot GitHub, par exemple `suivi`.
3. Depose **tout le contenu decompresse** a la racine du depot. `index.html`,
   `app.js`, `engine.js` et `.nojekyll` doivent etre a la racine.
4. Settings → Pages → Source : `Deploy from a branch`, branche `main`, dossier `/`.
5. Attends ~1 min : `https://<ton-pseudo>.github.io/suivi/`

Verification rapide : ouvre `https://<...>/engine.js` dans un navigateur. Tu
dois voir du JavaScript. Si tu vois une page « 404 », les fichiers ne sont pas
a la racine.

Depot **prive** si tu veux : GitHub Pages sert alors le site publiquement mais
le code reste prive. De toute facon aucune donnee n'est dans le depot — elles
vivent uniquement dans le navigateur de ton telephone.

## Installation sur l'iPhone

1. Ouvre l'URL dans **Safari** (pas Chrome : iOS ne laisse que Safari installer
   une PWA).
2. Partager → **Sur l'ecran d'accueil**.
3. Lance depuis l'icone : plein ecran, sans barre d'adresse.

Au premier passage sur l'onglet Analyse, Pyodide se telecharge (~6 Mo) puis
reste en cache. Ensuite tout fonctionne hors-ligne, y compris en mode avion.

## Charger tes donnees

Saisie → Importer → choisis `suivi_coach_data.json`.
33 jours et 24 seances arrivent d'un coup.

## Sauvegarde — a ne pas negliger

iOS peut vider le stockage local d'une web app quand l'espace manque. Le
bouton **Exporter** ecrit un `.json` dans Fichiers : c'est ta seule sauvegarde,
et il se reimporte tel quel dans l'application Mac. Le format est identique
des deux cotes.

## Fonctionnalites (v2)

Parite complete avec l'application Mac, plus le journal de seance :

* **Saisie** — les 24 champs du classeur : poids, macros, calories, pas,
  cardio, seance et duree, sommeil (heures, coucher, qualite), biofeedback
  (energie, courbatures, stress, motivation, digestion, faim) et les cases
  habitudes/adhesion (nuit pro, free meal, exposition, plan suivi, repas
  libres, bilan photos). Panneau **Semaine** : moyenne de chaque metrique et
  difference avec la semaine precedente, en continu.
* **Seance** — journal d'entrainement saisi depuis la salle : exercices
  (auto-completion sur les noms deja connus), series charge x reps. La semaine
  d'entrainement est calculee automatiquement, la seance alimente l'analyse
  e1RM, l'indice de force et les projections comme celles du classeur. Une
  seance peut etre exclue (salle differente) ou supprimee.
* **Courbes** — n'importe quelle metrique en graphique : mesures brutes,
  moyenne glissante (3/5/7/14/28 j), moyennes hebdomadaires, ligne d'objectif
  pour le poids.
* **Analyse** — verdict avec jauge de tolerance, alerte eau vs tissu, courbe
  de poids et tendance, **projection** avec bande d'incertitude, date
  d'atteinte de l'objectif, TDEE (bilan energetique + IC 95 %), **depense
  empilee jour par jour** (BMR / TEF / pas / seances / cardio vs apport),
  apports cibles selon la vitesse visee.
* **Perfs** — progression par exercice (points e1RM annotes charge x reps,
  ruptures de reference, projection a 4-26 semaines), indice de force,
  tendances par serie, correlation force/masse.
* **Profil** — objectif de poids, consigne %/sem, phase, profil (sexe,
  taille, age, % masse grasse), coefficients du modele (cout de la marche,
  METs cardio, duree par defaut, METs par type de seance), **calibration**
  du modele sur le bilan energetique avec controle de plausibilite de k,
  export / import JSON (compatible Mac dans les deux sens), effacement.

## Architecture

    index.html + app.js      interface, saisie instantanee en JS pur
    engine.js                le moteur Python embarque (genere par build.py)
    engine/bridge.py         adaptateur JSON <-> moteur, zero logique metier
    engine/energie.py        \
    engine/perfs.py           >  identiques a l'application Mac (verifie en SHA-256)
    engine/stats.py          /
    build.py                 regenere engine.js depuis engine/*.py

Le moteur est **embarque dans engine.js**, pas telechargee au demarrage. La
premiere version faisait `fetch("engine/bridge.py")` sans verifier le statut
HTTP : au moindre chemin faux, le serveur renvoyait une page d'erreur HTML que
le code ecrivait dans `bridge.py`, et Pyodide essayait d'executer du CSS comme
du Python. Embarquer supprime la classe entiere de pannes.

Si tu modifies `engine/*.py`, relance `python build.py` : il regenere
`engine.js` et verifie par empreinte que le moteur reste identique a celui de
l'application Mac.

Pyodide n'est charge **que** si tu ouvres Analyse ou Perfs : la saisie
quotidienne ne paie jamais le cout de demarrage du moteur.

Le moteur est en stdlib pure — c'est pour ca que numpy a ete retire. Sans lui,
Pyodide fait ~6 Mo et demarre en 1-2 s ; avec, ~15 Mo et 5-10 s. Et surtout :
`energie.py` et `perfs.py` sont les **memes fichiers** sur Mac et sur iPhone.
Une seule implementation, donc aucune divergence possible.
