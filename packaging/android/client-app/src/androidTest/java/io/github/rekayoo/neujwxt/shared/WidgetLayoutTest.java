package io.github.rekayoo.neujwxt.shared;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProviderInfo;
import android.content.Context;
import android.os.Build;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.RemoteViews;
import android.widget.TextView;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.junit.Test;
import org.junit.runner.RunWith;

import java.util.Calendar;
import java.util.HashSet;
import java.util.Set;

import static org.junit.Assert.*;

@RunWith(AndroidJUnit4.class)
public class WidgetLayoutTest {
    private final Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();

    @Test public void allProvidersExposeDistinctSamplesWithoutStartingAUserSession() {
        Set<Integer> images = new HashSet<>();
        for (AppWidgetProviderInfo info : AppWidgetManager.getInstance(context).getInstalledProviders()) {
            if (!info.provider.getPackageName().equals(context.getPackageName())) continue;
            assertNotEquals(0, info.previewImage);
            assertNotNull(info.loadPreviewImage(context, 0));
            assertTrue(images.add(info.previewImage));
            if (Build.VERSION.SDK_INT >= 31) {
                assertNotEquals(info.initialLayout, info.previewLayout);
                View preview = new RemoteViews(context.getPackageName(), info.previewLayout).apply(context, new FrameLayout(context));
                assertNotNull(((ImageView) preview).getDrawable());
            }
        }
        assertEquals(4, images.size());
    }

    @Test public void materializedRowsKeepTimeTitleAndLocationInBounds() {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 8, 30);
        for (TimetableWidget.Preset preset : TimetableWidget.Preset.values()) {
            for (float scale : new float[]{1f, 1.5f, 2f}) {
                verify(preset, preset.width, preset.height, scale, today);
                verify(preset, preset == TimetableWidget.Preset.WIDE ? 250 : 115, TimetableWidget.defaultHeight(preset), scale, today);
            }
        }
    }

    private void verify(TimetableWidget.Preset preset, int width, int height, float scale, Calendar today) {
        RemoteViews layout = TimetableWidget.layout(context, preset, width, height, scale, WidgetPicker.example(), today, "");
        View root = layout.apply(context, new FrameLayout(context));
        float density = context.getResources().getDisplayMetrics().density;
        root.measure(View.MeasureSpec.makeMeasureSpec(Math.round(width * density), View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(Math.round(height * density), View.MeasureSpec.EXACTLY));
        root.layout(0, 0, root.getMeasuredWidth(), root.getMeasuredHeight());
        if (preset == TimetableWidget.Preset.NEXT) {
            visible(root, R.id.widget_next_time);
            visible(root, R.id.widget_next_title);
            visible(root, R.id.widget_next_details);
            return;
        }
        LinearLayout rows = root.findViewById(R.id.widget_courses);
        assertTrue(rows.getChildCount() > 0);
        for (int index = 0; index < rows.getChildCount(); index++) {
            View row = rows.getChildAt(index);
            assertTrue(row.getBottom() <= rows.getHeight());
            visible(row, R.id.widget_course_title);
            visible(row, R.id.widget_course_place);
            visible(row, row.findViewById(R.id.widget_course_time).getVisibility() == View.VISIBLE
                ? R.id.widget_course_time : R.id.widget_short_time);
        }
    }

    private void visible(View root, int id) {
        TextView text = root.findViewById(id);
        assertTrue(text.getText().length() > 0);
        assertTrue(text.getWidth() > 0 && text.getHeight() > 0);
        assertEquals(View.VISIBLE, text.getVisibility());
        if (id == R.id.widget_course_time || id == R.id.widget_short_time || id == R.id.widget_next_time) {
            assertEquals(0, text.getLayout().getEllipsisCount(0));
        }
    }
}
