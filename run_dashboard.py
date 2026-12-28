#!/usr/bin/env python3
"""Single-command launcher for the PipePulse AI real-time diagnostic dashboard.

Usage:
    python run_dashboard.py                 # http://localhost:8000
    python run_dashboard.py --port 8080
"""

from __future__ import annotations

import argparse
import os
import sys
import warnings

ROOT = os.path.dirname(os.path.abspath(__file__))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

# Keep TensorFlow startup logs quiet and readable on the demo terminal.
os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "2")
warnings.filterwarnings("ignore", message=".*urllib3 v2 only supports OpenSSL.*")


def main() -> int:
    parser = argparse.ArgumentParser(description="PipePulse AI real-time diagnostic dashboard")
    parser.add_argument("--host", default="127.0.0.1", help="Bind address (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8000, help="Port (default: 8000)")
    args = parser.parse_args()

    try:
        import uvicorn
    except ImportError:
        print(
            "Missing dashboard dependencies.\n"
            "Install them with:  python -m pip install -r requirements_dashboard.txt"
        )
        return 1

    try:
        from dashboard.server import app
    except ImportError as exc:
        print(f"Could not import the dashboard server: {exc}")
        print("Make sure you run this script from the project root with the project environment.")
        return 1

    url_host = "localhost" if args.host in ("127.0.0.1", "0.0.0.0") else args.host
    print("=" * 68)
    print("  PipePulse AI  —  Structural Health Telemetry Dashboard")
    print(f"  URL       : http://{url_host}:{args.port}")
    print("  Stop      : Ctrl+C  (motor STOP is sent automatically)")
    print("=" * 68, flush=True)

    exit_code = 0
    try:
        # Uvicorn handles SIGINT/SIGTERM -> triggers the app lifespan shutdown,
        # which stops any active stream and sends/flushes STOP to the ESP32-S3.
        uvicorn.run(app, host=args.host, port=args.port, log_level="info")
    except KeyboardInterrupt:
        pass
    except SystemExit as exc:
        exit_code = int(exc.code) if isinstance(exc.code, int) else 0
    finally:
        # Belt-and-braces safety net if uvicorn exits without running lifespan shutdown.
        try:
            from dashboard import server as server_module

            manager = getattr(server_module.app.state, "manager", None)
            if manager is not None:
                manager.shutdown()
        except Exception:
            pass
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
