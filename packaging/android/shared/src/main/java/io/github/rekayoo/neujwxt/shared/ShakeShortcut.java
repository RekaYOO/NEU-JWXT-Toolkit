package io.github.rekayoo.neujwxt.shared;

import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;

final class ShakeShortcut implements SensorEventListener {
    private final SensorManager sensors;
    private final Sensor sensor;
    private final Runnable trigger;
    private final Runnable unavailable;
    private final ShakeDetector detector = new ShakeDetector();
    private final float[] gravity = new float[3];
    private int level;
    private boolean foreground;
    private boolean registered;
    private boolean initialized;
    private boolean reported;

    ShakeShortcut(SensorManager sensors, Runnable trigger, Runnable unavailable) {
        this.sensors = sensors;
        this.trigger = trigger;
        this.unavailable = unavailable;
        sensor = findSensor(sensors);
    }

    private static Sensor findSensor(SensorManager sensors) {
        if (sensors == null) return null;
        try {
            Sensor linear = sensors.getDefaultSensor(Sensor.TYPE_LINEAR_ACCELERATION);
            return linear != null ? linear : sensors.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
        } catch (SecurityException denied) {
            return null;
        }
    }

    boolean supported() {
        return sensor != null;
    }

    void setForeground(boolean active) {
        foreground = active;
        update();
    }

    void setLevel(int value) {
        level = value >= 1 && value <= 3 ? value : 0;
        update();
    }

    private void update() {
        detector.reset(level);
        initialized = false;
        boolean enabled = foreground && level > 0 && supported();
        if (registered && !enabled) {
            registered = false;
            sensors.unregisterListener(this);
        } else if (enabled && !registered) {
            try {
                registered = sensors.registerListener(this, sensor, SensorManager.SENSOR_DELAY_GAME);
            } catch (SecurityException denied) {
                registered = false;
            }
            if (!registered && !reported) unavailable.run();
            reported = !registered;
        }
    }

    @Override public void onSensorChanged(SensorEvent event) {
        if (!registered) return;
        float[] values = event.values;
        if (sensor.getType() == Sensor.TYPE_ACCELEROMETER) {
            for (int i = 0; i < 3; i++) {
                gravity[i] = initialized ? gravity[i] * 0.9f + values[i] * 0.1f : values[i];
            }
            initialized = true;
        }
        if (detector.sample(event.timestamp / 1_000_000L, values[0] - gravity[0],
                values[1] - gravity[1], values[2] - gravity[2])) trigger.run();
    }

    @Override public void onAccuracyChanged(Sensor sensor, int accuracy) { }
}
