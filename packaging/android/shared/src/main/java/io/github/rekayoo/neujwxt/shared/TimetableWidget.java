package io.github.rekayoo.neujwxt.shared;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.os.Build;
import android.os.Bundle;
import android.util.SizeF;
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
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.TimeZone;

public class TimetableWidget extends AppWidgetProvider {
    public static final class Next extends TimetableWidget { }
    public static final class Square extends TimetableWidget { }

    enum Preset {
        NEXT(Next.class, R.string.widget_next_label, 244, 74),
        PAIR(Square.class, R.string.widget_square_label, 164, 164),
        DETAIL(TimetableWidget.class, R.string.widget_wide_label, 344, 244);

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
    private static JSONObject pendingExams;
    private static long pendingChecked;
    private static final String TICK = "io.github.rekayoo.neujwxt.WIDGET_TICK";
    static final String ROOM_FOCUS = "widget_room_focus";
    private static final int LEAD_MINUTES = 10;
    private static final int GRACE_MINUTES = 5;

    static void forget() {
        pending = null;
        pendingExams = null;
        pendingChecked = 0;
        WidgetExams.reset();
    }

    static void acceptExams(Context context, JSONObject data, boolean current, long request) throws JSONException {
        SharedPreferences config = Companion.prefs(context);
        if (config.getBoolean("signed_out", false) || config.getString("identity", "").isEmpty()) return;
        JSONObject terms = pendingExams == null ? readDays(config.getString(WidgetExams.KEY, "{}")) : pendingExams;
        if (!WidgetExams.accept(terms, data, now(), request)) return;
        if (current) pendingChecked = System.currentTimeMillis();
        if (!WidgetOptions.usesExams(context)) {
            pendingExams = terms;
            return;
        }
        pendingExams = null;
        SharedPreferences.Editor edit = config.edit().putString(WidgetExams.KEY, terms.toString());
        if (pendingChecked > 0) edit.putLong(WidgetExams.CHECKED, pendingChecked);
        pendingChecked = 0;
        edit.apply();
        render(context);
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
            if (pendingExams != null && WidgetOptions.usesExams(context)) {
                Companion.prefs(context).edit().putString(WidgetExams.KEY, pendingExams.toString())
                    .putLong(WidgetExams.CHECKED, pendingChecked).apply();
                pendingExams = null;
                pendingChecked = 0;
            }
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

    static long nextTick(JSONObject days, Calendar today, boolean focus) {
        int minute = today.get(Calendar.HOUR_OF_DAY) * 60 + today.get(Calendar.MINUTE);
        int boundary = 1440;
        JSONArray todayCourses = days.optJSONArray(format(today, "yyyy-MM-dd"));
        for (int index = 0; todayCourses != null && index < todayCourses.length(); index++) {
            JSONObject item = todayCourses.optJSONObject(index);
            if (item == null) continue;
            int start = item.optInt("minute", -1);
            int end = item.optInt("end", -1);
            if (focus && start - LEAD_MINUTES > minute) boundary = Math.min(boundary, start - LEAD_MINUTES);
            if (focus && start >= 0 && start + GRACE_MINUTES > minute && (end < 0 || end > minute)) {
                boundary = Math.min(boundary, start + GRACE_MINUTES);
            }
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
        if (at == 0) {
            alarms.cancel(tick);
            return;
        }
        try {
            if (Build.VERSION.SDK_INT < 31 || alarms.canScheduleExactAlarms()) {
                alarms.setExact(AlarmManager.RTC, at, tick);
            } else {
                alarms.set(AlarmManager.RTC, at, tick);
            }
        } catch (SecurityException revoked) {
            alarms.set(AlarmManager.RTC, at, tick);
        }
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
    public void onDeleted(Context context, int[] ids) {
        SharedPreferences.Editor edit = Companion.prefs(context).edit();
        for (int id : ids) edit.remove(WidgetOptions.key(Preset.DETAIL, id));
        edit.apply();
    }

    @Override
    public void onDisabled(Context context) {
        Companion.removeWidget(context);
        render(context);
    }

    static void render(Context context) {
        synchronized (Companion.STATE) {
            SharedPreferences config = Companion.prefs(context);
            if (!WidgetOptions.usesExams(context)) config.edit().remove(WidgetExams.KEY).remove(WidgetExams.CHECKED).apply();
            boolean signedOut = config.getBoolean("signed_out", false);
            JSONObject days = signedOut ? new JSONObject() : readDays(config.getString("timetable", "{}"));
            Calendar today = now();
            WidgetExams.Schedule exam = signedOut ? null : WidgetExams.upcoming(readDays(config.getString(WidgetExams.KEY, "{}")), today);
            renderInstances(context, days, today, signedOut ? "点按登录" : "点按同步课表", exam);
        }
    }

    private static void renderInstances(Context context, JSONObject days, Calendar today, String prompt, WidgetExams.Schedule exam) {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        boolean active = false;
        boolean focus = false;
        RoomFocus room = upcomingRoom(days, today);
        for (Preset preset : Preset.values()) {
            for (int id : manager.getAppWidgetIds(preset.component(context))) {
                active = true;
                Bundle options = manager.getAppWidgetOptions(id);
                WidgetOptions preferences = WidgetOptions.read(context, preset, id);
                focus |= preferences.focus;
                JSONObject selected = preferences.select(days, today, preset);
                manager.updateAppWidget(id, responsive(context, preset, options, selected, today, prompt,
                    preferences.focus ? room : null, preferences.exams ? exam : null));
            }
        }
        boolean hasExam = exam != null && exam.hasTime();
        long boundary = nextTick(days, today, focus);
        if (hasExam) boundary = Math.min(boundary, exam.boundary);
        scheduleTick(context, active && (days.length() > 0 || hasExam) ? boundary : 0);
    }

    static RemoteViews responsive(Context context, Preset preset, Bundle options, JSONObject days, Calendar today, String prompt, RoomFocus room, WidgetExams.Schedule exam) {
        PendingIntent open = Companion.open(context, "/timetable", 7304);
        java.util.function.Function<SizeF, RemoteViews> create = size -> {
            int width = size.getWidth() > 0 ? (int) size.getWidth() : preset.width;
            int height = size.getHeight() > 0 ? (int) size.getHeight() : defaultHeight(preset);
            float scale = context.getResources().getConfiguration().fontScale;
            RemoteViews views = compose(context, preset, width, height, scale, days, today, prompt, room, exam);
            int layout = views.getLayoutId();
            if (layout == R.layout.widget_combined || layout == R.layout.widget_combined_wide) {
                views.setOnClickPendingIntent(R.id.widget_course_panel, open);
            } else if (layout != R.layout.widget_exam_only && layout != R.layout.widget_exam_short
                    && layout != R.layout.widget_exam_compact && layout != R.layout.widget_exam_list) {
                views.setOnClickPendingIntent(R.id.widget_timetable, open);
            }
            return views;
        };
        if (Build.VERSION.SDK_INT >= 31) {
            List<SizeF> sizes = options.getParcelableArrayList(AppWidgetManager.OPTION_APPWIDGET_SIZES);
            if (sizes != null && !sizes.isEmpty() && sizes.size() <= 16) {
                LinkedHashMap<SizeF, RemoteViews> variants = new LinkedHashMap<>();
                for (SizeF size : sizes) {
                    if (size != null && size.getWidth() > 0 && size.getHeight() > 0) variants.computeIfAbsent(size, create);
                }
                if (!variants.isEmpty()) return new RemoteViews(variants);
            }
        }
        SizeF portrait = hostSize(options, false);
        SizeF landscape = hostSize(options, true);
        RemoteViews normal = create.apply(portrait);
        return landscape.equals(portrait) || landscape.getWidth() <= 0 || landscape.getHeight() <= 0
            ? normal : new RemoteViews(create.apply(landscape), normal);
    }

    static RemoteViews compose(Context context, Preset preset, int width, int height, float scale, JSONObject days,
                               Calendar today, String prompt, RoomFocus room, WidgetExams.Schedule exams) {
        if (exams == null || exams.confirmedEmpty) {
            return coursePanel(context, preset, width, height, scale, days, today, prompt, room);
        }
        Agenda schedule = agenda(days, today, 7, prompt);
        if (room == null && exams.hasTime()) {
            WidgetExams.Exam first = exams.entries.get(0);
            boolean examToday = first.date.equals("今天") || first.date.equals("进行中");
            boolean noCourse = preset == Preset.NEXT ? nextCourse(days, today) == null : schedule.entries.isEmpty();
            if (noCourse || examToday && !schedule.previewDay.isEmpty()) {
                return WidgetExamPanel.alone(context, exams, width, height, scale);
            }
        }
        if (preset != Preset.DETAIL) return coursePanel(context, preset, width, height, scale, days, today, prompt, room);
        boolean side = exams.entries.size() > 1 && width >= 480 && height >= 150 && width > height * 1.15f;
        int examWidth = side ? (width - 1) * 44 / 100 : width;
        int courseWidth = side ? width - 1 - examWidth : width;
        WidgetExamPanel section = WidgetExamPanel.besideCourses(context, exams, examWidth, height, scale,
            side, room == null ? schedule.entries.size() : 1);
        int remaining = side ? height : Math.max(40, height - section.height - 1);
        RemoteViews panel = new RemoteViews(context.getPackageName(), side ? R.layout.widget_combined_wide : R.layout.widget_combined);
        panel.removeAllViews(R.id.widget_course_panel);
        panel.addView(R.id.widget_course_panel, coursePanel(context, remaining < 100 ? Preset.NEXT : preset,
            courseWidth, remaining, scale, days, today, prompt, room));
        panel.removeAllViews(R.id.widget_exam_slot);
        panel.addView(R.id.widget_exam_slot, section.views);
        return panel;
    }

    private static RemoteViews coursePanel(Context context, Preset preset, int width, int height, float scale,
                                          JSONObject days, Calendar today, String prompt, RoomFocus room) {
        return room == null
            ? layout(context, height < 83 ? Preset.NEXT : preset, width, height, scale, days, today, prompt)
            : renderRoom(context, room, width, height, scale);
    }


    static SizeF hostSize(Bundle options, boolean landscape) {
        int minWidth = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH);
        int maxWidth = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH);
        int minHeight = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT);
        int maxHeight = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT);
        int width = landscape ? maxWidth : minWidth;
        int height = landscape ? minHeight : maxHeight;
        return new SizeF(width > 0 ? width : Math.max(minWidth, maxWidth),
            height > 0 ? height : Math.max(minHeight, maxHeight));
    }

