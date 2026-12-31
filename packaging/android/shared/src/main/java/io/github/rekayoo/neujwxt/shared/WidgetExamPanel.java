package io.github.rekayoo.neujwxt.shared;

import static io.github.rekayoo.neujwxt.shared.TimetableWidget.text;

import android.content.Context;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.view.Gravity;
import android.view.View;
import android.widget.RemoteViews;

/** Measures the exam area before the timetable chooses how many courses to display. */
final class WidgetExamPanel {
    final RemoteViews views;
    final int height;

    private WidgetExamPanel(Context context, RemoteViews views, int height) {
        this.views = views;
        this.height = height;
        views.setOnClickPendingIntent(R.id.widget_exam_panel, Companion.open(context, "/exams", 7306));
    }

    static RemoteViews alone(Context context, WidgetExams.Schedule exams, int width, int height, float scale) {
        int more = exams.entries.size() - 1;
        if (more == 0 || height < 100) {
            return examOnly(context, exams.entries.get(0), width, height, scale, more);
        }
        return list(context, exams, width, height, scale, false).views;
    }

    static WidgetExamPanel besideCourses(Context context, WidgetExams.Schedule exams, int width, int height,
                                         float scale, boolean side, int courseCount) {
        if (side) return list(context, exams, width, height, scale, false);
        // Reserve enough height for the nearest lessons before adding more exams.
        float factor = Math.min(1.4f, Math.max(1, scale));
        int lesson = Math.round((width >= 220 * factor ? 39 : 49) * factor);
        int twoExams = Math.round(width >= 216 ? 58 * factor : 118 * Math.min(factor, Math.max(1, width / 145f)));
        int lessons = Math.min(height >= 36 + 3 * lesson + twoExams ? 3 : 2, courseCount);
        int available = Math.min(height - Math.max(105, 36 + lessons * lesson), height / 2);
        if (exams.entries.size() > 1 && height >= 164 && height - 105 >= twoExams) {
            available = Math.max(available, twoExams);
            return list(context, exams, width, available, scale, true);
        }
        if (exams.entries.size() == 1 && width >= 236 && height >= 180) {
            WidgetExams.Exam exam = exams.entries.get(0);
            RemoteViews banner = new RemoteViews(context.getPackageName(), R.layout.widget_exam_banner);
            float size = Math.min(width / 18f, Math.max(14 * factor, Math.min(23, height / 15f)));
            text(banner, R.id.widget_exam_date, "考试 · " + exam.date, size * .85f);
            text(banner, R.id.widget_exam_when, exam.time, size);
            text(banner, R.id.widget_exam_name, exam.name, size * 1.1f);
            String place = exam.place.isEmpty() ? "考场待定" : exam.place;
            text(banner, R.id.widget_exam_place, new WidgetPlace(place).inline(context, size * .85f, width - 40 - 6.3f * size, 1), size * .85f);
            banner.setContentDescription(R.id.widget_exam_panel, description(exam));
            return new WidgetExamPanel(context, banner, 14 + Math.round(2.85f * size));
        }
        return strip(context, exams, width, height, factor);
    }

    private static WidgetExamPanel strip(Context context, WidgetExams.Schedule exams, int width, int height, float factor) {
        RemoteViews panel = new RemoteViews(context.getPackageName(), R.layout.widget_exam_strip);
        WidgetExams.Exam exam = exams.hasTime() ? exams.entries.get(0) : null;
        boolean detailed = exam != null && height >= 186;
        boolean showPlace = detailed && !exam.place.isEmpty() && height >= 218;
        float space = width - 32;
        float size = Math.min(12 * factor, space / 6f);
        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        paint.setTypeface(Typeface.DEFAULT_BOLD);
        paint.setTextSize(size);
        String label = exams.status;
        if (exam != null) {
            int more = exams.entries.size() - 1;
            String suffix = more > 0 ? "  另" + more + "场" : "";
            String when = "考试  " + exam.date + "  " + exam.time;
            if (paint.measureText(when + suffix) > space) {
                when = "考 " + exam.date + " " + exam.time.substring(0, 5);
                if (more > 0) suffix = " +" + more;
            }
            if (!detailed) {
                String compact = "考 " + exam.date + " " + exam.time.substring(0, 5);
                String count = more > 0 ? " +" + more : "";
                if (paint.measureText(when + "  " + exam.name + suffix) <= space) {
                    when += "  " + exam.name;
                } else if (paint.measureText(compact + " " + exam.name + count) * .9f <= space) {
                    when = compact + " " + exam.name;
                    suffix = count;
                }
            }
            label = when + suffix;
            text(panel, R.id.widget_exam_name, exam.name, 14 * factor);
            text(panel, R.id.widget_exam_place, new WidgetPlace(exam.place).inline(context, size, space, 1f), size);
            panel.setContentDescription(R.id.widget_exam_panel, description(exam) + suffix);
        }
        paint.setTextSize(100);
        text(panel, R.id.widget_exam_when, label, Math.min(size, space * 100 / Math.max(1, paint.measureText(label))));
        panel.setViewVisibility(R.id.widget_exam_name, detailed ? View.VISIBLE : View.GONE);
        panel.setViewVisibility(R.id.widget_exam_place, showPlace ? View.VISIBLE : View.GONE);
        return new WidgetExamPanel(context, panel, 14 + Math.round((showPlace ? 55 : detailed ? 38 : 19) * factor));
    }

