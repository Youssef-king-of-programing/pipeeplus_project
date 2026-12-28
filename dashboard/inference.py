"""Inference, preprocessing and signal-feature extraction for PipePulse AI.

The preprocessing implemented here mirrors ``live_predict.py`` / ``train_model.ipynb``
exactly:

1. Per-window DC offset removal       ``win - mean(win, axis=0)``
2. DWT soft-threshold denoising       ``dwt_denoise_window(win, wavelet, level)``
3. Channel scaling                    ``win / channel_stds``
4. Temperature scaling                ``(temp_c - temp_center) / temp_scale``
5. Majority-vote stabilisation over the last 3 raw predictions
6. Real-time signal metrics (RMS energies, transmission ratio, FFT & CWT scalogram)
"""

from __future__ import annotations

import collections
import json
import os
import threading
from typing import Any, Deque, Dict, List, Optional, Tuple

import numpy as np
import pywt

ADXL_SCALE_G = 0.00390625  # ADXL345 full-resolution: 1/256 g per LSB

# Display / feature constants
FFT_MAX_HZ = 200.0
LOW_BAND_HZ = (15.0, 35.0)     # structural resonance / blockage-damping band
HIGH_BAND_HZ = (100.0, 200.0)  # leak turbulence / hissing band
VOTE_WINDOW = 3

# CWT Scalogram constants (matches test_cwt.py cmor1.5-1.0 setup)
CWT_WAVELET = "cmor1.5-1.0"
CWT_MIN_HZ = 10.0
CWT_MAX_HZ = 195.0
CWT_NUM_FREQS = 32
CWT_TIME_BINS = 80

# Indices into the 8-channel sensor vector (see models/model_config.json)
IDX_AZ_REF = 2
IDX_AZ_MEAS = 5
IDX_PIEZO_A = 6
IDX_PIEZO_B = 7


def dwt_denoise_window(window: np.ndarray, wavelet: str = "db4", level: int = 3) -> np.ndarray:
    """Apply DWT soft-threshold denoising channel-wise after DC removal."""
    n_samples, n_channels = window.shape
    cleaned = np.empty_like(window, dtype=np.float32)

    for ch in range(n_channels):
        sig = window[:, ch]
        coeffs = pywt.wavedec(sig, wavelet, level=level)
        sigma = np.median(np.abs(coeffs[-1])) / 0.6745
        if sigma > 1e-8:
            thresh = sigma * np.sqrt(2.0 * np.log(n_samples))
            coeffs = [coeffs[0]] + [
                pywt.threshold(c, thresh, mode="soft") for c in coeffs[1:]
            ]
        rec = pywt.waverec(coeffs, wavelet)
        cleaned[:, ch] = rec[:n_samples]

    return cleaned


