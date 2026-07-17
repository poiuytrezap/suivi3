# -*- coding: utf-8 -*-
"""
Adaptateur entre le JSON du navigateur et le moteur d'analyse.

Cette couche ne contient AUCUNE logique metier : elle deserialise, appelle
energie.py / perfs.py a l'identique, et resserialise. Toute la reflexion est
dans le moteur, partage tel quel avec l'application Mac.
"""

import json
import math
from datetime import date, timedelta

import energie as E
import perfs as P
import stats as S

JOURS = ["Lundi", "Mardi", "Mercredi", "Jeudi", "Vendredi", "Samedi", "Dimanche"]


def _propre(o):
    """Remplace NaN et Infini par None avant serialisation.

    json.dumps de Python emet NaN / Infinity, qui ne sont PAS du JSON valide :
    JSON.parse du navigateur les rejette et fait tomber toute l'analyse. Le
    cas se produit reellement ici — le R2 d'une serie parfaitement plate vaut
    NaN (variance totale nulle). Python etant laxiste et le navigateur strict,
    ce bug ne se voit qu'a l'integration.
    """
    if isinstance(o, float):
        return None if (math.isnan(o) or math.isinf(o)) else o
    if isinstance(o, dict):
        return {k: _propre(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [_propre(v) for v in o]
    return o


def lundi(d):
    return d - timedelta(days=d.weekday())


def _series(entries, cle):
    pts = sorted((date.fromisoformat(k), float(v[cle]))
                 for k, v in entries.items()
                 if isinstance(v.get(cle), (int, float)))
    return [a for a, b in pts], [b for a, b in pts]


def _jours(entries, nb=None):
    ds, vs = _series(entries, "poids")
    if not vs:
        return []
    lis = S.rolling_mean(vs, 7)
    par_date = {d: (v, l) for d, v, l in zip(ds, vs, lis)}
    toutes = sorted(date.fromisoformat(i) for i in entries)
    if nb:
        toutes = [d for d in toutes if d >= toutes[-1] - timedelta(days=nb - 1)]
    out, last = [], None
    for d in toutes:
        brut, l = par_date.get(d, (None, None))
        if l is not None:
            last = l
        if last is None:
            continue
        out.append({"date": d, "entry": entries[d.isoformat()],
                    "poids_brut": brut, "poids_lisse": last})
    return out


def _semaines_requises(sigma, ecart_kg_sem, n_actuel):
    """Combien de semaines avant de pouvoir trancher.

    L'IC sur la pente vaut 1.96*sigma/sqrt(Sxx), et pour n pesees quotidiennes
    couvrant n jours, Sxx = n(n^2-1)/12. On cherche le plus petit n tel que
    l'IC devienne plus etroit que l'ecart a la consigne : c'est le moment ou
    les donnees pourront enfin distinguer les deux.
    """
    if sigma <= 0 or ecart_kg_sem <= 0:
        return None
    for n in range(max(n_actuel, 8), 400):
        sxx = n * (n * n - 1) / 12.0
        ic = 1.96 * sigma / (sxx ** 0.5) * 7.0
        if ic < ecart_kg_sem:
            return max(0, (n - n_actuel + 6) // 7)
    return None


def analyser(payload):
    d = json.loads(payload)
    entries = d.get("entries", {})
    seances = d.get("seances", [])
    st = dict(E.PROFIL_DEFAUT)
    st.update(d.get("settings", {}))
    fenetre = int(d.get("fenetre", 28))
    cible_pct = float(d.get("cible_pct", 0.25))

    out = {"n_jours": len(entries), "n_seances": len(seances), "settings": st}

    ds, vs = _series(entries, "poids")
    if len(vs) < 4:
        out["erreur"] = "Moins de 4 pesees : rien a estimer."
        return json.dumps(_propre(out), default=str, allow_nan=False)

    lis = S.rolling_mean(vs, 7)
    out["poids"] = {"dates": [x.isoformat() for x in ds], "brut": vs, "lisse": lis}

    # --- Regression sur les pesees BRUTES (jamais sur la moyenne glissante) --
    cut = ds[-1] - timedelta(days=fenetre)
    idx = [i for i, x in enumerate(ds) if x >= cut]
    if len(idx) < 4:
        idx = list(range(len(ds)))
    xs = [float((ds[i] - ds[0]).days) for i in idx]
    ys = [vs[i] for i in idx]
    pente, ordo = S.polyfit1(xs, ys)
    resid = [ys[i] - (pente * xs[i] + ordo) for i in range(len(xs))]
    n = len(xs)
    mx = S.mean(xs)
    sxx = sum((v - mx) ** 2 for v in xs)
    ss_res = sum(r * r for r in resid)
    my = S.mean(ys)
    sst = sum((v - my) ** 2 for v in ys)
    r2 = 1 - ss_res / sst if sst > 0 else float("nan")
    sigma = S.std(resid, ddof=1) if n > 2 else 0.0
    se = (ss_res / (n - 2) / sxx) ** 0.5 if sxx > 0 and n > 2 else 0.0

    actuel = lis[-1]
    pente_sem = pente * 7.0
    ic = 1.96 * se * 7.0
    out["tendance"] = {
        "actuel": actuel, "pente_sem": pente_sem, "ic": ic,
        "bas": pente_sem - ic, "haut": pente_sem + ic,
        "pct_sem": pente_sem / actuel * 100.0, "r2": r2, "sigma": sigma,
        "n": n, "fit": {"x0": ds[idx[0]].isoformat(), "x1": ds[idx[-1]].isoformat(),
                        "y0": pente * xs[0] + ordo, "y1": pente * xs[-1] + ordo},
    }

    # --- VERDICT : la consigne est-elle dans la bande de tolerance ? --------
    cible = actuel * cible_pct / 100.0
    if cible <= pente_sem - ic:
        etat, msg = "alarme", "Trop rapide. La consigne est SOUS la bande mesuree."
    elif cible >= pente_sem + ic:
        etat, msg = "alarme", "Trop lent. La consigne est AU-DESSUS de la bande."
    else:
        etat, msg = "nominal", ("Consigne dans la bande de tolerance. "
                                "Ne change rien : tes donnees ne savent pas "
                                "distinguer ta consigne de ce que tu observes.")
    ecart = abs(pente_sem - cible)
    sem_req = _semaines_requises(sigma, ecart, n) if etat == "nominal" else None
    out["verdict"] = {"etat": etat, "message": msg, "cible": cible,
                      "cible_pct": cible_pct, "ecart": ecart,
                      "semaines_requises": sem_req}

    # --- Eau vs tissu -------------------------------------------------------
    if len(vs) >= 10:
        der = S.mean(vs[-4:]) - S.mean(vs[-11:-4])
        if abs(der) > 1.0:
            out["alerte_eau"] = {"delta": der, "kcal": abs(der) * E.KCAL_PAR_KG}

    # --- Energie ------------------------------------------------------------
    jours = _jours(entries, fenetre)
    kcal = [j["entry"]["calories"] for j in jours
            if isinstance(j["entry"].get("calories"), (int, float))]
    dp = [j["date"] for j in jours if j.get("poids_brut") is not None]
    pp = [j["poids_brut"] for j in jours if j.get("poids_brut") is not None]
    if len(pp) >= 4 and kcal:
        ref = E.tdee_bilan(dp, pp, kcal)
        if ref:
            out["tdee"] = ref
            cal = E.calibrer(jours, st)
            if cal:
                ok, msg_k = E.plausibilite_k(cal["k"])
                out["calib"] = {"k": cal["k"], "modele": cal["modele_moyen"],
                                "plausible": ok, "message": msg_k,
                                "diagnostic": E.diagnostic_k(cal["k"])}
            out["cibles"] = [{"pct": p, "kg_sem": actuel * p / 100.0,
                              "kcal": E.kcal_cible(ref["tdee"], actuel, p)}
                             for p in (0.20, 0.35, 0.50)]
        if jours:
            c = E.composantes(jours[-1]["entry"], jours[-1]["poids_lisse"], st)
            out["composantes"] = c

    # --- Performances -------------------------------------------------------
    if seances:
        ex = P.par_exercice(seances)
        tend = []
        for cle, pts in ex.items():
            t, nr = P.tendance_propre(pts)
            if t:
                tend.append({"seance": cle[0], "exercice": cle[1],
                             "pct_sem": t["pct_sem"], "delta_pct": t["delta_pct"],
                             "actuel": t["actuel"], "depart": t["depart"],
                             "n": t["n"], "r2": t["r2"], "ruptures": nr,
                             "fiabilite": P.fiabilite_e1rm(pts[-1]["reps_max"])})
        tend.sort(key=lambda z: -z["pct_sem"])
        out["tendances"] = tend
        out["ruptures"] = [
            {"seance": cle[0], "exercice": cle[1], "semaine": r["semaine"],
             "avant": r["avant"], "apres": r["apres"],
             "baisse": r["baisse_pct"], "notes": r["notes"]}
            for cle, pts in ex.items() for r in P.detecter_ruptures(pts)]
        ind, ecartes = P.indice_force(seances)
        out["indice_force"] = {str(k): v for k, v in ind.items()}

        pw = {}
        for s in seances:
            dd = date.fromisoformat(s["date"])
            m = lundi(dd)
            wv = [float(entries[(m + timedelta(days=i)).isoformat()]["poids"])
                  for i in range(7)
                  if (m + timedelta(days=i)).isoformat() in entries
                  and "poids" in entries[(m + timedelta(days=i)).isoformat()]]
            if wv:
                pw[s["semaine"]] = S.mean(wv)
        cor = P.correlation_force_masse(seances, pw)
        cor["diagnostic"] = P.diagnostic_correlation(cor)
        cor.pop("ecartes", None)
        out["correlation"] = cor
        out["poids_semaine"] = {str(k): v for k, v in pw.items()}

    return json.dumps(_propre(out), default=str, allow_nan=False)


# ---------------------------------------------------------------------------
# Points d'entree complementaires (parite avec l'application Mac)
# ---------------------------------------------------------------------------

def _charge(payload):
    d = json.loads(payload)
    entries = d.get("entries", {})
    seances = d.get("seances", [])
    st = dict(E.PROFIL_DEFAUT)
    st.update(d.get("settings", {}))
    return d, entries, seances, st


def _dumps(out):
    return json.dumps(_propre(out), default=str, allow_nan=False)


def metrique(payload, cle, lissage=7):
    """Serie d'une metrique : brut, moyenne glissante, moyennes hebdo.

    Equivalent de l'onglet Tendances de l'application Mac.
    """
    d, entries, _, st = _charge(payload)
    ds, vs = _series(entries, cle)
    if not vs:
        return _dumps({"erreur": "Aucune donnee pour cette metrique."})
    lis = S.rolling_mean(vs, int(lissage))
    hebdo = []
    m = lundi(ds[0])
    while m <= ds[-1]:
        wv = [vs[i] for i, dd in enumerate(ds)
              if m <= dd < m + timedelta(days=7)]
        if wv:
            hebdo.append({"lundi": m.isoformat(),
                          "milieu": (m + timedelta(days=3)).isoformat(),
                          "val": S.mean(wv)})
        m += timedelta(days=7)
    out = {"dates": [x.isoformat() for x in ds], "brut": vs, "lisse": lis,
           "hebdo": hebdo, "n": len(vs)}
    if cle == "poids" and st.get("objectif_poids"):
        out["objectif"] = float(st["objectif_poids"])
    return _dumps(out)


def semaine(payload, lundi_iso):
    """Moyennes de la semaine et difference avec la semaine precedente.

    Equivalent des colonnes Moyenne / Diff. S-1 de l'onglet Saisie Mac.
    """
    d, entries, _, st = _charge(payload)
    m0 = date.fromisoformat(lundi_iso)
    m0 = m0 - timedelta(days=m0.weekday())

    def moy(m, cle):
        vals = [entries.get((m + timedelta(days=i)).isoformat(), {}).get(cle)
                for i in range(7)]
        vals = [float(v) for v in vals if isinstance(v, (int, float))]
        return S.mean(vals) if vals else None

    cles = ["poids", "calories", "proteines", "glucides", "lipides", "pas",
            "sommeil_h", "heure_coucher", "qualite_sommeil", "energie",
            "courbatures", "stress", "motivation", "digestion", "faim",
            "cardio", "seance_min"]
    out = []
    for c in cles:
        a = moy(m0, c)
        b = moy(m0 - timedelta(days=7), c)
        if a is None and b is None:
            continue
        out.append({"cle": c, "moy": a, "prec": b,
                    "diff": (a - b) if (a is not None and b is not None) else None})
    return _dumps({"lundi": m0.isoformat(), "lignes": out})


def prediction_poids(payload, fenetre=28, horizon=56):
    """Tendance + projection avec bande d'incertitude, date d'atteinte de
    l'objectif et apports cibles. Equivalent de l'onglet Predictions Mac.
    """
    d, entries, _, st = _charge(payload)
    ds, vs = _series(entries, "poids")
    if len(vs) < 5:
        return _dumps({"erreur": "Il faut au moins 5 pesees pour estimer "
                                 "une tendance fiable."})
    lis = S.rolling_mean(vs, 7)
    cut = ds[-1] - timedelta(days=int(fenetre))
    idx = [i for i, x in enumerate(ds) if x >= cut]
    if len(idx) < 4:
        idx = list(range(len(ds)))
    xs = [float((ds[i] - ds[0]).days) for i in idx]
    ys = [vs[i] for i in idx]
    pente, ordo = S.polyfit1(xs, ys)
    resid = [ys[i] - (pente * xs[i] + ordo) for i in range(len(xs))]
    n = len(xs)
    ss_res = sum(r * r for r in resid)
    my = S.mean(ys)
    sst = sum((v - my) ** 2 for v in ys)
    r2 = 1 - ss_res / sst if sst > 0 else float("nan")
    sigma = S.std(resid, ddof=1) if n > 2 else 0.0
    mx = S.mean(xs)
    sxx = sum((v - mx) ** 2 for v in xs)
    se = (ss_res / (n - 2) / sxx) ** 0.5 if sxx > 0 and n > 2 else 0.0

    actuel = lis[-1]
    pente_sem = pente * 7.0
    ic = 1.96 * se * 7.0
    objectif = st.get("objectif_poids")
    objectif = float(objectif) if objectif else None

    horizon = int(horizon)
    fut, x_fin = [], xs[-1]
    pas_j = max(1, horizon // 40)
    for k in range(0, horizon + 1, pas_j):
        xv = x_fin + k
        yv = pente * xv + ordo
        # Meme bande que l'appli Mac : bruit residuel + derive de pente.
        bande = 1.96 * sigma + abs(pente) * 0.15 * k
        fut.append({"date": (ds[0] + timedelta(days=int(round(xv)))).isoformat(),
                    "y": yv, "lo": yv - bande, "hi": yv + bande})

    eta = None
    if objectif and abs(pente) > 1e-4:
        dn = (objectif - actuel) / pente
        if 0 < dn < 3650:
            eta = {"date": (ds[-1] + timedelta(days=int(round(dn)))).isoformat(),
                   "semaines": dn / 7.0}

    out = {"dates": [x.isoformat() for x in ds], "brut": vs, "lisse": lis,
           "actuel": actuel, "pente_sem": pente_sem, "ic": ic,
           "bas": pente_sem - ic, "haut": pente_sem + ic,
           "pct_sem": pente_sem / actuel * 100.0, "r2": r2, "sigma": sigma,
           "n": n, "objectif": objectif, "eta": eta, "fut": fut,
           "fit": {"x0": ds[idx[0]].isoformat(), "x1": ds[idx[-1]].isoformat(),
                   "y0": pente * xs[0] + ordo, "y1": pente * xs[-1] + ordo}}

    jours = _jours(entries, int(fenetre))
    kcal = [j["entry"]["calories"] for j in jours
            if isinstance(j["entry"].get("calories"), (int, float))]
    dp = [j["date"] for j in jours if j.get("poids_brut") is not None]
    pp = [j["poids_brut"] for j in jours if j.get("poids_brut") is not None]
    if len(pp) >= 4 and kcal:
        ref = E.tdee_bilan(dp, pp, kcal)
        if ref:
            out["tdee"] = ref
            out["cibles"] = [{"pct": p, "kg_sem": actuel * p / 100.0,
                              "kcal": E.kcal_cible(ref["tdee"], actuel, p)}
                             for p in (0.20, 0.35, 0.50)]
    return _dumps(out)


def calibration(payload, fenetre=28):
    """Calibration du modele par composantes sur le bilan energetique.

    Retourne k et son diagnostic ; c'est le navigateur qui decide de
    l'enregistrer dans settings (comme le bouton Calibrer de l'appli Mac).
    """
    d, entries, _, st = _charge(payload)
    jours = _jours(entries, int(fenetre))
    res = E.calibrer(jours, st)
    if res is None:
        return _dumps({"erreur":
            "Il faut au moins 8 jours avec pesee ET calories dans la fenetre "
            "choisie. En dessous de 3 semaines, le chiffre ne veut plus dire "
            "grand-chose (incertitude TDEE deja ~±100 kcal a 28 jours)."})
    ok, msg = E.plausibilite_k(res["k"])
    return _dumps({"k": round(res["k"], 4), "plausible": ok, "message": msg,
                   "diagnostic": E.diagnostic_k(res["k"]),
                   "tdee": res["tdee"], "bas": res["bas"], "haut": res["haut"],
                   "modele_moyen": res["modele_moyen"],
                   "ecart_kcal": res["ecart_kcal"],
                   "pente_kg_sem": res["pente_kg_sem"],
                   "n_pesees": res["n_pesees"],
                   "k_bas": res["k_bas"], "k_haut": res["k_haut"]})


def depense(payload, fenetre=28):
    """Decomposition quotidienne de la depense (BMR/TEF/pas/seance/cardio)
    et apport, pour le graphique empile de l'onglet Depense Mac.
    """
    d, entries, _, st = _charge(payload)
    jours = _jours(entries, int(fenetre))
    if not jours:
        return _dumps({"erreur": "Aucune journee exploitable : il faut au "
                                 "moins une pesee."})
    k = float(st.get("k_calib", 1.0))
    out = {"dates": [], "bmr": [], "tef": [], "pas": [], "seance": [],
           "cardio": [], "apport": [], "total": []}
    for j in jours:
        c = E.composantes(j["entry"], j["poids_lisse"], st)
        out["dates"].append(j["date"].isoformat())
        for kk in ("bmr", "tef", "pas", "seance", "cardio"):
            out[kk].append(c[kk] * k)
        out["total"].append(c["total"])
        kc = j["entry"].get("calories")
        out["apport"].append(float(kc) if isinstance(kc, (int, float)) else None)
    return _dumps(out)


def liste_series(payload):
    """Liste des couples (seance, exercice) disponibles, pour le selecteur."""
    d, entries, seances, st = _charge(payload)
    ex = P.par_exercice(seances)
    return _dumps([{"seance": k[0], "exercice": k[1], "n": len(v)}
                   for k, v in sorted(ex.items())])


def exercice(payload, seance, nom, horizon=8):
    """Detail d'une serie (seance, exercice) : points e1RM, ruptures,
    tendance du segment courant et projection. Equivalent de l'onglet
    'Progression par exercice' Mac.
    """
    d, entries, seances, st = _charge(payload)
    ex = P.par_exercice(seances)
    cle = (seance, nom)
    if cle not in ex:
        return _dumps({"erreur": "Serie inconnue."})
    pts = ex[cle]
    rup = P.detecter_ruptures(pts)
    pr = P.prediction(pts, int(horizon))
    out = {"points": [{"date": p["date"].isoformat(), "semaine": p["semaine"],
                       "e1rm": p["e1rm_max"], "charge": p["charge_max"],
                       "reps": p["reps_max"], "volume": p["volume"],
                       "notes": p["notes"]} for p in pts],
           "ruptures": [{"date": r["date"].isoformat(), "semaine": r["semaine"],
                         "avant": r["avant"], "apres": r["apres"],
                         "baisse": r["baisse_pct"], "notes": r["notes"]}
                        for r in rup],
           "prediction": pr,
           "fiabilite": P.fiabilite_e1rm(pts[-1]["reps_max"])}
    if pr:
        seg = P.segments(pts)[-1]
        out["seg_debut"] = seg[0]["date"].isoformat()
        x0 = seg[-1]["date"]
        out["projection"] = [{"date": (x0 + timedelta(weeks=i)).isoformat(),
                              "y": pr["actuel"] + pr["pente_sem"] * i}
                             for i in range(int(horizon) + 1)]
    return _dumps(out)
