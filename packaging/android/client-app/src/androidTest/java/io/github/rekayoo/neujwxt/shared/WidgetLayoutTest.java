package io.github.rekayoo.neujwxt.shared;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProviderInfo;
import android.content.Context;
import android.content.res.XmlResourceParser;
import android.graphics.Rect;
import android.os.Build;
import android.os.Bundle;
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

    @Test public void examCachePolicyIsAccountScopedAndRejectsLateSaves() throws Exception {
        android.content.SharedPreferences config = context.getSharedPreferences("widget_policy_test", Context.MODE_PRIVATE);
        try {
            config.edit().clear().putString("identity", "one").putLong("epoch", 1).apply();
            assertEquals(360, WidgetExams.policy(config).getInt("interval_minutes"));
            assertFalse(WidgetExams.savePolicy(config, 1, true, 0));
            assertTrue(WidgetExams.savePolicy(config, 1, false, 720));
            config.edit().putString("identity", "two").putLong("epoch", 2).apply();
            assertFalse(WidgetExams.savePolicy(config, 1, false, 45));
            assertTrue(WidgetExams.policy(config).getBoolean("enabled"));
            assertEquals(360, WidgetExams.policy(config).getInt("interval_minutes"));
            config.edit().putString("identity", "one").apply();
            assertFalse(WidgetExams.policy(config).getBoolean("enabled"));
            assertEquals(720, WidgetExams.policy(config).getInt("interval_minutes"));
        } finally {
            config.edit().clear().apply();
        }
    }

    @Test public void systemRegistersOnlyTheThreePickerModesWithDistinctSamples() {
        Set<Integer> images = new HashSet<>();
        Set<android.content.ComponentName> expected = new HashSet<>();
        for (TimetableWidget.Preset preset : TimetableWidget.Preset.values()) expected.add(preset.component(context));
        assertEquals(3, expected.size());
        for (AppWidgetProviderInfo info : AppWidgetManager.getInstance(context).getInstalledProviders()) {
            if (!info.provider.getPackageName().equals(context.getPackageName())) continue;
            assertTrue("Unexpected widget " + info.provider, expected.remove(info.provider));
            assertEquals(new android.content.ComponentName(context, WidgetConfigurationActivity.class), info.configure);
            if (Build.VERSION.SDK_INT >= 28) {
                assertNotEquals(0, info.widgetFeatures & AppWidgetProviderInfo.WIDGET_FEATURE_RECONFIGURABLE);
            }
            assertNotEquals(0, info.previewImage);
            assertNotNull(info.loadPreviewImage(context, 0));
            assertTrue(images.add(info.previewImage));
            if (Build.VERSION.SDK_INT >= 31) {
                assertNotEquals(info.initialLayout, info.previewLayout);
                View preview = new RemoteViews(context.getPackageName(), info.previewLayout).apply(context, new FrameLayout(context));
                assertNotNull(((ImageView) preview).getDrawable());
            }
        }
        assertTrue("Missing widgets " + expected, expected.isEmpty());
        assertEquals(3, images.size());
    }

    @Test public void widgetSurfacesOpenCoursesAndExamsDirectly() {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 9, 55);
        JSONObject days = WidgetPicker.example();
        TimetableWidget.RoomFocus focus = TimetableWidget.upcomingRoom(days, today);
        assertNotNull(focus);
        for (TimetableWidget.Preset preset : TimetableWidget.Preset.values()) {
            for (int[] size : new int[][]{{preset.width, preset.height}, {100, preset == TimetableWidget.Preset.NEXT ? 40 : 104}}) {
                Bundle options = new Bundle();
                options.putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, size[0]);
                options.putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, size[1]);
                for (int scenario = 0; scenario < 7; scenario++) {
                    boolean examOnly = scenario == 3 || scenario == 6;
                    boolean empty = scenario == 4;
                    boolean room = scenario == 2;
                    View root = materialize(TimetableWidget.responsive(context, preset, options,
                        examOnly || empty ? new JSONObject() : days, today, "点按同步课表", room ? focus : null,
                        scenario == 0 || empty ? null : scenario >= 5 ? WidgetPicker.sampleExams() : oneExam()), size[0], size[1]);
                    View header = root.findViewById(R.id.widget_header);
                    if (header != null) assertFalse(header.hasOnClickListeners());
                    View course = root.findViewById(R.id.widget_course_panel);
                    View exam = root.findViewById(R.id.widget_exam_panel);
                    if (!examOnly) assertTrue((course == null ? root : course).hasOnClickListeners());
                    if (exam != null) assertTrue(exam.hasOnClickListeners());
                    if (examOnly) visible(root, R.id.widget_exam_time);
                    if (room) visible(root, R.id.widget_room_code);
                    if (scenario == 0 && preset == TimetableWidget.Preset.NEXT) visible(root, R.id.widget_next_time);
                }
            }
        }
    }

    @Test public void materializedRowsKeepTimeTitleAndLocationInBounds() {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 8, 30);
        for (TimetableWidget.Preset preset : TimetableWidget.Preset.values()) {
            for (float scale : new float[]{1f, 1.5f, 2f}) {
                verify(preset, preset.width, preset.height, scale, today, WidgetPicker.example());
                verify(preset, preset == TimetableWidget.Preset.DETAIL ? 220 : 100, TimetableWidget.defaultHeight(preset), scale, today, WidgetPicker.example());
            }
        }
    }

    @Test public void providersRequestExpectedCellsAndFitCompactGrids() throws Exception {
        String namespace = "http://schemas.android.com/apk/res/android";
        for (int[] spec : new int[][]{{R.xml.widget_timetable_next,3,1}, {R.xml.widget_timetable_square,2,2},
                {R.xml.widget_timetable,4,3}}) {
            try (XmlResourceParser xml = context.getResources().getXml(spec[0])) {
                int event = xml.next();
                while (event != XmlResourceParser.START_TAG && event != XmlResourceParser.END_DOCUMENT) event = xml.next();
                assertEquals(XmlResourceParser.START_TAG, event);
                assertEquals(WidgetConfigurationActivity.class.getName(), xml.getAttributeValue(namespace, "configure"));
                int features = xml.getAttributeIntValue(namespace, "widgetFeatures", 0);
                assertEquals(5, features);
                assertEquals(spec[1], xml.getAttributeIntValue(namespace, "targetCellWidth", 0));
                assertEquals(spec[2], xml.getAttributeIntValue(namespace, "targetCellHeight", 0));
                android.content.res.TypedArray dimensions = context.obtainStyledAttributes(xml,
                    new int[]{android.R.attr.minWidth, android.R.attr.minHeight});
                try {
                    float density = context.getResources().getDisplayMetrics().density;
                    assertTrue(dimensions.getDimension(0, Float.MAX_VALUE) <= (60 * spec[1] - 16) * density);
                    assertTrue(dimensions.getDimension(1, Float.MAX_VALUE) <= (60 * spec[2] - 16) * density);
                } finally {
                    dimensions.recycle();
                }
            }
        }
    }

    @Test public void hostBoundsHandlePartialAndRotatedReports() {
        Bundle options = new Bundle();
        options.putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 200);
        options.putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 172);
        assertEquals(172, TimetableWidget.hostSize(options, false).getHeight(), 0);
        assertEquals(200, TimetableWidget.hostSize(options, true).getWidth(), 0);
        options.putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, 288);
        options.putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 204);
        assertEquals(204, TimetableWidget.hostSize(options, false).getHeight(), 0);
        assertEquals(288, TimetableWidget.hostSize(options, true).getWidth(), 0);
    }

    @Test public void dayOffPreviewsMultipleCoursesWithOneDateHeader() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 14, 1, 24);
        JSONObject days = WidgetPicker.example().put("2026-12-14", new org.json.JSONArray());
        days.getJSONArray("2026-12-15").getJSONObject(0).put("title", "工程实践与Python应用").put("place", "浑南校区1号 A103");
        for (int[] size : new int[][]{{100,104,2},{164,164,2},{204,204,2},{244,164,3},{284,204,4},{344,164,3},{164,344,5}}) {
            View root = verify(TimetableWidget.Preset.DETAIL, size[0], size[1], 1, today, days);
            LinearLayout rows = root.findViewById(R.id.widget_courses);
            assertEquals(size[2], courseCount(rows));
            TextView date = root.findViewById(R.id.widget_date);
            TextView summary = root.findViewById(R.id.widget_summary);
            assertEquals("明天", date.getText().toString());
            assertEquals(context.getColor(R.color.widget_active), date.getCurrentTextColor());
            assertTrue(date.getTextSize() > summary.getTextSize());
            if (size[0] >= 144) assertEquals("12/15", ((TextView) root.findViewById(R.id.widget_week)).getText().toString());
            assertEquals("共5堂", summary.getText().toString());
            if (size[0] == 204) {
                TextView place = rows.getChildAt(0).findViewById(R.id.widget_course_place);
                assertEquals(0, place.getLayout().getEllipsisCount(0));
                TextView room = rows.getChildAt(0).findViewById(R.id.widget_course_room);
                assertEquals("A103", room.getText().toString());
                assertTrue(room.getTextSize() > ((TextView) rows.getChildAt(0).findViewById(R.id.widget_course_time)).getTextSize());
                sameCenter(rows.getChildAt(0), R.id.widget_course_place, R.id.widget_course_room);
            }
            assertEquals(size[0] < 144 ? "08:00" : "08:00–09:40", ((TextView) rows.getChildAt(0).findViewById(R.id.widget_course_time)).getText().toString());
        }
    }

    @Test public void lastClassStaysAloneUntilEndThenTomorrowResetsAtMidnight() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 14, 19, 59);
        JSONObject days = WidgetPicker.example().put("2026-12-14", new org.json.JSONArray("[{title:'晚课',place:'逸夫楼 301',minute:1100,end:1200}]"));
        View root = verify(TimetableWidget.Preset.DETAIL, 284, 204, 1, today, days);
        LinearLayout rows = root.findViewById(R.id.widget_courses);
        assertEquals("晚课", ((TextView) rows.getChildAt(0).findViewById(R.id.widget_course_title)).getText().toString());
        assertEquals(1, rows.getChildCount());
        visible(root, R.id.widget_course_room);
        assertEquals("301", ((TextView) root.findViewById(R.id.widget_course_room)).getText().toString());
        today.add(Calendar.MINUTE, 1);
        root = verify(TimetableWidget.Preset.DETAIL, 284, 204, 1, today, days);
        assertEquals("明天", ((TextView) root.findViewById(R.id.widget_date)).getText().toString());
        assertEquals("08:00–09:40", ((TextView) root.findViewById(R.id.widget_course_time)).getText().toString());
        today.add(Calendar.HOUR_OF_DAY, 4);
        root = verify(TimetableWidget.Preset.DETAIL, 284, 204, 1, today, days);
        assertFalse(((TextView) root.findViewById(R.id.widget_date)).getText().toString().contains("明天"));
        assertEquals("余 5 堂", ((TextView) root.findViewById(R.id.widget_summary)).getText().toString());
    }

    @Test public void nextWidgetWaitsForFinalClassAndThenHighlightsTomorrow() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 14, 19, 59);
        JSONObject days = WidgetPicker.example().put("2026-12-14", new org.json.JSONArray("[{title:'晚课',place:'逸夫楼 301',minute:1100,end:1200}]"));
        for (int[] size : new int[][]{{100,40},{164,74},{204,126}}) {
            View current = verify(TimetableWidget.Preset.NEXT, size[0], size[1], 1, today, days);
            int dateId = size[1] >= 100 ? R.id.widget_date : R.id.widget_next_when;
            int titleId = size[1] >= 100 ? R.id.widget_course_title : R.id.widget_next_title;
            assertEquals("上课中", ((TextView) current.findViewById(dateId)).getText().toString());
            assertEquals("晚课", ((TextView) current.findViewById(titleId)).getText().toString());
            today.add(Calendar.MINUTE, 1);
            View next = verify(TimetableWidget.Preset.NEXT, size[0], size[1], 1, today, days);
            TextView date = next.findViewById(dateId);
            assertEquals("明天", date.getText().toString());
            assertEquals(context.getColor(R.color.widget_active), date.getCurrentTextColor());
            today.add(Calendar.MINUTE, -1);
        }
    }

    @Test public void longLocationKeepsItsRoomAcrossScalesAndRemainingCounts() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 14, 17, 0);
        JSONObject days = WidgetPicker.example().put("2026-12-14", new org.json.JSONArray());
        days.getJSONArray("2026-12-15").getJSONObject(0).put("place", "浑南校区一号教学楼 B107");
        for (int[] size : new int[][]{{130,130},{164,164},{204,204},{220,154},{284,204},{164,344}}) {
            for (float scale : new float[]{1f, 1.3f, 1.5f, 2f}) {
                View root;
                try {
                    root = verify(TimetableWidget.Preset.DETAIL, size[0], size[1], scale, today, days);
                } catch (AssertionError failure) {
                    throw new AssertionError(size[0] + "x" + size[1] + " at " + scale, failure);
                }
                TextView location = root.findViewById(R.id.widget_course_place);
                TextView room = root.findViewById(R.id.widget_course_room);
                assertTrue(location.getText().toString().contains("B107")
                    || room != null && room.getText().toString().equals("B107"));
                visible(root, R.id.widget_date);
                visible(root, R.id.widget_summary);
            }
        }
    }

    private void sameCenter(View parent, int firstId, int secondId) {
        TextView first = parent.findViewById(firstId);
        TextView second = parent.findViewById(secondId);
        assertEquals(bounds(first).exactCenterY(), bounds(second).exactCenterY(), 1f);
    }

    @Test public void roomAndBuildingShareACenterAndShortCodesStayWhole() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 18, 8, 30);
        JSONObject course = new JSONObject("{title:'设施规划与物料搬运',minute:630,end:730}");
        JSONObject days = new JSONObject().put("2026-12-18", new org.json.JSONArray().put(course));
        for (String code : new String[]{"B305", "AB105", "A-105", "AB123-456", "12345678"}) {
            course.put("place", "浑南校区1号 " + code);
            for (float scale : new float[]{1f, 1.5f, 2f}) {
                for (int[] size : new int[][]{{100,104}, {164,164}, {260,160}, {244,74}}) {
                    TimetableWidget.Preset preset = size[1] < 100 ? TimetableWidget.Preset.NEXT : TimetableWidget.Preset.PAIR;
                    View root = verify(preset, size[0], size[1], scale, today, days);
                    TextView room = root.findViewById(R.id.widget_course_room);
                    visible(root, R.id.widget_course_room);
                    assertEquals(code, room.getText().toString().replace("\n", ""));
                    if (code.length() <= 5) assertEquals(1, room.getLineCount());
                    for (int i = 0; i < room.getLineCount(); i++) assertEquals(0, room.getLayout().getEllipsisCount(i));
                    if (size[1] < 100) continue;
                    sameCenter(root, R.id.widget_date, R.id.widget_summary);
                    TextView place = root.findViewById(R.id.widget_course_place);
                    assertTrue(bounds(root).contains(bounds(place)));
                    assertTrue(bounds(root).contains(bounds(room)));
                    if (place.getLineCount() == 1 && room.getLineCount() == 1) {
                        sameCenter(root, R.id.widget_course_place, R.id.widget_course_room);
                    }
                }
            }
        }
    }

    @Test public void longBuildingsKeepTheRoomAndOmitCachedTeachers() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 7, 0);
        JSONObject days = WidgetPicker.example();
        String place = "浑南校区工程技术实践教学与创新实验中心东区综合实验楼 B107";
        JSONObject course = days.getJSONArray("2026-12-15").getJSONObject(0).put("place", place);
        for (int[] size : new int[][]{{100,104}, {164,164}, {300,520}, {600,440}}) {
            View root = verify(TimetableWidget.Preset.DETAIL, size[0], size[1], 1, today, days);
            TextView location = root.findViewById(R.id.widget_course_place);
            TextView room = root.findViewById(R.id.widget_course_room);
            assertTrue(location.getText().toString().endsWith("B107") || room != null && room.getText().toString().equals("B107"));
            assertEquals(0, location.getLayout().getEllipsisCount(0));
            assertFalse(root.findViewById(R.id.widget_course_row).getContentDescription().toString().contains("老师"));
        }
        days.put("2026-12-15", new org.json.JSONArray().put(course));
        View small = verify(TimetableWidget.Preset.PAIR, 164, 164, 1, today, days);
        TextView building = small.findViewById(R.id.widget_course_place);
        assertTrue(building.getText().toString().startsWith("工程"));
        assertTrue(building.getText().toString().endsWith("实验楼"));
        for (TimetableWidget.Preset preset : TimetableWidget.Preset.values()) {
            View root = verify(preset, 520, 280, 1, today, days);
            TextView location = root.findViewById(R.id.widget_course_place);
            assertEquals(2, location.getLineCount());
            assertTrue(location.getText().toString(), location.getText().toString().contains("工程"));
            assertTrue(location.getText().toString().endsWith("实验楼"));
            assertEquals("B107", ((TextView) root.findViewById(R.id.widget_course_room)).getText().toString());
            CharSequence description = root.findViewById(R.id.widget_course_row).getContentDescription();
            assertTrue(description.toString().contains(place));
            assertFalse(description.toString().contains("老师"));
        }
    }

    @Test public void singleCourseUsesTheWholeCardAndPreviewsOnlySpareRows() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 14, 17, 0);
        JSONObject days = WidgetPicker.example().put("2026-12-14", new org.json.JSONArray(
            "[{title:'工程实践与Python应用',place:'浑南校区一号楼 A103',minute:1110,end:1210,teacher:'林老师'}]"));
        for (int[] size : new int[][]{{100,104,0},{130,130,0},{164,164,0},{204,204,0},{344,164,0},
                {284,204,1},{164,344,2},{344,285,3},{400,400,4}}) {
            for (float scale : new float[]{1f, 1.3f, 1.5f, 2f}) {
                View root = verify(TimetableWidget.Preset.DETAIL, size[0], size[1], scale, today, days);
                assertNull(root.findViewById(R.id.widget_course_bar));
                LinearLayout rows = root.findViewById(R.id.widget_courses);
                assertEquals(1, rows.getChildCount());
                for (int id : new int[]{R.id.widget_course_room, R.id.widget_stacked_room}) {
                    TextView room = root.findViewById(id);
                    if (room != null && room.getVisibility() == View.VISIBLE) {
                        visible(root, id);
                        assertEquals("A103", room.getText().toString());
                        assertEquals(0, room.getLayout().getEllipsisCount(0));
                    }
                }
                View preview = root.findViewById(R.id.widget_tomorrow);
                LinearLayout previews = root.findViewById(R.id.widget_tomorrow_rows);
                int count = preview.getVisibility() == View.GONE ? 0 : previews.getChildCount();
                if (scale == 1) assertEquals(size[2], count);
                assertTrue(count <= size[2]);
                if (count > 0) {
                    assertTrue(bounds(rows).bottom <= bounds(preview).top);
                    assertTrue(root.findViewById(R.id.widget_day_divider).getWidth() > 0);
                    visible(root, R.id.widget_tomorrow_label);
                    for (int i = 0; i < count; i++) {
                        visible(previews.getChildAt(i), R.id.widget_preview_name);
                        visible(previews.getChildAt(i), R.id.widget_preview_start);
                    }
                }
            }
        }
    }

    @Test public void tomorrowAndPeriodFilteredCoursesUseTheSameRoomEmphasis() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 14, 17, 0);
        JSONObject days = new JSONObject("{'2026-12-14':[],'2026-12-15':[{title:'实验',place:'B107',minute:480,end:580}]}");
        for (TimetableWidget.Preset preset : TimetableWidget.Preset.values()) {
            for (int[] size : new int[][]{{100,104}, {130,130}, {344,164}, {300,520}, {600,440}}) {
                View root = verify(preset, size[0], size[1], 1, today, days);
                assertEquals("明天", ((TextView) root.findViewById(R.id.widget_date)).getText().toString());
                int roomId = size[1] > size[0] * 1.3f ? R.id.widget_stacked_room : R.id.widget_course_room;
                visible(root, roomId);
                TextView room = root.findViewById(roomId);
                assertEquals("B107", room.getText().toString());
                assertEquals(0, room.getLayout().getEllipsisCount(0));
                assertTrue(room.getTextSize() > ((TextView) root.findViewById(R.id.widget_course_time)).getTextSize());
                assertEquals(View.GONE, root.findViewById(R.id.widget_course_place).getVisibility());
            }
        }
        View compact = materialize(TimetableWidget.layout(context, TimetableWidget.Preset.NEXT, 244, 74, 1, days, today, ""), 244, 74);
        visible(compact, R.id.widget_course_room);
        assertEquals(View.GONE, compact.findViewById(R.id.widget_next_details).getVisibility());
        days.getJSONArray("2026-12-15").put(new JSONObject("{title:'下午课',place:'实验楼 205',minute:840,end:940}"));
        WidgetOptions options = new WidgetOptions(true, false, false, true);
        JSONObject selected = options.select(days, today, TimetableWidget.Preset.PAIR);
        View pair = verify(TimetableWidget.Preset.PAIR, 164, 164, 1, today, selected);
        visible(pair, R.id.widget_course_room);
        assertNull(pair.findViewById(R.id.widget_course_bar));
    }

    @Test public void reapplyingNextClearsPreviousRoomOnLocationChangeAndLogout() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 8, 30);
        JSONObject days = WidgetPicker.example();
        TimetableWidget.Preset preset = TimetableWidget.Preset.NEXT;
        View root = verify(preset, 244, 74, 1, today, days);
        visible(root, R.id.widget_course_room);
        days.getJSONArray("2026-12-15").getJSONObject(1).put("place", "体育馆");
        TimetableWidget.layout(context, preset, 244, 74, 1, days, today, "").reapply(context, root);
        assertEquals(View.GONE, root.findViewById(R.id.widget_course_room).getVisibility());
        assertEquals("体育馆", ((TextView) root.findViewById(R.id.widget_next_details)).getText().toString());
        TimetableWidget.layout(context, preset, 244, 74, 1, WidgetPicker.example(), today, "").reapply(context, root);
        View signedOut = materialize(TimetableWidget.layout(context, preset, 244, 74, 1, new JSONObject(), today, "点按登录"), 244, 74);
        assertNull(signedOut.findViewById(R.id.widget_course_room));
        assertNull(signedOut.getContentDescription());
        assertEquals("点按登录", ((TextView) signedOut.findViewById(R.id.widget_status)).getText().toString());
    }

    @Test public void nextRowsAndEmptyStatesAreCentered() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 8, 30);
        JSONObject days = WidgetPicker.example();
        View next = verify(TimetableWidget.Preset.NEXT, 244, 74, 1, today, days);
        sameCenter(next, R.id.widget_next_when, R.id.widget_next_title);
        sameCenter(next, R.id.widget_next_time, R.id.widget_next_details);
        for (TimetableWidget.Preset preset : TimetableWidget.Preset.values()) {
            for (int state = 0; state < 3; state++) {
                JSONObject data = new JSONObject();
                if (state == 1) data.put("2026-12-15", new org.json.JSONArray());
                today.set(Calendar.HOUR_OF_DAY, 23);
                View panel = materialize(TimetableWidget.layout(context, preset, preset.width, preset.height, 1,
                    state == 2 ? days : data, today, "点按同步课表"), preset.width, preset.height);
                TextView status = panel.findViewById(R.id.widget_status);
                assertEquals(new String[]{"点按同步课表", "今日无课", "今日课程已结束"}[state], status.getText().toString());
                assertEquals(1, status.getLineCount());
                assertEquals(0, status.getLayout().getEllipsisCount(0));
                assertEquals(bounds(panel).exactCenterX(), bounds(status).exactCenterX(), 1f);
                assertEquals(bounds(panel).exactCenterY(), bounds(status).exactCenterY(), 1f);
            }
        }
    }

    @Test public void largeRowsAlignRoomsAndTimesWithoutTeacherNames() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 9, 45);
        JSONObject days = WidgetPicker.example();
        days.put("2026-12-16", WidgetPicker.example().getJSONArray("2026-12-15"));
        days.getJSONArray("2026-12-15").remove(3);
        for (int[] size : new int[][]{{520,280}, {600,440}, {300,520}}) {
            View root = verify(TimetableWidget.Preset.DETAIL, size[0], size[1], 1, today, days);
            LinearLayout rows = root.findViewById(R.id.widget_courses);
            int expected = bounds(rows.findViewById(R.id.widget_course_place)).left;
            for (int index = 0; index < rows.getChildCount(); index++) {
                View row = rows.getChildAt(index);
                if (row.findViewById(R.id.widget_period_label) != null) continue;
                assertFalse(row.getContentDescription().toString().contains("老师"));
                assertFalse(((TextView) row.findViewById(R.id.widget_course_place)).getText().toString().contains("老师"));
                Rect place = bounds(row.findViewById(R.id.widget_course_place));
                assertEquals(expected, place.left);
                if (size[0] >= 520) {
                    sameCenter(row, R.id.widget_course_title, R.id.widget_course_place);
                    sameCenter(row, R.id.widget_course_place, R.id.widget_course_time);
                    assertTrue(bounds(row.findViewById(R.id.widget_course_title)).right < place.left);
                    assertTrue(place.right < bounds(row.findViewById(R.id.widget_course_time)).left);
                }
            }
            if (size[1] >= 440) visible(((LinearLayout)root.findViewById(R.id.widget_tomorrow_rows)).getChildAt(1), R.id.widget_preview_name);
            for (float scale : new float[]{1.3f, 1.5f, 2f}) verify(TimetableWidget.Preset.DETAIL, size[0], size[1], scale, today, days);
        }
    }

    @Test public void tomorrowStaysSeparateAndNeverBorrowsALaterDay() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 14, 17, 0);
        JSONObject days = WidgetPicker.example().put("2026-12-14", new org.json.JSONArray(
            "[{title:'实验',place:'教学楼 302',minute:1110,end:1210},{title:'自习',place:'综合楼 212',minute:1220,end:1280}]"));
        View root = verify(TimetableWidget.Preset.DETAIL, 164, 344, 1, today, days);
        assertEquals(2, courseCount(root.findViewById(R.id.widget_courses)));
        assertEquals(View.VISIBLE, root.findViewById(R.id.widget_tomorrow).getVisibility());
        LinearLayout preview = root.findViewById(R.id.widget_tomorrow_rows);
        assertEquals("高等数学", ((TextView) preview.getChildAt(0).findViewById(R.id.widget_preview_name)).getText().toString());
        assertEquals("大学物理", ((TextView) preview.getChildAt(1).findViewById(R.id.widget_preview_name)).getText().toString());
        days.put("2026-12-16", days.getJSONArray("2026-12-15"));
        for (String invalid : new String[]{"[]", "[{title:'待定'}]", "[{title:'甲',minute:510},{title:'乙',minute:510}]"}) {
            days.put("2026-12-15", new org.json.JSONArray(invalid));
            root = verify(TimetableWidget.Preset.DETAIL, 164, 344, 1, today, days);
            assertEquals(View.GONE, root.findViewById(R.id.widget_tomorrow).getVisibility());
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
            View root = verify(TimetableWidget.Preset.DETAIL, width, 164, 1, today, days);
            LinearLayout rows = root.findViewById(R.id.widget_courses);
            assertTrue(courseCount(rows) >= 2);
            for (int index = 0; index < 2; index++) {
                View row = rows.getChildAt(index == 1 && rows.getChildAt(1).getId() == R.id.widget_duo_divider ? 2 : index);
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
        View root = verify(TimetableWidget.Preset.DETAIL, 344, 140, 1, today, WidgetPicker.example());
        View first = root.findViewById(R.id.widget_first);
        View second = root.findViewById(R.id.widget_second);
        for (int id : new int[]{R.id.widget_course_title, R.id.widget_course_time, R.id.widget_course_place}) {
            visible(first, id);
            visible(second, id);
            TextView left = first.findViewById(id);
            TextView right = second.findViewById(id);
            assertEquals(bounds(left).top + left.getBaseline(), bounds(right).top + right.getBaseline());
        }
    }

    @Test public void periodLinesShareSpaceWithTomorrowWithoutHidingToday() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 9, 45);
        JSONObject days = WidgetPicker.example();
        days.put("2026-12-16", WidgetPicker.example().getJSONArray("2026-12-15"));
        days.getJSONArray("2026-12-15").remove(3);
        for (int[] size : new int[][]{{344,164,0,0},{344,195,1,0},{344,240,2,0},{344,285,2,0},
                {344,325,2,1},{344,356,2,2},{164,344,2,0},{164,480,2,2}}) {
            View root = verify(TimetableWidget.Preset.DETAIL, size[0], size[1], 1, today, days);
            LinearLayout rows = root.findViewById(R.id.widget_courses);
            assertEquals(3 + size[2], rows.getChildCount());
            if (size[2] == 2) assertEquals("下午", ((TextView) rows.getChildAt(1).findViewById(R.id.widget_period_label)).getText().toString());
            if (size[2] > 0) assertEquals("晚上", ((TextView) rows.getChildAt(rows.getChildCount() - 2).findViewById(R.id.widget_period_label)).getText().toString());
            assertEquals(size[3] == 0 ? View.GONE : View.VISIBLE, root.findViewById(R.id.widget_tomorrow).getVisibility());
            assertEquals(size[3], ((LinearLayout) root.findViewById(R.id.widget_tomorrow_rows)).getChildCount());
        }
        for (float scale : new float[]{1.3f, 1.5f, 2f}) verify(TimetableWidget.Preset.DETAIL, 344, 356, scale, today, days);
    }

    private WidgetExams.Schedule oneExam() {
        WidgetExams.Schedule exams = WidgetPicker.sampleExams();
        exams.entries.remove(1);
        return exams;
    }

    @Test public void examTimeHasItsOwnSpaceDuringRoomFocusAndResizing() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 9, 55);
        JSONObject days = WidgetPicker.example();
        for (int[] size : new int[][]{{100,104}, {164,164}, {164,344}, {344,220}}) {
            for (float scale : new float[]{1f, 2f}) {
                for (boolean focus : new boolean[]{true, false}) {
                    View root = materialize(TimetableWidget.compose(context, TimetableWidget.Preset.DETAIL,
                        size[0], size[1], scale, days, today, "", focus ? TimetableWidget.upcomingRoom(days, today) : null,
                        oneExam()), size[0], size[1]);
                    visible(root, R.id.widget_exam_when);
                    TextView when = root.findViewById(R.id.widget_exam_when);
                    assertTrue(when.getText().toString().contains("09:00"));
                    assertEquals(0, when.getLayout().getEllipsisCount(0));
                    if (size[1] >= 218) {
                        visible(root, R.id.widget_exam_name);
                        visible(root, R.id.widget_exam_place);
                    }
                    if (focus) visible(root, R.id.widget_room_code);
                    assertTrue(bounds(root.findViewById(R.id.widget_course_panel)).bottom <= bounds(when).top);
                }
            }
        }
    }

    @Test public void combinedUsesFullAreaForOnlyExamsOrOnlyCourses() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 8, 30);
        JSONObject days = WidgetPicker.example();
        WidgetExams.Schedule empty = new WidgetExams.Schedule();
        empty.confirmedEmpty = true;
        for (int[] size : new int[][]{{100,104}, {164,344}, {344,164}}) {
            View exams = materialize(TimetableWidget.compose(context, TimetableWidget.Preset.DETAIL,
                size[0], size[1], 1f, new JSONObject(), today, "", null, oneExam()), size[0], size[1]);
            assertNull(exams.findViewById(R.id.widget_course_panel));
            visible(exams, R.id.widget_exam_name);
            visible(exams, R.id.widget_exam_place);
            visible(exams, R.id.widget_exam_time);
            View classes = materialize(TimetableWidget.compose(context, TimetableWidget.Preset.DETAIL,
                size[0], size[1], 1f, days, today, "", null, empty), size[0], size[1]);
            assertNull(classes.findViewById(R.id.widget_exam_panel));
            visible(classes, R.id.widget_course_title);
        }
        today.set(2026, Calendar.DECEMBER, 14, 17, 0);
        days.put("2026-12-14", new org.json.JSONArray());
        WidgetExams.Schedule tonight = new WidgetExams.Schedule();
        tonight.entries.add(new WidgetExams.Exam("今天", "19:00–21:00", "线性代数", "逸夫楼 201"));
        assertEquals(R.layout.widget_exam_only, TimetableWidget.compose(context, TimetableWidget.Preset.DETAIL,
            164, 344, 1f, days, today, "", null, tonight).getLayoutId());
    }

    @Test public void singleAndDuoUseDedicatedLayoutsAndKeepTheCampusName() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 7, 0);
        JSONObject days = new JSONObject("{'2026-12-15':[{title:'高等数学',minute:480,end:580,section:1,last_section:2,campus:'浑南校区',place:'A101'}]}");
        View solo = verify(TimetableWidget.Preset.PAIR, 164, 164, 1, today, days);
        assertEquals("第1–2节", ((TextView) solo.findViewById(R.id.widget_summary)).getText().toString());
        assertEquals("浑南", ((TextView) solo.findViewById(R.id.widget_course_place)).getText().toString());
        visible(solo, R.id.widget_course_room);
        assertNull(solo.findViewById(R.id.widget_course_bar));
        days.getJSONArray("2026-12-15").put(new JSONObject("{title:'计算机网络原理与技术',minute:600,end:700,place:'南湖校区 305'}"));
        for (int[] size : new int[][]{{100,104}, {164,164}, {344,164}, {300,520}}) {
            View duo = verify(TimetableWidget.Preset.DETAIL, size[0], size[1], 1, today, days);
            assertNull(duo.findViewById(R.id.widget_course_bar));
            assertNotNull(duo.findViewById(R.id.widget_duo_divider));
            assertEquals(2, courseCount(duo.findViewById(R.id.widget_courses)));
            String place = ((TextView) duo.findViewById(R.id.widget_course_place)).getText().toString();
            assertTrue(place, place.startsWith("浑南"));
            TextView room = duo.findViewById(R.id.widget_course_room);
            assertEquals("A101", room.getText().toString());
            assertEquals(0, room.getLayout().getEllipsisCount(0));
            sameCenter(duo, R.id.widget_course_place, R.id.widget_course_room);
            assertTrue(duo.findViewById(R.id.widget_course_row).getContentDescription().toString().contains("浑南校区 A101"));
            if (size[0] == 344) {
                for (int id : new int[]{R.id.widget_course_time, R.id.widget_course_room}) {
                    assertEquals(bounds(duo.findViewById(R.id.widget_first).findViewById(id)).centerY(),
                        bounds(duo.findViewById(R.id.widget_second).findViewById(id)).centerY());
                }
            }
        }
    }

    @Test public void narrowLocationsKeepTheBuildingEvenWhenThereIsNoRoomForTheCampus() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 7, 0);
        JSONObject days = WidgetPicker.example();
        for (int[] size : new int[][]{{100,104}, {164,164}, {344,164}, {344,244}, {520,280}}) {
            for (float scale : new float[]{1, 1.3f, 1.5f, 2}) {
                View root = verify(TimetableWidget.Preset.DETAIL, size[0], size[1], scale, today, days);
                TextView location = root.findViewById(R.id.widget_course_place);
                String label = location.getText().toString();
                assertTrue(label, label.contains("一号楼"));
                assertEquals(0, location.getLayout().getEllipsisCount(location.getLineCount() - 1));
                TextView code = root.findViewById(R.id.widget_course_room);
                assertTrue(label, label.contains("A101") || code != null && code.getText().toString().equals("A101"));
            }
        }
        days.put("2026-12-15", new org.json.JSONArray().put(days.getJSONArray("2026-12-15").get(0)));
        View single = verify(TimetableWidget.Preset.PAIR, 164, 164, 1, today, days);
        TextView location = single.findViewById(R.id.widget_course_place);
        assertEquals("一号楼", location.getText().toString());
        assertEquals(1, location.getLineCount());
        sameCenter(single, R.id.widget_course_place, R.id.widget_course_room);
    }

    @Test public void smallWidgetsKeepContentClearOfRoundedCorners() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 7, 0);
        float dp = context.getResources().getDisplayMetrics().density;
        JSONObject days = WidgetPicker.example();
        days.put("2026-12-15", new org.json.JSONArray().put(days.getJSONArray("2026-12-15").get(0)));
        View next = verify(TimetableWidget.Preset.NEXT, 100, 40, 1, today, days);
        View exam = materialize(WidgetExamPanel.alone(context, oneExam(), 100, 40, 1), 100, 40);
        View examCard = materialize(WidgetExamPanel.alone(context, oneExam(), 100, 104, 1), 100, 104);
        View solo = verify(TimetableWidget.Preset.PAIR, 100, 104, 1, today, days);
        for (View text : new View[]{next.findViewById(R.id.widget_next_title), next.findViewById(R.id.widget_next_details),
                exam.findViewById(R.id.widget_exam_name), exam.findViewById(R.id.widget_exam_place),
                examCard.findViewById(R.id.widget_exam_time), examCard.findViewById(R.id.widget_exam_name),
                solo.findViewById(R.id.widget_course_time), solo.findViewById(R.id.widget_course_title)}) {
            assertEquals(50 * dp, bounds(text).exactCenterX(), 1f);
        }
        assertTrue(bounds(solo.findViewById(R.id.widget_date)).top >= Math.round(8 * dp));
        assertTrue(bounds(solo.findViewById(R.id.widget_course_room)).bottom <= solo.getHeight() - Math.round(8 * dp));
        for (int width : new int[]{164, 344}) {
            View panel = materialize(TimetableWidget.compose(context, TimetableWidget.Preset.DETAIL,
                width, 164, 1, days, today, "", null, oneExam()), width, 164);
            Rect when = bounds(panel.findViewById(R.id.widget_exam_when));
            assertEquals(panel.getWidth() / 2f, when.exactCenterX(), 1f);
            assertTrue(panel.getHeight() - when.bottom >= Math.round(8 * dp));
        }
        View combined = materialize(TimetableWidget.compose(context, TimetableWidget.Preset.DETAIL,
            220, 164, 1, WidgetPicker.example(), today, "", null, WidgetPicker.sampleExams()), 220, 164);
        assertEquals(2, courseCount(combined.findViewById(R.id.widget_courses)));
        LinearLayout rows = combined.findViewById(R.id.widget_exam_rows);
        assertEquals(2, rows.getChildCount());
        assertTrue(combined.getHeight() - bounds(rows.getChildAt(1)).bottom >= Math.round(8 * dp));
    }

    @Test public void compactExamCountKeepsTheTimeVisibleDuringAnExam() {
        WidgetExams.Schedule exams = WidgetPicker.sampleExams();
        exams.entries.add(0, new WidgetExams.Exam("进行中", "08:30–10:30", "大学物理", "浑南校区 A301"));
        View panel = materialize(WidgetExamPanel.alone(context, exams, 100, 40, 2), 100, 40);
        TextView label = panel.findViewById(R.id.widget_exam_when);
        assertEquals("考试中 +2", label.getText().toString());
        assertEquals(0, label.getLayout().getEllipsisCount(0));
        visible(panel, R.id.widget_exam_time);
    }

    @Test public void multipleExamsFitThePanelAndShowTheRemainingCount() {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 7, 0);
        WidgetExams.Schedule exams = WidgetPicker.sampleExams();
        exams.entries.add(new WidgetExams.Exam("12/19", "08:30–10:30", "大学物理", "理学楼 102"));
        exams.entries.add(new WidgetExams.Exam("12/20", "13:30–15:30", "工程制图", ""));
        for (int[] size : new int[][]{{100,104}, {164,164}, {164,344}, {220,164}, {344,244}, {520,280}, {300,520}}) {
            for (float scale : new float[]{1, 1.3f, 1.5f, 2}) {
                for (boolean alone : new boolean[]{true, false}) {
                    View root = materialize(TimetableWidget.compose(context, TimetableWidget.Preset.DETAIL, size[0], size[1],
                        scale, alone ? new JSONObject() : WidgetPicker.example(), today, "", null, exams), size[0], size[1]);
                    View panel = root.findViewById(R.id.widget_exam_panel);
                    if (!alone) {
                        Rect courses = bounds(root.findViewById(R.id.widget_course_panel));
                        assertFalse(Rect.intersects(courses, bounds(panel)));
                        assertEquals(size[0] >= 480, courses.right <= bounds(panel).left);
                    }
                    LinearLayout rows = panel.findViewById(R.id.widget_exam_rows);
                    if (rows == null) {
                        assertFalse(alone || size[0] >= 480 || size[1] >= 340 || size[0] == 220 && scale == 1);
                        visible(panel, R.id.widget_exam_when);
                        continue;
                    }
                    int count = rows.getChildCount();
                    assertTrue(count >= 2 && count <= 4);
                    String label = ((TextView) panel.findViewById(R.id.widget_exam_count)).getText().toString();
                    assertEquals(count == 4 ? "共4场" : "另" + (4 - count) + "场", label);
                    for (int i = 0; i < count; i++) {
                        View exam = rows.getChildAt(i);
                        assertTrue(bounds(panel).contains(bounds(exam)));
                        visible(exam, R.id.widget_exam_when);
                        visible(exam, R.id.widget_exam_time);
                        visible(exam, R.id.widget_exam_name);
                        assertEquals(exams.entries.get(i).name, ((TextView) exam.findViewById(R.id.widget_exam_name)).getText().toString());
                        TextView place = exam.findViewById(R.id.widget_exam_place);
                        if (place.getVisibility() == View.VISIBLE) {
                            visible(exam, R.id.widget_exam_place);
                            assertEquals(place.getText().toString(), 0, place.getLayout().getEllipsisCount(0));
                        }
                    }
                }
            }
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

    private int courseCount(LinearLayout rows) {
        if (rows.findViewById(R.id.widget_second) != null) return 2;
        int count = 0;
        for (int i = 0; i < rows.getChildCount(); i++) {
            if (rows.getChildAt(i).getId() == R.id.widget_course_row) count++;
        }
        return count;
    }

    private View verify(TimetableWidget.Preset preset, int width, int height, float scale, Calendar today, JSONObject days) {
        RemoteViews layout = TimetableWidget.layout(context, preset, width, height, scale, days, today, "");
        View root = materialize(layout, width, height);
        if (preset == TimetableWidget.Preset.NEXT && height < 100) {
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
            if (row.getId() == R.id.widget_duo_divider) continue;
            if (row.findViewById(R.id.widget_period_label) != null) {
                assertTrue(index > 0 && index + 1 < rows.getChildCount());
                visible(row, R.id.widget_period_label);
                continue;
            }
            visible(row, R.id.widget_course_title);
            if (row.findViewById(R.id.widget_course_place).getVisibility() == View.VISIBLE) visible(row, R.id.widget_course_place);
            else visible(row, row.findViewById(R.id.widget_course_room).getVisibility() == View.VISIBLE
                ? R.id.widget_course_room : R.id.widget_stacked_room);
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
        if (id == R.id.widget_course_time || id == R.id.widget_next_time || id == R.id.widget_room_time || id == R.id.widget_exam_time) {
            assertEquals(1, text.getLineCount());
            assertEquals(0, text.getLayout().getEllipsisCount(0));
        }
    }
}
