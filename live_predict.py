import argparse
import collections
import json
import os
import sys
import time
import numpy as np
import pandas as pd
import tensorflow as tf

BAUD_RATE = 921600
ADXL_SCALE_G = 0.00390625  # ADXL345 full-res: 1/256 g per LSB

MODEL_PATH = os.path.join("models", "pipepulse_model.keras")
CONFIG_PATH = os.path.join("models", "model_config.json")


def load_artifacts():
    if not os.path.exists(MODEL_PATH) or not os.path.exists(CONFIG_PATH):
        print("Error: Model or config not found. Run train_model.ipynb first.")
        sys.exit(1)

    with open(CONFIG_PATH, "r") as f:
        cfg = json.load(f)

    print(f"Loading model from {MODEL_PATH}...")
    model = tf.keras.models.load_model(MODEL_PATH)
    return model, cfg


def predict_window(model, cfg, raw_window: np.ndarray, temp_c: float):
    """Apply the exact preprocessing from train_model.ipynb and run inference."""
    # 1. Remove per-window DC offset (gravity + Piezo Vbias)
    win = raw_window.astype(np.float32)
    win = win - np.mean(win, axis=0, keepdims=True)

    # 2. Divide by training channel standard deviations
    stds = np.array(cfg["channel_stds"], dtype=np.float32)
    win = win / stds

    # 3. Scale temperature
    temp_scaled = (float(temp_c) - cfg["temp_center"]) / cfg["temp_scale"]

    probs = model.predict(
        {
            "vibration_input": win[np.newaxis, ...],
            "temp_input": np.array([[temp_scaled]], dtype=np.float32),
        },
        verbose=0,
    )[0]

    idx = int(np.argmax(probs))
    return cfg["classes"][idx], float(probs[idx]), probs


def format_prediction(label: str, conf: float, probs, classes, temp_c: float):
    bar_len = int(round(conf * 20))
    bar = "#" * bar_len + "-" * (20 - bar_len)
    breakdown = " | ".join(f"{c}:{p*100:5.1f}%" for c, p in zip(classes, probs))
    return f"[{label.upper():8s}] [{bar}] {conf*100:5.1f}%  |  Temp: {temp_c:4.1f}°C  |  {breakdown}"


def run_csv_test(model, cfg, csv_path: str):
    """Offline test mode (no hardware required)."""
    if not os.path.exists(csv_path):
        print(f"File not found: {csv_path}")
        sys.exit(1)

    df = pd.read_csv(csv_path)
    signals = df[cfg["sensor_cols"]].to_numpy(dtype=np.float32)
    temps = df["temp_c"].to_numpy(dtype=np.float32)

    win_size = cfg["window_size"]
    step = win_size // 2
    recent_preds = collections.deque(maxlen=3)

    print(f"\n--- Offline Simulation Test: {csv_path} ---")
    for i, start in enumerate(range(0, len(signals) - win_size + 1, step), start=1):
        win = signals[start : start + win_size]
        temp_val = float(np.mean(temps[start : start + win_size]))
        label, conf, probs = predict_window(model, cfg, win, temp_val)
        recent_preds.append(label)
        stable_label = collections.Counter(recent_preds).most_common(1)[0][0]
        print(f"Win {i:02d} -> {format_prediction(stable_label, conf, probs, cfg['classes'], temp_val)}")


def find_esp32_port():
    import serial.tools.list_ports

    ports = list(serial.tools.list_ports.comports())
    candidates = [
        p.device for p in ports
        if any(k in p.device.lower() for k in ["usbmodem", "usbserial", "slab", "wch"])
    ]
    if len(candidates) == 1:
        return candidates[0]
    if not ports:
        print("No serial ports found. Connect the ESP32-S3 or use --test-csv.")
        sys.exit(1)

    print("Available serial ports:")
    for i, p in enumerate(ports):
        print(f"  [{i}] {p.device} - {p.description}")
    idx = int(input("Select port number: ").strip())
    return ports[idx].device


def run_live_serial(model, cfg, pwm: int, port: str = None):
    """Live inference directly from ESP32-S3 over USB."""
    import serial

    port = port or find_esp32_port()
    win_size = cfg["window_size"]
    step = win_size // 2  # Predict every 0.5 seconds (200 new samples)

    buffer = collections.deque(maxlen=win_size)
    recent_preds = collections.deque(maxlen=3)
    samples_since_pred = 0
    latest_temp = 25.0

    print(f"\nConnecting to ESP32-S3 on {port} at {BAUD_RATE} baud...")
    with serial.Serial(port, BAUD_RATE, timeout=1) as ser:
        time.sleep(2.0)
        while ser.in_waiting:
            print("ESP32:", ser.readline().decode("utf-8", errors="ignore").strip())

        ser.reset_input_buffer()
        print(f"Starting motor (PWM={pwm})... Press Ctrl+C to stop.\n")
        ser.write(f"START {pwm}\n".encode())
        warmup_end = time.perf_counter() + 1.0  # Skip 1s motor spin-up

        try:
            while True:
                raw = ser.readline().decode("utf-8", errors="ignore").strip()
                if not raw or raw.startswith("#"):
                    continue
                if time.perf_counter() < warmup_end:
                    continue

                parts = raw.split(",")
                if len(parts) != 10:
                    continue

                try:
                    sample = [
                        int(parts[1]) * ADXL_SCALE_G,
                        int(parts[2]) * ADXL_SCALE_G,
                        int(parts[3]) * ADXL_SCALE_G,
                        int(parts[4]) * ADXL_SCALE_G,
                        int(parts[5]) * ADXL_SCALE_G,
                        int(parts[6]) * ADXL_SCALE_G,
                        float(parts[7]),
                        float(parts[8]),
                    ]
                    latest_temp = float(parts[9])
                except ValueError:
                    continue

                buffer.append(sample)
                samples_since_pred += 1

                if len(buffer) == win_size and samples_since_pred >= step:
                    samples_since_pred = 0
                    win_arr = np.array(buffer, dtype=np.float32)
                    label, conf, probs = predict_window(model, cfg, win_arr, latest_temp)
                    recent_preds.append(label)
                    stable_label = collections.Counter(recent_preds).most_common(1)[0][0]
                    print(format_prediction(stable_label, conf, probs, cfg["classes"], latest_temp))

        except KeyboardInterrupt:
            print("\nStopping live prediction...")
        finally:
            ser.write(b"STOP\n")
            ser.flush()
            print("Motor stopped safely.")


def main():
    parser = argparse.ArgumentParser(description="PipePulse AI Live Inference")
    parser.add_argument("--test-csv", type=str, help="Run offline test on a saved CSV file")
    parser.add_argument("--pwm", type=int, default=200, help="Motor PWM (0-255) for live mode")
    parser.add_argument("--port", type=str, default=None, help="Manual serial port path")
    args = parser.parse_args()

    model, cfg = load_artifacts()
    if args.test_csv:
        run_csv_test(model, cfg, args.test_csv)
    else:
        run_live_serial(model, cfg, pwm=args.pwm, port=args.port)


if __name__ == "__main__":
    main()