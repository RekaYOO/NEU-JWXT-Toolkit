package io.github.rekayoo.neujwxt.shared;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.util.Calendar;
import java.util.TimeZone;

public final class TimetableWidgetTest {
    @Test public void concurrentExamsAdvanceAtEveryBoundaryAndKeepBothSubjects() throws Exception {
        Calendar now = Calendar.getInstance(TimeZone.getTimeZone("Asia/Shanghai"));
        now.clear();
        now.set(2026, Calendar.DECEMBER, 15, 9, 15);
        JSONObject terms = new JSONObject();
        WidgetExams.update(terms, new JSONObject("""
            {"term_code":"a","exams":[
              {"course_name":"同步待定","exam_time_description":"待定"},
              {"course_name":"期末","exam_time_description":"2026年12月15日 10:00-11:30"},
              {"course_name":"上午","exam_time_description":"2026年12月15日 09:00-12:00"}]}
            """), now);
        WidgetExams.update(terms, new JSONObject("""
            {"term_code":"b","exams":[{"course_name":"补考","exam_time_description":"2026年12月15日 10:00-11:00"}]}
            """), now);
        WidgetExams.Schedule schedule = WidgetExams.upcoming(terms, now);
        assertEquals(3, schedule.entries.size());
        assertEquals("上午", schedule.entries.get(0).name);
        assertEquals("补考", schedule.entries.get(1).name);
        for (String expected : new String[]{"10:00", "11:00", "11:30", "12:00"}) {
            now.setTimeInMillis(schedule.boundary);
            assertEquals(expected, TimetableWidget.format(now, "HH:mm"));
            schedule = WidgetExams.upcoming(terms, now);
        }
        assertFalse(schedule.confirmedEmpty);
        assertEquals("考试时间待定", schedule.status);
    }

    @Test public void delayedExamResponseCannotReplaceNewerResultFromTheSameTerm() throws Exception {
        JSONObject terms = new JSONObject();
        Calendar now = TimetableWidget.now();
        long first = WidgetExams.begin();
        long second = WidgetExams.begin();
        assertTrue(WidgetExams.accept(terms, new JSONObject("{term_code:'a',exams:[]}"), now, second));
        assertFalse(WidgetExams.accept(terms, new JSONObject("{term_code:'a',exams:[{exam_time_description:'待定'}]}"), now, first));
        assertTrue(WidgetExams.accept(terms, new JSONObject("{term_code:'b',exams:[]}"), now, first));
        assertTrue(WidgetExams.upcoming(terms, now).confirmedEmpty);
        WidgetExams.reset();
    }

    @Test public void periodsAndTomorrowUseIndependentSettings() throws Exception {
        Calendar now = TimetableWidget.now();
        now.set(2026, Calendar.DECEMBER, 15, 9, 50);
        JSONObject days = WidgetPicker.example();
        String date = "2026-12-15";
        days.put("2026-12-16", days.getJSONArray(date));
        WidgetOptions options = new WidgetOptions(true, true, true, true);
        TimetableWidget.Preset pair = TimetableWidget.Preset.PAIR;
        assertEquals(1, options.select(days, now, pair).getJSONArray(date).length());
        assertEquals(5, options.select(days, now, TimetableWidget.Preset.DETAIL).getJSONArray(date).length());
        now.set(Calendar.HOUR_OF_DAY, 11);
        assertEquals(2, options.select(days, now, pair).getJSONArray(date).length());
        now.set(Calendar.HOUR_OF_DAY, 18);
        assertEquals(1110, options.select(days, now, pair).getJSONArray(date).getJSONObject(0).getInt("minute"));
        now.set(Calendar.HOUR_OF_DAY, 22);
        assertEquals(2, options.select(days, now, pair).getJSONArray("2026-12-16").length());
        JSONObject todayOnly = new WidgetOptions(false, true, true, true).select(days, now, pair);
        assertNull(TimetableWidget.nextCourse(todayOnly, now));
        assertEquals("已下课", TimetableWidget.agenda(todayOnly, now, 2, "").emptyText);
        assertEquals(5, new WidgetOptions(true, true, true, false).select(days, now, pair).getJSONArray(date).length());
    }

