package io.github.rekayoo.neujwxt.shared;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProviderInfo;
import android.content.Context;
import android.graphics.Rect;
import android.os.Build;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.RemoteViews;
import android.widget.TextView;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.json.JSONObject;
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
                verify(preset, preset.width, preset.height, scale, today, WidgetPicker.example());
                verify(preset, preset == TimetableWidget.Preset.WIDE ? 250 : 115, TimetableWidget.defaultHeight(preset), scale, today, WidgetPicker.example());
            }
        }
    }

    @Test public void roomFocusKeepsCourseBuildingAndLargeRoomVisible() throws Exception {
        TimetableWidget.RoomFocus focus = new TimetableWidget.RoomFocus(new JSONObject("{minute:600,place:'一号教学楼 A101',title:'高等数学'}"));
        for (TimetableWidget.Preset preset : TimetableWidget.Preset.values()) {
            for (float scale : new float[]{1f, 1.5f, 2f}) {
                View root = materialize(TimetableWidget.renderRoom(context, focus, preset.width, preset.height, scale), preset.width, preset.height);
                visible(root, R.id.widget_room_title);
                visible(root, R.id.widget_room_building);
                visible(root, R.id.widget_room_code);
                TextView room = root.findViewById(R.id.widget_room_code);
                assertEquals(0, room.getLayout().getEllipsisCount(0));
                assertTrue(room.getTextSize() > ((TextView) root.findViewById(R.id.widget_room_title)).getTextSize());
                if (preset != TimetableWidget.Preset.NEXT) {
                    float density = context.getResources().getDisplayMetrics().density;
                    assertTrue(((TextView) root.findViewById(R.id.widget_room_title)).getTextSize() >= 18 * density);
                    visible(root, R.id.widget_room_time);
                }
            }
        }
    }

    @Test public void roomFocusWrapsLongCourseWithoutLosingBuildingOrRoom() throws Exception {
        TimetableWidget.RoomFocus focus = new TimetableWidget.RoomFocus(new JSONObject("{minute:600,place:'浑南校区一号教学楼 A101',title:'工程制图与计算机绘图'}"));
        for (int width : new int[]{164, 244, 344}) {
            View root = materialize(TimetableWidget.renderRoom(context, focus, width, 164, 1f), width, 164);
            for (int id : new int[]{R.id.widget_room_code, R.id.widget_room_title, R.id.widget_room_building, R.id.widget_room_time}) {
                visible(root, id);
                TextView text = root.findViewById(id);
                assertEquals(0, text.getLayout().getEllipsisCount(text.getLineCount() - 1));
            }
        }
    }

    @Test public void resizingKeepsLongNamesAndRoomsAndAlignsTimes() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 8, 30);
        JSONObject days = WidgetPicker.example();
        days.getJSONArray("2026-12-15").getJSONObject(0).put("title", "概率论与数理统计").put("place", "浑南校区一号楼 A101");
        days.getJSONArray("2026-12-15").getJSONObject(1).put("title", "工程制图与计算机绘图");
        for (int width : new int[]{164, 215, 238, 244, 260, 344}) {
            View root = verify(TimetableWidget.Preset.SQUARE, width, 164, 1, today, days);
            LinearLayout rows = root.findViewById(R.id.widget_courses);
            assertTrue(rows.getChildCount() >= 2);
            for (int index = 0; index < 2; index++) {
                View row = rows.getChildAt(index);
                for (int id : new int[]{R.id.widget_course_title, R.id.widget_course_place}) {
                    TextView text = row.findViewById(id);
                    assertEquals(0, text.getLayout().getEllipsisCount(0));
                }
            }
            assertEquals("08:00–09:40", ((TextView) rows.getChildAt(0).findViewById(R.id.widget_course_time)).getText().toString());
            if (width == 344) assertEquals(3, rows.getChildCount());
        }
    }

    @Test public void lastTwoCoursesShareABaselineWhenSideBySide() {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 16, 30);
        View root = verify(TimetableWidget.Preset.WIDE, 344, 164, 1, today, WidgetPicker.example());
        View first = root.findViewById(R.id.widget_first);
        View second = root.findViewById(R.id.widget_second);
        for (int id : new int[]{R.id.widget_course_title, R.id.widget_course_time, R.id.widget_course_place, R.id.widget_course_teacher}) {
            visible(first, id);
            visible(second, id);
            TextView left = first.findViewById(id);
            TextView right = second.findViewById(id);
            assertEquals(bounds(left).top + left.getBaseline(), bounds(right).top + right.getBaseline());
        }
    }

    private Rect bounds(View text) {
        Rect bounds = new Rect();
        text.getDrawingRect(bounds);
        ((android.view.ViewGroup) text.getRootView()).offsetDescendantRectToMyCoords(text, bounds);
        return bounds;
    }

    private View materialize(RemoteViews layout, int width, int height) {
        View root = layout.apply(context, new FrameLayout(context));
        float density = context.getResources().getDisplayMetrics().density;
        root.measure(View.MeasureSpec.makeMeasureSpec(Math.round(width * density), View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(Math.round(height * density), View.MeasureSpec.EXACTLY));
        root.layout(0, 0, root.getMeasuredWidth(), root.getMeasuredHeight());
        return root;
    }

    private View verify(TimetableWidget.Preset preset, int width, int height, float scale, Calendar today, JSONObject days) {
        RemoteViews layout = TimetableWidget.layout(context, preset, width, height, scale, days, today, "");
        View root = materialize(layout, width, height);
        if (preset == TimetableWidget.Preset.NEXT) {
            visible(root, R.id.widget_next_time);
            visible(root, R.id.widget_next_title);
            visible(root, R.id.widget_next_details);
            return root;
        }
        LinearLayout rows = root.findViewById(R.id.widget_courses);
        assertTrue(rows.getChildCount() > 0);
        for (int index = 0; index < rows.getChildCount(); index++) {
            View row = rows.getChildAt(index);
            assertTrue(row.getBottom() <= rows.getHeight());
            visible(row, R.id.widget_course_title);
            visible(row, R.id.widget_course_place);
            visible(row, R.id.widget_course_time);
            if (index > 0) {
                View first = rows.getChildAt(0);
                assertEquals(bounds(first.findViewById(R.id.widget_course_title)).left, bounds(row.findViewById(R.id.widget_course_title)).left);
                assertEquals(bounds(first.findViewById(R.id.widget_course_time)).right, bounds(row.findViewById(R.id.widget_course_time)).right);
            }
        }
        return root;
    }

    private void visible(View root, int id) {
        TextView text = root.findViewById(id);
        assertTrue(text.getText().length() > 0);
        assertTrue(text.getWidth() > 0 && text.getHeight() > 0);
        assertTrue(text.getText() + " cropped at height " + text.getHeight(), text.getHeight() >= text.getLayout().getHeight());
        assertEquals(View.VISIBLE, text.getVisibility());
        if (id == R.id.widget_course_time || id == R.id.widget_next_time) {
            assertEquals(0, text.getLayout().getEllipsisCount(0));
        }
    }
}
