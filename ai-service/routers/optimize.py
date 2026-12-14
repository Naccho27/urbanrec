"""
Optimización del orden de los barrios de un recorrido (OR-Tools).

Qué resuelve
------------
Un recorrido de recolección pasa por varios barrios en un orden fijo
(route_zones.visit_order). Este módulo busca el orden que hace más corto
el camino entre barrios: sale del punto de salida (la base de la
empresa), pasa una vez por cada barrio y termina en el punto de descarga
(el Centro de Gestión Ambiental). Es el problema del viajante (TSP) con
inicio y fin fijos, y se resuelve con el solucionador de rutas de Google
OR-Tools.

Qué NO resuelve (dicho así en la tesis)
---------------------------------------
- No traza el camino calle por calle dentro de cada barrio: cada barrio
  se representa por su centro.
- Las distancias son en línea recta entre centros (fórmula de haversine).
  Más adelante se pueden reemplazar por distancias reales por calle
  (por ejemplo, con la tabla de OSRM) sin cambiar el solucionador:
  alcanza con armar otra matriz en distance_matrix().
- No estima minutos: el tiempo de un recorrido depende sobre todo de la
  recolección dentro de cada barrio, que este modelo no mide.

La sugerencia nunca se aplica sola: el municipio la aprueba o la rechaza
(ver backend, modules/ai).

Antes este archivo no usaba OR-Tools: medía el trazado en línea recta e
informaba siempre un "ahorro" del 15%. Se reemplazó por este cálculo.
"""
import math
from typing import List, Optional

from fastapi import APIRouter
from pydantic import BaseModel, Field, field_validator
from ortools.constraint_solver import pywrapcp, routing_enums_pb2

router = APIRouter()

# Un recorrido de Villa María tiene unos 10 barrios; 60 deja margen y
# mantiene la búsqueda dentro del límite de tiempo
MAX_ZONES = 60

# Una mejora menor a esto no justifica cambiarle el orden a la gente:
# vecinos y conductores ya conocen el orden actual
MIN_SAVINGS_M = 100
MIN_SAVINGS_PCT = 1.0


class Point(BaseModel):
    name: str = Field(max_length=100)
    lat: float = Field(ge=-90, le=90)
    lng: float = Field(ge=-180, le=180)


class ZoneStop(BaseModel):
    id: int = Field(ge=1)
    name: str = Field(max_length=100)
    lat: float = Field(ge=-90, le=90)
    lng: float = Field(ge=-180, le=180)


class OptimizeRequest(BaseModel):
    route_id: int = Field(ge=1)
    route_name: str = Field(max_length=150)
    # En el orden actual del recorrido (visit_order)
    zones: List[ZoneStop] = Field(min_length=1, max_length=MAX_ZONES)
    start: Optional[Point] = None    # punto de salida (base)
    end: Optional[Point] = None      # punto de descarga
    time_limit_sec: int = Field(default=2, ge=1, le=10)

    @field_validator("zones")
    @classmethod
    def unique_zones(cls, zones):
        ids = [z.id for z in zones]
        if len(ids) != len(set(ids)):
            raise ValueError("Un barrio aparece más de una vez en el recorrido")
        return zones


def haversine_m(lat1, lng1, lat2, lng2):
    """Distancia en metros entre dos puntos, en línea recta sobre la Tierra."""
    r = 6371000
    dlat = math.radians(lat2 - lat1)
    dlng = math.radians(lng2 - lng1)
    a = (math.sin(dlat / 2) ** 2 +
         math.cos(math.radians(lat1)) * math.cos(math.radians(lat2)) *
         math.sin(dlng / 2) ** 2)
    return r * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def build_nodes(req: OptimizeRequest):
    """
    Nodos del problema: [salida, barrio 1, ..., barrio N, llegada].
    Sin punto de salida (o de llegada) ese nodo queda "libre": está a
    distancia 0 de todos, así el recorrido puede empezar (o terminar) en
    cualquier barrio.
    """
    nodes = [req.start] + list(req.zones) + [req.end]
    return nodes, 0, len(nodes) - 1


def distance_matrix(nodes):
    """Metros (enteros, como pide OR-Tools) entre cada par de nodos."""
    n = len(nodes)
    matrix = [[0] * n for _ in range(n)]
    for i in range(n):
        for j in range(n):
            if i == j or nodes[i] is None or nodes[j] is None:
                continue   # nodo libre: distancia 0
            matrix[i][j] = int(round(haversine_m(nodes[i].lat, nodes[i].lng,
                                                 nodes[j].lat, nodes[j].lng)))
    return matrix


def path_length(matrix, path):
    return sum(matrix[a][b] for a, b in zip(path, path[1:]))


