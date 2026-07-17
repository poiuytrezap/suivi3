# -*- coding: utf-8 -*-
"""
Modele de depense energetique pour Suivi Coach.

Philosophie du module
---------------------
Deux estimateurs cohabitent, et c'est volontaire :

1. BILAN ENERGETIQUE (reference, non biaisee)
       TDEE = apport moyen - (pente de poids en kg/j) * 7700
   C'est la seule mesure vraiment "vraie" : elle ne suppose aucun modele
   physiologique. Sa faiblesse : elle donne UNE moyenne sur une fenetre, elle
   est bruitee (la pente est incertaine), et elle ne dit rien du jour a jour.

2. MODELE PAR COMPOSANTES (explicatif, biaise)
       TDEE_j = BMR + TEF_j + cout_pas_j + cout_seance_j + cout_cardio_j
   Il predit chaque jour, il explique pourquoi un jour a 25000 pas differe
   d'un jour a 12000. Sa faiblesse : c'est un empilement d'estimations dont
   les erreurs s'additionnent (Mifflin +/-10 %, cout/pas +/-30 %...).

La calibration reconcilie les deux : on ajuste le modele par composantes pour
que sa moyenne colle au bilan energetique observe. On garde alors la precision
du bilan ET la granularite du modele.
"""

from datetime import date, timedelta
from math import sqrt

import stats as S

KCAL_PAR_KG = 7700.0

# METs nets par defaut (valeurs du Compendium of Physical Activities, ajustees
# a la baisse pour la musculation : le compendium surestime notoirement le
# cout reel d'une seance avec des temps de repos longs).
METS_DEFAUT = {
    "Push A": 4.0,
    "Pull": 4.0,
    "Push B": 4.0,
    "Lower": 4.5,   # jambes : plus de masse musculaire recrutee
    "Upper": 4.0,
    "Full Body": 4.5,
    "Repos": 0.0,
}

PROFIL_DEFAUT = {
    "sexe": "H",
    "taille_cm": 178.0,
    "age": 30.0,
    "bodyfat_pct": 0.0,          # 0 => Mifflin-St Jeor, sinon Katch-McArdle
    "seance_min_defaut": 75.0,
    "cardio_met": 6.0,
    "kcal_par_pas_par_kg": 0.00045,   # cout NET de la marche
    "tef_prot": 0.25,
    "tef_gluc": 0.08,
    "tef_lip": 0.02,
    "k_calib": 1.0,              # facteur de calibration global
    "k_calib_date": "",
}


# ---------------------------------------------------------------------------
# Composantes
# ---------------------------------------------------------------------------

def bmr(poids_kg: float, profil: dict) -> float:
    """Metabolisme de base.

    Katch-McArdle si le % de masse grasse est renseigne (nettement meilleur
    chez un pratiquant avec une composition corporelle atypique : Mifflin ne
    voit que le poids total et sous-estime un physique tres seche et muscle).
    Sinon Mifflin-St Jeor.
    """
    bf = float(profil.get("bodyfat_pct") or 0.0)
    if bf > 0:
        lbm = poids_kg * (1.0 - bf / 100.0)
        return 370.0 + 21.6 * lbm
    taille = float(profil.get("taille_cm", 178.0))
    age = float(profil.get("age", 30.0))
    base = 10.0 * poids_kg + 6.25 * taille - 5.0 * age
    return base + (5.0 if profil.get("sexe", "H") == "H" else -161.0)


def tef(prot_g, gluc_g, lip_g, profil: dict) -> float:
    """Effet thermique des aliments, calcule par macro plutot qu'a 10 % forfait.

    C'est un gain reel ici : a 151 g de proteines, le TEF est sensiblement
    plus eleve que le forfait 10 % que tout le monde utilise.
    """
    if prot_g is None or gluc_g is None or lip_g is None:
        return 0.0
    return (profil.get("tef_prot", 0.25) * 4.0 * float(prot_g)
            + profil.get("tef_gluc", 0.08) * 4.0 * float(gluc_g)
            + profil.get("tef_lip", 0.02) * 9.0 * float(lip_g))


