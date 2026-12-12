package io.github.rekayoo.neujwxt.shared;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.Configuration;
import android.os.Bundle;
import android.view.View;
import android.widget.RemoteViews;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.TimeZone;

public class TimetableWidget extends AppWidgetProvider {
    public static final class Next extends TimetableWidget { }
    public static final class Square extends TimetableWidget { }
    public static final class Tall extends TimetableWidget { }

    enum Preset {
        NEXT(Next.class, R.string.widget_next_label, 0, false),
        SQUARE(Square.class, R.string.widget_square_label, 2, false),
        WIDE(TimetableWidget.class, R.string.widget_wide_label, 3, true),
        TALL(Tall.class, R.string.widget_tall_label, 5, false);

        final Class<? extends TimetableWidget> provider;
        final int label;
        final int rows;
        final boolean wide;

        Preset(Class<? extends TimetableWidget> provider, int label, int rows, boolean wide) {
            this.provider = provider;
            this.label = label;
            this.rows = rows;
            this.wide = wide;
        }

        ComponentName component(Context context) {
            return new ComponentName(context, provider);
        }
    }

    static boolean installed(Context context) {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        for (Preset preset : Preset.values()) {
            if (manager.getAppWidgetIds(preset.component(context)).length > 0) return true;
        }
        return false;
    }

    private static String pending;
    private static final String TICK = "io.github.rekayoo.neujwxt.WIDGET_TICK";

    static void forget() {
        pending = null;
    }

    static boolean containsTerm(JSONObject snapshot, String code) {
        JSONArray terms = snapshot.optJSONArray("personal");
        for (int index = 0; terms != null && index < terms.length(); index++) {
            JSONObject term = terms.optJSONObject(index);
            if (term != null && code.equals(term.optString("term_code")) && term.optJSONArray("courses") != null
                    && term.optJSONArray("weeks") != null && term.optJSONArray("weeks").length() > 0) return true;
        }
        return false;
    }

    static Calendar now() {
        return Calendar.getInstance(TimeZone.getTimeZone("Asia/Shanghai"));
    }

    static void accept(Context context, JSONObject data, boolean single) throws JSONException {
        SharedPreferences config = Companion.prefs(context);
        if (data == null || config.getBoolean("signed_out", false) || config.getString("identity", "").isEmpty()) return;
        JSONObject snapshot = single ? new JSONObject().put("personal", new JSONArray().put(data)) : data;
        Calendar today = now();
        if (single && teachingWeek(data.optJSONArray("weeks"), format(today, "yyyy-MM-dd")) <= 0) return;
        JSONObject days = project(snapshot, today);
        if (days.length() == 0) return;
        if (single) {
            JSONObject previous = readDays(pending == null ? config.getString("timetable", "{}") : pending);
            mergeFuture(days, previous, data, today);
        }
        String encoded = days.toString();
        if (installed(context)) {
            pending = null;
            config.edit().putString("timetable", encoded).apply();
            render(context);
        } else {
            pending = encoded;
        }
    }

