package io.github.rekayoo.neujwxt.shared;

import android.app.AlertDialog;
import android.content.Context;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.Calendar;
import java.util.function.Consumer;

final class WidgetPicker {
    private WidgetPicker() { }

    static JSONObject example() {
        try {
            return new JSONObject("""
                {"2026-12-15":[
                  {"title":"高等数学","minute":480,"end":580,"place":"浑南校区 一号楼 A101","teacher":"林老师","week":16},
                  {"title":"大学物理","minute":600,"end":700,"place":"理学楼 205","teacher":"程老师","week":16},
                  {"title":"工程制图","minute":840,"end":940,"place":"机电楼 401","teacher":"孙老师","week":16},
                  {"title":"英语听说","minute":960,"end":1060,"place":"文管楼 212","teacher":"李老师","week":16},
                  {"title":"数据结构","minute":1110,"end":1210,"place":"信息楼 305","teacher":"许老师","week":16}
                ]}
                """);
        } catch (JSONException invalidSample) {
            throw new IllegalStateException(invalidSample);
        }
    }

    static WidgetExams.Schedule sampleExams() {
        WidgetExams.Schedule sample = new WidgetExams.Schedule();
        sample.entries.add(new WidgetExams.Exam("明天", "09:00–11:00", "线性代数", "逸夫楼 201"));
        sample.entries.add(new WidgetExams.Exam("12/18", "14:00–16:00", "大学英语", "浑南校区 一号楼 A305"));
        return sample;
    }

    static void show(Context context, Consumer<TimetableWidget.Preset> select) {
        float density = context.getResources().getDisplayMetrics().density;
        float scale = context.getResources().getConfiguration().fontScale;
        ScrollView scroll = new ScrollView(context);
        LinearLayout list = new LinearLayout(context);
        list.setOrientation(LinearLayout.VERTICAL);
        scroll.addView(list);
        AlertDialog dialog = new AlertDialog.Builder(context).setTitle("选择小组件")
            .setView(scroll).setNegativeButton("取消", null).create();
        Calendar today = TimetableWidget.now();
        today.set(2026, Calendar.DECEMBER, 15, 8, 30);
        JSONObject days = example();
        int gap = Math.round(10 * density);
        for (TimetableWidget.Preset preset : TimetableWidget.Preset.values()) {
            LinearLayout option = new LinearLayout(context);
            option.setOrientation(LinearLayout.VERTICAL);
            option.setGravity(Gravity.CENTER_HORIZONTAL);
            option.setPadding(gap, gap, gap, gap);
            option.setContentDescription(context.getString(preset.label));
            option.setFocusable(true);
            option.setOnClickListener(view -> {
                dialog.dismiss();
                select.accept(preset);
            });
            TextView label = new TextView(context);
            label.setText(preset.label);
            label.setGravity(Gravity.CENTER);
            label.setPadding(0, gap, 0, 0);
            option.addView(label);
            option.addOnLayoutChangeListener((view, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom) -> {
                int width = Math.min(Math.round(preset.width * density), right - left - 2 * gap);
                if (width <= 0 || (option.getChildCount() == 2 && option.getChildAt(0).getWidth() == width)) return;
                option.post(() -> {
                    if (option.getChildCount() == 2) option.removeViewAt(0);
                    WidgetOptions settings = WidgetOptions.read(context, preset, 0);
                    View sample = TimetableWidget.compose(context, preset, Math.round(width / density), preset.height,
                        scale, settings.select(days, today, preset), today, "", null, settings.exams ? sampleExams() : null).apply(context, option);
                    sample.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
                    sample.setElevation(2 * density);
                    option.addView(sample, 0, new LinearLayout.LayoutParams(width, Math.round(preset.height * density)));
                });
            });
            list.addView(option, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        }
        dialog.show();
    }
}