    private static WidgetExamPanel list(Context context, WidgetExams.Schedule schedule, int width, int available,
                                        float scale, boolean below) {
        boolean line = below && width >= 216;
        boolean compact = line && (width < 270 || available < 78);
        boolean narrow = width < 206;
        float density = context.getResources().getDisplayMetrics().density;
        float factor = Math.max(1, Math.min(scale, Math.min(1.4f, width / 145f)));
        int inset = width < 140 ? 11 : 14;
        int inner = width - 2 * inset;
        int header = Math.round((compact ? 17 : 19) * factor);
        int top = below ? (compact ? 2 : 4) : Math.max(8, Math.min(12, available / 19));
        int bottom = Math.max(8, top);
        int space = available - header - top - bottom;
        int minRow = Math.round((compact ? 20 : line ? 24 : narrow && available >= 128 ? 54 : 44) * factor);
        int total = schedule.entries.size();
        int count = Math.min(Math.min(total, 8), Math.max(2, space / minRow));
        int band = Math.min(space / count, below ? Math.round((line ? 30 : 63) * factor) : available);
        boolean location = !narrow || band >= 51;
        int layout = line ? R.layout.widget_exam_line : narrow ? R.layout.widget_exam_entry_narrow : R.layout.widget_exam_entry;
        boolean startOnly = line && width < 270;
        float textLimit = line ? Math.min(17, inner / (startOnly ? 18f : 23f)) : narrow ? Math.min(17, inner / 8.5f) : Math.min(25, inner / 15f);
        float detail = Math.min(textLimit, band / (compact ? 1.7f : line ? 1.94f : narrow && location ? 5f : 3.55f));
        float name = detail * (line ? 1.1f : 1.17f);
        RemoteViews panel = new RemoteViews(context.getPackageName(), R.layout.widget_exam_list);
        int x = Math.round(inset * density);
        panel.setViewPadding(R.id.widget_exam_panel, x, Math.round(top * density), x, Math.round(bottom * density));
        text(panel, R.id.widget_exam_heading, width < 145 ? "考试" : "考试安排", 12 * factor);
        text(panel, R.id.widget_exam_count, total == count ? "共" + total + "场" : "另" + (total - count) + "场", 11 * factor);
        panel.removeAllViews(R.id.widget_exam_rows);
        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        paint.setTextSize(detail);
        float timeWidth = paint.measureText(startOnly ? "00:00" : "00:00–00:00") + 2;
        float dateWidth = 3.2f * detail;
        float placeWidth = narrow ? inner - 2 : inner - timeWidth - 14;
        if (line) placeWidth = (placeWidth - dateWidth - 10) * .47f;
        for (int i = 0; i < count; i++) {
            WidgetExams.Exam exam = schedule.entries.get(i);
            RemoteViews entry = new RemoteViews(context.getPackageName(), layout);
            String time = startOnly || narrow && timeWidth + dateWidth + 3 > inner ? exam.time.substring(0, 5) : exam.time;
            text(entry, R.id.widget_exam_when, exam.date, detail);
            text(entry, R.id.widget_exam_time, time, detail);
            text(entry, R.id.widget_exam_name, exam.name, name);
            if (line) {
                entry.setInt(R.id.widget_exam_when, "setWidth", Math.round(dateWidth * density));
                entry.setInt(R.id.widget_exam_when, "setHeight", Math.round(band * density));
                entry.setInt(R.id.widget_exam_place, "setMaxWidth", Math.round(placeWidth * density));
            } else if (below) {
                int padding = Math.round(Math.max(0, band - (location && narrow ? 4.7f : 3.3f) * detail) * density / 2);
                entry.setViewPadding(R.id.widget_exam_entry, 0, padding, 0, padding);
            }
            String place = exam.place.isEmpty() ? "考场待定" : exam.place;
            float placeSize = line ? detail * .92f : detail;
            text(entry, R.id.widget_exam_place, new WidgetPlace(place).inline(context, placeSize, placeWidth - 4, 1f), placeSize);
            entry.setViewVisibility(R.id.widget_exam_place, location ? View.VISIBLE : View.GONE);
            entry.setContentDescription(R.id.widget_exam_entry, description(exam));
            panel.addView(R.id.widget_exam_rows, entry);
        }
        return new WidgetExamPanel(context, panel, top + bottom + header + band * count);
    }