    static int defaultHeight(Preset preset) {
        return preset == Preset.NEXT ? 40 : 104;
    }

    static boolean wideLayout(int width, int height, float scale) {
        return width >= 220 * Math.max(1f, scale) && height >= 100;
    }

    static int capacity(Preset preset, int height, boolean wide, float scale) {
        if (preset == Preset.NEXT) return 1;
        if (height <= 0) height = defaultHeight(preset);
        float factor = Math.max(1f, scale);
        float available = height - 16 - 18 * Math.min(factor, 1.3f);
        int minimum = wide ? 38 : 48;
        int fit = (int) (available / (minimum * factor));
        // The compact pair fits two 35 dp bands at the default text size.
        if (available >= (factor == 1 ? 70 : 80 * factor)) fit = Math.max(2, fit);
        return Math.max(1, Math.min(preset == Preset.PAIR ? 2 : 7, fit));
    }

    private static float panelScale(int width, int height) {
        float landscape = Math.min(width / 350f, height / 255f);
        float portrait = Math.min(width / 215f, height / 395f);
        return Math.max(1f, Math.min(1.6f, Math.max(landscape, portrait)));
    }

    static RemoteViews layout(Context context, Preset preset, int width, int height, float scale,
                              JSONObject days, Calendar today, String prompt) {
        if (height <= 0) height = defaultHeight(preset);
        if (width <= 0) width = preset.width;
        scale = Math.max(1f, scale);
        NextCourse next = preset == Preset.NEXT ? nextCourse(days, today) : null;
        if (next != null && height < 100) {
            return renderNext(context, next, width, height, scale);
        }
        return renderDay(context, preset, next, days, today, prompt, width, height, scale);
    }

    static void text(RemoteViews views, int id, CharSequence value, float size) {
        views.setTextViewText(id, value);
        views.setTextViewTextSize(id, TypedValue.COMPLEX_UNIT_DIP, size);
    }

    static final class RoomFocus {
        final String room, building, title, time, place;
        final WidgetPlace address;

        RoomFocus(JSONObject course) {
            title = course.optString("title").trim();
            time = courseTime(course);
            place = displayPlace(course);
            address = new WidgetPlace(place);
            room = address.room.isEmpty() ? place : address.room;
            building = address.room.isEmpty() ? "" : address.fullBuilding;
        }
    }

    static RoomFocus upcomingRoom(JSONObject days, Calendar today) {
        JSONArray courses = days.optJSONArray(format(today, "yyyy-MM-dd"));
        int minute = today.get(Calendar.HOUR_OF_DAY) * 60 + today.get(Calendar.MINUTE);
        int earliest = minute + LEAD_MINUTES + 1;
        JSONObject next = null;
        for (int index = 0; courses != null && index < courses.length(); index++) {
            JSONObject course = courses.optJSONObject(index);
            if (course == null) continue;
            int start = course.optInt("minute", -1);
            int end = course.optInt("end", -1);
            if (start < 0 || start + GRACE_MINUTES <= minute || (end >= 0 && end <= minute)
                    || start > earliest || start > minute + LEAD_MINUTES) continue;
            next = start == earliest ? null : course;
            earliest = start;
        }
        if (next == null || next.isNull("place")) return null;
        RoomFocus room = new RoomFocus(next);
        return room.title.isEmpty() || room.place.isEmpty() || room.place.contains("待定") ? null : room;
    }

    // Dedicated room labels can use two lines only when it improves legibility.
    // Keep a short code intact and never leave a single character on its own.
    private static String roomLabel(String code, Paint measure, float width, float height) {
        int length = code.codePointCount(0, code.length());
        if (length <= 5 || height < 36 || roomUnits(code, measure) * 17 <= width) return code;
        int middle = code.offsetByCodePoints(0, (length + 1) / 2);
        int split = middle;
        for (int i = 1; i < code.length() - 2; i++) {
            if ("-－ ".indexOf(code.charAt(i)) >= 0 && Math.abs(i + 1 - middle) <= 1) {
                split = i + 1;
                break;
            }
        }
        return code.substring(0, split).trim() + "\n" + code.substring(split).trim();
    }