def solve(matrix, start, end, time_limit_sec):
    """Orden de los nodos de start a end, con OR-Tools (un solo camión)."""
    manager = pywrapcp.RoutingIndexManager(len(matrix), 1, [start], [end])
    routing = pywrapcp.RoutingModel(manager)

    def cost(from_index, to_index):
        return matrix[manager.IndexToNode(from_index)][manager.IndexToNode(to_index)]

    transit = routing.RegisterTransitCallback(cost)
    routing.SetArcCostEvaluatorOfAllVehicles(transit)

    params = pywrapcp.DefaultRoutingSearchParameters()
    # Primera solución rápida (siempre al más cercano disponible) y después
    # búsqueda local guiada, que escapa de los mínimos locales hasta agotar
    # el tiempo
    params.first_solution_strategy = routing_enums_pb2.FirstSolutionStrategy.PATH_CHEAPEST_ARC
    params.local_search_metaheuristic = routing_enums_pb2.LocalSearchMetaheuristic.GUIDED_LOCAL_SEARCH
    params.time_limit.seconds = time_limit_sec

    solution = routing.SolveWithParameters(params)
    if solution is None:
        return None

    order = []
    index = routing.Start(0)
    while not routing.IsEnd(index):
        order.append(manager.IndexToNode(index))
        index = solution.Value(routing.NextVar(index))
    order.append(manager.IndexToNode(index))
    return order


def km(meters):
    return round(meters / 1000, 2)


def fmt_km(meters):
    return f"{meters / 1000:.1f}".replace(".", ",") + " km"


def optimize(req: OptimizeRequest):
    nodes, start, end = build_nodes(req)
    matrix = distance_matrix(nodes)

    # Los nodos 1..N son los barrios en el orden actual
    current_path = list(range(len(nodes)))
    current_m = path_length(matrix, current_path)

    suggested_path = current_path
    if len(req.zones) > 1:
        solved = solve(matrix, start, end, req.time_limit_sec)
        # Nunca se sugiere algo peor que lo actual
        if solved is not None and path_length(matrix, solved) < current_m:
            suggested_path = solved

    suggested_m = path_length(matrix, suggested_path)
    savings_m = current_m - suggested_m
    savings_pct = round(savings_m / current_m * 100, 1) if current_m else 0.0

    changed = savings_m >= MIN_SAVINGS_M and savings_pct >= MIN_SAVINGS_PCT
    if not changed:
        suggested_path, suggested_m, savings_m, savings_pct = current_path, current_m, 0, 0.0

    zone_at = {i: z for i, z in enumerate(nodes) if isinstance(z, ZoneStop)}
    current_order = [z.id for z in req.zones]
    suggested_order = [zone_at[i].id for i in suggested_path if i in zone_at]

    moves = [
        {"zone_id": z.id, "name": z.name,
         "from": current_order.index(z.id) + 1, "to": suggested_order.index(z.id) + 1}
        for z in req.zones
        if current_order.index(z.id) != suggested_order.index(z.id)
    ]

    endpoints = []
    if req.start:
        endpoints.append(f"sale de {req.start.name}")
    if req.end:
        endpoints.append(f"termina en {req.end.name}")
    endpoints_text = f" ({' y '.join(endpoints)})" if endpoints else ""

    if changed:
        summary = (
            f"Cambiando el orden de {len(moves)} barrios, el camino entre barrios del "
            f"recorrido {req.route_name}{endpoints_text} baja de {fmt_km(current_m)} "
            f"a {fmt_km(suggested_m)}: {fmt_km(savings_m)} menos ({savings_pct}%)."
        )
    else:
        summary = (
            f"El orden actual del recorrido {req.route_name}{endpoints_text} ya es el "
            f"mejor encontrado, o la mejora no llega a {MIN_SAVINGS_M} m y "
            f"{MIN_SAVINGS_PCT:g}%: no se sugieren cambios."
        )

    notes = ["Distancias en línea recta entre los centros de los barrios; "
             "no incluyen el recorrido dentro de cada barrio."]
    if not req.start or not req.end:
        notes.append("Sin punto de salida o de descarga configurado: el recorrido "
                     "puede empezar o terminar en cualquier barrio.")

    return {
        "solver": "ortools",
        "distance_source": "haversine",
        "changed": changed,
        "current_order": current_order,
        "suggested_order": suggested_order,
        "moves": moves,
        "current_distance_km": km(current_m),
        "suggested_distance_km": km(suggested_m),
        "estimated_savings_km": km(savings_m),
        "savings_pct": savings_pct,
        "estimated_savings_min": None,
        "summary": summary,
        "notes": notes,
    }


@router.post("")
def optimize_route(req: OptimizeRequest):
    return optimize(req)
