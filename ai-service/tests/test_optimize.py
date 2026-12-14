"""
Tests de la optimización del orden de barrios (routers/optimize.py).

Se ejecutan desde la carpeta ai-service con el venv activado:

    python -m unittest discover -s tests -t . -v
"""
import unittest

from pydantic import ValidationError

from routers.optimize import OptimizeRequest, haversine_m, optimize

# Cuatro barrios en las esquinas de un cuadrado de ~1 km en Villa María
NW = {"id": 1, "name": "Noroeste", "lat": -32.400, "lng": -63.250}
NE = {"id": 2, "name": "Noreste",  "lat": -32.400, "lng": -63.239}
SE = {"id": 3, "name": "Sudeste",  "lat": -32.409, "lng": -63.239}
SW = {"id": 4, "name": "Sudoeste", "lat": -32.409, "lng": -63.250}

BASE = {"name": "Base", "lat": -32.3995, "lng": -63.2550}       # al lado de NW
CGA  = {"name": "Descarga", "lat": -32.4095, "lng": -63.2550}   # al lado de SW


def run(zones, start=None, end=None):
    return optimize(OptimizeRequest(route_id=1, route_name="Prueba", zones=zones,
                                    start=start, end=end, time_limit_sec=1))


class Distancias(unittest.TestCase):
    def test_un_grado_de_latitud(self):
        self.assertAlmostEqual(haversine_m(-32, -63, -33, -63), 111195, delta=200)


class Orden(unittest.TestCase):
    def test_desordenado_encuentra_el_recorrido_obvio(self):
        # Orden actual cruzado: NW → SE → NE → SW (dos diagonales)
        r = run([NW, SE, NE, SW], start=BASE, end=CGA)
        self.assertTrue(r["changed"])
        self.assertEqual(r["suggested_order"], [1, 2, 3, 4])   # NW → NE → SE → SW
        self.assertLess(r["suggested_distance_km"], r["current_distance_km"])
        self.assertAlmostEqual(r["estimated_savings_km"],
                               r["current_distance_km"] - r["suggested_distance_km"], places=1)

    def test_respeta_salida_y_descarga(self):
        # Con la base al lado de SW y la descarga al lado de NE, el camino
        # tiene que empezar en SW y terminar en NE
        base = {"name": "Base", "lat": -32.4095, "lng": -63.2550}
        cga = {"name": "Descarga", "lat": -32.3995, "lng": -63.2340}
        r = run([NW, NE, SE, SW], start=base, end=cga)
        self.assertEqual(r["suggested_order"][0], 4)
        self.assertEqual(r["suggested_order"][-1], 2)

    def test_nunca_sugiere_algo_peor(self):
        r = run([NW, NE, SE, SW], start=BASE, end=CGA)   # ya es el mejor
        self.assertFalse(r["changed"])
        self.assertEqual(r["suggested_order"], r["current_order"])
        self.assertEqual(r["estimated_savings_km"], 0)
        self.assertEqual(r["moves"], [])

    def test_ahorro_calculado_no_inventado(self):
        r = run([NW, SE, NE, SW], start=BASE, end=CGA)
        # El 15% fijo de antes no puede volver: el ahorro sale de las distancias
        pct = round(r["estimated_savings_km"] / r["current_distance_km"] * 100)
        self.assertAlmostEqual(r["savings_pct"], pct, delta=1)
        self.assertIsNone(r["estimated_savings_min"])
        self.assertEqual(r["solver"], "ortools")

    def test_movimientos(self):
        r = run([NW, SE, NE, SW], start=BASE, end=CGA)
        moved = {m["zone_id"]: (m["from"], m["to"]) for m in r["moves"]}
        self.assertEqual(moved, {3: (2, 3), 2: (3, 2)})

    def test_sin_puntos_configurados_igual_optimiza(self):
        r = run([NW, SE, NE, SW])
        self.assertTrue(r["changed"])
        self.assertEqual(len(r["notes"]), 2)   # avisa que no hay salida ni descarga

    def test_un_solo_barrio(self):
        r = run([NW], start=BASE, end=CGA)
        self.assertFalse(r["changed"])
        self.assertEqual(r["suggested_order"], [1])


class Validacion(unittest.TestCase):
    def test_barrio_repetido(self):
        with self.assertRaises(ValidationError):
            OptimizeRequest(route_id=1, route_name="x", zones=[NW, NW])

    def test_sin_barrios(self):
        with self.assertRaises(ValidationError):
            OptimizeRequest(route_id=1, route_name="x", zones=[])

    def test_coordenadas_fuera_de_rango(self):
        with self.assertRaises(ValidationError):
            OptimizeRequest(route_id=1, route_name="x", zones=[{**NW, "lat": 95}])


if __name__ == "__main__":
    unittest.main()