    @Test public void examFreshnessUsesConfiguredIntervalRegardlessOfProximityOrEmptyResults() throws Exception {
        JSONObject terms = new JSONObject();
        Calendar now = TimetableWidget.now();
        now.set(2026, Calendar.DECEMBER, 13, 9, 0);
        WidgetExams.update(terms, new JSONObject("{term_code:'a',exams:[{exam_time_description:'2026年12月15日 09:00-11:00'}]}"), now);
        assertEquals(360, WidgetExams.DEFAULT_MINUTES);
        long checked = now.getTimeInMillis();
        assertTrue(WidgetExams.fresh(checked, checked + 360 * 60_000L - 1, true, WidgetExams.DEFAULT_MINUTES));
        assertFalse(WidgetExams.fresh(checked, checked + 360 * 60_000L, true, WidgetExams.DEFAULT_MINUTES));
        assertFalse(WidgetExams.fresh(checked, checked + 60_000L, true, 1));
        assertFalse(WidgetExams.fresh(checked, checked, false, 360));
        assertFalse(WidgetExams.fresh(checked, checked - 1, true, 360));
        now.add(Calendar.DATE, 1);
        assertFalse(WidgetExams.update(terms, new JSONObject("{term_code:'a',exams:[],total:1}"), now));
        assertTrue(WidgetExams.upcoming(terms, now).hasTime());
        WidgetExams.update(terms, new JSONObject("{term_code:'a',exams:[],total:0}"), now);
        assertTrue(WidgetExams.upcoming(terms, now).confirmedEmpty);
    }

    @Test public void examsReplaceOnlyTheQueriedTermAndAdvanceAtStartAndEnd() throws Exception {
        Calendar now = TimetableWidget.now();
        now.clear();
        now.set(2026, Calendar.DECEMBER, 15, 23, 0);
        JSONObject terms = new JSONObject();
        assertEquals("点按同步考试", WidgetExams.upcoming(terms, now).status);
        WidgetExams.update(terms, new JSONObject("""
            {"term_code":"a","exams":[
              {"course_name":"物理","exam_time_description":"2026年12月20日 14:00-16:00"},
              {"course_name":"数学","exam_time_description":"2026年12月16日 9:00 — 11:00(第1场)","exam_place":"教一 203","exam_seat_no":"private"}]}
            """), now);
        WidgetExams.update(terms, new JSONObject("{term_code:'b',exams:[]}"), now);
        assertFalse(terms.toString().contains("private"));
        WidgetExams.Schedule schedule = WidgetExams.upcoming(terms, now);
        assertEquals(2, schedule.entries.size());
        WidgetExams.Exam exam = schedule.entries.get(0);
        assertEquals("数学", exam.name);
        assertEquals("明天", exam.date);
        assertEquals("09:00–11:00", exam.time);
        assertEquals("教一 203", exam.place);
        now.setTimeInMillis(schedule.boundary);
        assertEquals("进行中", WidgetExams.upcoming(terms, now).entries.get(0).date);
        now.setTimeInMillis(WidgetExams.upcoming(terms, now).boundary);
        assertEquals("物理", WidgetExams.upcoming(terms, now).entries.get(0).name);
        WidgetExams.update(terms, new JSONObject("{term_code:'a',exams:[{exam_time_description:'2027年2月30日 09:00-11:00'}]}"), now);
        assertEquals("考试时间待定", WidgetExams.upcoming(terms, now).status);
        WidgetExams.update(terms, new JSONObject("{term_code:'a',exams:[]}"), now);
        assertEquals("暂无待考安排", WidgetExams.upcoming(terms, now).status);
    }

    @Test public void modesRetainTheirIntentAfterResizing() {
        assertEquals(1, TimetableWidget.capacity(TimetableWidget.Preset.NEXT, 420, true, 1f));
        assertEquals(2, TimetableWidget.capacity(TimetableWidget.Preset.PAIR, 420, true, 1f));
        assertEquals(7, TimetableWidget.capacity(TimetableWidget.Preset.DETAIL, 420, true, 1f));
    }

