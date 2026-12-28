"""FastAPI server for the PipePulse AI real-time diagnostic dashboard.

Endpoints
---------
GET  /                    dashboard UI (dashboard/static/index.html)
GET  /api/status          model + stream + active mode
GET  /api/ports           auto-discovered ESP32 USB serial ports
GET  /api/datasets        CSV recordings grouped by class
POST /api/start           {mode, port, pwm, csv_path}
POST /api/stop            stop stream + send/flush STOP on live hardware
WS   /ws/telemetry        ~20 Hz telemetry frames (waveforms, verdict, KPIs, FFT)
"""

from __future__ import annotations

import asyncio
import atexit
import contextlib
import logging
import os
import time
from contextlib import asynccontextmanager
from typing import Any, Dict, Optional, Tuple

from fastapi import FastAPI, HTTPException, Request, WebSocket
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

try:  # Python 3.8+
    from typing import Literal
except ImportError:  # pragma: no cover
    Literal = str  # type: ignore

from . import __version__
from .inference import InferenceEngine
from .stream_manager import (
    ADXL_SCALE_G,
    BAUD_RATE,
    DEFAULT_PWM,
    StreamManager,
    list_serial_ports,
    resolve_dataset,
    scan_datasets,
)

logger = logging.getLogger("pipepulse.server")

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODEL_PATH = os.path.join(BASE_DIR, "models", "pipepulse_model.keras")
CONFIG_PATH = os.path.join(BASE_DIR, "models", "model_config.json")
DATASET_DIR = os.path.join(BASE_DIR, "dataset")
STATIC_DIR = os.path.join(BASE_DIR, "dashboard", "static")
INDEX_PATH = os.path.join(STATIC_DIR, "index.html")

WS_INTERVAL_S = 1.0 / 20.0   # 20 Hz telemetry pushes
DISCONNECT_GRACE_S = 1.0     # short grace period so a page refresh can reconnect


class StartRequest(BaseModel):
    mode: Literal["live", "simulation"]
    port: Optional[str] = None
    pwm: int = Field(default=DEFAULT_PWM, ge=0, le=255)
    csv_path: Optional[str] = None


# --------------------------------------------------------------------------- #
# WebSocket helpers
# --------------------------------------------------------------------------- #
async def _ws_receiver(websocket: WebSocket) -> None:
    """Resolve when the client disconnects (incoming client messages are ignored)."""
    while True:
        message = await websocket.receive()
        if message.get("type") == "websocket.disconnect":
            return


async def telemetry_ws(websocket: WebSocket) -> None:
    manager: Optional[StreamManager] = getattr(websocket.app.state, "manager", None)
    await websocket.accept()
    if manager is None:
        await websocket.close(code=1011)
        return

    manager.add_client()
    cursor: Optional[Tuple[int, int, int, int]] = None
    recv_task = asyncio.create_task(_ws_receiver(websocket))
    loop = asyncio.get_running_loop()
    try:
        while not recv_task.done():
            tick = loop.time()
            frame, cursor = manager.next_frame(cursor)
            await websocket.send_json(frame)
            remaining = WS_INTERVAL_S - (loop.time() - tick)
            if remaining > 0:
                # Wake immediately if the client disconnects, otherwise wait one tick.
                await asyncio.wait({recv_task}, timeout=remaining)
    except asyncio.CancelledError:
        raise
    except Exception as exc:  # includes WebSocketDisconnect / ClientDisconnected
        logger.debug("Telemetry socket closed: %s", exc)
    finally:
        recv_task.cancel()
        with contextlib.suppress(BaseException):
            await recv_task
        manager.remove_client()
        # Hardware safety: last viewer gone -> stop the stream (sends STOP in live mode).
        # A short grace period lets a refreshing browser reconnect without killing the run.
        if manager.client_count() == 0 and manager.is_active():
            try:
                await asyncio.sleep(DISCONNECT_GRACE_S)
                if manager.client_count() == 0 and manager.is_active():
                    await run_in_threadpool(manager.stop, "client disconnected")
            except asyncio.CancelledError:
                # Server shutdown: the lifespan hook stops the manager and sends STOP.
                pass
            except Exception:
                logger.exception("Error stopping stream after client disconnect")