    private static float roomUnits(String label, Paint measure) {
        int split = label.indexOf('\n');
        if (split < 0) return measure.measureText(label) / measure.getTextSize();
        float first = measure.measureText(label, 0, split);
        float second = measure.measureText(label, split + 1, label.length());
        return Math.max(first, second) / measure.getTextSize();
    }

    static RemoteViews renderRoom(Context context, RoomFocus room, int width, int height, float scale) {
        boolean side = height < 98 || width >= 1.65f * height || width >= 284 && width >= height;
        RemoteViews views = new RemoteViews(context.getPackageName(), side ? R.layout.widget_room_wide : R.layout.widget_room);
        float density = context.getResources().getDisplayMetrics().density;
        int inset = width < 240 ? 12 : 16;
        int padding = Math.round(density * inset);
        views.setViewPadding(R.id.widget_timetable, padding, 0, padding, 0);
        int inner = width - 2 * inset;
        Paint measure = new Paint(Paint.ANTI_ALIAS_FLAG);
        measure.setTypeface(Typeface.DEFAULT_BOLD);
        measure.setTextSize(100);
        float factor = Math.min(1.25f, Math.max(1f, scale));
        float textWidth = side ? (inner - 6) / 2f - 2 : inner - 2;
        boolean showTime = !side || height >= 70;
        boolean building = !room.building.isEmpty();
        float idealTitle = Math.min(26 * factor, height * (side ? 0.215f : 0.128f));
        float oneLine = textWidth * 100 / measure.measureText(room.title);
        int titleLines = (height >= 140 || textWidth < 55 && height >= 70) && oneLine < idealTitle * 0.82f ? 2 : 1;
        float titleSize = Math.max(side && width < 130 ? 8 : 10, Math.min(idealTitle, oneLine * titleLines));
        float timeSize = Math.max(12, Math.min(21 * factor, height * (side ? 0.17f : 0.1f)));
        timeSize = Math.min(timeSize, textWidth * 100 / measure.measureText(room.time));
        float buildingSize = Math.max(11, Math.min(22 * factor, height * (side ? 0.18f : 0.105f)));
        if (building) {
            float buildingFit = textWidth * 100 / measure.measureText(room.building);
            buildingSize = Math.min(buildingSize, Math.max(12, buildingFit));
        }
        String code = roomLabel(room.room, measure, textWidth, height);
        if (room.address.room.isEmpty() && roomUnits(room.room, measure) * 12 > textWidth) {
            code = room.address.fitBuilding(12, textWidth).toString();
        }
        boolean wrap = code.contains("\n");
        float widthLimit = textWidth / roomUnits(code, measure);
        float roomSize = Math.min(widthLimit, height * (side ? .67f : .36f) / (wrap ? 2 : 1));
        float roomHeight = roomSize * (wrap ? 3f : building ? 1.2f : 1.45f);
        float detailsHeight = 1.46f * (titleSize * titleLines + (building ? buildingSize : 0)) + (showTime ? 1.23f * timeSize : 0);
        float fit = Math.min(1f, (height - (side ? 6 : 16)) / (detailsHeight + (side ? 0 : roomHeight)));
        text(views, R.id.widget_room_title, room.title, titleSize * fit);
        views.setInt(R.id.widget_room_title, "setMaxLines", titleLines);
        text(views, R.id.widget_room_building, room.address.fitBuilding(buildingSize * fit, textWidth), buildingSize * fit);
        views.setViewVisibility(R.id.widget_room_building, building ? View.VISIBLE : View.GONE);
        text(views, R.id.widget_room_time, room.time, timeSize * fit);
        views.setViewVisibility(R.id.widget_room_time, showTime ? View.VISIBLE : View.GONE);
        views.setInt(R.id.widget_room_code, "setMaxLines", wrap ? 2 : 1);
        text(views, R.id.widget_room_code, code, side ? roomSize : roomSize * fit);
        views.setContentDescription(R.id.widget_timetable, room.time + "，" + room.title + "，" + room.place);
        return views;
    }

    private static RemoteViews renderStatus(Context context, String status, int width, int height, float scale) {
        RemoteViews panel = new RemoteViews(context.getPackageName(), R.layout.widget_timetable_status);
        int icon = 0;
        String label = status;
        if (status.equals("今日无课")) {
            icon = R.drawable.widget_status_free;
        } else if (status.equals("已下课")) {
            icon = R.drawable.widget_status_done;
            label = width >= 150 ? "今日课程已结束" : "今日已下课";
        } else if (status.equals("点按同步课表")) {
            icon = R.drawable.widget_status_sync;
        } else if (status.equals("点按登录")) {
            icon = R.drawable.widget_status_login;
        }
        boolean action = icon == R.drawable.widget_status_sync || icon == R.drawable.widget_status_login;
        Paint measure = new Paint(Paint.ANTI_ALIAS_FLAG);
        measure.setTypeface(Typeface.DEFAULT_BOLD);
        measure.setTextSize(100);
        float fit = (width - 2 * Math.min(20, width * .09f)) * 100 / Math.max(1, measure.measureText(label));
        float ideal = Math.min(40, Math.max(20 * scale, width / 8f));
        float size = Math.min(ideal, Math.min(height * .36f, fit));
        text(panel, R.id.widget_status, label, size);
        panel.setTextColor(R.id.widget_status, context.getColor(action ? R.color.widget_active : R.color.widget_primary));
        panel.setTextViewCompoundDrawables(R.id.widget_status, 0, height >= 102 ? icon : 0, 0, 0);
        return panel;
    }