    @Test
    public void missingDaysAreDistinctFromFreeDaysAndFutureClassesRemainVisible() throws Exception {
        Calendar today = Calendar.getInstance(TimeZone.getTimeZone("Asia/Shanghai"));
        today.set(2026, Calendar.SEPTEMBER, 6, 22, 0);
        JSONObject snapshot = new JSONObject("""
            {"personal":[{"term_code":"future","weeks":[{"number":1,"start_date":"2026-09-07","end_date":"2026-09-13"}],
            "sections_by_campus":{"all":[{"number":1,"start_time":"08:15","end_time":"09:00"}]},
            "courses":[{"weekday":1,"weeks":[1],"start_section":1,"course_name":"新学期","teachers":["张老师","李老师"]}]}]}
            """);
        JSONObject days = TimetableWidget.project(snapshot, today);
        assertNull(days.optJSONArray("2026-09-06"));
        assertEquals(0, days.getJSONArray("2026-09-08").length());
        assertEquals(495, TimetableWidget.nextCourse(days, today).course.getInt("minute"));
        assertEquals(540, TimetableWidget.nextCourse(days, today).course.getInt("end"));
        assertEquals(1, TimetableWidget.nextCourse(days, today).course.getInt("week"));
        assertFalse(TimetableWidget.nextCourse(days, today).course.has("teacher"));
        assertFalse(TimetableWidget.nextCourse(days, today).course.has("teachers"));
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
        TimetableWidget.Agenda current = TimetableWidget.agenda(days, today, 2, "");
        assertEquals("上课中", current.summary);
        assertEquals("08:00–09:30", current.entries.get(0).range);
        assertEquals(2, current.entries.size());
        assertEquals(today.getTimeInMillis() + 30 * 60000L, TimetableWidget.nextTick(days, today, true));
        today.add(Calendar.MINUTE, 30);
        TimetableWidget.Agenda after = TimetableWidget.agenda(days, today, 2, "");
        assertEquals("余 2 堂", after.summary);
        assertEquals("10:00", after.entries.get(0).time);
        assertEquals(current.entries.get(1).color, after.entries.get(0).color);
        assertEquals(today.getTimeInMillis() + 20 * 60000L, TimetableWidget.nextTick(days, today, true));
        assertEquals(today.getTimeInMillis() + 30 * 60000L, TimetableWidget.nextTick(days, today, false));
        today.set(Calendar.HOUR_OF_DAY, 23);
        assertEquals(today.getTimeInMillis() + 30 * 60000L, TimetableWidget.nextTick(days, today, true));
        assertEquals("已下课", TimetableWidget.agenda(days, today, 2, "").emptyText);
    }

    @Test public void buildingAndRoomSurviveOfficialLocationFormats() {
        for (String[] sample : new String[][]{
            {"浑南校区 一号楼 A101", "一号楼", "A101"},
            {"浑南校区 1号A101-智慧教室", "1号", "A101"},
            {"浑南校区 信息B207", "信息", "B207"},
            {"南湖校区 实验楼303计算机实验室（二）", "实验楼", "303"},
            {"浑南校区 示例实验室(文管学馆B107) 示例班(1)", "文管学馆", "B107"},
            {"南湖校区 逸夫楼301室", "逸夫楼", "301"},
            {"体育馆", "体育馆", ""}, {"B107", "", "B107"}
        }) {
            WidgetPlace place = new WidgetPlace(sample[0]);
            assertEquals(sample[0], sample[1], place.building);
            assertEquals(sample[0], sample[2], place.room);
        }
    }

    @Test
    public void roomFocusStartsTenMinutesBeforeAndEndsFiveMinutesAfterStart() throws Exception {
        Calendar today = TimetableWidget.now();
        today.clear();
        today.set(2026, Calendar.DECEMBER, 15, 9, 49);
        JSONObject days = WidgetPicker.example();
        JSONArray classes = days.getJSONArray("2026-12-15");
        JSONObject course = classes.getJSONObject(1).put("place", "浑南校区一号楼 A101");
        assertNull(TimetableWidget.upcomingRoom(days, today));
        today.add(Calendar.MINUTE, 1);
        TimetableWidget.RoomFocus focus = TimetableWidget.upcomingRoom(days, today);
        assertEquals("大学物理", focus.title);
        assertEquals("A101", focus.room);
        assertEquals("浑南校区一号楼", focus.building);
        assertEquals(today.getTimeInMillis() + 600000L, TimetableWidget.nextTick(days, today, true));
        today.add(Calendar.MINUTE, 10);
        assertEquals("A101", TimetableWidget.upcomingRoom(days, today).room);
        assertEquals(today.getTimeInMillis() + 300000L, TimetableWidget.nextTick(days, today, true));
        today.add(Calendar.MINUTE, 5);
        assertNull(TimetableWidget.upcomingRoom(days, today));
        today.add(Calendar.SECOND, -1);
        assertEquals("A101", TimetableWidget.upcomingRoom(days, today).room);
        course.put("place", "东操场");
        assertEquals("东操场", TimetableWidget.upcomingRoom(days, today).room);
        course.put("place", "地点待定");
        assertNull(TimetableWidget.upcomingRoom(days, today));
        course.put("place", "逸夫楼302室");
        assertEquals("302", TimetableWidget.upcomingRoom(days, today).room);
        classes.put(new JSONObject("{minute:600,title:'叠课',place:'B101'}"));
        assertNull(TimetableWidget.upcomingRoom(days, today));
    }

