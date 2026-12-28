"""Background data sources, ring buffer, inference worker and telemetry frames.

Two mutually exclusive sources are supported:

- ``live``       — ESP32-S3 over USB serial at 921600 baud (``START <pwm>`` / ``STOP``)
- ``simulation`` — CSV replay from ``dataset/{normal,leak,blockage}/`` paced at 400 Hz

Both feed the exact same ring buffer, inference worker and WebSocket payload.
A dedicated inference worker thread owns all TensorFlow calls, so the asyncio event
loop is never blocked by model execution.
"""

from __future__ import annotations

import collections
import math
import os
import queue
import threading
import time
from typing import Any, Deque, Dict, List, Optional, Tuple

import numpy as np

BAUD_RATE = 921600
ADXL_SCALE_G = 0.00390625  # ADXL345 full-resolution: 1/256 g per LSB
DEFAULT_PWM = 200
WARMUP_S = 1.0          # motor spin-up transient skipped after START
SETTLE_S = 1.5          # USB-CDC settle time after opening the port (like live_predict.py)
READ_TIMEOUT_S = 0.15   # serial readline timeout; keeps stop() responsive
LIVE_TIMEOUT_S = 3.5    # watchdog: no serial line at all for this long -> error
DISPLAY_HP_ALPHA = 0.005  # EMA high-pass for display-only DC removal (tau ~ 0.5 s @ 400 Hz)
MAX_SNIPPET = 32        # max decimated waveform samples per WebSocket frame
HISTORY_LEN = 2000      # ~5 s of display samples kept for late/reconnecting clients
RATE_WINDOW = 400       # samples used for the measured sample-rate KPI (~1 s)
PORT_KEYWORDS = ("usbmodem", "usbserial", "slab", "wch")

# Indices into the 8-channel sensor vector
IDX_AZ_REF = 2
IDX_AZ_MEAS = 5
IDX_PIEZO_A = 6
IDX_PIEZO_B = 7

_ACTIVE_STATUSES = ("live", "simulation")


# --------------------------------------------------------------------------- #
# Discovery helpers
# --------------------------------------------------------------------------- #
def list_serial_ports() -> List[Dict[str, Any]]:
    """Auto-discover macOS USB serial ports used by ESP32-S3 boards."""
    try:
        import serial.tools.list_ports
    except Exception:
        return []

    found: List[Dict[str, Any]] = []
    try:
        for p in serial.tools.list_ports.comports():
            device = str(p.device or "")
            low = device.lower()
            if not any(key in low for key in PORT_KEYWORDS):
                continue
            found.append(
                {
                    "device": device,
                    "description": str(p.description or "USB Serial Device"),
                    "manufacturer": str(getattr(p, "manufacturer", "") or ""),
                    "hwid": str(getattr(p, "hwid", "") or ""),
                }
            )
    except Exception:
        return []
    return found


def _count_csv_rows(path: str) -> int:
    """Number of data rows (excluding header) in a CSV file."""
    try:
        with open(path, "rb") as fh:
            lines = sum(1 for line in fh if line.strip())
        return max(lines - 1, 0)
    except OSError:
        return 0


def scan_datasets(dataset_dir: str, classes: List[str], fs: float) -> Dict[str, List[Dict[str, Any]]]:
    """List all CSV recordings under dataset/<class>/ grouped by class."""
    grouped: Dict[str, List[Dict[str, Any]]] = {}
    for label in classes:
        items: List[Dict[str, Any]] = []
        folder = os.path.join(dataset_dir, label)
        if os.path.isdir(folder):
            for name in sorted(os.listdir(folder)):
                if not name.lower().endswith(".csv"):
                    continue
                abs_path = os.path.join(folder, name)
                if not os.path.isfile(abs_path):
                    continue
                rows = _count_csv_rows(abs_path)
                items.append(
                    {
                        "path": f"dataset/{label}/{name}",
                        "filename": name,
                        "label": label,
                        "rows": rows,
                        "duration_s": round(rows / float(fs), 2) if fs > 0 else 0.0,
                        "abs_path": abs_path,
                    }
                )
        grouped[label] = items
    return grouped


