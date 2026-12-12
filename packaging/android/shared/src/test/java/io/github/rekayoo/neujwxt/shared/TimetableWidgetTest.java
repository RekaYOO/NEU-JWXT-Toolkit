package io.github.rekayoo.neujwxt.shared;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.util.Calendar;
import java.util.TimeZone;

public final class TimetableWidgetTest {
    @Test
    public void missingDaysAreDistinctFromFreeDaysAndFutureClassesRemainVisible() throws Exception {
        Calendar today = Calendar.getInstance(TimeZone.getTimeZone("Asia/Shanghai"));
        today.set(2026, Calendar.SEPTEMBER, 6, 22, 0);
        JSONObject snapshot = new JSONObject("""
            {"personal":[{"term_code":"future","weeks":[{"number":1,"start_date":"2026-09-07","end_date":"2026-09-13"}],
            "sections_by_campus":{"all":[{"number":1,"start_time":"08:15","end_time":"09:00"}]},
            "courses":[{"weekday":1,"weeks":[1],"start_section":1,"course_name":"新学期"}]}]}
            """);
        JSONObject days = TimetableWidget.project(snapshot, today);
        assertNull(days.optJSONArray("2026-09-06"));
        assertEquals(0, days.getJSONArray("2026-09-08").length());
        assertEquals(495, TimetableWidget.nextCourse(days, today).course.getInt("minute"));
        assertEquals(540, TimetableWidget.nextCourse(days, today).course.getInt("end"));
        today.add(Calendar.DATE, 10);
        assertEquals(0, TimetableWidget.project(snapshot, today).length());
    }

    @Test
    public void followActiveClassUntilItsEndAndScheduleLocalUpdates() throws Exception {
        Calendar today = Calendar.getInstance(TimeZone.getTimeZone("Asia/Shanghai"));
        today.clear();
        today.set(2026, Calendar.SEPTEMBER, 6, 9, 0);
        JSONArray classes = new JSONArray("[{minute:480,end:570},{minute:600,end:690},{minute:840,end:930}]");
        JSONObject days = new JSONObject().put("2026-09-06", classes);
        assertEquals(0, TimetableWidget.firstVisible(classes, today, 2));
        assertEquals(today.getTimeInMillis() + 30 * 60000L, TimetableWidget.nextTick(days, today));
        today.add(Calendar.MINUTE, 30);
        assertEquals(1, TimetableWidget.firstVisible(classes, today, 2));
        assertEquals(today.getTimeInMillis() + 30 * 60000L, TimetableWidget.nextTick(days, today));
        today.set(Calendar.HOUR_OF_DAY, 23);
        assertEquals(today.getTimeInMillis() + 30 * 60000L, TimetableWidget.nextTick(days, today));
    }

    @Test
    public void resizeUsesAvailableSpaceAndFontScale() {
        assertEquals(2, TimetableWidget.capacity(TimetableWidget.Preset.SQUARE, 120, false, 1f));
        assertEquals(3, TimetableWidget.capacity(TimetableWidget.Preset.WIDE, 120, true, 1f));
        assertEquals(5, TimetableWidget.capacity(TimetableWidget.Preset.TALL, 245, false, 1f));
        assertEquals(1, TimetableWidget.capacity(TimetableWidget.Preset.SQUARE, 120, false, 1.5f));
    }

    @Test
    public void singleTermRefreshRemovesCanceledClassesAndKeepsNextTerm() throws Exception {
        Calendar today = Calendar.getInstance(TimeZone.getTimeZone("Asia/Shanghai"));
        today.set(2026, Calendar.SEPTEMBER, 6, 9, 0);
        JSONObject term = new JSONObject("""
            {"weeks":[{"number":1,"start_date":"2026-09-06","end_date":"2026-09-12"}],"courses":[]}
            """);
        JSONObject days = TimetableWidget.project(new JSONObject().put("personal", new JSONArray().put(term)), today);
        JSONObject old = new JSONObject("""
            {"2026-09-07":[{"title":"已取消"}],"2026-09-15":[{"title":"下一学期"}]}
            """);
        TimetableWidget.mergeFuture(days, old, term, today);
        assertEquals(0, days.getJSONArray("2026-09-07").length());
        assertEquals("下一学期", TimetableWidget.nextCourse(days, today).course.getString("title"));
    }