    @Test
    public void roomFocusStopsAtEarlyEndAndIgnoresMissingStart() throws Exception {
        Calendar today = TimetableWidget.now();
        today.clear();
        today.set(2026, Calendar.DECEMBER, 15, 0, 0);
        JSONArray classes = new JSONArray("[{title:'待定',place:'A101'}]");
        JSONObject days = new JSONObject().put("2026-12-15", classes);
        assertNull(TimetableWidget.upcomingRoom(days, today));
        classes.put(new JSONObject("{title:'短课',place:'B102',minute:0,end:3}"));
        assertEquals("B102", TimetableWidget.upcomingRoom(days, today).room);
        assertEquals(today.getTimeInMillis() + 180000L, TimetableWidget.nextTick(days, today, true));
        today.add(Calendar.MINUTE, 3);
        assertNull(TimetableWidget.upcomingRoom(days, today));
    }

    @Test
    public void previewShowsOnlyUnfinishedClassesAndDistinguishesNext() {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 8, 30);
        JSONObject days = WidgetPicker.example();
        TimetableWidget.Agenda agenda = TimetableWidget.agenda(days, today, 3, "");
        assertEquals("高等数学", agenda.entries.get(0).title);
        assertEquals("08:00–09:40", agenda.entries.get(0).range);
        assertEquals("大学物理", TimetableWidget.nextCourse(days, today).course.optString("title"));
        assertEquals(3, agenda.entries.size());
        today.set(Calendar.HOUR_OF_DAY, 19);
        assertEquals(1, TimetableWidget.agenda(days, today, 5, "").entries.size());
    }

    @Test
    public void noClassesAndFinishedDaysPreviewTomorrowWithoutMisrepresentingUnknownDays() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 14, 21, 0);
        JSONObject days = WidgetPicker.example();
        assertEquals("点按同步", TimetableWidget.agenda(days, today, 2, "点按同步").emptyText);
        days.put("2026-12-14", new JSONArray());
        TimetableWidget.Agenda free = TimetableWidget.agenda(days, today, 2, "");
        assertEquals("今日无课", free.summary);
        assertEquals("明天 08:00", free.entries.get(0).time);
        assertEquals("明天", free.previewDay);
        assertEquals(5, free.previewCount);
        assertEquals(2, free.entries.size());
        assertEquals("大学物理", free.entries.get(1).title);
        days.put("2026-12-14", new JSONArray("[{minute:480,end:570}]"));
        TimetableWidget.Agenda finished = TimetableWidget.agenda(days, today, 2, "");
        assertEquals("已下课", finished.summary);
        assertEquals("高等数学", finished.entries.get(0).title);
        assertFalse(finished.active);
    }

    @Test
    public void activeOverlapsGetPriorityOverUnknownTimes() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 14, 9, 0);
        JSONArray classes = new JSONArray("[{section:1,minute:-1},{minute:480,end:570},{minute:505,end:580}]");
        JSONObject days = new JSONObject().put("2026-12-14", classes);
        TimetableWidget.Agenda overlap = TimetableWidget.agenda(days, today, 1, "");
        assertEquals("有叠课", overlap.summary);
        assertTrue(overlap.entries.get(0).active);
        today.set(Calendar.HOUR_OF_DAY, 10);
        assertEquals("时间待定", TimetableWidget.agenda(days, today, 1, "").summary);
    }

    @Test
    public void loggedOutAndLegacyTextDoNotProducePlaceholderCourses() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 8, 0);
        TimetableWidget.Agenda loggedOut = TimetableWidget.agenda(new JSONObject(), today, 5, "点按登录");
        assertTrue(loggedOut.entries.isEmpty());
        assertEquals("点按登录", loggedOut.emptyText);
        JSONObject legacy = new JSONObject().put("2026-12-15", "旧课表摘要");
        assertEquals("旧课表摘要", TimetableWidget.agenda(legacy, today, 5, "").emptyText);
    }

    @Test
    public void activeAndUpcomingUseIdenticalTimeFormatAndStableTypeSizes() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 8, 30);
        TimetableWidget.Agenda agenda = TimetableWidget.agenda(WidgetPicker.example(), today, 2, "");
        assertEquals(3, agenda.hidden);
        TimetableWidget.Entry first = agenda.entries.get(0);
        assertEquals("08:00", first.time);
        assertEquals("08:00–09:40", first.range);
        assertEquals("10:00–11:40", agenda.entries.get(1).range);
        TimetableWidget.RowPlan square = new TimetableWidget.RowPlan(138, 65, 1, false);
        TimetableWidget.RowPlan wide = new TimetableWidget.RowPlan(318, 43, 1, true);
        assertEquals(square.titleSize, wide.titleSize, 0f);
        assertEquals(square.detailSize, wide.detailSize, 0f);
        TimetableWidget.RowPlan pair = new TimetableWidget.RowPlan(153, 128, 1, false);
        assertEquals(2, pair.titleLines);
        TimetableWidget.Entry unknown = new TimetableWidget.Entry(new JSONObject("{section:4}"), "", false, 0);
        assertEquals("第4节", unknown.range);
        assertEquals("地点待定", unknown.place);
    }

    @Test
    public void lastClassBlocksTomorrowUntilItsEndEvenOnTallWidgets() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 14, 18, 30);
        JSONObject days = WidgetPicker.example().put("2026-12-14", new JSONArray("[{title:'晚课',minute:1100,end:1200}]"));
        TimetableWidget.Agenda evening = TimetableWidget.agenda(days, today, 4, "");
        assertEquals("", evening.previewDay);
        assertEquals(1, evening.entries.size());
        assertEquals("晚课", evening.entries.get(0).title);
        assertEquals("上课中", TimetableWidget.nextCourse(days, today).date);
        today.set(Calendar.HOUR_OF_DAY, 17);
        assertEquals(1, TimetableWidget.agenda(days, today, 7, "").entries.size());
        assertEquals("今天", TimetableWidget.nextCourse(days, today).date);
        today.set(Calendar.HOUR_OF_DAY, 21);
        TimetableWidget.Agenda finished = TimetableWidget.agenda(days, today, 4, "");
        assertEquals(4, finished.entries.size());
        assertEquals("明天 10:00", finished.entries.get(1).time);
        assertEquals("已下课", finished.summary);
        today.add(Calendar.DATE, -1);
        TimetableWidget.Agenda missing = TimetableWidget.agenda(days, today, 5, "点按同步");
        assertTrue(missing.entries.isEmpty());
    }

    @Test
    public void sparseDaysPreviewOnlyTheFirstTeachingDay() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 16, 1, 24);
        JSONObject days = new JSONObject().put("2026-12-16", new JSONArray())
            .put("2026-12-19", new JSONArray("[{title:'实验',minute:600,end:700}]"))
            .put("2026-12-17", new JSONArray("[{title:'英语',minute:510,end:610}]"))
            .put("2026-12-18", new JSONArray());
        TimetableWidget.Agenda preview = TimetableWidget.agenda(days, today, 3, "");
        assertEquals(1, preview.entries.size());
        assertEquals("明天", preview.previewDay);
        assertEquals("明天 08:30", preview.entries.get(0).time);
        today.add(Calendar.DATE, 1);
        today.set(Calendar.HOUR_OF_DAY, 11);
        assertEquals("12/19", TimetableWidget.agenda(days, today, 3, "").previewDay);
    }

    @Test
    public void periodBreaksFollowTheDisplayedStartTimesAndAvailableHeight() throws Exception {
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 9, 45);
        JSONObject days = new JSONObject().put("2026-12-15", new JSONArray(
            "[{minute:719},{minute:720},{minute:1079},{minute:1080},{section:12}]"));
        TimetableWidget.Agenda agenda = TimetableWidget.agenda(days, today, 5, "");
        assertEquals(java.util.Arrays.asList(1, 3), TimetableWidget.periodBreaks(agenda, 350, false, 1));
        assertEquals(java.util.Collections.singletonList(3), TimetableWidget.periodBreaks(agenda, 320, false, 1));
        assertTrue(TimetableWidget.periodBreaks(agenda, 350, false, 1.5f).isEmpty());
        today.add(Calendar.DATE, -1);
        days.put("2026-12-14", new JSONArray());
        assertTrue(TimetableWidget.periodBreaks(TimetableWidget.agenda(days, today, 5, ""), 400, false, 1).isEmpty());
    }

    @Test
    public void resizeUsesAvailableSpaceAndFontScale() {
        assertEquals(2, TimetableWidget.capacity(TimetableWidget.Preset.PAIR, 120, false, 1f));
        assertEquals(2, TimetableWidget.capacity(TimetableWidget.Preset.DETAIL, 120, true, 1f));
        assertEquals(3, TimetableWidget.capacity(TimetableWidget.Preset.DETAIL, 164, true, 1f));
        assertEquals(6, TimetableWidget.capacity(TimetableWidget.Preset.DETAIL, 344, false, 1f));
        assertEquals(1, TimetableWidget.capacity(TimetableWidget.Preset.PAIR, 120, false, 1.5f));
        assertTrue(TimetableWidget.wideLayout(300, 120, 1f));
        assertFalse(TimetableWidget.wideLayout(300, 120, 1.5f));
        assertFalse(TimetableWidget.wideLayout(168, 300, 1f));
        assertEquals(1, TimetableWidget.capacity(TimetableWidget.Preset.NEXT, 160, true, 1f));
        assertEquals(1, TimetableWidget.capacity(TimetableWidget.Preset.PAIR, 120, false, 2f));
        assertEquals(3, TimetableWidget.capacity(TimetableWidget.Preset.DETAIL, 220, false, 1f));
        assertEquals(2, TimetableWidget.capacity(TimetableWidget.Preset.DETAIL, 0, false, 1f));
    }

    @Test
    public void sameClassUsesTheRoomAndCampusOfEachTeachingWeek() throws Exception {
        Calendar today = Calendar.getInstance(TimeZone.getTimeZone("Asia/Shanghai"));
        today.set(2026, Calendar.DECEMBER, 13, 9, 0);
        JSONObject snapshot = new JSONObject("""
            {"personal":[{"weeks":[{"number":16,"start_date":"2026-12-13","end_date":"2026-12-19"},
              {"number":17,"start_date":"2026-12-20","end_date":"2026-12-26"}],
             "courses":[{"weekday":4,"start_section":1,"course_name":"示例课","weeks":[16,17],
              "week_arrangements":[{"weeks":[16],"location":"B107","campus":"南湖校区"},
                {"weeks":[17],"location":"A105","campus":"浑南校区"}]}]}]}
            """);
        JSONObject days = TimetableWidget.project(snapshot, today);
        JSONArray first = days.getJSONArray("2026-12-17");
        JSONArray last = days.getJSONArray("2026-12-24");
        assertEquals(1, first.length());
        assertEquals(1, last.length());
        assertEquals("B107", first.getJSONObject(0).getString("place"));
        assertEquals("A105", last.getJSONObject(0).getString("place"));
        assertEquals(480, first.getJSONObject(0).getInt("minute"));
        assertEquals(510, last.getJSONObject(0).getInt("minute"));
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
        assertEquals("上课中", TimetableWidget.nextCourse(projected, today).date);
        today.set(Calendar.HOUR_OF_DAY, 21);
        TimetableWidget.NextCourse next = TimetableWidget.nextCourse(projected, today);
        assertEquals("明天", next.date);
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
        assertEquals("上课中", TimetableWidget.nextCourse(projected, today).date);
        today.set(Calendar.HOUR_OF_DAY, 12);
        assertEquals("今天", TimetableWidget.nextCourse(projected, today).date);
        today.add(Calendar.DATE, 1);
        TimetableWidget.NextCourse later = TimetableWidget.nextCourse(projected, today);
        assertEquals("09/20", later.date);
        assertEquals("隔周课", later.course.getString("title"));
        assertEquals(0, projected.getJSONArray("2026-09-26").length());
        assertNull(TimetableWidget.nextCourse(new JSONObject("{\"2026-09-06\":\"旧版课表文本\"}"), today));
    }
}