    private static RemoteViews renderNext(Context context, NextCourse next, int width, int height, float scale) {
        boolean narrow = width < 150 || height >= 88 && width < 2.45f * height;
        RemoteViews views = new RemoteViews(context.getPackageName(), narrow ? R.layout.widget_timetable_next_compact : R.layout.widget_timetable_next);
        int insetDp = narrow || height < 56 ? 14 : 11;
        int inset = Math.round(insetDp * context.getResources().getDisplayMetrics().density);
        views.setViewPadding(R.id.widget_timetable, inset, 0, inset, 0);
        float growth = Math.min(1.4f, Math.min(height / 76f, width / 160f));
        float fitted = Math.min(Math.max(Math.max(1f, growth), scale), Math.min(height / (narrow ? 54f : 44f), Math.max(1f, width / 158f)));
        // Launchers can reuse the previous view after the room changes.
        if (!narrow) {
            views.setViewVisibility(R.id.widget_course_room, View.GONE);
            views.setTextViewText(R.id.widget_course_room, "");
            views.setViewVisibility(R.id.widget_next_details, View.VISIBLE);
        }
        Entry entry = new Entry(next.course, next.date, false, 0);
        String time = courseTime(next.course);
        boolean tomorrow = next.date.equals("明天");
        Paint measure = new Paint(Paint.ANTI_ALIAS_FLAG);
        measure.setTypeface(Typeface.DEFAULT_BOLD);
        measure.setTextSize(100);
        float whenSize = (narrow ? 11 : 12) * fitted;
        float dateWidth = measure.measureText(next.date) * whenSize / 100;
        float timeSize = (time.contains(":") && (!narrow || height >= 88) ? 17 : 12) * fitted;
        float timeWidth = measure.measureText(time) / 100;
        int contentWidth = width - 2 * insetDp;
        if (narrow) timeSize = Math.min(timeSize, (contentWidth - 8 - dateWidth) / timeWidth);
        float firstColumn = Math.max(dateWidth, timeWidth * timeSize);
        if (!narrow) {
            int pixels = Math.round((firstColumn + 2) * context.getResources().getDisplayMetrics().density);
            views.setInt(R.id.widget_next_when, "setWidth", pixels);
            views.setInt(R.id.widget_next_time, "setWidth", pixels);
        }
        text(views, R.id.widget_next_when, next.date, whenSize);
        views.setTextColor(R.id.widget_next_when, context.getColor(tomorrow ? R.color.widget_active : R.color.widget_accent));
        text(views, R.id.widget_next_time, time, timeSize);
        views.setTextColor(R.id.widget_next_time, context.getColor(R.color.widget_active));
        float titleSize = (narrow && height < 88 ? 13 : 14) * fitted;
        float titleWidth = narrow ? contentWidth - 2 : contentWidth - 14 - firstColumn;
        float detailSize = (narrow ? 11 : 12) * fitted;
        if (!narrow && width >= 216 && !entry.address.room.isEmpty()) {
            float roomWidth = Math.min(width * .29f, width - 40 - firstColumn - 4 * detailSize);
            String code = roomLabel(entry.address.room, measure, roomWidth, height);
            boolean wrap = code.contains("\n");
            float units = roomUnits(code, measure);
            float roomSize = Math.min(height * (wrap ? .31f : .59f), roomWidth / units);
            views.setInt(R.id.widget_course_room, "setMaxLines", wrap ? 2 : 1);
            text(views, R.id.widget_course_room, code, roomSize);
            views.setViewVisibility(R.id.widget_course_room, View.VISIBLE);
            titleWidth -= 6 + units * roomSize;
            text(views, R.id.widget_next_details, entry.address.fitBuilding(detailSize, titleWidth), detailSize);
            views.setViewVisibility(R.id.widget_next_details, entry.address.fullBuilding.isEmpty() ? View.GONE : View.VISIBLE);
        } else {
            text(views, R.id.widget_next_details, entry.address.inline(context, detailSize, titleWidth, 1.15f), detailSize);
        }
        measure.setTextSize(100);
        float oneLine = titleWidth * 100 / Math.max(1, measure.measureText(entry.title));
        int titleLines = height >= (narrow ? 76 : 66) * fitted && oneLine < .85f * titleSize ? 2 : 1;
        text(views, R.id.widget_next_title, entry.title, Math.min(titleSize, Math.max(11, oneLine * titleLines)));
        views.setInt(R.id.widget_next_title, "setMaxLines", titleLines);
        views.setContentDescription(R.id.widget_timetable, entry.range + "，" + entry.title + "，" + entry.place);
        return views;
    }

    private static final int[] COURSE_COLORS = { R.color.widget_blue, R.color.widget_violet, R.color.widget_amber,
        R.color.widget_mint, R.color.widget_rose };

    private static boolean fits(List<Entry> entries, RowPlan plan, int width, float density) {
        Paint measure = new Paint(Paint.ANTI_ALIAS_FLAG);
        for (Entry entry : entries) {
            measure.setTypeface(Typeface.DEFAULT);
            measure.setTextSize(plan.detailSize * density);
            float space = (width - 20) * density - measure.measureText(entry.range);
            if (measure.measureText(entry.place) > space) return false;
            measure.setTypeface(Typeface.DEFAULT_BOLD);
            measure.setTextSize(plan.titleSize * density);
            if (measure.measureText(entry.title) > space) return false;
        }
        return true;
    }

    static List<Integer> periodBreaks(Agenda agenda, int height, boolean wide, float scale) {
        List<Integer> breaks = new ArrayList<>();
        if (!agenda.previewDay.isEmpty()) return breaks;
        int spare = height - Math.round(agenda.entries.size() * (wide ? 47 : 59) * scale);
        int divider = Math.round(20 * scale);
        for (int index = agenda.entries.size() - 1; index > 0 && spare >= divider; index--) {
            Entry previous = agenda.entries.get(index - 1);
            Entry current = agenda.entries.get(index);
            if (previous.period >= 0 && current.period > previous.period) {
                breaks.add(0, index);
                spare -= divider;
            }
        }
        return breaks;
    }

    private static int tomorrowPreview(Context context, RemoteViews views, Agenda agenda, JSONObject days,
                                       Calendar today, int width, int height, float scale) {
        int count = agenda.entries.size();
        if (count == 0 || agenda.hidden > 0 || !agenda.previewDay.isEmpty() || agenda.uncertain || width < 118 * scale) return 0;
        boolean narrow = width < 232 * scale;
        int minimum = narrow ? Math.max(175, 82 * count) : Math.max(108, 64 * count);
        float spare = height - minimum * scale;
        int line = Math.round(20 * scale);
        int rowHeight = narrow ? 2 * line : line;
        if (spare < 12 + line + rowHeight) return 0;
        Calendar tomorrow = (Calendar) today.clone();
        tomorrow.add(Calendar.DATE, 1);
        JSONArray courses = days.optJSONArray(format(tomorrow, "yyyy-MM-dd"));
        if (courses == null || courses.length() == 0) return 0;

        // The extra preview may grow to a full teaching day, but today's lessons stay dominant.
        int limit = spare >= 17 + line + 2 * rowHeight ? 2 : 1;
        float extra = Math.min(spare, height * .48f);
        float targetScale = Math.max(scale, Math.min(1.55f, width / 265f));
        int roomForRows = (int) ((extra - 7 - 20 * targetScale) / ((narrow ? 40 : 20) * targetScale + 5));
        limit = Math.max(limit, Math.min(6, roomForRows));
        List<JSONObject> preview = new ArrayList<>();
        for (int index = 0; index < courses.length() && index < limit; index++) {
            JSONObject course = courses.optJSONObject(index);
            if (course == null || course.optInt("minute", -1) < 0 || course.optString("title").isEmpty()) break;
            JSONObject following = courses.optJSONObject(index + 1);
            if (following != null && following.optInt("minute", -1) == course.optInt("minute")) break;
            preview.add(course);
        }
        if (preview.isEmpty()) return 0;
        int total = preview.size();
        int gaps = 7 + 5 * total;
        int lines = 1 + (narrow ? 2 : 1) * total;
        int fit = (int) ((total > 2 ? extra : spare) - gaps) / lines;
        line = Math.max(line, Math.min(fit, Math.round(20 * Math.max(scale, Math.min(1.8f, width / 225f)))));
        float size = line * .6f;
        float density = context.getResources().getDisplayMetrics().density;
        boolean fullTime = !narrow && width >= 24 * size;
        float placeWidth = narrow ? width - 3.5f * size - 10 : width * .31f;
        String label = context.getString(R.string.widget_tomorrow);
        if (courses.length() > total && width > 10 * size) label += " · 共" + courses.length() + "堂";
        text(views, R.id.widget_tomorrow_label, label, size);
        views.removeAllViews(R.id.widget_tomorrow_rows);
        for (int index = 0; index < total; index++) {
            JSONObject course = preview.get(index);
            Entry entry = new Entry(course, "", false, index);
            RemoteViews row = new RemoteViews(context.getPackageName(), narrow
                ? R.layout.widget_tomorrow_narrow : R.layout.widget_tomorrow_row);
            text(row, R.id.widget_preview_start, fullTime ? entry.range : entry.time, size);
            row.setInt(R.id.widget_preview_start, "setHeight", Math.round(line * density));
            if (index > 0) row.setViewPadding(R.id.widget_preview_course, 0, Math.round(5 * density), 0, 0);
            text(row, R.id.widget_preview_name, entry.title, size);
            text(row, R.id.widget_preview_place, entry.address.inline(context, size, placeWidth - 3, 1), size);
            row.setInt(R.id.widget_preview_place, "setMaxWidth", Math.round(placeWidth * density));
            row.setContentDescription(R.id.widget_preview_course, entry.range + "，" + entry.title + "，" + entry.place);
            views.addView(R.id.widget_tomorrow_rows, row);
        }
        views.setViewVisibility(R.id.widget_tomorrow, View.VISIBLE);
        return gaps + lines * line;
    }

