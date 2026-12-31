package io.github.rekayoo.neujwxt.shared;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import android.content.Context;
import android.content.SharedPreferences;

import java.util.ArrayList;
import java.util.Calendar;
import java.util.Comparator;
import java.util.Iterator;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class WidgetExams {
    static final String KEY = "widget_exams";
    static final String CHECKED = "widget_exams_checked";
    private static long lastAttempt;
    private static String lastIdentity = "";
    private static final java.util.concurrent.atomic.AtomicLong sequence = new java.util.concurrent.atomic.AtomicLong();
    private static final java.util.Map<String, Long> applied = new java.util.HashMap<>();

    static long begin() {
        return sequence.incrementAndGet();
    }

    static boolean accept(JSONObject terms, JSONObject response, Calendar now, long request) throws JSONException {
        String term = response.optString("term_code");
        if (request <= applied.getOrDefault(term, 0L) || !update(terms, response, now)) return false;
        applied.put(term, request);
        return true;
    }

    static final int DEFAULT_MINUTES = 360;
    private static final int MAX_MINUTES = 52_560_000;

    static JSONObject policy(SharedPreferences config) throws JSONException {
        synchronized (Companion.STATE) {
            String account = config.getString("identity", "");
            if (account.isEmpty() || config.getBoolean("signed_out", false)) return null;
            return new JSONObject().put("enabled", config.getBoolean("exam_reuse_" + account, true))
                .put("interval_minutes", config.getInt("exam_minutes_" + account, DEFAULT_MINUTES))
                .put("epoch", config.getLong("epoch", 0));
        }
    }

    static boolean savePolicy(SharedPreferences config, long epoch, boolean enabled, int minutes) {
        synchronized (Companion.STATE) {
            String account = config.getString("identity", "");
            if (account.isEmpty() || config.getBoolean("signed_out", false) || config.getLong("epoch", 0) != epoch
                    || minutes < 1 || minutes > MAX_MINUTES) return false;
            config.edit().putBoolean("exam_reuse_" + account, enabled).putInt("exam_minutes_" + account, minutes).apply();
            return true;
        }
    }

    static boolean fresh(long checked, long now, boolean enabled, int minutes) {
        return enabled && checked > 0 && now >= checked && now - checked < minutes * 60_000L;
    }

    static boolean claim(Context context, boolean adding) {
        synchronized (Companion.STATE) {
            SharedPreferences config = Companion.prefs(context);
            String account = config.getString("identity", "");
            if (account.isEmpty() || config.getBoolean("signed_out", false) || !adding && !WidgetOptions.usesExams(context)) return false;
            long now = System.currentTimeMillis();
            if (fresh(config.getLong(CHECKED, 0), now, config.getBoolean("exam_reuse_" + account, true),
                    config.getInt("exam_minutes_" + account, DEFAULT_MINUTES)) && config.contains(KEY)) {
                try {
                    JSONObject terms = new JSONObject(config.getString(KEY, "{}"));
                    if (terms.length() > 0) return false;
                } catch (JSONException invalid) { }
            }
            if (account.equals(lastIdentity) && now >= lastAttempt && now - lastAttempt < 90_000L) return false;
            lastAttempt = now;
            lastIdentity = account;
            return true;
        }
    }

    static void reset() {
        applied.clear();
        lastIdentity = "";
        lastAttempt = 0;
    }
    private static final Pattern DATE = Pattern.compile("(\\d{4})年(\\d{1,2})月(\\d{1,2})日");
    private static final Pattern CLOCK = Pattern.compile("(?<!\\d)(\\d{1,2}):(\\d{2})\\s*[-—–]\\s*(\\d{1,2}):(\\d{2})(?!\\d)");

    private WidgetExams() { }

    static boolean update(JSONObject terms, JSONObject response, Calendar now) throws JSONException {
        String term = response.optString("term_code");
        JSONArray exams = response.optJSONArray("exams");
        if (exams == null || !term.matches("[A-Za-z0-9_-]{1,32}") || response.isNull("term_code")
                || response.optInt("total", exams.length()) != exams.length()) return false;
        JSONArray events = new JSONArray();
        boolean unknown = false;
        for (int index = 0; index < exams.length(); index++) {
            JSONObject item = exams.optJSONObject(index);
            if (item == null || item.isNull("course_name") && item.isNull("exam_time_description")) return false;
            if (item.optInt("exam_status") == 2) continue;
            Matcher date = DATE.matcher(item.optString("exam_time_description"));
            Matcher clock = CLOCK.matcher(item.optString("exam_time_description"));
            if (!date.find() || !clock.find()) {
                unknown = true;
                continue;
            }
            Calendar day = (Calendar) now.clone();
            day.clear();
            day.setLenient(false);
            day.set(Integer.parseInt(date.group(1)), Integer.parseInt(date.group(2)) - 1, Integer.parseInt(date.group(3)));
            try {
                long start = instant(day, clock.group(1), clock.group(2));
                long end = instant(day, clock.group(3), clock.group(4));
                if (end <= start) unknown = true;
                else if (end > now.getTimeInMillis()) events.put(new JSONObject().put("start", start).put("end", end)
                    .put("name", TimetableWidget.text(item, "course_name", 48))
                    .put("place", TimetableWidget.text(item, "exam_place", 48)));
            } catch (IllegalArgumentException invalid) {
                unknown = true;
            }
        }
        terms.put(term, new JSONObject().put("events", events).put("unknown", unknown));
        return true;
    }

    private static long instant(Calendar day, String hour, String minute) {
        day.set(Calendar.HOUR_OF_DAY, Integer.parseInt(hour));
        day.set(Calendar.MINUTE, Integer.parseInt(minute));
        return day.getTimeInMillis();
    }

    static final class Exam {
        final String date, time, name, place;

        Exam(String date, String time, String name, String place) {
            this.date = date;
            this.time = time;
            this.name = name.isEmpty() ? "科目待定" : name;
            this.place = place;
        }
    }

    static final class Schedule {
        final List<Exam> entries = new ArrayList<>();
        String status = "";
        boolean confirmedEmpty;
        long boundary = Long.MAX_VALUE;
        boolean hasTime() { return !entries.isEmpty(); }
    }

    static Schedule upcoming(JSONObject terms, Calendar now) {
        Schedule result = new Schedule();
        List<JSONObject> pending = new ArrayList<>();
        long current = now.getTimeInMillis();
        boolean unknown = false;
        Iterator<String> keys = terms.keys();
        while (keys.hasNext()) {
            JSONObject term = terms.optJSONObject(keys.next());
            if (term == null) continue;
            unknown |= term.optBoolean("unknown");
            JSONArray events = term.optJSONArray("events");
            for (int index = 0; events != null && index < events.length(); index++) {
                JSONObject event = events.optJSONObject(index);
                if (event == null) continue;
                long start = event.optLong("start"), end = event.optLong("end");
                if (end <= current || start <= 0 || end <= start) continue;
                pending.add(event);
                result.boundary = Math.min(result.boundary, start <= current ? end : start);
            }
        }
        pending.sort(Comparator.comparingLong((JSONObject e) -> e.optLong("start"))
            .thenComparingLong(e -> e.optLong("end")).thenComparing(e -> e.optString("name")));
        Calendar instant = (Calendar) now.clone();
        for (JSONObject event : pending) {
            long start = event.optLong("start");
            instant.setTimeInMillis(start);
            String date = start <= current ? "进行中" : TimetableWidget.dayLabel(TimetableWidget.format(instant, "yyyy-MM-dd"), now);
            String time = TimetableWidget.format(instant, "HH:mm");
            instant.setTimeInMillis(event.optLong("end"));
            time += "–" + TimetableWidget.format(instant, "HH:mm");
            result.entries.add(new Exam(date, time, event.optString("name"), event.optString("place")));
        }
        result.confirmedEmpty = terms.length() > 0 && !unknown && !result.hasTime();
        if (!result.hasTime()) result.status = terms.length() == 0 ? "点按同步考试" : unknown ? "考试时间待定" : "暂无待考安排";
        return result;
    }
}
