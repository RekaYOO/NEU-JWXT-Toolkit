package io.github.rekayoo.neujwxt.shared;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import android.content.Context;
import android.content.SharedPreferences;

import java.util.Calendar;
import java.util.Iterator;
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

    static long reuseMinutes(Next exam, long now) {
        if (exam.confirmedEmpty) return 180;
        if (exam.hasTime() && exam.boundary - now <= 24 * 60 * 60_000L) return 15;
        return 60;
    }

    static boolean claim(Context context, boolean adding) {
        synchronized (Companion.STATE) {
            SharedPreferences config = Companion.prefs(context);
            String account = config.getString("identity", "");
            if (account.isEmpty() || config.getBoolean("signed_out", false) || !adding && !WidgetOptions.usesExams(context)) return false;
            long now = System.currentTimeMillis();
            long age = now - config.getLong(CHECKED, 0);
            if (age >= 0 && age < 180 * 60_000L && config.contains(KEY)) {
                try {
                    JSONObject terms = new JSONObject(config.getString(KEY, "{}"));
                    if (terms.length() > 0 && age < reuseMinutes(next(terms, TimetableWidget.now()), now) * 60_000L) return false;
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

    static final class Next {
        String date = "", time = "", name = "", place = "";
        boolean confirmedEmpty;
        long boundary = Long.MAX_VALUE;
        boolean hasTime() { return !time.isEmpty(); }
    }

    static Next next(JSONObject terms, Calendar now) {
        Next result = new Next();
        long earliest = Long.MAX_VALUE;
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
                if (end <= now.getTimeInMillis() || start >= earliest || start <= 0 || end <= start) continue;
                earliest = start;
                boolean active = start <= now.getTimeInMillis();
                result.boundary = active ? end : start;
                Calendar instant = (Calendar) now.clone();
                instant.setTimeInMillis(start);
                result.date = active ? "进行中" : TimetableWidget.dayLabel(TimetableWidget.format(instant, "yyyy-MM-dd"), now);
                result.time = TimetableWidget.format(instant, "HH:mm");
                instant.setTimeInMillis(end);
                result.time += "–" + TimetableWidget.format(instant, "HH:mm");
                result.name = event.optString("name");
                result.place = event.optString("place");
            }
        }
        result.confirmedEmpty = terms.length() > 0 && !unknown && !result.hasTime();
        if (!result.hasTime()) result.name = terms.length() == 0 ? "点按同步考试" : unknown ? "考试时间待定" : "暂无待考安排";
        return result;
    }
}