def cout_pas(pas, poids_kg: float, profil: dict) -> float:
    """Cout net de la marche. Il SCALE avec le poids : c'est exactement le
    point souleve - 16000 pas a 73 kg ne coutent pas la meme chose qu'a 68 kg.
    """
    if not pas:
        return 0.0
    return float(pas) * poids_kg * float(profil.get("kcal_par_pas_par_kg", 0.00045))


def cout_seance(nom_seance, minutes, poids_kg: float, profil: dict) -> float:
    """Cout net d'une seance : (MET - 1) * kg * heures.

    Le "-1" retire la depense de repos, deja comptee dans le BMR : sans ca on
    compte deux fois le metabolisme basal pendant l'heure d'entrainement.
    """
    if not nom_seance:
        return 0.0
    mets = dict(METS_DEFAUT)
    mets.update(profil.get("mets", {}))
    met = float(mets.get(nom_seance, 4.0))
    if met <= 1.0:
        return 0.0
    mins = float(minutes) if minutes else float(profil.get("seance_min_defaut", 75.0))
    return (met - 1.0) * poids_kg * (mins / 60.0)


def cout_cardio(minutes, poids_kg: float, profil: dict) -> float:
    if not minutes:
        return 0.0
    met = float(profil.get("cardio_met", 6.0))
    return max(0.0, met - 1.0) * poids_kg * (float(minutes) / 60.0)


def composantes(entry: dict, poids_kg: float, profil: dict) -> dict:
    """Decompose la depense d'une journee. Retourne un dict de kcal."""
    c = {
        "bmr": bmr(poids_kg, profil),
        "tef": tef(entry.get("proteines"), entry.get("glucides"),
                   entry.get("lipides"), profil),
        "pas": cout_pas(entry.get("pas"), poids_kg, profil),
        "seance": cout_seance(entry.get("seance"), entry.get("seance_min"),
                              poids_kg, profil),
        "cardio": cout_cardio(entry.get("cardio"), poids_kg, profil),
    }
    c["brut"] = sum(c.values())
    c["total"] = c["brut"] * float(profil.get("k_calib", 1.0))
    return c


# ---------------------------------------------------------------------------
# Bilan energetique (reference)
# ---------------------------------------------------------------------------

def regression_poids(dates, poids):
    """OLS sur les pesees BRUTES.

    Volontairement pas sur la moyenne glissante : le lissage introduit de
    l'autocorrelation qui divise artificiellement l'erreur standard par ~2-3.
    La pente attendue est la meme, mais l'incertitude calculee ici est honnete.
    Retourne (pente kg/j, ordonnee, erreur standard de la pente, n).
    """
    if len(poids) < 4:
        return None
    x = [float((d - dates[0]).days) for d in dates]
    y = [float(v) for v in poids]
    n = len(x)
    mx = S.mean(x)
    sxx = sum((v - mx) ** 2 for v in x)
    if sxx == 0:
        return None
    pente, ordonnee = S.polyfit1(x, y)
    resid = [y[i] - (pente * x[i] + ordonnee) for i in range(n)]
    s2 = sum(r ** 2 for r in resid) / (n - 2)
    se = sqrt(s2 / sxx)
    return float(pente), float(ordonnee), se, n


def tdee_bilan(dates, poids, calories):
    """TDEE de reference sur une fenetre, avec intervalle de confiance 95 %.

    L'IC vient entierement de l'incertitude sur la pente : c'est la, et pas
    ailleurs, que se joue la fiabilite du chiffre.
    """
    reg = regression_poids(dates, poids)
    if reg is None or not calories:
        return None
    pente, _, se, n = reg
    apport = float(S.mean(calories))
    tdee = apport - pente * KCAL_PAR_KG
    demi = 1.96 * se * KCAL_PAR_KG
    return {
        "tdee": tdee,
        "bas": tdee - demi,
        "haut": tdee + demi,
        "demi_ic": demi,
        "apport_moyen": apport,
        "pente_kg_j": pente,
        "pente_kg_sem": pente * 7.0,
        "se_pente": se,
        "n_pesees": n,
        "n_jours_kcal": len(calories),
    }


# ---------------------------------------------------------------------------
# Calibration
# ---------------------------------------------------------------------------

