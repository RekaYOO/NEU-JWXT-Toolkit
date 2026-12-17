package io.github.rekayoo.neujwxt.shared;

import android.app.Activity;
import android.app.AlertDialog;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProviderInfo;
import android.content.Intent;
import android.os.Bundle;

public final class WidgetConfigurationActivity extends Activity {
    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        int id = getIntent().getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID);
        Intent result = new Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id);
        setResult(RESULT_CANCELED, result);
        AppWidgetProviderInfo provider = AppWidgetManager.getInstance(this).getAppWidgetInfo(id);
        if (provider != null) {
            for (TimetableWidget.Preset preset : TimetableWidget.Preset.values()) {
                if (!preset.component(this).equals(provider.provider)) continue;
                configure(WidgetOptions.mode(preset), id, result);
                return;
            }
        }
        finish();
    }

    private void configure(TimetableWidget.Preset mode, int id, Intent result) {
        WidgetOptions options = WidgetOptions.read(this, mode, id);
        String exam = mode == TimetableWidget.Preset.DETAIL ? "同时显示考试" : "无课时显示考试";
        boolean pair = mode == TimetableWidget.Preset.PAIR;
        String[] labels = pair ? new String[]{"显示明日课程", "课前放大教室号", exam, "按早午晚分段"}
            : new String[]{"显示明日课程", "课前放大教室号", exam};
        boolean[] checked = pair ? new boolean[]{options.tomorrow, options.focus, options.exams, options.periods}
            : new boolean[]{options.tomorrow, options.focus, options.exams};
        new AlertDialog.Builder(this).setTitle(getString(mode.label) + " · 仅此组件")
            .setMultiChoiceItems(labels, checked, (dialog, index, enabled) -> checked[index] = enabled)
            .setNegativeButton("取消", (dialog, which) -> finish())
            .setNeutralButton("跟随默认", (dialog, which) -> save(mode, id, result, null))
            .setPositiveButton("保存", (dialog, which) -> save(mode, id, result,
                new WidgetOptions(checked[0], checked[1], checked[2], pair && checked[3])))
            .setOnCancelListener(dialog -> finish()).show();
    }

    private void save(TimetableWidget.Preset mode, int id, Intent result, WidgetOptions options) {
        WidgetOptions.save(this, mode, id, options);
        setResult(RESULT_OK, result);
        finish();
    }
}
