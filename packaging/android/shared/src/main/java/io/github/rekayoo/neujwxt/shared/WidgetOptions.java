package io.github.rekayoo.neujwxt.shared;

import android.appwidget.AppWidgetManager;
import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.Calendar;

final class WidgetOptions {
    final boolean tomorrow, focus, exams, periods;

    WidgetOptions(boolean tomorrow, boolean focus, boolean exams, boolean periods) {
        this.tomorrow = tomorrow;
        this.focus = focus;
        this.exams = exams;
        this.periods = periods;
    }

    static TimetableWidget.Preset mode(TimetableWidget.Preset preset) {
        return preset == TimetableWidget.Preset.COMBINED ? TimetableWidget.Preset.DETAIL : preset;
    }

    static String key(TimetableWidget.Preset preset, int id) {
        return id > 0 ? "widget_instance_" + id : "widget_mode_" + mode(preset).name();
    }

    static WidgetOptions read(Context context, TimetableWidget.Preset preset, int id) {
        SharedPreferences config = Companion.prefs(context);
        int defaults = 1 | (config.getBoolean(TimetableWidget.ROOM_FOCUS, true) ? 2 : 0) | 4 | 8;
        int bits = config.getInt(key(preset, id), config.getInt(key(preset, 0), defaults));
        return new WidgetOptions((bits & 1) != 0, (bits & 2) != 0, (bits & 4) != 0, (bits & 8) != 0);
    }

    static void save(Context context, TimetableWidget.Preset preset, int id, WidgetOptions options) {
        synchronized (Companion.STATE) {
            SharedPreferences.Editor edit = Companion.prefs(context).edit();
            if (options == null) edit.remove(key(preset, id));
            else edit.putInt(key(preset, id), (options.tomorrow ? 1 : 0) | (options.focus ? 2 : 0)
                | (options.exams ? 4 : 0) | (options.periods ? 8 : 0));
            edit.apply();
            TimetableWidget.render(context);
            if (Companion.syncWidget(context)) Companion.schedule(context, true);
        }
    }

    JSONObject json() throws JSONException {
        return new JSONObject().put("tomorrow", tomorrow).put("focus", focus).put("exams", exams).put("periods", periods);
    }

    static JSONObject settings(Context context) throws JSONException {
        JSONObject options = new JSONObject();
        for (TimetableWidget.Preset preset : TimetableWidget.Preset.values()) {
            if (mode(preset) == preset) options.put(preset.name(), read(context, preset, 0).json());
        }
        return options;
    }

    static boolean usesExams(Context context) {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        for (TimetableWidget.Preset preset : TimetableWidget.Preset.values()) {
            for (int id : manager.getAppWidgetIds(preset.component(context))) {
                if (read(context, preset, id).exams) return true;
            }
        }
        return false;
    }

    JSONObject select(JSONObject days, Calendar now, TimetableWidget.Preset preset) {
        JSONObject selected = new JSONObject();
        Calendar day = (Calendar) now.clone();
        int minute = now.get(Calendar.HOUR_OF_DAY) * 60 + now.get(Calendar.MINUTE);
        try {
            for (int offset = 0; offset <= (tomorrow ? 1 : 0); offset++, day.add(Calendar.DATE, 1)) {
                String date = TimetableWidget.format(day, "yyyy-MM-dd");
                JSONArray courses = days.optJSONArray(date);
                if (preset == TimetableWidget.Preset.PAIR && periods && courses != null) {
                    selected.put(date, periodCourses(courses, offset == 0 ? minute : 0));
                } else if (days.has(date)) selected.put(date, days.get(date));
            }
        } catch (JSONException invalid) {
            return new JSONObject();
        }
        return selected;
    }

    static int period(int start) {
        return start < 0 ? -1 : start < 720 ? 0 : start < 1080 ? 1 : 2;
    }

    private static JSONArray periodCourses(JSONArray courses, int minute) {
        JSONArray selected = new JSONArray();
        JSONArray unknown = new JSONArray();
        int earliest = Integer.MAX_VALUE;
        for (int index = 0; index < courses.length(); index++) {
            JSONObject item = courses.optJSONObject(index);
            if (item == null) continue;
            int end = item.optInt("end", -1);
            if (end >= 0 && end <= minute) continue;
            int start = item.optInt("minute", -1);
            if (start < 0 || start <= minute && end < 0) {
                unknown.put(item);
                continue;
            }
            int period = period(start);
            if (period < earliest) {
                selected = new JSONArray();
                earliest = period;
            }
            if (period == earliest) selected.put(item);
        }
        return selected.length() == 0 ? unknown : selected;
    }
}
