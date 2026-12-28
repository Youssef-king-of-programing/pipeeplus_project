import numpy as np
import pandas as pd
import os

# Create directory if it doesn't exist
os.makedirs('data', exist_ok=True)

# Generate some dummy vibration data
# A sine wave with some noise
t = np.linspace(0, 100, 5000)
signal = np.sin(t) + np.random.normal(0, 0.5, 5000)
df = pd.DataFrame({
    'timestamp': np.arange(5000),
    'vibration_signal': signal,
    'sensor_id': [1] * 5000
})

# Save to csv
df.to_csv('data/vibration_data.csv', index=False)
print("Dummy data created at data/vibration_data.csv")