    static void mergeFuture(JSONObject days, JSONObject previous, JSONObject term, Calendar today) throws JSONException {
        String date = format(today, "yyyy-MM-dd");
        java.util.Iterator<String> keys = previous.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            JSONArray entries = previous.optJSONArray(key);
            if (key.compareTo(date) > 0 && entries != null && teachingWeek(term.optJSONArray("weeks"), key) <= 0) {
                days.put(key, entries);
            }
        }
    }

    private static JSONObject readDays(String value) {
        try {
            return new JSONObject(value);
        } catch (JSONException ignored) {
            return new JSONObject();
        }
    }

    @Override
    public void onEnabled(Context context) {
        synchronized (Companion.STATE) {
            if (pending != null) Companion.prefs(context).edit().putString("timetable", pending).apply();
            pending = null;
        }
        Companion.schedule(context, true);
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        if (TICK.equals(action) || Intent.ACTION_TIME_CHANGED.equals(action) || Intent.ACTION_DATE_CHANGED.equals(action)) {
            if (installed(context)) render(context);
            return;
        }
        super.onReceive(context, intent);
    }

    static long nextTick(JSONObject days, Calendar today) {
        int minute = today.get(Calendar.HOUR_OF_DAY) * 60 + today.get(Calendar.MINUTE);
        int boundary = 1440;
        JSONArray todayCourses = days.optJSONArray(format(today, "yyyy-MM-dd"));
        for (int index = 0; todayCourses != null && index < todayCourses.length(); index++) {
            JSONObject item = todayCourses.optJSONObject(index);
            if (item == null) continue;
            int start = item.optInt("minute", -1);
            int end = item.optInt("end", -1);
            if (start > minute) boundary = Math.min(boundary, start);
            if (end > minute) boundary = Math.min(boundary, end);
        }
        Calendar tick = (Calendar) today.clone();
        tick.set(Calendar.HOUR_OF_DAY, 0);
        tick.set(Calendar.MINUTE, 0);
        tick.set(Calendar.SECOND, 0);
        tick.set(Calendar.MILLISECOND, 0);
        tick.add(Calendar.MINUTE, boundary);
        return tick.getTimeInMillis();
    }

    static void scheduleTick(Context context, long at) {
        AlarmManager alarms = context.getSystemService(AlarmManager.class);
        Intent intent = new Intent(context, TimetableWidget.class).setAction(TICK);
        PendingIntent tick = PendingIntent.getBroadcast(context, 7305, intent, PendingIntent.FLAG_IMMUTABLE);
        if (at == 0) alarms.cancel(tick);
        else alarms.set(AlarmManager.RTC, at, tick);
    }

    @Override
    public void onAppWidgetOptionsChanged(Context context, AppWidgetManager manager, int id, Bundle options) {
        render(context);
    }

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] ids) {
        render(context);
        Companion.schedule(context, false);
    }

    @Override
    public void onDisabled(Context context) {
        Companion.removeWidget(context);
    }

    static void render(Context context) {
        synchronized (Companion.STATE) {
            SharedPreferences config = Companion.prefs(context);
            boolean signedOut = config.getBoolean("signed_out", false);
            JSONObject days = signedOut ? new JSONObject() : readDays(config.getString("timetable", "{}"));
            renderInstances(context, days, now(), signedOut ? "点按登录" : "点按同步课表");
        }
    }

    private static void renderInstances(Context context, JSONObject days, Calendar today, String prompt) {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        Configuration config = context.getResources().getConfiguration();
        boolean landscape = config.orientation == Configuration.ORIENTATION_LANDSCAPE;
        boolean active = false;
        for (Preset preset : Preset.values()) {
            for (int id : manager.getAppWidgetIds(preset.component(context))) {
                active = true;
                Bundle options = manager.getAppWidgetOptions(id);
                int height = options.getInt(landscape ? AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT : AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT);
                int width = options.getInt(landscape ? AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH : AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH);
                boolean wide = width > 0 ? width >= 225 : preset.wide;
                int rows = capacity(preset, height, wide, config.fontScale);
                RemoteViews views = preset == Preset.NEXT ? renderNext(context, days, today, prompt)
                    : renderDay(context, days, today, prompt, wide, rows);
                views.setOnClickPendingIntent(R.id.widget_timetable, Companion.open(context, "/timetable", 7304));
                manager.updateAppWidget(id, views);
            }
        }
        scheduleTick(context, active && days.length() > 0 ? nextTick(days, today) : 0);
    }

    static int capacity(Preset preset, int height, boolean wide, float scale) {
        if (height <= 0) return preset.rows;
        float factor = Math.max(1f, scale);
        return Math.max(1, Math.min(7, (int) ((height - 16 - 19 * factor) / ((wide ? 27 : 41) * factor))));
    }

    private static RemoteViews renderNext(Context context, JSONObject days, Calendar today, String prompt) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_timetable_next);
        NextCourse next = nextCourse(days, today);
        if (next == null) {
            boolean ready = days.optJSONArray(format(today, "yyyy-MM-dd")) != null;
            views.setTextViewText(R.id.widget_next_title, ready ? "暂无下一堂课" : prompt);
            views.setViewVisibility(R.id.widget_next_details, View.GONE);
        } else {
            views.setTextViewText(R.id.widget_next_title, next.course.optString("title"));
            views.setTextViewText(R.id.widget_next_when, next.date + "  " + courseTime(next.course));
            String place = next.course.optString("place");
            views.setTextViewText(R.id.widget_next_details, place);
            views.setViewVisibility(R.id.widget_next_details, place.isEmpty() ? View.GONE : View.VISIBLE);
        }
        return views;
    }

    private static RemoteViews renderDay(Context context, JSONObject days, Calendar today, String prompt, boolean wide, int rows) {
        String date = format(today, "yyyy-MM-dd");
        JSONArray courses = days.optJSONArray(date);
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_timetable);
        views.setTextViewText(R.id.widget_date, format(today, "M/d EEE"));
        views.removeAllViews(R.id.widget_courses);
        int count = courses == null ? 0 : courses.length();
        views.setViewVisibility(R.id.widget_status, count == 0 ? View.VISIBLE : View.GONE);
        if (count == 0) {
            Object previous = days.opt(date);
            String status = courses != null ? "今日无排课" : previous instanceof String ? (String) previous : prompt;
            views.setTextViewText(R.id.widget_status, status);
        }
        int first = firstVisible(courses, today, rows);
        for (int index = first; index < Math.min(count, first + rows); index++) {
            JSONObject course = courses.optJSONObject(index);
            if (course == null) continue;
            RemoteViews row = new RemoteViews(context.getPackageName(), wide ? R.layout.widget_timetable_row_wide : R.layout.widget_timetable_row);
            row.setTextViewText(R.id.widget_course_time, courseTime(course));
            row.setTextViewText(R.id.widget_course_title, course.optString("title"));
            String place = course.optString("place");
            row.setTextViewText(R.id.widget_course_place, place);
            row.setViewVisibility(R.id.widget_course_place, place.isEmpty() ? View.GONE : View.VISIBLE);
            views.addView(R.id.widget_courses, row);
        }
        if (count > rows) views.setTextViewText(R.id.widget_date, (first + 1) + "–" + (first + rows) + " / " + count);
        return views;
    }

    static int firstVisible(JSONArray courses, Calendar today, int rows) {
        if (courses == null || courses.length() <= rows) return 0;
        int minute = today.get(Calendar.HOUR_OF_DAY) * 60 + today.get(Calendar.MINUTE);
        for (int index = 0; index < courses.length() - rows; index++) {
            JSONObject course = courses.optJSONObject(index);
            if (course == null) continue;
            int start = course.optInt("minute", -1);
            int end = course.optInt("end", start < 0 ? -1 : start + 45);
            if (end < 0 || end > minute) return index;
        }
        return courses.length() - rows;
    }

    private static String courseTime(JSONObject course) {
        int minutes = course.optInt("minute", -1);
        return minutes >= 0 ? String.format(Locale.ROOT, "%02d:%02d", minutes / 60, minutes % 60)
            : course.optInt("section") + "节";
    }

    static final class NextCourse {
        final String date;
        final JSONObject course;

        NextCourse(String date, JSONObject course) {
            this.date = date;
            this.course = course;
        }
    }

    static NextCourse nextCourse(JSONObject days, Calendar today) {
        int currentMinute = today.get(Calendar.HOUR_OF_DAY) * 60 + today.get(Calendar.MINUTE);
        List<String> dates = new ArrayList<>();
        days.keys().forEachRemaining(dates::add);
        dates.sort(Comparator.naturalOrder());
        String currentDate = format(today, "yyyy-MM-dd");
        for (String date : dates) {
            int order = date.compareTo(currentDate);
            JSONArray courses = days.optJSONArray(date);
            if (order < 0 || courses == null || !date.matches("[0-9]{4}-[0-9]{2}-[0-9]{2}")) continue;
            for (int index = 0; index < courses.length(); index++) {
                JSONObject course = courses.optJSONObject(index);
                if (course == null || (order == 0 && course.optInt("minute", -1) <= currentMinute)) continue;
                return new NextCourse(order == 0 ? "今天" : date.substring(5).replace('-', '/'), course);
            }
        }
        return null;
    }

    static JSONObject project(JSONObject snapshot, Calendar today) throws JSONException {
        JSONObject result = new JSONObject();
        JSONArray terms = snapshot.optJSONArray("personal");
        if (terms == null || terms.length() == 0) return result;
        String current = snapshot.optString("current", "");
        String firstDate = format(today, "yyyy-MM-dd");
        String lastDate = "";
        for (int index = 0; index < terms.length(); index++) {
            JSONObject item = terms.optJSONObject(index);
            if (item == null || item.optJSONArray("courses") == null) continue;
            JSONArray weeks = item.optJSONArray("weeks");
            for (int slot = 0; weeks != null && slot < weeks.length(); slot++) {
                JSONObject week = weeks.optJSONObject(slot);
                if (week == null || week.optInt("number") <= 0 || week.optString("start_date").isEmpty()) continue;
                String end = week.optString("end_date");
                if (end.compareTo(lastDate) > 0) lastDate = end;
            }
        }
        if (lastDate.compareTo(firstDate) < 0) return result;
        Calendar day = (Calendar) today.clone();
        for (int offset = 0; offset < 370; offset++, day.add(Calendar.DATE, 1)) {
            String date = format(day, "yyyy-MM-dd");
            if (date.compareTo(lastDate) > 0) break;
            int weekday = (day.get(Calendar.DAY_OF_WEEK) + 5) % 7 + 1;
            JSONArray daily = new JSONArray();
            boolean matched = false;
            for (int termIndex = 0; termIndex < terms.length(); termIndex++) {
                JSONObject term = terms.optJSONObject(termIndex);
                if (term == null) continue;
                int week = teachingWeek(term.optJSONArray("weeks"), date);
                JSONArray courses = term.optJSONArray("courses");
                if (week <= 0 || courses == null) continue;
                if (matched && (current.isEmpty() || !current.equals(term.optString("term_code")))) continue;
                daily = describe(term, courses, weekday, week);
                matched = true;
                if (!current.isEmpty() && current.equals(term.optString("term_code"))) break;
            }
            if (matched) result.put(date, daily);
        }
        return result;
    }

    private static int teachingWeek(JSONArray weeks, String date) {
        if (weeks == null) return 0;
        for (int index = 0; index < weeks.length(); index++) {
            JSONObject week = weeks.optJSONObject(index);
            if (week == null) continue;
            if (week.optString("start_date").compareTo(date) <= 0 && week.optString("end_date").compareTo(date) >= 0) {
                return week.optInt("number");
            }
        }
        return 0;
    }

    private static JSONArray describe(JSONObject term, JSONArray courses, int weekday, int week) throws JSONException {
        List<JSONObject> meetings = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        for (int index = 0; index < courses.length(); index++) {
            JSONObject course = courses.optJSONObject(index);
            if (course == null || course.optInt("weekday") != weekday || !containsWeek(course.optJSONArray("weeks"), week)) continue;
            int section = course.optInt("start_section");
            String title = text(course, "course_name", 40);
            if (section < 1 || section > 30 || title.isEmpty()) continue;
            String place = text(course, "location", 32);
            int minute = slotMinute(term, course, section, false);
            int last = Math.max(section, course.optInt("end_section", section));
            int end = slotMinute(term, course, last, true);
            JSONObject meeting = new JSONObject().put("section", section).put("minute", minute).put("title", title).put("place", place);
            if (end > minute) meeting.put("end", end);
            if (seen.add(meeting.toString())) meetings.add(meeting);
        }
        meetings.sort(Comparator.comparingInt(TimetableWidget::sortMinute)
            .thenComparingInt(meeting -> meeting.optInt("section")).thenComparing(meeting -> meeting.optString("title")));
        return new JSONArray(meetings);
    }

    private static int sortMinute(JSONObject meeting) {
        int minute = meeting.optInt("minute");
        if (minute >= 0) return minute;
        int section = meeting.optInt("section");
        return section <= 4 ? EARLY_MORNING[section - 1] : 1440 + section;
    }

    private static int slotMinute(JSONObject term, JSONObject course, int section, boolean end) {
        String field = end ? "end_time" : "start_time";
        int explicit = parseMinute(course.optString(field));
        if (explicit >= 0) return explicit;
        String campus = course.optString("campus", "").trim();
        String code = campus;
        JSONArray campuses = term.optJSONArray("campuses");
        for (int index = 0; campuses != null && index < campuses.length(); index++) {
            JSONObject item = campuses.optJSONObject(index);
            if (item != null && (campus.equals(item.optString("name")) || campus.equals(item.optString("code")))) {
                code = item.optString("code");
                campus = item.optString("name");
                break;
            }
        }
        JSONObject catalog = term.optJSONObject("sections_by_campus");
        JSONArray sections = catalog == null || code.isEmpty() || code.equals("all") ? null : catalog.optJSONArray(code);
        if (sections == null && catalog != null && (campus.isEmpty() || code.equals("all"))) sections = catalog.optJSONArray("all");
        for (int index = 0; sections != null && index < sections.length(); index++) {
            JSONObject slot = sections.optJSONObject(index);
            if (slot == null || slot.optInt("number") != section) continue;
            int official = parseMinute(slot.optString(field));
            if (official >= 0) return official;
        }
        int start = schoolStartMinute(campus, code, section);
        return end && start >= 0 ? start + 45 : start;
    }

    private static final int[] EARLY_MORNING = {480, 535, 600, 655};
    private static final int[] HUNNAN_MORNING = {510, 565, 630, 685};
    private static final int[] AFTERNOON = {840, 895, 960, 1015, 1110, 1165, 1220, 1275};

    private static int schoolStartMinute(String campus, String code, int section) {
        if (section >= 5 && section <= 12) return AFTERNOON[section - 5];
        if (section > 4) return -1;
        if (campus.contains("浑南") || code.equals("01")) return HUNNAN_MORNING[section - 1];
        if (campus.contains("南湖") || campus.contains("东校区") || campus.equals("东区") || campus.startsWith("网络") || code.equals("00")) {
            return EARLY_MORNING[section - 1];
        }
        return -1;
    }

    private static int parseMinute(String value) {
        String time = value.trim();
        if (!time.matches("[0-9]{1,2}:[0-9]{2}(:[0-9]{2})?")) return -1;
        String[] parts = time.split(":");
        int hour = Integer.parseInt(parts[0]);
        int minute = Integer.parseInt(parts[1]);
        return hour < 24 && minute < 60 ? hour * 60 + minute : -1;
    }

    private static boolean containsWeek(JSONArray weeks, int week) {
        if (weeks == null) return false;
        for (int index = 0; index < weeks.length(); index++) {
            if (weeks.optInt(index) == week) return true;
        }
        return false;
    }

    private static String format(Calendar date, String pattern) {
        SimpleDateFormat formatter = new SimpleDateFormat(pattern, Locale.SIMPLIFIED_CHINESE);
        formatter.setTimeZone(date.getTimeZone());
        return formatter.format(date.getTime());
    }

    private static String text(JSONObject value, String field, int limit) {
        if (value.isNull(field)) return "";
        String clean = value.optString(field).replaceAll("[\\s\\p{Cntrl}]+", " ").trim();
        if (clean.codePointCount(0, clean.length()) <= limit) return clean;
        return clean.substring(0, clean.offsetByCodePoints(0, limit)) + "…";
    }
}