    private static RemoteViews singleCourse(Context context, Entry entry, int width, int height, float scale, boolean dated) {
        String code = entry.address.room;
        boolean split = !code.isEmpty();
        String building = entry.address.fullBuilding;
        boolean side = split && width >= 260 && width >= height * 1.35f;
        boolean stacked = split && height > width * 1.24f;
        boolean centered = !stacked && width <= 120 && height < 108;
        int layout = centered ? R.layout.widget_timetable_single_compact
            : side ? R.layout.widget_timetable_single_wide : R.layout.widget_timetable_single;
        RemoteViews row = new RemoteViews(context.getPackageName(), layout);
        float column = side ? (width - 12) / 2f : width;
        float placeWidth = column;
        float growth = Math.min(column / 180f, height / 155f);
        float factor = Math.min(1.6f, Math.max(growth, Math.min(1.3f, scale)));
        Paint measure = new Paint(Paint.ANTI_ALIAS_FLAG);
        measure.setTextSize(100);
        int prefix = dated ? entry.day.length() + 1 : 0;
        String range = entry.range.substring(prefix);
        float timeSize = Math.min(Math.min(21 * factor, height * (centered ? .17f : .15f)), (column - 3) * 100 / measure.measureText(range));
        if (timeSize < 11 && range.length() > entry.time.substring(prefix).length()) {
            range = entry.time.substring(prefix);
            timeSize = Math.min(13, (column - 3) * 100 / measure.measureText(range));
        }
        text(row, R.id.widget_course_time, range, timeSize);
        row.setTextColor(R.id.widget_course_time, context.getColor(entry.active ? R.color.widget_active : R.color.widget_secondary));

        float placeSize = Math.max(11, Math.min(19 * factor, height * .135f));
        float buildingUnits = measure.measureText(building) / 100;
        measure.setTypeface(Typeface.DEFAULT_BOLD);
        float roomHeight = 0;
        if (split) {
            float roomWidth = column - 4;
            if (!side && !stacked && !building.isEmpty()) {
                roomWidth = Math.min(width * .58f, Math.max(width * .49f, width - buildingUnits * placeSize - 10));
            }
            float limit = height * (side ? .45f : stacked ? .37f : height < 85 ? .26f : .31f);
            String label = roomLabel(code, measure, roomWidth, limit * 1.25f);
            float units = roomUnits(label, measure);
            boolean wrapRoom = label.contains("\n");
            float roomSize = Math.min(wrapRoom ? limit / 2 : limit, roomWidth / units);
            roomHeight = roomSize * (wrapRoom ? 2.5f : 1.25f);
            int id = stacked ? R.id.widget_stacked_room : R.id.widget_course_room;
            row.setInt(id, "setMaxLines", wrapRoom ? 2 : 1);
            text(row, id, label, roomSize);
            if (!side && !stacked) placeWidth = width - 10 - units * roomSize;
        }
        row.setViewVisibility(R.id.widget_course_room, split && !stacked ? View.VISIBLE : View.GONE);
        if (!side && !centered) row.setViewVisibility(R.id.widget_stacked_room, stacked ? View.VISIBLE : View.GONE);
        row.setViewVisibility(R.id.widget_course_place, building.isEmpty() ? View.GONE : View.VISIBLE);
        float requiredUnits = entry.address.buildingUnits();
        boolean wrapPlace = height >= 130 && requiredUnits * Math.max(11, placeSize * .6f) > placeWidth - 2;
        float lineWidth = wrapPlace ? (placeWidth - 2) * 1.8f : placeWidth - 2;
        // Let the address shed its campus suffix before reducing the type size.
        if (buildingUnits * placeSize > lineWidth) buildingUnits = Math.max(1, requiredUnits);
        placeSize = building.isEmpty() ? 0 : Math.max(11, Math.min(placeSize, lineWidth / buildingUnits));
        if (wrapPlace) row.setInt(R.id.widget_course_place, "setMaxLines", 2);
        CharSequence label = wrapPlace ? entry.address.fitTwoLines(placeSize, placeWidth - 2)
            : entry.address.fitBuilding(placeSize, lineWidth);
        text(row, R.id.widget_course_place, label, placeSize);

        float buildingHeight = placeSize * (wrapPlace ? 3f : 1.5f);
        float locationHeight = stacked ? buildingHeight + roomHeight : Math.max(buildingHeight, roomHeight);
        boolean rule = !side && height >= 108;
        if (!side && !centered) row.setViewVisibility(R.id.widget_single_rule, rule ? View.VISIBLE : View.GONE);
        float budget = side ? height - Math.max(buildingHeight, timeSize * 1.5f) - 6
            : height - locationHeight - timeSize * 1.5f - (rule ? 11 : 6);
        float ideal = Math.min(36 * factor, Math.min(column * .21f, height * (side ? .32f : .26f)));
        float oneLine = (column - 4) * 100 / Math.max(1, measure.measureText(entry.title));
        int lines = oneLine < ideal * .78f && budget >= 25 ? 2 : 1;
        float titleSize = Math.max(10, Math.min(ideal, Math.min(budget / (1.48f * lines), oneLine * lines)));
        text(row, R.id.widget_course_title, entry.title, titleSize);
        row.setInt(R.id.widget_course_title, "setMaxLines", lines);
        row.setContentDescription(R.id.widget_course_row, entry.title + "，" + entry.range + "，" + entry.place);
        return row;
    }