    private static String description(WidgetExams.Exam exam) {
        return "考试，" + exam.date + "，" + exam.time + "，" + exam.name + "，" + exam.place;
    }

    private static RemoteViews examOnly(Context context, WidgetExams.Exam exam, int width, int height, float scale, int more) {
        if (height < 100) {
            boolean narrow = width < 160;
            RemoteViews compact = new RemoteViews(context.getPackageName(), narrow ? R.layout.widget_exam_compact : R.layout.widget_exam_short);
            String label = exam.date.equals("进行中") ? "考试中" : (narrow ? "考·" : "考试  ") + exam.date;
            if (more > 0) label += " +" + more;
            String time = width >= 185 ? exam.time : exam.time.substring(0, 5);
            float placeSize = narrow ? Math.min(11, height / 5f) : 11;
            float labelSize = placeSize;
            float timeSize = narrow ? Math.min(12, height / 4.5f) : width >= 185 ? 15 : 12;
            if (narrow) {
                Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
                paint.setTypeface(Typeface.DEFAULT_BOLD);
                paint.setTextSize(100);
                float space = width - 34 - paint.measureText(time) * timeSize / 100;
                labelSize = Math.min(labelSize, space * 100 / paint.measureText(label));
            }
            text(compact, R.id.widget_exam_when, label, labelSize);
            text(compact, R.id.widget_exam_time, time, timeSize);
            text(compact, R.id.widget_exam_name, exam.name, narrow ? Math.min(15, height / 4f) : width >= 185 ? 14 : 11);
            CharSequence place = new WidgetPlace(exam.place).inline(context, placeSize, narrow ? width - 30 : width - 125, 1f);
            text(compact, R.id.widget_exam_place, place, placeSize);
            compact.setContentDescription(R.id.widget_exam_panel, description(exam) + (more > 0 ? "，另" + more + "场" : ""));
            compact.setOnClickPendingIntent(R.id.widget_exam_panel, Companion.open(context, "/exams", 7306));
            return compact;
        }
        RemoteViews panel = new RemoteViews(context.getPackageName(), R.layout.widget_exam_only);
        float factor = Math.min(1.45f, Math.max(1f, scale));
        int inset = width < 140 ? 12 : 14;
        panel.setInt(R.id.widget_exam_panel, "setGravity", width < 140 ? Gravity.CENTER : Gravity.START | Gravity.CENTER_VERTICAL);
        float available = width - 2 * inset;
        int horizontal = Math.round(inset * context.getResources().getDisplayMetrics().density);
        panel.setViewPadding(R.id.widget_exam_panel, horizontal, 0, horizontal, 0);
        Paint measure = new Paint(Paint.ANTI_ALIAS_FLAG);
        measure.setTypeface(Typeface.DEFAULT_BOLD);
        measure.setTextSize(100);
        float timeSize = Math.min(Math.min(36 * factor, height * .21f), (available - 2) * 100 / measure.measureText(exam.time));
        float detail = Math.min(Math.min(18 * factor, height * .12f), available / 6f);
        float title = Math.min(Math.min(29 * factor, height * .18f), available / 4f);
        int lines = height >= 220 && measure.measureText(exam.name) * title / 100 > available ? 2 : 1;
        float titleSpace = height - 12 - (2.2f * detail + timeSize) * 1.5f;
        title = Math.min(title, titleSpace / (lines * 1.5f));
        String place = exam.place.isEmpty() ? "考场待定" : exam.place;
        text(panel, R.id.widget_exam_when, "考试  " + exam.date, Math.min(detail, (available - 20) / (exam.date.length() + 3)));
        text(panel, R.id.widget_exam_time, exam.time, timeSize);
        text(panel, R.id.widget_exam_name, exam.name, title);
        panel.setInt(R.id.widget_exam_name, "setMaxLines", lines);
        text(panel, R.id.widget_exam_place, new WidgetPlace(place).inline(context, detail, available - 2, 1.15f), detail);
        panel.setContentDescription(R.id.widget_exam_panel, description(exam));
        panel.setOnClickPendingIntent(R.id.widget_exam_panel, Companion.open(context, "/exams", 7306));
        return panel;
    }
}
