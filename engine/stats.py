# -*- coding: utf-8 -*-
"""
Statistiques en stdlib pure, en remplacement de numpy dans le moteur.

Pourquoi
--------
Le moteur (energie.py, perfs.py) n'utilisait numpy que pour 22 appels, tous
elementaires : moyenne, ecart-type, somme, une regression lineaire de degre 1
et un coefficient de Pearson. Rien qui justifie une dependance de 15 Mo.

L'enjeu n'est pas la place sur disque, c'est l'iPhone. Sans serveur, le moteur
doit tourner dans Safari via Pyodide (Python compile en WebAssembly). Avec
numpy : ~15 Mo et 5-10 s de demarrage a froid. Sans : ~6 Mo et 1-2 s.

Point crucial : ce n'est PAS une seconde implementation. energie.py et
perfs.py restent des fichiers uniques, partages a l'identique entre
l'application Mac et l'application iPhone. Reecrire la logique en JavaScript
aurait cree deux implementations qui divergent ; remplacer numpy par de la
stdlib dans le meme fichier n'en cree aucune.

Chaque fonction reproduit la semantique numpy exacte utilisee par le moteur,
y compris le ddof (degres de liberte) qui n'est pas le meme partout :
numpy.std utilise ddof=0 par defaut, et le moteur appelle explicitement
ddof=1 pour l'ecart-type residuel. Se tromper la fausse les intervalles de
confiance.
"""

from math import isnan, sqrt


def mean(v):
    v = list(v)
    return sum(v) / len(v) if v else float("nan")


def _sum_sq_dev(v, m):
    return sum((x - m) ** 2 for x in v)


def std(v, ddof=0):
    """Ecart-type. ddof=0 = numpy par defaut ; ddof=1 = estimateur non biaise."""
    v = list(v)
    n = len(v)
    if n - ddof <= 0:
        return float("nan")
    return sqrt(_sum_sq_dev(v, mean(v)) / (n - ddof))


def ptp(v):
    v = list(v)
    return (max(v) - min(v)) if v else 0.0


def polyfit1(x, y):
    """Regression lineaire de degre 1 par moindres carres.

    Equivalent de numpy.polyfit(x, y, 1), qui retourne [pente, ordonnee].
    Formule fermee : pente = Sxy / Sxx, ordonnee = ybar - pente * xbar.
    """
    x, y = list(map(float, x)), list(map(float, y))
    n = len(x)
    if n < 2:
        return float("nan"), float("nan")
    mx, my = mean(x), mean(y)
    sxx = _sum_sq_dev(x, mx)
    if sxx == 0:
        return float("nan"), float("nan")
    sxy = sum((x[i] - mx) * (y[i] - my) for i in range(n))
    pente = sxy / sxx
    return pente, my - pente * mx


def corrcoef(x, y):
    """Coefficient de correlation de Pearson (numpy.corrcoef(x, y)[0, 1])."""
    x, y = list(map(float, x)), list(map(float, y))
    n = len(x)
    if n < 2:
        return float("nan")
    mx, my = mean(x), mean(y)
    sxx, syy = _sum_sq_dev(x, mx), _sum_sq_dev(y, my)
    if sxx == 0 or syy == 0:
        return float("nan")
    sxy = sum((x[i] - mx) * (y[i] - my) for i in range(n))
    return sxy / sqrt(sxx * syy)


def rolling_mean(values, window=7):
    """Moyenne glissante arriere, tolerante aux debuts de serie.

    Identique a l'implementation numpy d'origine : pour i < window, la moyenne
    porte sur les i+1 premieres valeurs plutot que de produire un NaN.
    """
    values = list(values)
    return [mean(values[max(0, i - window + 1):i + 1]) for i in range(len(values))]
