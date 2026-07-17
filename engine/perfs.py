# -*- coding: utf-8 -*-
"""
Analyse des performances pour Suivi Coach.

Trois pieges que ce module traite explicitement
-----------------------------------------------
1. UNITE D'ANALYSE = (seance, exercice), jamais l'exercice seul.
   TIRAGE UNILATERAL est programme en PULL (gamme 5/8, lourd) ET en UPPER
   (gamme 8/10, plus leger). Les fusionner fabrique un zigzag que la
   regression lit comme une tendance : +44 % de progression qui n'existe pas.
   Meme exercice, meme materiel, mais programmation et fatigue accumulee
   differentes : ce sont deux series temporelles distinctes.

2. LES BAISSES DE CHARGE NE SONT PAS DES PERTES DE FORCE.
   Une correction technique fait chuter la charge sans qu'un gramme de muscle
   ne soit perdu. Dans ce jeu de donnees, TOUTES les elevations laterales
   chutent en semaine 4-5, exactement ou le coach a note "Correction
   feed-back video". Annoncer "-33 % de force" serait faux et pousserait a
   des conclusions inverses de la realite. On detecte ces ruptures et on
   segmente la serie au lieu de tracer une droite a travers.

3. e1RM (Epley) = charge * (1 + reps/30).
   Au-dela de ~12 reps l'erreur depasse 10 % : sur une elevation laterale a
   16 reps le chiffre n'a aucun sens ABSOLU. Il reste un indice de
   progression valable tant qu'on ne compare que la meme serie du meme
   exercice de la meme seance d'une semaine a l'autre.
"""

from datetime import date
from math import atanh, ceil, isnan, sqrt

import stats as S

SEUIL_RUPTURE = 0.12       # baisse de charge consideree comme non physiologique


def e1rm(charge, reps):
    if not charge or not reps or reps <= 0:
        return None
    return float(charge) * (1.0 + float(reps) / 30.0)


def fiabilite_e1rm(reps):
    if reps is None:
        return "—"
    if reps <= 6:
        return "bonne"
    if reps <= 12:
        return "moyenne"
    return "indicative"


def seances_valides(seances):
    return [s for s in seances if not s.get("exclu")]


def par_exercice(seances):
    """{(seance, exercice): [points tries par date]} -- cle composite."""
    out = {}
    for s in seances_valides(seances):
        d = date.fromisoformat(s["date"])
        for ex in s["exercices"]:
            vals, vol, reps_l, charges = [], 0.0, [], []
            for st in ex["sets"]:
                r, c = st.get("reps"), st.get("charge")
                v = e1rm(c, r)
                if v:
                    vals.append(v)
                    vol += float(r) * float(c)
                    reps_l.append(r)
                    charges.append(float(c))
            if not vals:
                continue
            out.setdefault((s["seance"], ex["nom"]), []).append({
                "date": d, "semaine": s["semaine"], "e1rm_max": max(vals),
                "volume": vol, "muscle": ex.get("muscle"),
                "reps_max": max(reps_l), "charge_max": max(charges),
                "n_sets": len(vals), "notes": ex.get("notes", []),
            })
    for k in out:
        out[k].sort(key=lambda x: x["date"])
    return out


def detecter_ruptures(points):
    """Indices ou la charge chute anormalement -> changement de reference.

    Une baisse de charge >12 % d'une semaine a l'autre chez un pratiquant en
    surplus calorique n'est physiologiquement pas une perte de force. C'est
    presque toujours : execution corrigee, machine differente, ou tentative
    ratee. Une note du classeur sur le point abaisse le seuil a 5 %, car elle
    confirme qu'il s'est passe quelque chose.
    """
    ruptures = []
    for i in range(1, len(points)):
        av, ap = points[i - 1]["charge_max"], points[i]["charge_max"]
        if av <= 0:
            continue
        baisse = (av - ap) / av
        note = bool(points[i]["notes"]) or bool(points[i - 1]["notes"])
        if baisse >= SEUIL_RUPTURE or (baisse >= 0.05 and note):
            ruptures.append({
                "i": i, "date": points[i]["date"], "semaine": points[i]["semaine"],
                "avant": av, "apres": ap, "baisse_pct": baisse * 100.0,
                "notes": points[i]["notes"] or points[i - 1]["notes"],
            })
    return ruptures


def segments(points):
    """Decoupe la serie aux ruptures. Une droite ne traverse pas une rupture."""
    idx = [r["i"] for r in detecter_ruptures(points)]
    bornes = [0] + idx + [len(points)]
    return [points[bornes[i]:bornes[i + 1]] for i in range(len(bornes) - 1)
            if bornes[i + 1] - bornes[i] > 0]


def tendance(points):
    if len(points) < 3:
        return None
    x = [float((p["date"] - points[0]["date"]).days) for p in points]
    y = [float(p["e1rm_max"]) for p in points]
    if S.ptp(x) == 0 or y[0] == 0:
        return None
    pente, ordo = S.polyfit1(x, y)
    resid = [y[i] - (pente * x[i] + ordo) for i in range(len(x))]
    my = S.mean(y)
    sst = sum((v - my) ** 2 for v in y)
    r2 = 1 - sum(r ** 2 for r in resid) / sst if sst > 0 else float("nan")
    return {"pente_sem": float(pente) * 7.0,
            "pct_sem": float(pente) * 7.0 / float(y[0]) * 100.0,
            "r2": r2, "n": len(points), "depart": float(y[0]),
            "actuel": float(y[-1]),
            "delta_pct": (float(y[-1]) - float(y[0])) / float(y[0]) * 100.0}