def resolve_dataset(
    csv_path: Optional[str], dataset_dir: str, classes: List[str], fs: float
) -> Dict[str, Any]:
    """Validate a requested CSV path against the dataset whitelist (no path traversal)."""
    if not csv_path or not isinstance(csv_path, str) or not csv_path.strip():
        raise ValueError("No dataset file selected. Pick a CSV recording to replay.")

    grouped = scan_datasets(dataset_dir, classes, fs)
    index: Dict[str, Dict[str, Any]] = {}
    for items in grouped.values():
        for item in items:
            index[item["path"]] = item
            index.setdefault(item["filename"], item)

    norm = csv_path.strip().replace("\\", "/")
    while norm.startswith("./"):
        norm = norm[2:]
    if norm not in index:
        prefixed = f"dataset/{norm}" if not norm.startswith("dataset/") else norm
        if prefixed in index:
            norm = prefixed

    if norm not in index:
        raise ValueError(
            "Unknown dataset file. Choose one of the CSV recordings listed under dataset/."
        )

    entry = dict(index[norm])
    base_real = os.path.realpath(dataset_dir)
    abs_real = os.path.realpath(entry["abs_path"])
    if not (abs_real == base_real or abs_real.startswith(base_real + os.sep)):
        raise ValueError("Invalid dataset path.")
    entry["abs_path"] = abs_real
    return entry


def load_dataset_csv(abs_path: str, sensor_cols: List[str]) -> Tuple[np.ndarray, np.ndarray]:
    """Load a 400 Hz recording into (signals[N,8] float32, temps[N] float32)."""
    import pandas as pd

    try:
        df = pd.read_csv(abs_path)
    except Exception as exc:
        raise ValueError(f"Could not read CSV: {exc}") from exc

    missing = [c for c in sensor_cols + ["temp_c"] if c not in df.columns]
    if missing:
        raise ValueError(f"CSV is missing required columns: {', '.join(missing)}")

    signals = df[sensor_cols].to_numpy(dtype=np.float32)
    temps = df["temp_c"].to_numpy(dtype=np.float32)
    if signals.ndim != 2 or signals.shape[0] == 0:
        raise ValueError("CSV contains no samples.")
    if not np.isfinite(signals).all():
        raise ValueError("CSV contains non-finite sensor values.")
    if not np.isfinite(temps).all():
        raise ValueError("CSV contains non-finite temperature values.")
    return signals, temps