def calibrer(jours, profil: dict):
    """Ajuste un facteur global k pour que le modele colle au bilan.

    jours : liste de dicts {date, entry, poids_lisse}

    Un SEUL parametre libre, et c'est un choix assume : avec 4 a 8 semaines de
    donnees on ne peut pas identifier separement BMR, cout/pas et cout/seance.
    Ils sont trop correles (plus de pas les jours de seance, poids qui derive
    lentement). Vouloir les fitter tous revient a surajuster du bruit.
    """
    dates = [j["date"] for j in jours if j.get("poids_brut") is not None]
    poids = [j["poids_brut"] for j in jours if j.get("poids_brut") is not None]
    kcal = [j["entry"]["calories"] for j in jours
            if isinstance(j["entry"].get("calories"), (int, float))]
    if len(dates) < 8 or len(kcal) < 8:
        return None

    ref = tdee_bilan(dates, poids, kcal)
    if ref is None:
        return None

    p_neutre = dict(profil)
    p_neutre["k_calib"] = 1.0
    bruts = [composantes(j["entry"], j["poids_lisse"], p_neutre)["brut"]
             for j in jours if j.get("poids_lisse")]
    if not bruts:
        return None
    modele_moyen = float(S.mean(bruts))
    if modele_moyen <= 0:
        return None

    k = ref["tdee"] / modele_moyen
    ref["k"] = k
    ref["k_bas"] = ref["bas"] / modele_moyen
    ref["k_haut"] = ref["haut"] / modele_moyen
    ref["modele_moyen"] = modele_moyen
    ref["ecart_kcal"] = ref["tdee"] - modele_moyen
    return ref


def plausibilite_k(k: float):
    """Un k hors plage physiologique n'est PAS une info sur le metabolisme.

    C'est un signal que les donnees d'entree sont incoherentes. Le modele par
    composantes se trompe rarement de plus de ~25 % : un k de 0.6 ou de 1.5
    signifie que l'apport declare, la pesee ou la fenetre posent probleme, pas
    que le sujet a un metabolisme hors norme. Refuser de calibrer dans ce cas
    est plus utile que d'enregistrer un chiffre faux avec 3 decimales.
    """
    if 0.80 <= k <= 1.25:
        return True, ""
    causes = []
    if k < 0.80:
        causes = [
            "poids qui monte trop vite pour l'apport declare (retention "
            "hydrique, reprise de glycogene, ou apport reel superieur au "
            "declare)",
            "fenetre trop courte : une derive de pesee de quelques centaines "
            "de grammes suffit a fausser la pente",
            "balance ou conditions de pesee non constantes",
        ]
    else:
        causes = [
            "poids qui stagne ou baisse malgre un apport eleve (sous-"
            "declaration classique, souvent 15-25 % sur les hors-repas)",
            "pas ou seances largement surestimes",
            "fenetre trop courte pour que la pente ait un sens",
        ]
    return False, ("k = %.2f sort de la plage physiologiquement credible "
                   "(0.80 - 1.25). Ce n'est pas une caracteristique de ton "
                   "metabolisme, c'est un defaut de coherence des donnees. "
                   "Causes probables :\n  - %s" % (k, "\n  - ".join(causes)))


def diagnostic_k(k: float) -> str:
    if k >= 1.12:
        return ("Le modele SOUS-estime. Causes probables : NEAT eleve non "
                "capture par le podometre (station debout, agitation), "
                "sous-declaration des apports, ou masse maigre superieure a "
                "ce que suppose la formule.")
    if k <= 0.88:
        return ("Le modele SUR-estime. Causes probables : double comptage "
                "(les pas de la seance sont comptes DANS le nombre de pas ET "
                "dans le cout de la seance), METs de musculation trop "
                "genereux, ou podometre optimiste.")
    return ("Modele et bilan energetique concordent. Les coefficients par "
            "defaut sont adaptes a ton cas.")


def kcal_cible(tdee: float, poids_kg: float, pct_par_semaine: float) -> float:
    """Apport a viser pour une vitesse de prise/perte en %/semaine.

    En lean bulk, le %/semaine est la bonne unite : 0,25 %/sem a 73 kg n'est
    pas la meme chose qu'a 90 kg.
    """
    delta_kg_sem = poids_kg * pct_par_semaine / 100.0
    return tdee + (delta_kg_sem * KCAL_PAR_KG) / 7.0
