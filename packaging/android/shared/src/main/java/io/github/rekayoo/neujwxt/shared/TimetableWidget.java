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
import android.text.SpannableString;
import android.text.Spanned;
import android.text.TextPaint;
import android.text.TextUtils;
import android.text.style.ForegroundColorSpan;
import android.text.style.RelativeSizeSpan;
import android.text.style.StyleSpan;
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
import java.util.regex.Matcher;
import java.util.regex.Pattern;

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
            WidgetExams.Next exam = signedOut ? null : WidgetExams.next(readDays(config.getString(WidgetExams.KEY, "{}")), today);
            renderInstances(context, days, today, signedOut ? "点按登录" : "点按同步课表", exam);
        }
    }

    private static void renderInstances(Context context, JSONObject days, Calendar today, String prompt, WidgetExams.Next exam) {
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

    static RemoteViews responsive(Context context, Preset preset, Bundle options, JSONObject days, Calendar today, String prompt, RoomFocus room, WidgetExams.Next exam) {
        PendingIntent open = Companion.open(context, "/timetable", 7304);
        java.util.function.Function<SizeF, RemoteViews> create = size -> {
            int width = size.getWidth() > 0 ? (int) size.getWidth() : preset.width;
            int height = size.getHeight() > 0 ? (int) size.getHeight() : defaultHeight(preset);
            float scale = context.getResources().getConfiguration().fontScale;
            RemoteViews views = compose(context, preset, width, height, scale, days, today, prompt, room, exam);
            if (views.getLayoutId() != R.layout.widget_exam_only && views.getLayoutId() != R.layout.widget_exam_short
                    && views.getLayoutId() != R.layout.widget_exam_compact) {
                views.setOnClickPendingIntent(views.getLayoutId() == R.layout.widget_combined ? R.id.widget_course_panel : R.id.widget_timetable, open);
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
                               Calendar today, String prompt, RoomFocus room, WidgetExams.Next exam) {
        boolean detail = preset == Preset.DETAIL;
        boolean showExam = exam != null && !exam.confirmedEmpty;
        if (showExam && room == null && exam.hasTime()) {
            Agenda schedule = agenda(days, today, 1, prompt);
            boolean examToday = exam.date.equals("今天") || exam.date.equals("进行中");
            boolean noCourse = preset == Preset.NEXT ? nextCourse(days, today) == null : schedule.entries.isEmpty();
            if (noCourse || examToday && !schedule.previewDay.isEmpty()) {
                return examOnly(context, exam, width, height, scale);
            }
        }
        if (!showExam || !detail) {
            return coursePanel(context, preset, width, height, scale, days, today, prompt, room);
        }
        RemoteViews panel = new RemoteViews(context.getPackageName(), R.layout.widget_combined);
        boolean detailed = exam.hasTime() && height >= 186;
        boolean showPlace = detailed && !exam.place.isEmpty() && height >= 218;
        float factor = Math.min(1.35f, Math.max(panelScale(width, height), Math.min(scale, width / 145f)));
        int reserve = 12 + Math.round((showPlace ? 58 : detailed ? 40 : 24) * factor);
        int remaining = Math.max(40, height - reserve);
        RemoteViews courses = coursePanel(context, remaining < 100 ? Preset.NEXT : preset, width, remaining,
            scale, days, today, prompt, room);
        panel.removeAllViews(R.id.widget_course_panel);
        panel.addView(R.id.widget_course_panel, courses);
        String label = exam.hasTime() ? "考试  " + exam.date + "  " + exam.time : exam.name;
        Paint measure = new Paint(Paint.ANTI_ALIAS_FLAG);
        measure.setTypeface(Typeface.DEFAULT_BOLD);
        measure.setTextSize(12 * factor);
        if (exam.hasTime() && measure.measureText(label) > width - 20) label = "考 " + exam.date + " " + exam.time.substring(0, 5);
        if (!detailed && exam.hasTime() && measure.measureText(label + "  " + exam.name) <= width - 20) label += "  " + exam.name;
        text(panel, R.id.widget_exam_when, label, Math.min(12 * factor, (width - 20) * 12 * factor / measure.measureText(label)));
        text(panel, R.id.widget_exam_name, exam.name, 14 * factor);
        text(panel, R.id.widget_exam_place, exam.place, 12 * factor);
        panel.setViewVisibility(R.id.widget_exam_name, detailed ? View.VISIBLE : View.GONE);
        panel.setViewVisibility(R.id.widget_exam_place, showPlace ? View.VISIBLE : View.GONE);
        panel.setContentDescription(R.id.widget_exam_panel, exam.hasTime() ? "考试，" + exam.date + exam.time + exam.name + exam.place : exam.name);
        panel.setOnClickPendingIntent(R.id.widget_exam_panel, Companion.open(context, "/exams", 7306));
        return panel;
    }

    private static RemoteViews coursePanel(Context context, Preset preset, int width, int height, float scale,
                                          JSONObject days, Calendar today, String prompt, RoomFocus room) {
        return room == null
            ? layout(context, height < 83 ? Preset.NEXT : preset, width, height, scale, days, today, prompt)
            : renderRoom(context, room, width, height, scale);
    }

    private static RemoteViews examOnly(Context context, WidgetExams.Next exam, int width, int height, float scale) {
        if (height < 100) {
            boolean narrow = width < 160;
            RemoteViews compact = new RemoteViews(context.getPackageName(), narrow ? R.layout.widget_exam_compact : R.layout.widget_exam_short);
            text(compact, R.id.widget_exam_when, narrow ? "考·" + exam.date : "考试  " + exam.date, narrow ? 10 : 11);
            text(compact, R.id.widget_exam_time, width >= 185 ? exam.time : exam.time.substring(0, 5), width >= 185 ? 15 : 12);
            text(compact, R.id.widget_exam_name, exam.name, width >= 185 ? 14 : 11);
            CharSequence place = narrow ? fittedPlace(context, exam.place, 11, (width - 14) / 2f, 1f) : exam.place;
            text(compact, R.id.widget_exam_place, place, 11);
            compact.setContentDescription(R.id.widget_exam_panel, "考试，" + exam.date + exam.time + exam.name + exam.place);
            compact.setOnClickPendingIntent(R.id.widget_exam_panel, Companion.open(context, "/exams", 7306));
            return compact;
        }
        RemoteViews panel = new RemoteViews(context.getPackageName(), R.layout.widget_exam_only);
        float factor = Math.min(1.45f, Math.max(1f, scale));
        int inset = width < 140 ? 8 : 14;
        float available = width - 2 * inset;
        int horizontal = Math.round(inset * context.getResources().getDisplayMetrics().density);
        panel.setViewPadding(R.id.widget_exam_panel, horizontal, 0, horizontal, 0);
        Paint measure = new Paint(Paint.ANTI_ALIAS_FLAG);
        measure.setTypeface(Typeface.DEFAULT_BOLD);
        measure.setTextSize(100);
        float timeSize = Math.min(Math.min(36 * factor, height * .21f), (available - 2) * 100 / measure.measureText(exam.time));
        float detail = Math.min(Math.min(18 * factor, height * .12f), available / 6f);
        float title = Math.min(Math.min(29 * factor, height * .18f), available / 4f);
        String place = exam.place.isEmpty() ? "考场待定" : exam.place;
        text(panel, R.id.widget_exam_when, "考试  " + exam.date, Math.min(detail, (available - 20) / (exam.date.length() + 3)));
        text(panel, R.id.widget_exam_time, exam.time, timeSize);
        text(panel, R.id.widget_exam_name, exam.name.isEmpty() ? "科目待定" : exam.name, title);
        panel.setInt(R.id.widget_exam_name, "setMaxLines", height >= 220 ? 2 : 1);
        text(panel, R.id.widget_exam_place, prominentPlace(context, place, 1.15f), detail);
        panel.setContentDescription(R.id.widget_exam_panel, "考试，" + exam.date + exam.time + exam.name + place);
        panel.setOnClickPendingIntent(R.id.widget_exam_panel, Companion.open(context, "/exams", 7306));
        return panel;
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
        float available = height - 2 * verticalInset(height) - 18 * Math.min(factor, 1.3f);
        int minimum = wide ? 38 : 48;
        int fit = (int) (available / (minimum * factor));
        if (available >= 80 * factor) fit = Math.max(2, fit);
        return Math.max(1, Math.min(preset == Preset.PAIR ? 2 : 7, fit));
    }

    private static float panelScale(int width, int height) {
        float landscape = Math.min(width / 350f, height / 255f);
        float portrait = Math.min(width / 215f, height / 395f);
        return Math.max(1f, Math.min(1.6f, Math.max(landscape, portrait)));
    }

    private static int verticalInset(int height) {
        return Math.min(8, Math.max(3, (height - 98) / 2));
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

    private static void text(RemoteViews views, int id, CharSequence value, float size) {
        views.setTextViewText(id, value);
        views.setTextViewTextSize(id, TypedValue.COMPLEX_UNIT_DIP, size);
    }

    static final class RoomFocus {
        private static final Pattern CODE = Pattern.compile("(?i)((?:[a-z]{1,3}[- ]?)?\\d{2,8}(?:[-－]\\d{1,3})?[a-z]?)\\s*(?:教室|室)?$");
        final String room, building, title, time, place;

        RoomFocus(JSONObject course) {
            title = course.optString("title").trim();
            time = courseTime(course);
            place = course.optString("place").trim();
            Matcher match = CODE.matcher(place);
            boolean split = match.find();
            room = split ? match.group(1).trim() : place;
            building = split ? place.substring(0, match.start()).trim() : "";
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
        int inset = width < 150 ? 7 : width < 240 ? 12 : 16;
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
        float titleSize = Math.max(10, Math.min(idealTitle, oneLine * titleLines));
        float timeSize = Math.max(12, Math.min(21 * factor, height * (side ? 0.17f : 0.1f)));
        timeSize = Math.min(timeSize, textWidth * 100 / measure.measureText(room.time));
        float buildingSize = Math.max(11, Math.min(22 * factor, height * (side ? 0.18f : 0.105f)));
        if (building) {
            float buildingFit = textWidth * 100 / measure.measureText(room.building);
            buildingSize = Math.min(buildingSize, Math.max(12, buildingFit));
        }
        String code = roomLabel(room.room, measure, textWidth, height);
        if (room.building.isEmpty() && !RoomFocus.CODE.matcher(room.room).matches() && roomUnits(room.room, measure) * 12 > textWidth) {
            code = shortLocation(room.room, 12, textWidth).toString();
        }
        boolean wrap = code.contains("\n");
        float widthLimit = textWidth / roomUnits(code, measure);
        float roomSize = Math.min(widthLimit, height * (side ? .67f : .36f) / (wrap ? 2 : 1));
        float roomHeight = roomSize * (wrap ? 3f : building ? 1.2f : 1.45f);
        float detailsHeight = 1.46f * (titleSize * titleLines + (building ? buildingSize : 0)) + (showTime ? 1.23f * timeSize : 0);
        float fit = Math.min(1f, (height - (side ? 6 : 16)) / (detailsHeight + (side ? 0 : roomHeight)));
        text(views, R.id.widget_room_title, room.title, titleSize * fit);
        views.setInt(R.id.widget_room_title, "setMaxLines", titleLines);
        text(views, R.id.widget_room_building, shortLocation(room.building, buildingSize * fit, textWidth), buildingSize * fit);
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
        int inset = Math.round((narrow ? 8 : 11) * context.getResources().getDisplayMetrics().density);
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
        if (narrow) timeSize = Math.min(timeSize, (width - 24 - dateWidth) / timeWidth);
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
        float titleWidth = narrow ? width - 18 : width - 36 - firstColumn;
        Matcher room = RoomFocus.CODE.matcher(entry.place);
        float detailSize = (narrow ? 11 : 12) * fitted;
        if (!narrow && width >= 216 && room.find()) {
            String building = entry.place.substring(0, room.start()).trim();
            float roomWidth = Math.min(width * .29f, width - 40 - firstColumn - 4 * detailSize);
            String code = roomLabel(room.group(1), measure, roomWidth, height);
            boolean wrap = code.contains("\n");
            float units = roomUnits(code, measure);
            float roomSize = Math.min(height * (wrap ? .31f : .59f), roomWidth / units);
            views.setInt(R.id.widget_course_room, "setMaxLines", wrap ? 2 : 1);
            text(views, R.id.widget_course_room, code, roomSize);
            views.setViewVisibility(R.id.widget_course_room, View.VISIBLE);
            titleWidth -= 6 + units * roomSize;
            text(views, R.id.widget_next_details, shortLocation(building, detailSize, titleWidth), detailSize);
            views.setViewVisibility(R.id.widget_next_details, building.isEmpty() ? View.GONE : View.VISIBLE);
        } else {
            text(views, R.id.widget_next_details, fittedPlace(context, entry.place, detailSize, titleWidth, 1.15f), detailSize);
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

    private static boolean fits(List<Entry> entries, RowPlan plan, int width, boolean timeOnRight, float density) {
        Paint measure = new Paint(Paint.ANTI_ALIAS_FLAG);
        for (Entry entry : entries) {
            measure.setTypeface(Typeface.DEFAULT);
            measure.setTextSize(plan.detailSize * density);
            float space = (width - 12) * density;
            if (timeOnRight) space -= measure.measureText(entry.range) + 8 * density;
            if (measure.measureText(entry.place) > space) return false;
            measure.setTypeface(Typeface.DEFAULT_BOLD);
            measure.setTextSize(plan.titleSize * density);
            if (measure.measureText(entry.title) > space) return false;
        }
        return true;
    }

    private static CharSequence shortLocation(String location, float size, float width) {
        TextPaint paint = new TextPaint(Paint.ANTI_ALIAS_FLAG);
        paint.setTextSize(size);
        // On very narrow cards keep the building suffix. Otherwise retain both campus and building.
        TextUtils.TruncateAt cut = width < 6 * size ? TextUtils.TruncateAt.START : TextUtils.TruncateAt.MIDDLE;
        return TextUtils.ellipsize(location, paint, width, cut);
    }

    private static CharSequence fittedPlace(Context context, String place, float size, float width, float emphasis) {
        Matcher match = RoomFocus.CODE.matcher(place);
        if (!match.find()) return shortLocation(place, size, width);
        String room = match.group(1);
        String building = place.substring(0, match.start()).trim();
        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        paint.setTypeface(Typeface.DEFAULT_BOLD);
        paint.setTextSize(size * emphasis);
        float remaining = width - paint.measureText(room + "  ");
        CharSequence prefix = remaining < size * 2 ? "" : shortLocation(building, size, remaining);
        return prominentPlace(context, prefix.toString(), room, emphasis);
    }

    private static CharSequence prominentPlace(Context context, String place, float emphasis) {
        Matcher match = RoomFocus.CODE.matcher(place);
        if (!match.find()) return place;
        return prominentPlace(context, place.substring(0, match.start()).trim(), match.group(1), emphasis);
    }

    private static CharSequence prominentPlace(Context context, String building, String room, float emphasis) {
        SpannableString result = new SpannableString(building.isEmpty() ? room : building + "  " + room);
        int start = result.length() - room.length();
        result.setSpan(new StyleSpan(Typeface.BOLD), start, result.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        result.setSpan(new RelativeSizeSpan(emphasis), start, result.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        result.setSpan(new ForegroundColorSpan(context.getColor(R.color.widget_primary)), start, result.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        return result;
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
        // Grow the preview only after reserving the main courses and the second preview line.
        int lines = narrow ? 5 : 3;
        float spareScale = (float) Math.floor((spare - 17) / lines) / 20;
        scale = Math.max(scale, Math.min(1.45f, Math.min(width / 225f, spareScale)));
        int line = Math.round(20 * scale);
        int one = 12 + (narrow ? 3 : 2) * line;
        int two = 17 + (narrow ? 5 : 3) * line;
        if (spare < one) return 0;
        Calendar tomorrow = (Calendar) today.clone();
        tomorrow.add(Calendar.DATE, 1);
        JSONArray courses = days.optJSONArray(format(tomorrow, "yyyy-MM-dd"));
        if (courses == null || courses.length() == 0) return 0;
        int limit = spare >= two ? 2 : 1;
        List<JSONObject> preview = new ArrayList<>();
        for (int index = 0; index < courses.length() && index < limit; index++) {
            JSONObject course = courses.optJSONObject(index);
            if (course == null || course.optInt("minute", -1) < 0 || course.optString("title").isEmpty()) break;
            JSONObject following = courses.optJSONObject(index + 1);
            if (following != null && following.optInt("minute", -1) == course.optInt("minute")) break;
            preview.add(course);
        }
        if (preview.isEmpty()) return 0;
        boolean doubleRow = preview.size() == 2;
        if (width >= 420 && !narrow) {
            // Single-line course rows leave room to enlarge the preview without dropping a class.
            float previewLimit = (height - count * 48f * scale - (doubleRow ? 17 : 12)) / (doubleRow ? 60 : 40);
            scale = Math.max(scale, Math.min(previewLimit, Math.min(1.8f, width / 315f)));
            one = 12 + Math.round(40 * scale);
            two = 17 + Math.round(60 * scale);
        }
        views.setViewVisibility(R.id.widget_tomorrow_second, doubleRow ? View.VISIBLE : View.GONE);
        String label = context.getString(R.string.widget_tomorrow);
        text(views, R.id.widget_tomorrow_label, label, 12 * scale);
        for (int index = 0; index < preview.size(); index++) {
            JSONObject course = preview.get(index);
            String lead = courseTime(course);
            String place = course.optString("place");
            Matcher room = RoomFocus.CODE.matcher(place);
            String code = room.find() ? room.group(1) : "";
            String title = course.optString("title");
            String detail = code.isEmpty() ? "" : "   " + code;
            String primary = narrow ? lead : lead + "  " + title;
            Paint measure = new Paint(Paint.ANTI_ALIAS_FLAG);
            measure.setTextSize(12 * scale);
            if (measure.measureText(primary + detail) > width - 6) detail = "";
            SpannableString content = new SpannableString(primary + detail + (narrow ? "\n" + title : ""));
            content.setSpan(new StyleSpan(Typeface.BOLD), 0, lead.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            if (!detail.isEmpty()) content.setSpan(new ForegroundColorSpan(context.getColor(R.color.widget_secondary)),
                primary.length(), primary.length() + detail.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            int id = index == 0 ? R.id.widget_tomorrow_first : R.id.widget_tomorrow_second;
            views.setInt(id, "setMaxLines", narrow ? 2 : 1);
            text(views, id, content, 12 * scale);
        }
        views.setViewVisibility(R.id.widget_tomorrow, View.VISIBLE);
        return doubleRow ? two : one;
    }

    private static RemoteViews singleCourse(Context context, Entry entry, int width, int height, float scale, boolean dated) {
        Matcher room = RoomFocus.CODE.matcher(entry.place);
        boolean split = room.find();
        String building = split ? entry.place.substring(0, room.start()).trim() : entry.place;
        String code = split ? room.group(1) : "";
        boolean side = split && width >= 260 && width >= height * 1.35f;
        boolean stacked = split && height > width * 1.24f;
        int layout = side ? R.layout.widget_timetable_single_wide : R.layout.widget_timetable_single;
        RemoteViews row = new RemoteViews(context.getPackageName(), layout);
        float column = side ? (width - 12) / 2f : width;
        float placeWidth = column;
        float growth = Math.min(column / 180f, height / 155f);
        float factor = Math.min(1.6f, Math.max(growth, Math.min(1.3f, scale)));
        Paint measure = new Paint(Paint.ANTI_ALIAS_FLAG);
        measure.setTextSize(100);
        int prefix = dated ? entry.day.length() + 1 : 0;
        String range = entry.range.substring(prefix);
        float timeSize = Math.min(Math.min(23 * factor, height * .175f), (column - 3) * 100 / measure.measureText(range));
        if (timeSize < 11 && range.length() > entry.time.substring(prefix).length()) {
            range = entry.time.substring(prefix);
            timeSize = Math.min(13, (column - 3) * 100 / measure.measureText(range));
        }
        text(row, R.id.widget_course_time, range, timeSize);
        row.setTextColor(R.id.widget_course_time, context.getColor(entry.active ? R.color.widget_active : R.color.widget_secondary));

        float placeSize = Math.max(11, Math.min(20 * factor, height * .15f));
        float buildingUnits = measure.measureText(building) / 100;
        measure.setTypeface(Typeface.DEFAULT_BOLD);
        float roomHeight = 0;
        if (split) {
            float roomWidth = column - 4;
            if (!side && !stacked && !building.isEmpty()) {
                roomWidth = Math.min(width * .55f, Math.max(width * .4f, width - buildingUnits * placeSize - 10));
            }
            float limit = height * (side ? .58f : stacked ? .37f : height < 85 ? .26f : .31f);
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
        if (!side) row.setViewVisibility(R.id.widget_stacked_room, stacked ? View.VISIBLE : View.GONE);
        row.setViewVisibility(R.id.widget_course_place, building.isEmpty() ? View.GONE : View.VISIBLE);
        boolean wrapPlace = height >= 130 && buildingUnits * Math.max(11, placeSize * .6f) > placeWidth - 2;
        float lineWidth = wrapPlace ? (placeWidth - 2) * 1.8f : placeWidth - 2;
        placeSize = building.isEmpty() ? 0 : Math.max(11, Math.min(placeSize, lineWidth / buildingUnits));
        if (wrapPlace) row.setInt(R.id.widget_course_place, "setMaxLines", 2);
        CharSequence label = shortLocation(building, placeSize, lineWidth);
        int campus = building.indexOf("校区");
        if (wrapPlace && campus >= 0 && label.length() < building.length()) {
            String campusName = building.substring(0, campus + 2);
            TextPaint paint = new TextPaint(Paint.ANTI_ALIAS_FLAG);
            paint.setTextSize(placeSize);
            if (paint.measureText(campusName) <= placeWidth - 2) {
                String suffix = building.substring(campusName.length()).trim();
                label = campusName + "\n" + TextUtils.ellipsize(suffix, paint, placeWidth - 2, TextUtils.TruncateAt.START);
            }
        }
        text(row, R.id.widget_course_place, label, placeSize);

        float buildingHeight = placeSize * (wrapPlace ? 3f : 1.5f);
        float locationHeight = stacked ? buildingHeight + roomHeight : Math.max(buildingHeight, roomHeight);
        float budget = height - (side ? 0 : locationHeight) - timeSize * 1.5f - 6;
        float ideal = Math.min(36 * factor, Math.min(column * .19f, height * .245f));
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
        int insetDp = width < 115 ? 7 : width < 140 ? 9 : Math.round(13 * growth);
        int inset = Math.round(density * insetDp);
        int innerWidth = width - 2 * insetDp;
        boolean header = height >= 83;
        int vertical = Math.round(verticalInset(height) * growth);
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
        Paint measure = new Paint(Paint.ANTI_ALIAS_FLAG);
        int pairWidth = (innerWidth - 12) / 2;
        boolean pair = wide && breaks.isEmpty() && agenda.entries.size() == 2 && innerWidth >= 304 * scale && available >= 90 * scale
            && fits(agenda.entries, new RowPlan(pairWidth, available, scale, false), pairWidth, false, density);
        RemoteViews pairView = pair ? new RemoteViews(context.getPackageName(), R.layout.widget_timetable_pair) : null;
        int rowHeight = pair ? available : available / agenda.entries.size();
        int rowWidth = pair ? pairWidth : innerWidth;
        boolean compact = !wide && rowHeight < 51;
        boolean tallRow = rowHeight >= 100 * scale && rowWidth < 360 && height > width;
        boolean columns = compact || wide && !pair && !tallRow;
        RowPlan plan = new RowPlan(rowWidth, rowHeight, scale, columns);
        boolean emphasizePlace = !columns && square && rowHeight >= 61 * scale;
        boolean large = columns && rowWidth >= 420 && fitsLargeRow(agenda.entries, plan, rowWidth, density);
        if (large) {
            float target = Math.min(rowHeight / 30f, rowWidth / 285f);
            RowPlan expanded = new RowPlan(rowWidth, rowHeight, Math.max(scale, target), true, true);
            if (fitsLargeRow(agenda.entries, expanded, rowWidth, density)) plan = expanded;
        }
        boolean stackedTime = !large && (compact || columns && !fits(agenda.entries, plan, innerWidth, true, density));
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
                RemoteViews divider = new RemoteViews(context.getPackageName(), R.layout.widget_period_divider);
                int label = entry.period == 1 ? R.string.widget_afternoon : R.string.widget_evening;
                text(divider, R.id.widget_period_label, context.getString(label), 12 * labelScale);
                views.addView(R.id.widget_courses, divider);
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
            float emphasis = emphasizePlace ? (rowHeight >= 76 * scale ? 1.4f : 1.2f) : 1.12f;
            float placeWidth = budget / density;
            if (columns) placeWidth -= measure.measureText(time) / density + 10;
            if (large) placeWidth = (placeWidth - 10) * 3 / 7;
            CharSequence location = fittedPlace(context, entry.place, plan.detailSize, placeWidth, emphasis);
            text(row, R.id.widget_course_place, location, plan.detailSize);
            row.setContentDescription(R.id.widget_course_row, (entry.active ? "上课中，" : "") + entry.title + "，" + entry.range
                + "，" + entry.place);
            if (pair) pairView.addView(entry == agenda.entries.get(0) ? R.id.widget_first : R.id.widget_second, row);
            else views.addView(R.id.widget_courses, row);
        }
        if (pair) views.addView(R.id.widget_courses, pairView);
        return views;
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
            float fit = Math.min(Math.max(Math.max(1f, growth), scale), height / (singleLine ? 30f : columns ? 38f : 58f));
            titleSize = Math.max(12f, Math.min(Math.max(20f, 14 * limit), 14f * fit));
            detailSize = Math.max(10.5f, Math.min(Math.min(Math.max(17f, 11 * limit), (width - 12) / 6.4f), 12f * fit));
            float base = titleSize + (columns ? 1 : 2) * detailSize;
            float bothLines = base + titleSize;
            titleLines = height >= bothLines * 1.3f + 3 ? 2 : 1;
        }
    }

    static final class Entry {
        final String title, place, time, range, day;
        final boolean active;
        final int color, week, period;

        Entry(JSONObject course, String day, boolean active, int index) {
            title = course.optString("title");
            week = course.optInt("week");
            place = course.optString("place").isEmpty() ? "地点待定" : course.optString("place");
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
