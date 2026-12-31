package io.github.rekayoo.neujwxt.shared;

import android.content.Context;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.TextPaint;
import android.text.TextUtils;
import android.text.style.ForegroundColorSpan;
import android.text.style.RelativeSizeSpan;
import android.text.style.StyleSpan;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** A room number is only useful together with its building. Keep both when shortening a location. */
final class WidgetPlace {
    private static final String CODE = "(?:[a-z]{1,3}[- ]?)?\\d{2,8}(?:[-－]\\d{1,3})?[a-z]?";
    private static final Pattern ROOM = Pattern.compile("(?i)(" + CODE + ")\\s*(?:(?:[-－—]\\s*)?(?:智慧教室|教室|室|计算机实验室(?:[（(][^()（）]*[）)])?))?$");
    // Laboratory names can include the actual venue in parentheses followed by a list of classes.
    private static final Pattern VENUE = Pattern.compile("(?i)[（(]([^()（）]*(?:楼|馆|中心|号)\\s*" + CODE + ")[）)]");

    final String room;
    final String building;
    private final String campus;
    final String fullBuilding;

    WidgetPlace(String location) {
        int end = location.indexOf("校区");
        campus = end > 0 ? location.substring(0, end + 2).trim() : "";
        String address = location.substring(campus.length()).trim();
        Matcher venue = VENUE.matcher(address);
        if (venue.find()) address = venue.group(1).trim();
        Matcher code = ROOM.matcher(address);
        boolean split = code.find();
        room = split ? code.group(1) : "";
        building = split ? address.substring(0, code.start()).trim() : address;
        String separator = location.startsWith(campus + " ") ? " " : "";
        fullBuilding = (campus + separator + building).trim();
    }

    private static TextPaint measure() {
        // Use large units to avoid rounding each glyph to a whole dp on small widgets.
        TextPaint paint = new TextPaint(Paint.ANTI_ALIAS_FLAG);
        paint.setTextSize(100);
        return paint;
    }

    private String compactBuilding() {
        if (campus.isEmpty()) return building;
        return (campus.substring(0, campus.length() - 2) + " " + building).trim();
    }

    private String requiredLabel() {
        return building.isEmpty() ? compactBuilding() : building;
    }

    float buildingUnits() {
        return measure().measureText(requiredLabel()) / 100;
    }

    CharSequence fitBuilding(float size, float width) {
        if (width <= 0 || size <= 0 || fullBuilding.isEmpty()) return "";
        TextPaint paint = measure();
        float units = width * 100 / size;
        if (paint.measureText(fullBuilding) <= units) return fullBuilding;
        String compact = compactBuilding();
        if (paint.measureText(compact) <= units) return compact;
        String required = requiredLabel();
        if (paint.measureText(required) <= units) return required;
        // Keep a recognizable name for a very long venue, including the identifying end of the name.
        float minSize = Math.min(size, Math.min(10, width / 4));
        CharSequence label = TextUtils.ellipsize(required, paint, width * 100 / minSize, TextUtils.TruncateAt.MIDDLE);
        float ratio = Math.min(1, units / paint.measureText(label.toString()));
        SpannableString result = new SpannableString(label);
        result.setSpan(new RelativeSizeSpan(ratio), 0, result.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        return result;
    }

    CharSequence fitTwoLines(float size, float width) {
        if (buildingUnits() * size <= width) return fitBuilding(size, width);
        return TextUtils.ellipsize(requiredLabel(), measure(), width * 180 / size, TextUtils.TruncateAt.MIDDLE);
    }

    CharSequence inline(Context context, float size, float width, float emphasis) {
        if (room.isEmpty()) return fitBuilding(size, width);
        if (width <= 2 || size <= 0) return room;
        TextPaint paint = measure();
        float required = Math.min(5, paint.measureText(requiredLabel()) / 100);
        paint.setTypeface(Typeface.DEFAULT_BOLD);
        float roomUnits = paint.measureText(room) / 100;
        float space = width - 2;
        String gap = "  ";
        if (space < size * (required + .5f + roomUnits * emphasis)) {
            gap = " ";
            emphasis = 1;
        }
        float base = Math.min(size, space / (required + .26f + roomUnits * emphasis));
        float remaining = space - base * (roomUnits * emphasis + paint.measureText(gap) / 100);
        CharSequence label = fitBuilding(base, remaining);
        SpannableString result = new SpannableString(label.length() == 0 ? room : label + gap + room);
        int start = result.length() - room.length();
        if (start > 0) {
            float fit = Math.min(base, remaining * 100 / measure().measureText(label.toString()));
            result.setSpan(new RelativeSizeSpan(fit / size), 0, start, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        }
        result.setSpan(new StyleSpan(Typeface.BOLD), start, result.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        result.setSpan(new RelativeSizeSpan(emphasis * base / size), start, result.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        result.setSpan(new ForegroundColorSpan(context.getColor(R.color.widget_primary)), start, result.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        return result;
    }
}