    @Test
    public void projectsTodayAndNextDayInTeachingWeek() throws Exception {
        Calendar today = Calendar.getInstance(TimeZone.getTimeZone("Asia/Shanghai"));
        today.set(2026, Calendar.SEPTEMBER, 6, 10, 0);
        JSONObject snapshot = new JSONObject("""
            {"personal":[{"term_code":"demo-term","weeks":[{"number":2,"start_date":"2026-09-06","end_date":"2026-09-12"}],
            "courses":[{"weekday":7,"weeks":[2],"start_section":10,"course_name":"晚课"},
            {"weekday":7,"weeks":[2],"start_section":2,"course_name":"上午课","location":"示例楼 101","campus":"浑南校区"},
            {"weekday":7,"weeks":[3],"start_section":1,"course_name":"其他周课"},
            {"weekday":1,"weeks":[2],"start_section":1,"course_name":"周一课","start_time":"08:10"}]}]}
            """);
        JSONObject projected = TimetableWidget.project(snapshot, today);
        assertEquals(2, projected.getJSONArray("2026-09-06").length());
        assertEquals(565, projected.getJSONArray("2026-09-06").getJSONObject(0).getInt("minute"));
        assertEquals("示例楼 101", projected.getJSONArray("2026-09-06").getJSONObject(0).getString("place"));
        assertEquals(490, projected.getJSONArray("2026-09-07").getJSONObject(0).getInt("minute"));
        assertEquals(0, projected.getJSONArray("2026-09-08").length());
        assertEquals("晚课", TimetableWidget.nextCourse(projected, today).course.getString("title"));
        today.set(Calendar.HOUR_OF_DAY, 20);
        TimetableWidget.NextCourse next = TimetableWidget.nextCourse(projected, today);
        assertEquals("09/07", next.date);
        assertEquals("周一课", next.course.getString("title"));
        assertEquals(0, TimetableWidget.project(new JSONObject(), today).length());
    }

    @Test
    public void nextCourseUsesOfficialCampusTimeAndSkipsUnknownMorning() throws Exception {
        Calendar today = Calendar.getInstance(TimeZone.getTimeZone("Asia/Shanghai"));
        today.set(2026, Calendar.SEPTEMBER, 6, 9, 12);
        JSONObject snapshot = new JSONObject("""
            {"personal":[{"weeks":[{"number":2,"start_date":"2026-09-06","end_date":"2026-09-12"},
                {"number":4,"start_date":"2026-09-20","end_date":"2026-09-26"}],
              "campuses":[{"name":"南湖校区","code":"main"}],
              "sections_by_campus":{"main":[{"number":2,"start_time":"09:13"}]},
              "courses":[{"weekday":7,"weeks":[2],"start_section":1,"course_name":"未知校区"},
                {"weekday":7,"weeks":[2],"start_section":2,"course_name":"校区时间","campus":"南湖校区"},
                {"weekday":7,"weeks":[4],"start_section":1,"course_name":"隔周课","start_time":"08:00"}]}]}
            """);
        JSONObject projected = TimetableWidget.project(snapshot, today);
        assertEquals("校区时间", TimetableWidget.nextCourse(projected, today).course.getString("title"));
        today.set(Calendar.MINUTE, 13);
        TimetableWidget.NextCourse later = TimetableWidget.nextCourse(projected, today);
        assertEquals("09/20", later.date);
        assertEquals("隔周课", later.course.getString("title"));
        assertEquals(0, projected.getJSONArray("2026-09-26").length());
        assertNull(TimetableWidget.nextCourse(new JSONObject("{\"2026-09-06\":\"旧版课表文本\"}"), today));
    }
}