def tendance_propre(points):
    """Tendance sur le DERNIER segment (apres la derniere rupture)."""
    segs = segments(points)
    if not segs:
        return None, 0
    dernier = segs[-1]
    return tendance(dernier), len(segs) - 1


def prediction(points, semaines=8):
    t, n_rup = tendance_propre(points)
    if not t:
        return None
    return {**t, "horizon_sem": semaines,
            "projection": t["actuel"] + t["pente_sem"] * semaines,
            "n_ruptures": n_rup}


def indice_force(seances, ignorer_ruptures=True):
    """Indice global base 100 a la 1re seance de chaque (seance, exercice).

    Chaque serie est normalisee par sa PROPRE base avant moyenne : sinon
    l'indice ne refleterait que la presse a cuisse et le developpe.
    ignorer_ruptures=True ecarte les series ou une correction technique a
    change la reference -- sinon l'indice mesure le changement de forme, pas
    la force.
    """
    ex = par_exercice(seances)
    par_sem, ecartes = {}, []
    for cle, pts in ex.items():
        if ignorer_ruptures and detecter_ruptures(pts):
            ecartes.append(cle)
            continue
        base = pts[0]["e1rm_max"]
        if not base:
            continue
        for p in pts:
            par_sem.setdefault(p["semaine"], []).append(p["e1rm_max"] / base * 100.0)
    ind = {s: float(S.mean(v)) for s, v in sorted(par_sem.items()) if len(v) >= 3}
    return ind, ecartes


def volume_series_par_muscle(seances):
    out = {}
    for s in seances_valides(seances):
        for ex in s["exercices"]:
            m = ex.get("muscle") or "?"
            n = sum(1 for st in ex["sets"] if st.get("reps") and st.get("charge"))
            out.setdefault(m, {})
            out[m][s["semaine"]] = out[m].get(s["semaine"], 0) + n
    return out


# ---------------------------------------------------------------------------
# Correlation force <-> masse
# ---------------------------------------------------------------------------

def n_pour_detecter(r_cible=0.6):
    z = atanh(min(abs(r_cible), 0.999))
    return int(ceil(((1.96 + 0.84) / z) ** 2 + 3)) if z > 0 else 999


def correlation_force_masse(seances, poids_par_semaine):
    """Indice de force hebdo vs poids hebdo.

    Ce que ca PEUT montrer : si force et poids evoluent ensemble.
    Ce que ca NE PEUT PAS montrer : si la prise est du MUSCLE. Le poids =
    muscle + gras + eau + contenu digestif. Une correlation force/poids reste
    un indice faible. Sans tour de taille (absent du classeur), la part de
    gras est invisible.
    """
    ind, ecartes = indice_force(seances)
    sems = [s for s in sorted(ind) if s in poids_par_semaine]
    if len(sems) < 3:
        return {"n": len(sems), "verdict": "insuffisant", "ecartes": ecartes}

    x = [float(ind[s]) for s in sems]
    y = [float(poids_par_semaine[s]) for s in sems]
    n = len(sems)
    r = (float(S.corrcoef(x, y))
         if S.std(x) > 0 and S.std(y) > 0 else float("nan"))

    t_crit = {3: 12.706, 4: 4.303, 5: 3.182, 6: 2.776, 7: 2.571, 8: 2.447,
              9: 2.365, 10: 2.306, 11: 2.262, 12: 2.228}.get(n, 2.0)
    ddl = n - 2
    r_requis = t_crit / sqrt(t_crit ** 2 + ddl) if ddl > 0 else 1.0
    signif = (not isnan(r)) and abs(r) >= r_requis
    return {"n": n, "r": r, "r_requis": r_requis, "significatif": signif,
            "semaines": sems, "force": list(x), "poids": list(y),
            "ecartes": ecartes, "n_requis": n_pour_detecter(0.6),
            "verdict": "significatif" if signif else "non concluant"}


def diagnostic_correlation(res):
    if res.get("verdict") == "insuffisant":
        return "Moins de 3 semaines exploitables : rien a analyser."
    n, r = res["n"], res.get("r")
    if not res["significatif"]:
        return (
            f"AUCUNE CONCLUSION POSSIBLE — et c'est le resultat honnete.\n\n"
            f"Avec n={n} semaines il faudrait |r| > {res['r_requis']:.2f} pour "
            f"atteindre p<0.05 ; on observe r={r:+.2f}. Un coefficient calcule "
            f"sur {n} points est domine par le bruit : il changera de valeur, "
            f"et possiblement de signe, des la semaine prochaine. Il faut "
            f"~{res['n_requis']} semaines pour detecter de facon fiable une "
            f"correlation moderee.\n\n"
            f"Et meme a {res['n_requis']} semaines : une correlation "
            f"force/poids ne prouverait PAS un gain de muscle. Le poids inclut "
            f"le gras et l'eau. Sans tour de taille, la question "
            f"\"est-ce du muscle ?\" reste sans reponse.")
    return (f"r={r:+.2f} sur {n} semaines (seuil |r|>{res['r_requis']:.2f}). "
            f"Force et poids evoluent ensemble. Cela reste un indice faible de "
            f"prise musculaire, pas une mesure : sans tour de taille, la part "
            f"de gras est invisible.")
