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
import android.util.TypedValue;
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
        NEXT(Next.class, R.string.widget_next_label, 168, 72),
        SQUARE(Square.class, R.string.widget_square_label, 168, 149),
        WIDE(TimetableWidget.class, R.string.widget_wide_label, 344, 149),
        TALL(Tall.class, R.string.widget_tall_label, 168, 302);

        final Class<? extends TimetableWidget> provider;
        final int label;
        final int width, height;

        Preset(Class<? extends TimetableWidget> provider, int label, int width, int height) {
            this.provider = provider;
            this.label = label;
            this.width = width;
            this.height = height;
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
                RemoteViews views = layout(context, preset, width, height, config.fontScale, days, today, prompt);
                views.setOnClickPendingIntent(R.id.widget_timetable, Companion.open(context, "/timetable", 7304));
                manager.updateAppWidget(id, views);
            }
        }
        scheduleTick(context, active && days.length() > 0 ? nextTick(days, today) : 0);
    }

    static int defaultHeight(Preset preset) {
        return preset == Preset.NEXT ? 48 : preset == Preset.TALL ? 245 : 120;
    }

    static boolean wideLayout(int width, int height, float scale) {
        return width >= 245 * Math.max(1f, scale) && height >= 16 + 82 * Math.max(1f, scale);
    }

    static int capacity(Preset preset, int height, boolean wide, float scale) {
        if (preset == Preset.NEXT) return 1;
        if (height <= 0) height = defaultHeight(preset);
        float factor = Math.max(1f, scale);
        float available = height - 16 - (wide ? 0 : 20 * factor);
        return Math.max(1, Math.min(7, (int) (available / ((wide ? 33 : 41) * factor))));
    }

    static RemoteViews layout(Context context, Preset preset, int width, int height, float scale,
                              JSONObject days, Calendar today, String prompt) {
        if (height <= 0) height = defaultHeight(preset);
        if (width <= 0) width = preset.width;
        if (preset == Preset.NEXT) return renderNext(context, days, today, prompt, height, scale);
        boolean wide = wideLayout(width, height, scale);
        int rows = capacity(preset, height, wide, scale);
        return renderDay(context, days, today, prompt, wide, rows, width, height, scale);
    }

    private static RemoteViews renderNext(Context context, JSONObject days, Calendar today, String prompt, int height, float scale) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_timetable_next);
        float fitted = Math.min(scale, height / 38f);
        views.setTextViewTextSize(R.id.widget_next_when, TypedValue.COMPLEX_UNIT_DIP, 12 * fitted);
        views.setTextViewTextSize(R.id.widget_next_title, TypedValue.COMPLEX_UNIT_DIP, 15 * fitted);
        NextCourse next = nextCourse(days, today);
        if (next == null) {
            boolean ready = days.optJSONArray(format(today, "yyyy-MM-dd")) != null;
            views.setContentDescription(R.id.widget_timetable, null);
            views.setTextViewText(R.id.widget_next_when, context.getString(R.string.widget_next_title));
            views.setTextViewText(R.id.widget_next_details, "");
            views.setTextViewText(R.id.widget_next_title, ready ? "暂无下一堂课" : prompt);
            views.setViewVisibility(R.id.widget_next_details, View.GONE);
        } else {
            views.setTextViewText(R.id.widget_next_title, next.course.optString("title"));
            String when = next.date + "  " + courseTime(next.course);
            String place = next.course.optString("place");
            boolean separate = height >= 54 * scale;
            views.setTextViewText(R.id.widget_next_when, separate || place.isEmpty() ? when : when + "  " + place);
            views.setTextViewText(R.id.widget_next_details, place);
            views.setViewVisibility(R.id.widget_next_details, separate && !place.isEmpty() ? View.VISIBLE : View.GONE);
            views.setContentDescription(R.id.widget_timetable, "下次课，" + when + "，" + next.course.optString("title") + "，" + place);
        }
        return views;
    }

    private static final int[] COURSE_COLORS = { R.color.widget_blue, R.color.widget_violet, R.color.widget_amber,
        R.color.widget_mint, R.color.widget_rose };

    private static RemoteViews renderDay(Context context, JSONObject days, Calendar today, String prompt,
                                         boolean wide, int rows, int width, int height, float scale) {
        RemoteViews views = new RemoteViews(context.getPackageName(), wide ? R.layout.widget_timetable_wide : R.layout.widget_timetable);
        boolean compact = width < 141 * scale;
        views.setTextViewText(R.id.widget_date, format(today, wide ? "EEE" : compact ? "M/d" : "EEE  M/d"));
        if (wide) views.setTextViewText(R.id.widget_number, format(today, "d"));
        views.removeAllViews(R.id.widget_courses);
        Agenda agenda = agenda(days, today, rows, prompt);
        views.setTextViewText(R.id.widget_summary, agenda.summary);
        if (!wide) {
            float headerScale = Math.min(scale, Math.max(1f, (width - 30) / 86f));
            views.setTextViewTextSize(R.id.widget_summary, TypedValue.COMPLEX_UNIT_DIP, 12 * headerScale);
            views.setTextViewTextSize(R.id.widget_date, TypedValue.COMPLEX_UNIT_DIP, 13 * headerScale);
        }
        views.setTextColor(R.id.widget_summary, context.getColor(agenda.active ? R.color.widget_active : R.color.widget_secondary));
        views.setViewVisibility(R.id.widget_status, agenda.entries.isEmpty() ? View.VISIBLE : View.GONE);
        views.setTextViewText(R.id.widget_status, agenda.emptyText);
        int available = height - 16 - (wide ? 0 : Math.round(20 * scale));
        int rowHeight = available / Math.max(1, agenda.entries.size());
        boolean roomy = rowHeight >= (wide ? 40 : 49) * scale && width >= (wide ? 305 : 145) * scale;
        int textHeight = wide ? (roomy ? 21 : 19) : (roomy ? 37 : 34);
        int gap = Math.max(0, Math.min(10, (rowHeight - Math.round(textHeight * scale)) / 2));
        int padding = Math.round(gap * context.getResources().getDisplayMetrics().density);
        for (Entry entry : agenda.entries) {
            RemoteViews row = new RemoteViews(context.getPackageName(), wide ? R.layout.widget_timetable_row_wide : R.layout.widget_timetable_row);
            row.setViewPadding(R.id.widget_course_row, 0, padding, 0, padding);
            row.setInt(R.id.widget_course_bar, "setColorFilter", context.getColor(COURSE_COLORS[entry.color]));
            row.setTextViewText(R.id.widget_course_time, entry.time);
            if (entry.active) row.setTextColor(R.id.widget_course_time, context.getColor(R.color.widget_active));
            row.setTextViewText(R.id.widget_course_title, entry.title);
            row.setContentDescription(R.id.widget_course_row, entry.title + "，" + entry.time + "，" + entry.place);
            row.setTextViewText(R.id.widget_course_place, entry.place);
            row.setViewVisibility(R.id.widget_course_place, entry.place.isEmpty() ? View.GONE : View.VISIBLE);
            if (!wide && width < 140 * scale) {
                float detailScale = Math.min(scale, Math.max(1f, (width - 36) / 100f));
                row.setTextViewTextSize(R.id.widget_course_time, TypedValue.COMPLEX_UNIT_DIP, 12 * detailScale);
                row.setTextViewTextSize(R.id.widget_course_place, TypedValue.COMPLEX_UNIT_DIP, 12 * detailScale);
            } else if (roomy) {
                row.setTextViewTextSize(R.id.widget_course_title, TypedValue.COMPLEX_UNIT_SP, 16);
                row.setTextViewTextSize(R.id.widget_course_place, TypedValue.COMPLEX_UNIT_SP, 13);
            }
            views.addView(R.id.widget_courses, row);
        }
        return views;
    }

    static final class Entry {
        final String title, place, time;
        final boolean active;
        final int color;

        Entry(JSONObject course, String time, boolean active, int index) {
            title = course.optString("title");
            place = course.optString("place");
            this.time = time;
            this.active = active;
            color = index % COURSE_COLORS.length;
        }
    }

    static final class Agenda {
        final List<Entry> entries = new ArrayList<>();
        String summary = "";
        String emptyText = "";
        boolean active;
    }

    static Agenda agenda(JSONObject days, Calendar today, int limit, String prompt) {
        Agenda agenda = new Agenda();
        String date = format(today, "yyyy-MM-dd");
        JSONArray courses = days.optJSONArray(date);
        if (courses == null) {
            agenda.emptyText = days.opt(date) instanceof String ? days.optString(date) : prompt;
            return agenda;
        }
        int minute = today.get(Calendar.HOUR_OF_DAY) * 60 + today.get(Calendar.MINUTE);
        List<Entry> remaining = new ArrayList<>();
        List<Entry> uncertain = new ArrayList<>();
        int active = 0;
        for (int index = 0; index < courses.length(); index++) {
            JSONObject course = courses.optJSONObject(index);
            if (course == null) continue;
            int start = course.optInt("minute", -1);
            int end = course.optInt("end", -1);
            if (end >= 0 && end <= minute) continue;
            boolean current = start >= 0 && start <= minute && minute < end;
            Entry entry = new Entry(course, current ? "至" + clock(end) : courseTime(course), current, index);
            if (start < 0 || (start <= minute && end < 0)) uncertain.add(entry);
            else remaining.add(entry);
            if (current) active++;
        }
        if (!remaining.isEmpty() || !uncertain.isEmpty()) {
            agenda.active = active > 0;
            agenda.summary = active > 1 ? "有叠课" : active == 1 ? "上课中" : remaining.isEmpty() ? "时间待定" : "余 " + remaining.size() + " 堂";
            remaining.addAll(uncertain);
            agenda.entries.addAll(remaining.subList(0, Math.min(limit, remaining.size())));
        } else {
            String status = courses.length() == 0 ? "今日无课" : "已下课";
            NextCourse next = nextCourse(days, today);
            if (next == null) agenda.emptyText = status;
            else {
                agenda.summary = status;
                agenda.entries.add(new Entry(next.course, next.date + " " + courseTime(next.course), false, 0));
            }
        }
        return agenda;
    }

    private static String clock(int minutes) {
        return String.format(Locale.ROOT, "%02d:%02d", minutes / 60, minutes % 60);
    }

    private static String courseTime(JSONObject course) {
        int minutes = course.optInt("minute", -1);
        return minutes >= 0 ? clock(minutes)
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
        Calendar tomorrow = (Calendar) today.clone();
        tomorrow.add(Calendar.DATE, 1);
        String tomorrowDate = format(tomorrow, "yyyy-MM-dd");
        for (String date : dates) {
            int order = date.compareTo(currentDate);
            JSONArray courses = days.optJSONArray(date);
            if (order < 0 || courses == null || !date.matches("[0-9]{4}-[0-9]{2}-[0-9]{2}")) continue;
            for (int index = 0; index < courses.length(); index++) {
                JSONObject course = courses.optJSONObject(index);
                if (course == null || (order == 0 && course.optInt("minute", -1) <= currentMinute)) continue;
                return new NextCourse(order == 0 ? "今天" : date.equals(tomorrowDate) ? "明天" : date.substring(5).replace('-', '/'), course);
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
