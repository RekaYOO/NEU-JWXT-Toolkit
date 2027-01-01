package io.github.rekayoo.neujwxt.shared;

/** Three opposing acceleration peaks make a gesture. An isolated bump is ignored. */
final class ShakeDetector {
    private long lastPeak;
    private long readyAt;
    private float lastX, lastY, lastZ;
    private int peaks;
    private int threshold;

    void reset(int level) {
        peaks = 0;
        threshold = level == 1 ? 10 : level == 2 ? 14 : 19;
    }

    boolean sample(long millis, float x, float y, float z) {
        float power = x * x + y * y + z * z;
        if (millis < readyAt || power < threshold * threshold) return false;
        long gap = millis - lastPeak;
        if (gap > 400) peaks = 0;
        if (peaks > 0) {
            float dot = lastX * x + lastY * y + lastZ * z;
            float previous = lastX * lastX + lastY * lastY + lastZ * lastZ;
            if (gap < 75 || dot > -0.5 * Math.sqrt(previous * power)) return false;
        }
        lastX = x;
        lastY = y;
        lastZ = z;
        lastPeak = millis;
        if (++peaks < 3) return false;
        peaks = 0;
        readyAt = millis + 2200;
        return true;
    }
}
