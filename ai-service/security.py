"""
Clave interna entre el backend y este servicio.

El servicio de IA no tiene usuarios: solo lo llama el backend de Node.
Antes cualquiera que llegara al puerto 8000 podía pedir optimizaciones
y predicciones (y cargar el servidor con OR-Tools). Ahora cada pedido
tiene que traer el encabezado X-Internal-Key con el valor de la
variable de entorno AI_SERVICE_KEY, la misma que usa el backend.

Si AI_SERVICE_KEY no está definida (desarrollo), se acepta todo y se
avisa al arrancar. En producción el servicio no arranca sin la clave.
"""
import hmac
import os

from fastapi import Header, HTTPException

AI_SERVICE_KEY = os.getenv("AI_SERVICE_KEY", "")
IS_PRODUCTION = os.getenv("ENV", "development") == "production"

if IS_PRODUCTION and len(AI_SERVICE_KEY) < 32:
    raise RuntimeError("AI_SERVICE_KEY es obligatoria en producción (mínimo 32 caracteres)")
if not AI_SERVICE_KEY:
    print("⚠️  AI_SERVICE_KEY sin definir: el servicio acepta pedidos de cualquiera (solo para desarrollo)")


def require_internal_key(x_internal_key: str = Header(default="")):
    """Dependencia de FastAPI: rechaza el pedido si la clave no coincide.
    compare_digest compara en tiempo constante (no revela cuántos
    caracteres coinciden)."""
    if AI_SERVICE_KEY and not hmac.compare_digest(x_internal_key, AI_SERVICE_KEY):
        raise HTTPException(status_code=401, detail="Clave interna inválida")