# --------------------------------------------------------------------------- #
# Stream manager
# --------------------------------------------------------------------------- #
class StreamManager:
    """Owns the active data source, ring buffer, inference worker and telemetry state."""

    def __init__(self, engine: Any, dataset_dir: str) -> None:
        self.engine = engine
        self.dataset_dir = dataset_dir
        self._fs = float(engine.fs) if engine is not None else 400.0
        self._win_size = int(engine.window_size) if engine is not None else 400
        self._classes = list(engine.classes) if engine is not None else []
        self._step = max(1, self._win_size // 2)

        self._lock = threading.RLock()
        self._lifecycle = threading.RLock()
        self._serial_lock = threading.Lock()

        # Source / lifecycle
        self._thread: Optional[threading.Thread] = None
        self._stop_event: Optional[threading.Event] = None
        self._serial: Any = None
        self._shutdown_event = threading.Event()

        # Inference worker
        self._job_q: "queue.Queue[Any]" = queue.Queue(maxsize=2)
        self._infer_thread = threading.Thread(
            target=self._infer_loop, name="pipepulse-inference", daemon=True
        )
        self._infer_thread.start()

        # Session / telemetry state (guarded by self._lock)
        self._session_id = 0
        self._session_info: Optional[Dict[str, Any]] = None
        self._status = "idle"
        self._phase = "idle"
        self._message: Optional[str] = None

        self._ring: Deque[np.ndarray] = collections.deque(maxlen=self._win_size)
        self._temp_ring: Deque[float] = collections.deque(maxlen=self._win_size)
        self._samples_since_pred = 0
        self._enqueued_windows = 0

        self._seq = 0
        self._samples_total = 0
        self._window_count = 0
        self._history: Deque[Tuple[float, ...]] = collections.deque(maxlen=HISTORY_LEN)
        self._rate_times: Deque[float] = collections.deque(maxlen=RATE_WINDOW)
        self._rate = 0.0
        self._latest_temp: Optional[float] = None
        self._ema_dc: Optional[List[float]] = None
        self._t0: Optional[float] = None

        self._pred: Optional[Dict[str, Any]] = None
        self._pred_rev = 0
        self._kpi: Optional[Dict[str, float]] = None
        self._fft: Optional[Dict[str, Any]] = None
        self._cwt: Optional[Dict[str, Any]] = None
        self._fft_rev = 0

        # Telemetry WebSocket clients
        self._clients = 0

    # ------------------------------------------------------------ lifecycle
    def start(
        self,
        mode: str,
        port: Optional[str] = None,
        pwm: Optional[int] = DEFAULT_PWM,
        csv_path: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Start Live Serial or CSV Replay. Validates input before stopping any active stream."""
        if self.engine is None:
            raise RuntimeError("Model is not loaded. Check the server log and model files.")
        if self._shutdown_event.is_set():
            raise RuntimeError("Server is shutting down.")
        if mode not in ("live", "simulation"):
            raise ValueError("mode must be 'live' or 'simulation'.")

        try:
            pwm_int = int(DEFAULT_PWM if pwm is None else pwm)
        except (TypeError, ValueError):
            raise ValueError("PWM must be an integer between 0 and 255.")
        if not 0 <= pwm_int <= 255:
            raise ValueError("PWM must be between 0 and 255.")

        # Validate the source up-front so an invalid request never interrupts an active stream.
        entry: Optional[Dict[str, Any]] = None
        port_str: Optional[str] = None
        if mode == "live":
            port_str = (port or "").strip()
            if not port_str:
                raise ValueError(
                    "No serial port selected. Connect the ESP32-S3 and press Refresh, "
                    "or switch to CSV Simulation."
                )
            if not port_str.startswith("/"):
                raise ValueError("Serial port must be a device path, e.g. /dev/cu.usbmodem1101.")
        else:
            entry = resolve_dataset(csv_path, self.dataset_dir, self._classes, self._fs)
            if entry["rows"] < self._win_size:
                raise ValueError(
                    f"{entry['filename']} has {entry['rows']} samples; at least "
                    f"{self._win_size} are needed for a window."
                )

        with self._lifecycle:
            # Mutually exclusive sources: tear down any existing stream first.
            if self._thread is not None:
                self.stop("restart")

            ev = threading.Event()
            with self._lock:
                self._session_id += 1
                session = self._session_id
                self._stop_event = ev
                self._status = mode
                self._phase = "starting"
                self._message = None

                self._pred = None
                self._pred_rev += 1
                self._kpi = None
                self._fft = None
                self._cwt = None
                self._fft_rev += 1

                self._ring.clear()
                self._temp_ring.clear()
                self._samples_since_pred = 0
                self._enqueued_windows = 0
                self._seq = 0
                self._samples_total = 0
                self._window_count = 0
                self._history.clear()
                self._rate_times.clear()
                self._rate = 0.0
                self._latest_temp = None
                self._ema_dc = None
                self._t0 = None
                self._session_info = {
                    "id": session,
                    "mode": mode,
                    "source": port_str if mode == "live" else entry["path"],
                    "port": port_str if mode == "live" else None,
                    "pwm": pwm_int,
                    "ground_truth": entry["label"] if entry is not None else None,
                    "started_at": time.time(),
                }

            if self.engine is not None:
                self.engine.reset_stabilization(session)
            self._drain_jobs()

            if mode == "live":
                thread = threading.Thread(
                    target=self._run_live,
                    args=(session, ev, port_str, pwm_int),
                    name=f"pipepulse-live-{session}",
                    daemon=True,
                )
            else:
                thread = threading.Thread(
                    target=self._run_sim,
                    args=(session, ev, entry),
                    name=f"pipepulse-sim-{session}",
                    daemon=True,
                )
            with self._lock:
                self._thread = thread
            thread.start()

        return self.snapshot()

    def stop(self, reason: str = "operator") -> Dict[str, Any]:
        """Stop the active source. Guarantees STOP\\n is sent and flushed in live mode."""
        with self._lifecycle:
            with self._lock:
                ev = self._stop_event
                thread = self._thread
                ser = self._serial
            if ev is not None:
                ev.set()
            # Prompt STOP even if the reader thread is still blocked in readline().
            if ser is not None:
                self._send_stop(ser)
            if (
                thread is not None
                and thread.is_alive()
                and thread is not threading.current_thread()
            ):
                thread.join(timeout=3.0)
                # Safety net: never leave the motor running because a join timed out.
                self._send_stop(ser)
            self._drain_jobs()
            with self._lock:
                self._status = "idle"
                self._phase = "idle"
                self._message = None
                self._thread = None
                self._serial = None
            return self.snapshot()

    def shutdown(self) -> None:
        """Server shutdown hook: stop the stream (sending STOP) and join worker threads."""
        with self._lifecycle:
            self._shutdown_event.set()
            try:
                self.stop("shutdown")
            except Exception:
                pass
            try:
                self._job_q.put_nowait(None)
            except queue.Full:
                pass
            if self._infer_thread.is_alive() and self._infer_thread is not threading.current_thread():
                self._infer_thread.join(timeout=3.0)

    def is_active(self) -> bool:
        with self._lock:
            return self._status in _ACTIVE_STATUSES

    def _drain_jobs(self) -> None:
        while True:
            try:
                self._job_q.get_nowait()
            except queue.Empty:
                return

    # ---------------------------------------------------------- serial safety
    def _send_stop(self, ser: Any) -> bool:
        """Write and flush STOP\\n if the port is open. Safe to call from any thread."""
        if ser is None:
            return False
        try:
            if not getattr(ser, "is_open", False):
                return False
        except Exception:
            return False
        try:
            with self._serial_lock:
                ser.write(b"STOP\n")
                ser.flush()
            return True
        except Exception:
            return False

    def _set_error(self, session: int, message: str, send_stop: bool = True) -> None:
        with self._lock:
            if session != self._session_id or self._status == "idle":
                return
            self._status = "error"
            self._phase = "error"
            self._message = message
            if self._stop_event is not None:
                self._stop_event.set()
            ser = self._serial if send_stop else None
            self._rate = 0.0
        if ser is not None:
            self._send_stop(ser)

    # -------------------------------------------------------------- live mode
    def _run_live(self, session: int, stop: threading.Event, port: str, pwm: int) -> None:
        import serial

        ser = None
        try:
            try:
                ser = serial.Serial(port=port, baudrate=BAUD_RATE, timeout=READ_TIMEOUT_S)
            except Exception as exc:
                raise RuntimeError(f"Could not open serial port {port}: {exc}") from exc

            with self._lock:
                if session != self._session_id:
                    return
                self._serial = ser
                self._phase = "warming"

            # Let USB-CDC settle and discard boot chatter (interruptible).
            settle_end = time.monotonic() + SETTLE_S
            while time.monotonic() < settle_end and not stop.is_set():
                stop.wait(0.05)
            if stop.is_set():
                return

            try:
                ser.reset_input_buffer()
            except Exception:
                pass

            with self._serial_lock:
                ser.write(f"START {pwm}\n".encode("ascii"))
                ser.flush()

            started = time.monotonic()
            warmup_end = started + WARMUP_S  # skip the 1.0 s motor spin-up transient
            last_line_at = started
            warmup_done = False

            while not stop.is_set():
                raw = ser.readline()
                now = time.monotonic()
                if not raw:
                    if now - last_line_at > LIVE_TIMEOUT_S:
                        raise RuntimeError(
                            f"No telemetry from ESP32-S3 for {LIVE_TIMEOUT_S:.1f} s on {port}. "
                            "Check the USB cable and port."
                        )
                    continue
                last_line_at = now
                if now < warmup_end:
                    continue

                line = raw.decode("utf-8", errors="ignore").strip()
                if not line or line.startswith("#"):
                    continue
                parts = line.split(",")
                if len(parts) != 10:
                    continue
                try:
                    sample = np.array(
                        [
                            int(parts[1]) * ADXL_SCALE_G,
                            int(parts[2]) * ADXL_SCALE_G,
                            int(parts[3]) * ADXL_SCALE_G,
                            int(parts[4]) * ADXL_SCALE_G,
                            int(parts[5]) * ADXL_SCALE_G,
                            int(parts[6]) * ADXL_SCALE_G,
                            float(parts[7]),
                            float(parts[8]),
                        ],
                        dtype=np.float32,
                    )
                    temp_c = float(parts[9])
                except ValueError:
                    continue
                if not np.isfinite(sample).all() or not math.isfinite(temp_c):
                    continue

                if not warmup_done:
                    warmup_done = True
                    with self._lock:
                        if session != self._session_id:
                            return
                        self._phase = "streaming"
                        self._t0 = time.perf_counter()
                        self._rate_times.clear()

                self._ingest(session, sample, temp_c, time.perf_counter(), None)

        except Exception as exc:
            if not stop.is_set() and session == self._session_id:
                self._set_error(session, str(exc))
        finally:
            # Hardware safety: always send + flush STOP, then close the port.
            self._send_stop(ser)
            if ser is not None:
                try:
                    ser.close()
                except Exception:
                    pass
            with self._lock:
                if self._serial is ser:
                    self._serial = None

    # ------------------------------------------------------------ simulation
    def _run_sim(self, session: int, stop: threading.Event, entry: Dict[str, Any]) -> None:
        try:
            signals, temps = load_dataset_csv(entry["abs_path"], self.engine.sensor_cols)
            n = int(signals.shape[0])
            if n < self._win_size:
                raise RuntimeError(
                    f"{entry['filename']} has {n} samples; at least {self._win_size} are needed."
                )
            fs = float(self._fs)
            period = 1.0 / fs

            with self._lock:
                if session != self._session_id:
                    return
                self._phase = "streaming"
                self._t0 = time.perf_counter()
                self._rate_times.clear()

            idx = 0
            produced = 0
            next_due = time.perf_counter()
            while not stop.is_set():
                now = time.perf_counter()
                if now + 1e-6 >= next_due:
                    if now - next_due > 0.25:
                        # Resynchronise after a long OS stall instead of bursting.
                        next_due = now
                    sample = signals[idx]
                    temp_c = float(temps[idx])
                    idx += 1
                    if idx >= n:
                        idx = 0  # seamless loop
                    t_rel = produced / fs
                    produced += 1
                    self._ingest(session, sample, temp_c, time.perf_counter(), t_rel)
                    next_due += period
                else:
                    stop.wait(min(next_due - now, 0.05))
        except Exception as exc:
            if not stop.is_set() and session == self._session_id:
                self._set_error(session, str(exc), send_stop=False)

    # ---------------------------------------------------------------- ingest
    def _ingest(
        self,
        session: int,
        sample: np.ndarray,
        temp_c: float,
        now: float,
        t_rel: Optional[float],
    ) -> None:
        """Append one sample to the ring buffer (source thread) and maybe queue inference."""
        trigger: Optional[Tuple[int, np.ndarray, float, int]] = None
        with self._lock:
            if session != self._session_id:
                return
            if self._t0 is None:
                self._t0 = now

            self._ring.append(sample)
            self._temp_ring.append(temp_c)
            self._samples_total += 1
            self._samples_since_pred += 1
            self._seq += 1
            seq = self._seq
            self._latest_temp = temp_c

            # Measured sample rate over the recent arrival window
            rt = self._rate_times
            rt.append(now)
            if len(rt) >= 12:
                span = rt[-1] - rt[0]
                if span > 1e-6:
                    self._rate = (len(rt) - 1) / span

            # Display-only DC removal (EMA high-pass) for the scrolling waveforms
            vals = (
                float(sample[IDX_AZ_REF]),
                float(sample[IDX_AZ_MEAS]),
                float(sample[IDX_PIEZO_A]),
                float(sample[IDX_PIEZO_B]),
            )
            dc = self._ema_dc
            if dc is None:
                dc = [vals[0], vals[1], vals[2], vals[3]]
                self._ema_dc = dc
            else:
                for i in range(4):
                    dc[i] += DISPLAY_HP_ALPHA * (vals[i] - dc[i])

            tt = t_rel if t_rel is not None else (now - self._t0)
            self._history.append(
                (
                    seq,
                    round(tt, 4),
                    round(vals[0] - dc[0], 5),
                    round(vals[1] - dc[1], 5),
                    round(vals[2] - dc[2], 2),
                    round(vals[3] - dc[3], 2),
                )
            )

            # Inference cadence: every 200 new samples once a full 400-sample window exists
            if len(self._ring) == self._win_size and self._samples_since_pred >= self._step:
                self._samples_since_pred = 0
                window = np.array(self._ring, dtype=np.float32)
                if self._session_info is not None and self._session_info["mode"] == "simulation":
                    # Offline reference path: mean temperature over the window
                    temp_for_infer = float(
                        np.mean(
                            np.fromiter(
                                self._temp_ring, dtype=np.float32, count=len(self._temp_ring)
                            )
                        )
                    )
                else:
                    # Live reference path: latest DS18B20 reading
                    temp_for_infer = float(temp_c)
                self._enqueued_windows += 1
                trigger = (session, window, temp_for_infer, self._enqueued_windows)

        if trigger is not None:
            self._enqueue_job(trigger)

    def _enqueue_job(self, job: Tuple[int, np.ndarray, float, int]) -> None:
        try:
            self._job_q.put_nowait(job)
        except queue.Full:
            # Keep only the freshest windows; inference latency must never back up input.
            try:
                self._job_q.get_nowait()
            except queue.Empty:
                pass
            try:
                self._job_q.put_nowait(job)
            except queue.Full:
                pass

    # ------------------------------------------------------- inference worker
    def _infer_loop(self) -> None:
        """Dedicated worker thread: all TensorFlow calls happen here, off the event loop."""
        while not self._shutdown_event.is_set():
            try:
                job = self._job_q.get(timeout=0.1)
            except queue.Empty:
                continue
            if job is None:
                break
            session, window, temp_c, win_idx = job

            with self._lock:
                if session != self._session_id or self._status not in _ACTIVE_STATUSES:
                    continue
                if self._stop_event is not None and self._stop_event.is_set():
                    continue

            try:
                result = self.engine.infer(window, temp_c, session_id=session)
            except Exception as exc:
                self._set_error(session, f"Inference failed: {type(exc).__name__}: {exc}")
                continue

            wall = time.time()
            feats = result.pop("features")
            prediction = {
                "label": result["label"],
                "raw_label": result["raw_label"],
                "confidence": round(float(result["confidence"]), 5),
                "raw_confidence": round(float(result["raw_confidence"]), 5),
                "probs": result["probs"],
                "recent_raw": list(result["recent_raw"]),
                "stabilized": bool(result["stabilized"]),
                "window_index": int(win_idx),
                "temp_c": round(float(result["temp_c"]), 2),
                "ts": wall,
            }
            kpi = {
                "rms_ref_g": round(float(feats["rms_ref_g"]), 5),
                "rms_meas_g": round(float(feats["rms_meas_g"]), 5),
                "transmission_pct": round(float(feats["transmission_pct"]), 2),
            }
            fft = self.engine.spectrum_payload(feats)
            fft["window_index"] = int(win_idx)
            fft["ts"] = wall

            cwt = self.engine.cwt_payload(feats) if hasattr(self.engine, "cwt_payload") else None
            if cwt is not None:
                cwt["window_index"] = int(win_idx)
                cwt["ts"] = wall

            with self._lock:
                if session != self._session_id:
                    continue
                self._pred = prediction
                self._pred_rev += 1
                self._kpi = kpi
                self._fft = fft
                self._cwt = cwt
                self._fft_rev += 1
                self._window_count = int(win_idx)

    # ----------------------------------------------------------- snapshots
    def _session_public(self, active: bool) -> Optional[Dict[str, Any]]:
        if self._session_info is None:
            return None
        info = dict(self._session_info)
        info["active"] = bool(active)
        return info

    def snapshot(self) -> Dict[str, Any]:
        """Compact state for REST responses (no waveform/spectrum payloads)."""
        with self._lock:
            active = self._status in _ACTIVE_STATUSES
            pred = None
            if self._pred is not None:
                pred = dict(self._pred)
                pred["probs"] = dict(pred["probs"])
                pred["recent_raw"] = list(pred["recent_raw"])
            return {
                "status": self._status,
                "phase": self._phase,
                "message": self._message,
                "session": self._session_public(active),
                "rate_hz": round(self._rate, 1) if self._phase == "streaming" else 0.0,
                "temp_c": round(self._latest_temp, 2) if self._latest_temp is not None else None,
                "samples_total": self._samples_total,
                "window_count": self._window_count,
                "kpi": dict(self._kpi) if self._kpi is not None else None,
                "latest_prediction": pred,
                "clients": self._clients,
            }

    def next_frame(
        self,
        cursor: Optional[Tuple[int, int, int, int]],
    ) -> Tuple[Dict[str, Any], Tuple[int, int, int, int]]:
        """Build the next WebSocket telemetry frame for a client cursor.

        ``cursor`` = (session_id, last_seq, prediction_rev, fft_rev). The returned
        cursor must be passed back on the next call. Non-blocking and fast: it only
        copies bounded buffers under a short lock.
        """
        with self._lock:
            if cursor is None:
                cur_session, last_seq, pred_rev, fft_rev = -1, 0, -1, -1
            else:
                cur_session, last_seq, pred_rev, fft_rev = cursor

            if cur_session != self._session_id or last_seq > self._seq:
                last_seq = 0
            if cur_session != self._session_id:
                pred_rev = -1
                fft_rev = -1

            entries = [e for e in self._history if e[0] > last_seq]
            wave_reset = False
            if entries:
                if last_seq > 0 and entries[0][0] > last_seq + 1:
                    wave_reset = True
                if len(entries) > MAX_SNIPPET:
                    stride = int(math.ceil(len(entries) / float(MAX_SNIPPET)))
                    dec = entries[::stride]
                    if dec[-1][0] != entries[-1][0]:
                        dec.append(entries[-1])
                    entries = dec

            active = self._status in _ACTIVE_STATUSES
            frame: Dict[str, Any] = {
                "type": "telemetry",
                "ts": time.time(),
                "status": self._status,
                "phase": self._phase,
                "message": self._message,
                "session": self._session_public(active),
                "rate_hz": round(self._rate, 1) if self._phase == "streaming" else 0.0,
                "temp_c": round(self._latest_temp, 2) if self._latest_temp is not None else None,
                "samples_total": self._samples_total,
                "window_count": self._window_count,
                "samples": [list(e) for e in entries],
                "wave_reset": wave_reset,
                "kpi": dict(self._kpi) if self._kpi is not None else None,
            }
            if self._pred_rev != pred_rev:
                if self._pred is None:
                    frame["prediction"] = None
                else:
                    p = dict(self._pred)
                    p["probs"] = dict(p["probs"])
                    p["recent_raw"] = list(p["recent_raw"])
                    frame["prediction"] = p
            if self._fft_rev != fft_rev:
                frame["fft"] = dict(self._fft) if self._fft is not None else None
                frame["cwt"] = dict(self._cwt) if self._cwt is not None else None

            new_cursor = (self._session_id, self._seq, self._pred_rev, self._fft_rev)
            return frame, new_cursor

    # -------------------------------------------------------------- clients
    def add_client(self) -> int:
        with self._lock:
            self._clients += 1
            return self._clients

    def remove_client(self) -> int:
        with self._lock:
            self._clients = max(0, self._clients - 1)
            return self._clients

    def client_count(self) -> int:
        with self._lock:
            return self._clients