    private static RemoteViews renderDay(Context context, Preset preset, NextCourse next, JSONObject days, Calendar today, String prompt,
                                         int width, int height, float scale) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_timetable);
        views.removeAllViews(R.id.widget_courses);
        float density = context.getResources().getDisplayMetrics().density;
        float growth = panelScale(width, height);
        int insetDp = width < 140 ? 10 : Math.round(13 * growth);
        int inset = Math.round(density * insetDp);
        int innerWidth = width - 2 * insetDp;
        boolean header = height >= 83;
        // Keep the header and the final location clear of the 23 dp corners, even at minimum height.
        int vertical = Math.round(8 * growth);
        int headerInset = Math.max(0, Math.round((14 - insetDp) * density));
        views.setViewPadding(R.id.widget_header, headerInset, 0, headerInset, 0);
        views.setViewPadding(R.id.widget_timetable, inset, Math.round(vertical * density), inset, Math.round(vertical * density));
        views.setViewVisibility(R.id.widget_header, header ? View.VISIBLE : View.GONE);
        float headerScale = Math.max(growth, Math.min(1.3f, Math.min(scale, Math.max(1f, (width - 30) / 90f))));
        int available = height - vertical * 2 - (header ? Math.round(18 * headerScale) : 0);
        boolean wide = wideLayout(width, height, scale);
        int rows = capacity(preset, height, wide, scale);
        boolean square = width < 220 && height < 240 && height <= width * 1.35f;
        if (square) rows = Math.min(rows, 2);
        Agenda agenda;
        if (next == null) {
            agenda = agenda(days, today, rows, prompt);
        } else {
            agenda = new Agenda();
            agenda.active = next.date.equals("上课中");
            agenda.entries.add(new Entry(next.course, "", agenda.active, 0));
        }
        if (agenda.entries.isEmpty()) return renderStatus(context, agenda.emptyText, width, height, scale);
        boolean singleDayPreview = header && !agenda.previewDay.isEmpty();
        String date = format(today, width < 144 * headerScale ? "M/d" : "EEE  M/d");
        String summary = agenda.summary;
        String subtitle = "";
        if (singleDayPreview) {
            date = agenda.previewDay;
            if (date.equals("明天") && width >= 144 * headerScale) {
                Calendar tomorrow = (Calendar) today.clone();
                tomorrow.add(Calendar.DATE, 1);
                subtitle = format(tomorrow, "M/d");
            }
            summary = "共" + agenda.previewCount + "堂";
        } else if (agenda.active && agenda.hidden > 0 && width >= 152 * headerScale) {
            summary += " · 另" + agenda.hidden + "节";
            if (width < 200 * headerScale) date = format(today, "M/d");
        }
        int week = agenda.entries.get(0).week;
        if (week > 0 && agenda.entries.get(0).day.isEmpty() && width >= 230 * headerScale) {
            date = format(today, "M月d日  EEE");
            subtitle = "第" + week + "周";
        }
        if (!singleDayPreview && width < 174 * headerScale) date = format(today, "M/d");
        if (next != null) date = next.date;
        Entry first = agenda.entries.get(0);
        if (agenda.entries.size() == 1 && agenda.hidden == 0 && !agenda.active && !singleDayPreview
                && !agenda.uncertain && width >= 132 * headerScale && !first.sections.isEmpty()) {
            summary = first.sections;
        }
        if (width < 125 * headerScale) summary = summary.replace(" ", "");
        views.setViewVisibility(R.id.widget_week, subtitle.isEmpty() ? View.GONE : View.VISIBLE);
        text(views, R.id.widget_week, subtitle, 11 * headerScale);
        boolean highlightedDay = singleDayPreview || next != null && (date.equals("明天") || agenda.active);
        float dateSize = highlightedDay && height >= 130 ? 15 : 12;
        text(views, R.id.widget_date, date, dateSize * headerScale);
        views.setTextColor(R.id.widget_date, context.getColor(highlightedDay ? R.color.widget_active : R.color.widget_accent));
        text(views, R.id.widget_summary, summary, 11 * headerScale);
        views.setTextColor(R.id.widget_summary, context.getColor(agenda.active ? R.color.widget_active : R.color.widget_secondary));
        views.setViewVisibility(R.id.widget_tomorrow, View.GONE);
        float labelScale = Math.max(scale, growth);
        List<Integer> breaks = periodBreaks(agenda, available, wide, labelScale);
        available -= breaks.size() * Math.round(20 * labelScale);
        if (preset == Preset.DETAIL) available -= tomorrowPreview(context, views, agenda, days, today, innerWidth, available, scale);
        if (agenda.entries.size() == 1) {
            views.addView(R.id.widget_courses, singleCourse(context, agenda.entries.get(0), innerWidth, available, scale, singleDayPreview));
            return views;
        }
        if (agenda.entries.size() == 2) {
            renderDuo(context, views, agenda, innerWidth, available, breaks.isEmpty(), labelScale);
            return views;
        }
        Paint measure = new Paint(Paint.ANTI_ALIAS_FLAG);
        int rowHeight = available / agenda.entries.size();
        int rowWidth = innerWidth;
        boolean compact = !wide && rowHeight < 51;
        boolean tallRow = rowHeight >= 100 * scale && rowWidth < 360 && height > width;
        boolean columns = compact || wide && !tallRow;
        RowPlan plan = new RowPlan(rowWidth, rowHeight, scale, columns);
        boolean large = columns && rowWidth >= 420 && fitsLargeRow(agenda.entries, plan, rowWidth, density);
        if (large) {
            float target = Math.min(rowHeight / 30f, rowWidth / 285f);
            RowPlan expanded = new RowPlan(rowWidth, rowHeight, Math.max(scale, target), true, true);
            if (fitsLargeRow(agenda.entries, expanded, rowWidth, density)) plan = expanded;
        }
        boolean stackedTime = !large && (compact || columns && !fits(agenda.entries, plan, innerWidth, density));
        float titleSize = plan.titleSize;
        if (!columns && plan.titleLines == 1 && scale == 1f) {
            measure.setTypeface(Typeface.DEFAULT_BOLD);
            measure.setTextSize(titleSize * density);
            for (Entry entry : agenda.entries) {
                float length = measure.measureText(entry.title);
                if (length > 0) titleSize = Math.min(titleSize, Math.max(12f, plan.titleSize * (rowWidth - 12) * density / length));
            }
            measure.setTypeface(Typeface.DEFAULT);
        }
        for (int index = 0; index < agenda.entries.size(); index++) {
            Entry entry = agenda.entries.get(index);
            if (breaks.contains(index)) {
                views.addView(R.id.widget_courses, periodLine(context, entry, labelScale));
            }
            int layout = large ? R.layout.widget_timetable_row_large
                : stackedTime ? R.layout.widget_timetable_row_split
                : columns ? R.layout.widget_timetable_row_wide : R.layout.widget_timetable_row;
            RemoteViews row = new RemoteViews(context.getPackageName(), layout);
            row.setInt(R.id.widget_course_bar, "setColorFilter", context.getColor(COURSE_COLORS[entry.color]));
            measure.setTextSize(plan.detailSize * density);
            float budget = (rowWidth - 12) * density;
            int prefix = singleDayPreview ? entry.day.length() + 1 : 0;
            String range = entry.range.substring(prefix);
            float timeBudget = columns ? budget - Math.min(0.52f * budget, measure.measureText(entry.place) + 10 * density) : budget;
            String time = measure.measureText(range) <= timeBudget ? range : entry.time.substring(prefix);
            float timeSize = Math.min(plan.detailSize, timeBudget * plan.detailSize / measure.measureText(time));
            text(row, R.id.widget_course_time, time, timeSize);
            row.setTextColor(R.id.widget_course_time, context.getColor(entry.active ? R.color.widget_active : R.color.widget_secondary));
            text(row, R.id.widget_course_title, entry.title, titleSize);
            row.setInt(R.id.widget_course_title, "setMaxLines", large ? 1 : plan.titleLines);
            float placeWidth = budget / density;
            if (columns) placeWidth -= measure.measureText(time) / density + 10;
            if (large) placeWidth = (placeWidth - 10) * 3 / 7;
            CharSequence location = entry.address.inline(context, plan.detailSize, placeWidth, 1.12f);
            text(row, R.id.widget_course_place, location, plan.detailSize);
            row.setContentDescription(R.id.widget_course_row, (entry.active ? "上课中，" : "") + entry.title + "，" + entry.range
                + "，" + entry.place);
            views.addView(R.id.widget_courses, row);
        }
        return views;
    }

    private static RemoteViews periodLine(Context context, Entry entry, float scale) {
        RemoteViews divider = new RemoteViews(context.getPackageName(), R.layout.widget_period_divider);
        int label = entry.period == 1 ? R.string.widget_afternoon : R.string.widget_evening;
        text(divider, R.id.widget_period_label, context.getString(label), 12 * scale);
        return divider;
    }

    // Both halves use the same type sizes and space for the location, even when only one name is long.
    private static void renderDuo(Context context, RemoteViews views, Agenda agenda, int width, int height,
                                  boolean samePeriod, float labelScale) {
        boolean across = samePeriod && width >= 286 && height >= 74 && width >= height * 1.15f;
        int span = across ? (width - 21) / 2 : width;
        int band = across ? height : (height - (samePeriod ? 1 : 0)) / 2;
        boolean shortBand = band < 56 || span > 3.5f * band;
        float detail = Math.max(10, Math.min(Math.min(22, span / 7.6f), band / (shortBand ? 3.9f : 5.3f)));
        float title = Math.min(34, detail * 1.31f);
        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        paint.setTypeface(Typeface.DEFAULT_BOLD);
        paint.setTextSize(100);
        float longest = 1;
        float roomUnits = 1;
        float buildingUnits = 0;
        for (Entry entry : agenda.entries) {
            longest = Math.max(longest, paint.measureText(entry.title) / 100);
            roomUnits = Math.max(roomUnits, paint.measureText(entry.address.room) / 100);
            buildingUnits = Math.max(buildingUnits, Math.min(5, entry.address.buildingUnits()));
        }
        boolean twoLines = !shortBand && band >= 100 && longest * 16 > span - 2;
        if (twoLines) detail = Math.min(detail, band / 7f);
        title = Math.max(span < 90 ? 9 : 10, Math.min(title, Math.min((span - 2) * (twoLines ? 1.85f : 1f) / longest, detail * 1.35f)));
        detail = Math.min(detail, Math.max(10, title * .85f));
        float roomSize = Math.min(detail * (shortBand ? 1.18f : 1.52f), span * .56f / roomUnits);
        paint.setTypeface(Typeface.DEFAULT);
        float timeWidth = span - 3;
        if (shortBand) {
            // Prioritize the building and start time over a larger room number or an end time.
            float startUnits = paint.measureText("00:00") / 100;
            detail = Math.min(detail, (span - 10) / (startUnits + buildingUnits + roomUnits));
            float startWidth = startUnits * detail;
            float space = span - buildingUnits * detail - 9;
            roomSize = Math.min(roomSize, (space - startWidth) / roomUnits);
            timeWidth = Math.max(startWidth, space - roomSize * roomUnits);
        }
        RemoteViews pair = across ? new RemoteViews(context.getPackageName(), R.layout.widget_timetable_pair) : null;
        for (int i = 0; i < 2; i++) {
            Entry entry = agenda.entries.get(i);
            int prefix = entry.day.isEmpty() ? 0 : entry.day.length() + 1;
            String time = entry.range.substring(prefix);
            if (paint.measureText(time) * detail / 100 > timeWidth) time = entry.time.substring(prefix);
            RemoteViews block = new RemoteViews(context.getPackageName(), shortBand
                ? R.layout.widget_timetable_duo_short : R.layout.widget_timetable_duo);
            text(block, R.id.widget_course_title, entry.title, title);
            block.setInt(R.id.widget_course_title, "setMaxLines", twoLines ? 2 : 1);
            if (across && twoLines) {
                float density = context.getResources().getDisplayMetrics().density;
                block.setInt(R.id.widget_course_title, "setHeight", Math.round(2.98f * title * density));
            }
            float timeUnits = paint.measureText(time) / 100;
            float timeSize = Math.min(detail, timeWidth / timeUnits);
            text(block, R.id.widget_course_time, time, timeSize);
            block.setTextColor(R.id.widget_course_time, context.getColor(entry.active ? R.color.widget_active : R.color.widget_secondary));
            String code = entry.address.room;
            boolean split = !code.isEmpty();
            paint.setTypeface(Typeface.DEFAULT_BOLD);
            float locationWidth = span - 9 - roomSize * paint.measureText(code) / 100;
            paint.setTypeface(Typeface.DEFAULT);
            if (shortBand) locationWidth -= timeUnits * timeSize;
            text(block, R.id.widget_course_room, code, roomSize);
            block.setViewVisibility(R.id.widget_course_room, split ? View.VISIBLE : View.GONE);
            text(block, R.id.widget_course_place, entry.address.fitBuilding(detail, locationWidth), detail);
            block.setViewVisibility(R.id.widget_course_place, entry.address.fullBuilding.isEmpty() ? View.INVISIBLE : View.VISIBLE);
            block.setContentDescription(R.id.widget_course_row, (entry.active ? "上课中，" : "") + entry.title + "，" + entry.range + "，" + entry.place);
            if (across) {
                pair.addView(i == 0 ? R.id.widget_first : R.id.widget_second, block);
            } else {
                if (i == 1) views.addView(R.id.widget_courses, samePeriod
                    ? new RemoteViews(context.getPackageName(), R.layout.widget_duo_divider) : periodLine(context, entry, labelScale));
                views.addView(R.id.widget_courses, block);
            }
        }
        if (across) views.addView(R.id.widget_courses, pair);
    }

    private static boolean fitsLargeRow(List<Entry> entries, RowPlan plan, int width, float density) {
        Paint measure = new Paint(Paint.ANTI_ALIAS_FLAG);
        for (Entry entry : entries) {
            measure.setTextSize(plan.detailSize * density);
            measure.setTypeface(Typeface.DEFAULT);
            float space = (width - 32) * density - measure.measureText(entry.range);
            if (space * 3 / 7 < 6 * plan.detailSize * density) return false;
            measure.setTextSize(plan.titleSize * density);
            measure.setTypeface(Typeface.DEFAULT_BOLD);
            if (measure.measureText(entry.title) > space * 4 / 7) return false;
        }
        return true;
    }

    static final class RowPlan {
        final float titleSize, detailSize;
        final int titleLines;

        RowPlan(int width, int height, float scale, boolean columns) {
            this(width, height, scale, columns, false);
        }

        RowPlan(int width, int height, float scale, boolean columns, boolean singleLine) {
            float limit = Math.max(1.35f, Math.min(2.2f, width / 165f));
            float growth = Math.min(limit, Math.min(width / 152f, height / (columns ? 52f : 76f)));
            float fit = Math.min(Math.max(Math.max(1f, growth), scale), height / (singleLine ? 30f : columns ? 42f : 62f));
            titleSize = Math.max(12f, Math.min(Math.max(20f, 14 * limit), 14f * fit));
            detailSize = Math.max(10.5f, Math.min(Math.min(Math.max(17f, 11 * limit), (width - 12) / 6.4f), 12f * fit));
            float base = titleSize + (columns ? 1 : 2) * detailSize;
            float bothLines = base + titleSize;
            titleLines = height >= bothLines * 1.48f + 3 ? 2 : 1;
        }
    }

    static final class Entry {
        final String title, place, time, range, day, sections;
        final WidgetPlace address;
        final boolean active;
        final int color, week, period;

        Entry(JSONObject course, String day, boolean active, int index) {
            title = course.optString("title");
            week = course.optInt("week");
            String location = displayPlace(course);
            place = location.isEmpty() ? "地点待定" : location;
            address = new WidgetPlace(place);
            int first = course.optInt("section"), last = course.optInt("last_section");
            sections = first > 0 && last >= first ? "第" + first + (last > first ? "–" + last : "") + "节" : "";
            int start = course.optInt("minute", -1);
            int end = course.optInt("end", -1);
            period = WidgetOptions.period(start);
            this.day = day;
            String prefix = day.isEmpty() ? "" : day + " ";
            time = prefix + courseTime(course);
            range = prefix + courseTime(course) + (start >= 0 && end > start ? "–" + clock(end) : "");
            this.active = active;
            color = index % COURSE_COLORS.length;
        }
    }

    static final class Agenda {
        final List<Entry> entries = new ArrayList<>();
        String summary = "";
        String emptyText = "";
        String previewDay = "";
        int previewCount;
        boolean active;
        boolean uncertain;
        int hidden;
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
            Entry entry = new Entry(course, "", current, index);
            if (start < 0 || (start <= minute && end < 0)) uncertain.add(entry);
            else remaining.add(entry);
            if (current) active++;
        }
        if (!remaining.isEmpty() || !uncertain.isEmpty()) {
            agenda.active = active > 0;
            agenda.uncertain = !uncertain.isEmpty();
            agenda.summary = active > 1 ? "有叠课" : active == 1 ? "上课中" : remaining.isEmpty() ? "时间待定" : "余 " + remaining.size() + " 堂";
            remaining.addAll(uncertain);
            agenda.hidden = Math.max(0, remaining.size() - limit);
            agenda.entries.addAll(remaining.subList(0, Math.min(limit, remaining.size())));
        } else {
            agenda.summary = courses.length() == 0 ? "今日无课" : "已下课";
        }
        if (agenda.entries.isEmpty()) previewNextDay(agenda, days, today, limit);
        if (agenda.entries.isEmpty()) {
            agenda.emptyText = agenda.summary;
            agenda.summary = "";
        }
        return agenda;
    }

    private static String clock(int minutes) {
        return String.format(Locale.ROOT, "%02d:%02d", minutes / 60, minutes % 60);
    }

    private static String displayPlace(JSONObject course) {
        String place = course.optString("place").trim();
        String campus = course.optString("campus").trim();
        if (place.isEmpty() || campus.isEmpty() || place.contains("校区") || place.startsWith(campus.replace("校区", ""))) return place;
        return campus + " " + place;
    }

    private static String courseTime(JSONObject course) {
        int minutes = course.optInt("minute", -1);
        return minutes >= 0 ? clock(minutes)
            : course.optInt("section") > 0 ? "第" + course.optInt("section") + "节" : "时间待定";
    }

    static final class NextCourse {
        final String date;
        final JSONObject course;

        NextCourse(String date, JSONObject course) {
            this.date = date;
            this.course = course;
        }
    }

    private static List<String> courseDates(JSONObject days) {
        List<String> dates = new ArrayList<>();
        days.keys().forEachRemaining(date -> {
            JSONArray courses = days.optJSONArray(date);
            if (courses != null && courses.length() > 0 && date.matches("[0-9]{4}-[0-9]{2}-[0-9]{2}")) dates.add(date);
        });
        dates.sort(Comparator.naturalOrder());
        return dates;
    }

    static String dayLabel(String date, Calendar today) {
        if (date.equals(format(today, "yyyy-MM-dd"))) return "今天";
        Calendar tomorrow = (Calendar) today.clone();
        tomorrow.add(Calendar.DATE, 1);
        return date.equals(format(tomorrow, "yyyy-MM-dd")) ? "明天" : date.substring(5).replace('-', '/');
    }

    private static void previewNextDay(Agenda agenda, JSONObject days, Calendar today, int limit) {
        String current = format(today, "yyyy-MM-dd");
        for (String date : courseDates(days)) {
            if (date.compareTo(current) <= 0) continue;
            JSONArray courses = days.optJSONArray(date);
            String label = dayLabel(date, today);
            for (int index = 0; index < courses.length(); index++) {
                JSONObject course = courses.optJSONObject(index);
                if (course == null) continue;
                agenda.previewDay = label;
                agenda.previewCount++;
                if (agenda.entries.size() < limit) {
                    agenda.entries.add(new Entry(course, label, false, agenda.entries.size()));
                }
            }
            if (agenda.previewCount > 0) return;
        }
    }

    static NextCourse nextCourse(JSONObject days, Calendar today) {
        int currentMinute = today.get(Calendar.HOUR_OF_DAY) * 60 + today.get(Calendar.MINUTE);
        String currentDate = format(today, "yyyy-MM-dd");
        for (String date : courseDates(days)) {
            int order = date.compareTo(currentDate);
            if (order < 0) continue;
            JSONArray courses = days.optJSONArray(date);
            JSONObject active = null;
            JSONObject uncertain = null;
            for (int index = 0; index < courses.length(); index++) {
                JSONObject course = courses.optJSONObject(index);
                if (course == null) continue;
                if (order > 0 || course.optInt("minute", -1) > currentMinute) return new NextCourse(dayLabel(date, today), course);
                int end = course.optInt("end", -1);
                if (end > currentMinute && course.optInt("minute", -1) >= 0 && active == null) active = course;
                if ((end < 0 || end > currentMinute) && uncertain == null) uncertain = course;
            }
            if (active != null) return new NextCourse("上课中", active);
            if (uncertain != null) return new NextCourse("今天", uncertain);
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
            JSONObject arrangement = arrangementForWeek(course, week);
            String place = text(arrangement, "location", 64);
            String campus = arrangement.optString("campus", "").trim();
            int minute = slotMinute(term, course, campus, section, false);
            int last = Math.max(section, course.optInt("end_section", section));
            int end = slotMinute(term, course, campus, last, true);
            JSONObject meeting = new JSONObject().put("section", section).put("minute", minute).put("title", title).put("place", place);
            if (!campus.isEmpty() && !place.isEmpty()) meeting.put("campus", campus);
            if (course.optInt("end_section") >= section) meeting.put("last_section", last);
            if (end > minute) meeting.put("end", end);
            if (seen.add(meeting.toString())) meetings.add(meeting.put("week", week));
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

    private static JSONObject arrangementForWeek(JSONObject course, int week) {
        JSONArray parts = course.optJSONArray("week_arrangements");
        for (int i = 0; parts != null && i < parts.length(); i++) {
            JSONObject part = parts.optJSONObject(i);
            if (part != null && containsWeek(part.optJSONArray("weeks"), week)) return part;
        }
        return course;
    }

    private static int slotMinute(JSONObject term, JSONObject course, String campus, int section, boolean end) {
        String field = end ? "end_time" : "start_time";
        int explicit = parseMinute(course.optString(field));
        if (explicit >= 0) return explicit;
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

    static String format(Calendar date, String pattern) {
        SimpleDateFormat formatter = new SimpleDateFormat(pattern, Locale.SIMPLIFIED_CHINESE);
        formatter.setTimeZone(date.getTimeZone());
        return formatter.format(date.getTime());
    }

    static String text(JSONObject value, String field, int limit) {
        if (value.isNull(field)) return "";
        String clean = value.optString(field).replaceAll("[\\s\\p{Cntrl}]+", " ").trim();
        if (clean.codePointCount(0, clean.length()) <= limit) return clean;
        if (field.equals("location")) {
            return clean.substring(0, clean.offsetByCodePoints(0, limit - 12)) + "…"
                + clean.substring(clean.offsetByCodePoints(clean.length(), -12));
        }
        return clean.substring(0, clean.offsetByCodePoints(0, limit)) + "…";
    }
}
