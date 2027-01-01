package io.github.rekayoo.neujwxt.shared;

import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;

final class ShakeShortcut implements SensorEventListener {
    private final SensorManager sensors;
    private final Sensor sensor;
    private final Runnable trigger;
    private final ShakeDetector detector = new ShakeDetector();
    private final float[] gravity = new float[3];
    private int level;
    private boolean foreground;
    private boolean registered;
    private boolean initialized;

    ShakeShortcut(SensorManager sensors, Runnable trigger) {
        this.sensors = sensors;
        this.trigger = trigger;
        Sensor linear = sensors.getDefaultSensor(Sensor.TYPE_LINEAR_ACCELERATION);
        sensor = linear != null ? linear : sensors.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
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
            sensors.unregisterListener(this);
            registered = false;
        } else if (enabled && !registered) {
            registered = sensors.registerListener(this, sensor, SensorManager.SENSOR_DELAY_GAME);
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
