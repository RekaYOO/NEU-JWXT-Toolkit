package io.github.rekayoo.neujwxt.shared;

import org.junit.Test;
import static org.junit.Assert.*;

public class ShakeDetectorTest {
    @Test public void needsOpposingPeaksAndRespectsCooldownAndPause() {
        ShakeDetector detector = new ShakeDetector();
        detector.reset(2);
        assertFalse(detector.sample(100, 18, 0, 0));
        assertFalse(detector.sample(120, -18, 0, 0));
        assertFalse(detector.sample(220, 14, 0, 0));
        assertFalse(detector.sample(310, 0, 19, 0));
        assertFalse(detector.sample(400, -17, 0, 0));
        assertTrue(detector.sample(540, 17, 0, 0));
        detector.reset(2);
        for (int i = 0; i < 10; i++) assertFalse(detector.sample(600 + 100 * i, i % 2 == 0 ? 20 : -20, 0, 0));
        assertFalse(detector.sample(3000, 0, 0, 20));
        assertFalse(detector.sample(3100, 0, 0, -20));
        detector.reset(2);
        assertFalse(detector.sample(3200, 0, 0, 20));
        assertFalse(detector.sample(3300, 0, 0, -20));
        assertFalse(detector.sample(4000, 0, 0, 20));
    }

    @Test public void sensitivityControlsTheMinimumForce() {
        for (int level = 1; level <= 3; level++) {
            for (int strength : new int[]{8, 12, 16, 22}) {
                ShakeDetector detector = new ShakeDetector();
                detector.reset(level);
                assertFalse(detector.sample(100, 0, strength, 0));
                assertFalse(detector.sample(200, 0, -strength, 0));
                assertEquals(strength >= 8 + 4 * level, detector.sample(300, 0, strength, 0));
            }
        }
    }
}