class InferenceEngine:
    """Loads the Keras 1D CNN once and runs thread-safe window inference."""

    def __init__(self, model_path: str, config_path: str) -> None:
        # Imported lazily so non-inference modules (and tooling) stay importable.
        os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "2")
        import tensorflow as tf  # noqa: WPS433 (deliberate lazy import)

        if not os.path.exists(config_path):
            raise FileNotFoundError(f"Model config not found: {config_path}")
        if not os.path.exists(model_path):
            raise FileNotFoundError(f"Model file not found: {model_path}")

        with open(config_path, "r", encoding="utf-8") as fh:
            cfg = json.load(fh)

        self.config: Dict[str, Any] = cfg
        self.classes: List[str] = list(cfg["classes"])
        self.sensor_cols: List[str] = list(cfg["sensor_cols"])
        self.fs: int = int(cfg["fs"])
        self.window_size: int = int(cfg["window_size"])
        self.step: int = self.window_size // 2  # predict twice per window (0.5 s cadence)
        self.channel_stds: np.ndarray = np.asarray(cfg["channel_stds"], dtype=np.float32)
        self.temp_center: float = float(cfg["temp_center"])
        self.temp_scale: float = float(cfg["temp_scale"])
        self.dwt_wavelet: Optional[str] = cfg.get("dwt_wavelet", "db4")
        self.dwt_level: int = int(cfg.get("dwt_level", 3))

        if self.channel_stds.shape != (len(self.sensor_cols),):
            raise ValueError("channel_stds length does not match sensor_cols")

        self._class_index = {name: i for i, name in enumerate(self.classes)}

        # Load without compiling training losses/metrics — faster and avoids
        # custom-object issues on competition day.
        self.model = tf.keras.models.load_model(model_path, compile=False)
        self._validate_model()

        # FFT helpers (single-sided amplitude spectrum over 0..200 Hz)
        self._fft_freqs = np.fft.rfftfreq(self.window_size, d=1.0 / self.fs)[: int(FFT_MAX_HZ) + 1]
        self._hann = np.hanning(self.window_size).astype(np.float32)
        self._hann_sum = float(np.sum(self._hann))

        # CWT Scalogram helpers (32 frequencies over 10..195 Hz, 80 time slices per 1s window)
        self._cwt_wavelet = CWT_WAVELET
        self._cwt_freqs = np.linspace(CWT_MIN_HZ, CWT_MAX_HZ, CWT_NUM_FREQS, dtype=np.float32)
        self._cwt_scales = pywt.frequency2scale(self._cwt_wavelet, self._cwt_freqs / self.fs)
        self._cwt_time_step = max(1, self.window_size // CWT_TIME_BINS)
        self._cwt_times = np.round(
            np.arange(0, self.window_size, self._cwt_time_step) / self.fs, 3
        )

        # Majority-vote state, scoped by stream session id to avoid cross-session races.
        self._vote_lock = threading.Lock()
        self._votes: Deque[str] = collections.deque(maxlen=VOTE_WINDOW)
        self._vote_session: Optional[int] = None

    # ------------------------------------------------------------------ model
    def _validate_model(self) -> None:
        in_names = {t.name.split(":")[0] for t in self.model.inputs}
        expected = {"vibration_input", "temp_input"}
        if not expected.issubset(in_names):
            raise ValueError(
                f"Unexpected model inputs {sorted(in_names)}; expected {sorted(expected)}"
            )
        out_shape = self.model.outputs[0].shape
        if out_shape[-1] is not None and int(out_shape[-1]) != len(self.classes):
            raise ValueError("Model output dimension does not match number of classes")

    def preprocess(self, raw_window: np.ndarray, temp_c: float) -> Tuple[np.ndarray, np.float32]:
        """Steps 1-4 of the reference preprocessing pipeline."""
        win = np.asarray(raw_window, dtype=np.float32)
        if win.shape != (self.window_size, len(self.sensor_cols)):
            raise ValueError(
                f"Expected window of shape ({self.window_size}, {len(self.sensor_cols)}), "
                f"got {win.shape}"
            )
        # 1. Per-window DC offset removal (gravity + Piezo Vbias)
        win = win - np.mean(win, axis=0, keepdims=True)
        # 2. DWT soft-threshold denoising (matches train_model.ipynb)
        if self.dwt_wavelet and self.dwt_level > 0:
            win = dwt_denoise_window(win, wavelet=self.dwt_wavelet, level=self.dwt_level)
        # 3. Divide by training channel standard deviations
        win = win / self.channel_stds
        # 4. Scale temperature
        temp_scaled = np.float32((float(temp_c) - self.temp_center) / self.temp_scale)
        return win, temp_scaled

    def _forward(self, win_scaled: np.ndarray, temp_scaled: np.float32) -> np.ndarray:
        """Direct Keras call (faster than model.predict for single windows)."""
        probs = self.model(
            {
                "vibration_input": win_scaled[np.newaxis, ...],
                "temp_input": np.array([[temp_scaled]], dtype=np.float32),
            },
            training=False,
        )
        return np.asarray(probs, dtype=np.float64).reshape(-1)

    # --------------------------------------------------------------- voting
    def reset_stabilization(self, session_id: Optional[int] = None) -> None:
        with self._vote_lock:
            self._votes.clear()
            self._vote_session = session_id

    def _stabilize(self, raw_label: str, probs: np.ndarray, session_id: int) -> Tuple[str, List[str]]:
        """Step 5: majority vote over the last 3 raw predictions (Counter semantics)."""
        with self._vote_lock:
            if self._vote_session != session_id:
                self._votes.clear()
                self._vote_session = session_id
            self._votes.append(raw_label)
            votes = list(self._votes)
        stable_label = collections.Counter(votes).most_common(1)[0][0]
        return stable_label, votes

    # -------------------------------------------------------------- features
    def compute_features(self, raw_window: np.ndarray) -> Dict[str, Any]:
        """RMS vibration energies, transmission ratio, single-sided FFT and CWT scalogram."""
        win = np.asarray(raw_window, dtype=np.float32)
        dc = win - np.mean(win, axis=0, keepdims=True)

        # RMS vibration energy per accelerometer (3-axis vector magnitude RMS, in g)
        ref_xyz = dc[:, 0:3]
        meas_xyz = dc[:, 3:6]
        rms_ref = float(np.sqrt(np.mean(np.sum(ref_xyz * ref_xyz, axis=1))))
        rms_meas = float(np.sqrt(np.mean(np.sum(meas_xyz * meas_xyz, axis=1))))
        transmission = float(100.0 * rms_meas / rms_ref) if rms_ref > 1e-9 else 0.0

        # Single-sided amplitude spectrum (Hann-windowed, coherent-gain normalised)
        piezo_b = dc[:, IDX_PIEZO_B] * self._hann
        az_meas = dc[:, IDX_AZ_MEAS] * self._hann
        scale = 2.0 / self._hann_sum if self._hann_sum > 0 else 0.0
        piezo_amp = np.abs(np.fft.rfft(piezo_b))[: len(self._fft_freqs)] * scale
        az_amp = np.abs(np.fft.rfft(az_meas))[: len(self._fft_freqs)] * scale
        piezo_amp[0] = 0.0
        az_amp[0] = 0.0

        # Continuous Wavelet Transform (CWT) magnitude scalogram on piezo_b
        cwt_coeffs, _ = pywt.cwt(
            dc[:, IDX_PIEZO_B],
            self._cwt_scales,
            self._cwt_wavelet,
            sampling_period=1.0 / self.fs,
        )
        cwt_mag = np.abs(cwt_coeffs)[:, :: self._cwt_time_step].astype(np.float32)

        freqs = self._fft_freqs
        return {
            "rms_ref_g": rms_ref,
            "rms_meas_g": rms_meas,
            "transmission_pct": transmission,
            "freqs": freqs,
            "piezo_b_amp": piezo_amp,
            "az_b_amp": az_amp,
            "bands": self._band_summary(freqs, piezo_amp, az_amp),
            "cwt_freqs": self._cwt_freqs,
            "cwt_times": self._cwt_times,
            "cwt_piezo_b": cwt_mag,
        }

    @staticmethod
    def _band_summary(freqs: np.ndarray, piezo_amp: np.ndarray, az_amp: np.ndarray) -> Dict[str, Any]:
        """Energy shares in the low (blockage) and high (leak) bands + spectral peaks."""

        def shares(amp: np.ndarray) -> Tuple[float, float, float, float]:
            power = amp[1:] ** 2
            total = float(np.sum(power))
            if total <= 1e-18:
                return 0.0, 0.0, 0.0, 0.0
            f = freqs[1:]
            low_mask = (f >= LOW_BAND_HZ[0]) & (f <= LOW_BAND_HZ[1])
            high_mask = (f >= HIGH_BAND_HZ[0]) & (f <= HIGH_BAND_HZ[1])
            low_pct = float(100.0 * np.sum(power[low_mask]) / total)
            high_pct = float(100.0 * np.sum(power[high_mask]) / total)
            peak_i = int(np.argmax(amp[1:])) + 1
            return low_pct, high_pct, float(freqs[peak_i]), float(amp[peak_i])

        p_low, p_high, p_peak_hz, p_peak_amp = shares(piezo_amp)
        a_low, a_high, a_peak_hz, a_peak_amp = shares(az_amp)
        return {
            "low_hz": list(LOW_BAND_HZ),
            "high_hz": list(HIGH_BAND_HZ),
            "piezo_low_pct": round(p_low, 2),
            "piezo_high_pct": round(p_high, 2),
            "az_low_pct": round(a_low, 2),
            "az_high_pct": round(a_high, 2),
            "piezo_peak_hz": round(p_peak_hz, 1),
            "piezo_peak_amp": round(p_peak_amp, 2),
            "az_peak_hz": round(a_peak_hz, 1),
            "az_peak_amp": round(a_peak_amp, 5),
        }

    def spectrum_payload(self, features: Dict[str, Any]) -> Dict[str, Any]:
        """JSON-friendly spectrum for WebSocket transport (0-200 Hz, 1 Hz bins)."""
        freqs = features["freqs"]
        return {
            "freqs": [int(round(float(f))) for f in freqs],
            "piezo_b": [round(float(v), 2) for v in features["piezo_b_amp"]],
            "az_b": [round(float(v), 5) for v in features["az_b_amp"]],
            "bands": features["bands"],
        }

    def cwt_payload(self, features: Dict[str, Any]) -> Dict[str, Any]:
        """JSON-friendly 2D CWT scalogram (32 freq bins x 80 time bins) for WebSocket transport."""
        mat = features["cwt_piezo_b"]
        return {
            "wavelet": self._cwt_wavelet,
            "freqs": [round(float(f), 1) for f in features["cwt_freqs"]],
            "times": [round(float(t), 3) for t in features["cwt_times"]],
            "piezo_b": [[round(float(v), 1) for v in row] for row in mat],
            "max_val": round(float(np.max(mat)), 1) if mat.size > 0 else 0.0,
        }

    # ------------------------------------------------------------------ main
    def infer(self, raw_window: np.ndarray, temp_c: float, session_id: int = 0) -> Dict[str, Any]:
        """Full per-window inference + metrics. Thread-safe for sequential callers."""
        win_scaled, temp_scaled = self.preprocess(raw_window, temp_c)
        probs = self._forward(win_scaled, temp_scaled)
        raw_idx = int(np.argmax(probs))
        raw_label = self.classes[raw_idx]
        raw_confidence = float(probs[raw_idx])

        stable_label, votes = self._stabilize(raw_label, probs, session_id)
        stable_idx = self._class_index[stable_label]
        confidence = float(probs[stable_idx])

        features = self.compute_features(raw_window)
        prob_map = {name: round(float(p), 6) for name, p in zip(self.classes, probs)}
        return {
            "label": stable_label,
            "raw_label": raw_label,
            "confidence": confidence,
            "raw_confidence": raw_confidence,
            "probs": prob_map,
            "recent_raw": votes,
            "stabilized": stable_label == raw_label,
            "temp_c": float(temp_c),
            "features": features,
        }