# --------------------------------------------------------------------------- #
# App factory
# --------------------------------------------------------------------------- #
def create_app() -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        engine: Optional[InferenceEngine] = None
        model_error: Optional[str] = None
        try:
            engine = await run_in_threadpool(InferenceEngine, MODEL_PATH, CONFIG_PATH)
            logger.info("Model loaded: %s classes=%s", MODEL_PATH, engine.classes)
        except Exception as exc:  # keep the server up and report the failure via /api/status
            model_error = f"{type(exc).__name__}: {exc}"
            logger.error("Model failed to load: %s", model_error)

        manager = StreamManager(engine, DATASET_DIR)
        app.state.engine = engine
        app.state.manager = manager
        app.state.model_error = model_error
        app.state.started_at = time.time()
        atexit.register(manager.shutdown)
        try:
            yield
        finally:
            with contextlib.suppress(Exception):
                atexit.unregister(manager.shutdown)
            await run_in_threadpool(manager.shutdown)
            logger.info("Stream manager shut down")

    app = FastAPI(
        title="PipePulse AI Dashboard",
        description="Real-time diagnostics for the ESP32-S3 + 1D CNN pipe monitoring system.",
        version=__version__,
        lifespan=lifespan,
    )

    # ------------------------------------------------------------- static UI
    if os.path.isdir(STATIC_DIR):
        app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

    @app.get("/", include_in_schema=False)
    async def index() -> FileResponse:
        if not os.path.isfile(INDEX_PATH):
            raise HTTPException(status_code=500, detail="Dashboard UI files are missing.")
        return FileResponse(
            INDEX_PATH, media_type="text/html", headers={"Cache-Control": "no-cache"}
        )

    # ---------------------------------------------------------------- status
    def _require_manager(request: Request) -> StreamManager:
        manager: Optional[StreamManager] = getattr(request.app.state, "manager", None)
        if manager is None:
            raise HTTPException(status_code=503, detail="Stream manager is not ready.")
        return manager

    @app.get("/api/status")
    def api_status(request: Request) -> Dict[str, Any]:
        manager = _require_manager(request)
        engine: Optional[InferenceEngine] = getattr(request.app.state, "engine", None)
        model_error = getattr(request.app.state, "model_error", None)
        stream = manager.snapshot()
        active_mode = stream["session"]["mode"] if stream["session"] and stream["session"]["active"] else None
        return {
            "app": "PipePulse AI",
            "version": __version__,
            "model_loaded": engine is not None,
            "model_error": model_error,
            "model_path": "models/pipepulse_model.keras",
            "classes": list(engine.classes) if engine is not None else [],
            "sensor_cols": list(engine.sensor_cols) if engine is not None else [],
            "fs": engine.fs if engine is not None else 400,
            "window_size": engine.window_size if engine is not None else 400,
            "step": engine.step if engine is not None else 200,
            "vote_window": 3,
            "default_pwm": DEFAULT_PWM,
            "pwm_range": [0, 255],
            "adxl_scale_g": ADXL_SCALE_G,
            "baud_rate": BAUD_RATE,
            "fft": {"max_hz": 200, "resolution_hz": 1, "window": "hann", "low_band_hz": [15, 35], "high_band_hz": [100, 200]},
            "active_mode": active_mode,
            "stream": stream,
            "server_time": time.time(),
        }

    # ----------------------------------------------------------------- ports
    @app.get("/api/ports")
    def api_ports() -> Dict[str, Any]:
        return {"ports": list_serial_ports()}

    # -------------------------------------------------------------- datasets
    @app.get("/api/datasets")
    def api_datasets(request: Request) -> Dict[str, Any]:
        manager = _require_manager(request)
        classes = list(manager.engine.classes) if manager.engine is not None else []
        fs = float(manager.engine.fs) if manager.engine is not None else 400.0
        grouped = scan_datasets(DATASET_DIR, classes, fs)
        public = {
            label: [
                {k: item[k] for k in ("path", "filename", "label", "rows", "duration_s")}
                for item in items
            ]
            for label, items in grouped.items()
        }
        return {"classes": classes, "datasets": public}

    # ----------------------------------------------------------- start / stop
    @app.post("/api/start")
    async def api_start(payload: StartRequest, request: Request) -> Dict[str, Any]:
        manager = _require_manager(request)
        if getattr(request.app.state, "engine", None) is None:
            detail = getattr(request.app.state, "model_error", None) or "Model is not loaded."
            raise HTTPException(status_code=503, detail=f"Model is not loaded: {detail}")

        # Light validation on the event loop; the actual start/stop runs in a worker thread.
        if payload.mode == "simulation":
            try:
                resolve_dataset(payload.csv_path, DATASET_DIR, manager.engine.classes, manager.engine.fs)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc))

        try:
            snapshot = await run_in_threadpool(
                manager.start, payload.mode, payload.port, payload.pwm, payload.csv_path
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc))
        return {"ok": True, "stream": snapshot}

    @app.post("/api/stop")
    async def api_stop(request: Request) -> Dict[str, Any]:
        manager = _require_manager(request)
        snapshot = await run_in_threadpool(manager.stop, "operator")
        return {"ok": True, "stream": snapshot}

    # ------------------------------------------------------------- websocket
    app.add_api_websocket_route("/ws/telemetry", telemetry_ws)

    return app


app = create_app()
