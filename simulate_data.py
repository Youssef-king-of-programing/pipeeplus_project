import csv
import os
import numpy as np

# --- Settings matching ESP32-S3 hardware (400 Hz, +/-2g, 12-bit ADC) ---
FS = 400                  # Sampling rate (Hz)
DT_US = int(1_000_000 / FS)  # 2500 microseconds per sample
DURATION_S = 10           # Seconds per recording file
FILES_PER_CLASS = 6       # 6 files x 10s = 60s per class
CLASSES = ["normal", "leak", "blockage"]

CSV_HEADER = [
    "timestamp_us",
    "ax_ref_g", "ay_ref_g", "az_ref_g",
    "ax_meas_g", "ay_meas_g", "az_meas_g",
    "piezo_a", "piezo_b",
    "temp_c", "label"
]

rng = np.random.default_rng(42)


def generate_session(label: str, duration_s: int = DURATION_S):
    n = FS * duration_s
    t = np.arange(n) / FS
    timestamps_us = np.arange(n) * DT_US

    # Slight session-to-session variation (motor speed, temperature, mounting angle)
    f_motor = rng.uniform(55.0, 65.0)
    temp_c = round(float(rng.uniform(20.0, 28.0)), 2)

    # Base excitation wave from 6V vibration motor (fundamental + 2nd harmonic)
    motor_wave = (
        0.18 * np.sin(2 * np.pi * f_motor * t)
        + 0.06 * np.sin(2 * np.pi * (2 * f_motor) * t + 0.4)
    )

    # --- Reference Sensor A (near motor) ---
    # Includes static gravity DC offset (~1g on Z) just like real ADXL345
    ax_ref = 0.04 + 0.55 * motor_wave + rng.normal(0, 0.015, n)
    ay_ref = -0.03 + 0.45 * motor_wave + rng.normal(0, 0.015, n)
    az_ref = 0.98 + 1.00 * motor_wave + rng.normal(0, 0.018, n)

    # Piezo A centered at Vbias = 1.65V (~2048 on 12-bit ADC)
    piezo_a = 2048 + 420 * motor_wave + rng.normal(0, 25, n)

    # --- Measurement Sensor B (downstream along PVC pipe) ---
    if label == "normal":
        # Clean attenuated motor wave propagating through PVC
        atten = rng.uniform(0.60, 0.72)
        phase = 0.35
        meas_wave = atten * (
            0.18 * np.sin(2 * np.pi * f_motor * t - phase)
            + 0.06 * np.sin(2 * np.pi * (2 * f_motor) * t - phase + 0.4)
        )
        ax_meas = 0.02 + 0.50 * meas_wave + rng.normal(0, 0.015, n)
        ay_meas = 0.05 + 0.42 * meas_wave + rng.normal(0, 0.015, n)
        az_meas = 0.99 + 0.95 * meas_wave + rng.normal(0, 0.018, n)
        piezo_b = 2048 + 380 * meas_wave + rng.normal(0, 25, n)

    elif label == "leak":
        # Lower direct transmission + high-frequency leak turbulence/hissing (115-185 Hz)
        atten = rng.uniform(0.42, 0.54)
        meas_wave = atten * motor_wave
        f_leak1 = rng.uniform(115.0, 145.0)
        f_leak2 = rng.uniform(155.0, 185.0)
        turbulence = (
            0.09 * np.sin(2 * np.pi * f_leak1 * t)
            + 0.07 * np.sin(2 * np.pi * f_leak2 * t + 1.1)
            + rng.normal(0, 0.045, n)
        )
        ax_meas = 0.02 + 0.50 * meas_wave + 0.7 * turbulence
        ay_meas = 0.05 + 0.42 * meas_wave + 0.6 * turbulence
        az_meas = 0.99 + 0.90 * meas_wave + 1.0 * turbulence
        piezo_b = 2048 + 300 * meas_wave + 950 * turbulence + rng.normal(0, 45, n)

    elif label == "blockage":
        # Heavy PVC damping + low-frequency structural resonance (18-28 Hz) + slight reflection on A
        atten = rng.uniform(0.18, 0.30)
        f_res = rng.uniform(18.0, 28.0)
        low_res = 0.07 * np.sin(2 * np.pi * f_res * t)

        # Slight reflected energy back at Sensor A
        az_ref += 0.04 * np.sin(2 * np.pi * f_motor * t + 1.2)
        piezo_a += 110 * np.sin(2 * np.pi * f_motor * t + 1.2)

        meas_wave = atten * motor_wave + low_res
        ax_meas = 0.02 + 0.45 * meas_wave + rng.normal(0, 0.010, n)
        ay_meas = 0.05 + 0.40 * meas_wave + rng.normal(0, 0.010, n)
        az_meas = 0.99 + 0.85 * meas_wave + rng.normal(0, 0.012, n)
        piezo_b = 2048 + 260 * meas_wave + rng.normal(0, 18, n)

    # Clip ADC values to valid 12-bit ESP32 range [0, 4095]
    piezo_a = np.clip(np.round(piezo_a), 0, 4095).astype(int)
    piezo_b = np.clip(np.round(piezo_b), 0, 4095).astype(int)

    rows = zip(
        timestamps_us,
        np.round(ax_ref, 5), np.round(ay_ref, 5), np.round(az_ref, 5),
        np.round(ax_meas, 5), np.round(ay_meas, 5), np.round(az_meas, 5),
        piezo_a, piezo_b,
        [temp_c] * n,
        [label] * n
    )
    return rows


def main():
    for label in CLASSES:
        out_dir = os.path.join("dataset", label)
        os.makedirs(out_dir, exist_ok=True)
        for i in range(1, FILES_PER_CLASS + 1):
            filepath = os.path.join(out_dir, f"{label}_sim_{i:02d}.csv")
            rows = generate_session(label)
            with open(filepath, "w", newline="") as f:
                writer = csv.writer(f)
                writer.writerow(CSV_HEADER)
                writer.writerows(rows)
        print(f"[OK] Generated {FILES_PER_CLASS} files in '{out_dir}/'")

    print("\nAll synthetic dataset files are ready inside 'dataset/'!")


if __name__ == "__main__":
    main()