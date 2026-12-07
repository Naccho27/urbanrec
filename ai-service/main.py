from fastapi import Depends, FastAPI
from routers import optimize, predict
from security import IS_PRODUCTION, require_internal_key

# En producción no se publica la documentación interactiva (/docs,
# /redoc, /openapi.json): describe todos los endpoints y sus datos
app = FastAPI(
    title="Sistema Residuos VM — AI Service",
    description="Microservicio de IA: optimización de rutas y predicción de demanda",
    version="1.0.0",
    docs_url=None if IS_PRODUCTION else "/docs",
    redoc_url=None if IS_PRODUCTION else "/redoc",
    openapi_url=None if IS_PRODUCTION else "/openapi.json"
)

# Todos los endpoints de IA exigen la clave interna del backend
internal = [Depends(require_internal_key)]
app.include_router(optimize.router, prefix="/optimize", tags=["Optimización"], dependencies=internal)
app.include_router(predict.router,  prefix="/predict",  tags=["Predicción"],   dependencies=internal)

@app.get("/health")
def health():
    return {"status": "ok", "service": "ai-service"}