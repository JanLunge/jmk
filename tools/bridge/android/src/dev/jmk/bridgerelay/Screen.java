package dev.jmk.bridgerelay;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.TextureView;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * The app's one screen, built in code: a status card, the agent's link,
 * and the camera with its buttons. In picture-in-picture only the camera
 * shows.
 */
final class Screen {
    static final int BACKGROUND = Color.rgb(13, 15, 19);
    static final int CARD = Color.rgb(24, 27, 33);
    static final int LINE = Color.rgb(38, 42, 51);
    static final int TEXT = Color.rgb(232, 234, 237);
    static final int MUTED = Color.rgb(150, 157, 168);
    static final int ACCENT = Color.rgb(124, 156, 255);
    static final int GOOD = Color.rgb(61, 220, 132);
    static final int WAIT = Color.rgb(245, 185, 66);
    static final int BAD = Color.rgb(255, 107, 107);

    /** A label and value with a coloured dot. */
    static final class Row {
        final View dot;
        final TextView value;

        Row(View dot, TextView value) {
            this.dot = dot;
            this.value = value;
        }

        void show(int color, CharSequence text) {
            ((GradientDrawable) dot.getBackground()).setColor(color);
            value.setText(text);
        }
    }

    private final Context context;
    final LinearLayout root;
    final Row bridge;
    final Row computer;
    final Row agent;
    final TextView link;
    final TextView copy;
    final TextureView preview;
    final TextView chip;
    final TextView pausedText;
    final TextView pause;
    final TextView floatButton;
    final TextView reconnect;
    private final View[] chrome;
    private final FrameLayout cameraFrame;
    private final LinearLayout cameraCard;

    Screen(Context context) {
        this.context = context;
        root = new LinearLayout(context);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(BACKGROUND);
        root.setPadding(dp(16), dp(20), dp(16), dp(16));

        LinearLayout header = new LinearLayout(context);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);
        TextView title = text(22, TEXT);
        title.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        title.setText("Bridge Relay");
        header.addView(title, new LinearLayout.LayoutParams(0, -2, 1f));
        reconnect = button("Reconnect", false);
        header.addView(reconnect, new LinearLayout.LayoutParams(-2, dp(40)));

        LinearLayout status = card();
        bridge = row(status, "Bridge");
        computer = row(status, "Computer");
        agent = row(status, "Agent");

        LinearLayout linkCard = card();
        linkCard.setOrientation(LinearLayout.HORIZONTAL);
        linkCard.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout linkText = new LinearLayout(context);
        linkText.setOrientation(LinearLayout.VERTICAL);
        TextView linkLabel = text(12, MUTED);
        linkLabel.setText("AGENT LINK");
        linkLabel.setLetterSpacing(0.08f);
        link = text(14, TEXT);
        link.setTypeface(Typeface.MONOSPACE);
        link.setSingleLine(true);
        link.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        linkText.addView(linkLabel);
        linkText.addView(link);
        linkCard.addView(linkText, new LinearLayout.LayoutParams(0, -2, 1f));
        copy = button("Copy", true);
        LinearLayout.LayoutParams copySize = new LinearLayout.LayoutParams(-2, dp(44));
        copySize.leftMargin = dp(12);
        linkCard.addView(copy, copySize);

        cameraCard = card();
        cameraFrame = new FrameLayout(context);
        GradientDrawable frameShape = shape(Color.BLACK, 14);
        cameraFrame.setBackground(frameShape);
        cameraFrame.setClipToOutline(true);
        preview = new TextureView(context);
        cameraFrame.addView(preview, new FrameLayout.LayoutParams(-1, -1));
        pausedText = text(15, MUTED);
        pausedText.setGravity(Gravity.CENTER);
        pausedText.setText("Camera paused\nThe agent sees nothing");
        cameraFrame.addView(pausedText, new FrameLayout.LayoutParams(-1, -1));
        chip = text(11, Color.WHITE);
        chip.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        chip.setLetterSpacing(0.08f);
        chip.setPadding(dp(10), dp(4), dp(10), dp(4));
        FrameLayout.LayoutParams chipAt = new FrameLayout.LayoutParams(-2, -2, Gravity.TOP | Gravity.START);
        chipAt.setMargins(dp(10), dp(10), 0, 0);
        cameraFrame.addView(chip, chipAt);
        cameraCard.addView(cameraFrame, new LinearLayout.LayoutParams(-1, 0, 1f));

        LinearLayout buttons = new LinearLayout(context);
        buttons.setOrientation(LinearLayout.HORIZONTAL);
        buttons.setPadding(0, dp(12), 0, 0);
        pause = button("Pause camera", false);
        floatButton = button("Float", false);
        LinearLayout.LayoutParams wide = new LinearLayout.LayoutParams(0, dp(48), 1f);
        buttons.addView(pause, wide);
        LinearLayout.LayoutParams narrow = new LinearLayout.LayoutParams(0, dp(48), 1f);
        narrow.leftMargin = dp(10);
        buttons.addView(floatButton, narrow);
        cameraCard.addView(buttons);

        root.addView(header, new LinearLayout.LayoutParams(-1, -2));
        root.addView(status, spaced(-2));
        root.addView(linkCard, spaced(-2));
        LinearLayout.LayoutParams fill = spaced(0);
        fill.weight = 1f;
        root.addView(cameraCard, fill);
        chrome = new View[] {header, status, linkCard, buttons};
    }

    /** Shows the camera alone, edge to edge, for picture-in-picture. */
    void floating(boolean on) {
        for (View view : chrome) view.setVisibility(on ? View.GONE : View.VISIBLE);
        root.setPadding(on ? 0 : dp(16), on ? 0 : dp(20), on ? 0 : dp(16), on ? 0 : dp(16));
        cameraCard.setPadding(on ? 0 : dp(14), on ? 0 : dp(14), on ? 0 : dp(14), on ? 0 : dp(14));
        cameraCard.setBackground(on ? null : shape(CARD, 18, LINE));
        ((GradientDrawable) cameraFrame.getBackground()).setCornerRadius(on ? 0 : dp(14));
        ((LinearLayout.LayoutParams) cameraCard.getLayoutParams()).topMargin = on ? 0 : dp(12);
        cameraCard.requestLayout();
    }

    void showCamera(boolean paused) {
        pause.setText(paused ? "Share camera" : "Pause camera");
        preview.setAlpha(paused ? 0f : 1f);
        pausedText.setVisibility(paused ? View.VISIBLE : View.GONE);
        chip.setText(paused ? "PAUSED" : "● LIVE");
        chip.setBackground(shape(paused ? Color.argb(200, 60, 64, 72) : Color.argb(210, 200, 40, 60), 99));
    }

    private LinearLayout card() {
        LinearLayout card = new LinearLayout(context);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(shape(CARD, 18, LINE));
        card.setPadding(dp(14), dp(14), dp(14), dp(14));
        return card;
    }

    private Row row(LinearLayout card, String label) {
        LinearLayout line = new LinearLayout(context);
        line.setOrientation(LinearLayout.HORIZONTAL);
        line.setGravity(Gravity.CENTER_VERTICAL);
        line.setPadding(0, dp(5), 0, dp(5));
        View dot = new View(context);
        dot.setBackground(shape(MUTED, 99));
        LinearLayout.LayoutParams dotSize = new LinearLayout.LayoutParams(dp(9), dp(9));
        dotSize.rightMargin = dp(12);
        line.addView(dot, dotSize);
        TextView name = text(14, MUTED);
        name.setText(label);
        line.addView(name, new LinearLayout.LayoutParams(dp(92), -2));
        TextView value = text(15, TEXT);
        line.addView(value, new LinearLayout.LayoutParams(0, -2, 1f));
        card.addView(line);
        return new Row(dot, value);
    }

    private TextView button(String label, boolean primary) {
        TextView button = text(15, primary ? Color.rgb(12, 18, 40) : TEXT);
        button.setText(label);
        button.setGravity(Gravity.CENTER);
        button.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        button.setPadding(dp(18), 0, dp(18), 0);
        GradientDrawable fill = primary ? shape(ACCENT, 12) : shape(Color.rgb(34, 38, 46), 12, LINE);
        button.setBackground(new RippleDrawable(ColorStateList.valueOf(Color.argb(60, 255, 255, 255)), fill, null));
        button.setClickable(true);
        button.setFocusable(true);
        return button;
    }

    private TextView text(int sp, int color) {
        TextView view = new TextView(context);
        view.setTextSize(sp);
        view.setTextColor(color);
        return view;
    }

    private GradientDrawable shape(int color, int radius) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(color);
        shape.setCornerRadius(dp(radius));
        return shape;
    }

    private GradientDrawable shape(int color, int radius, int stroke) {
        GradientDrawable shape = shape(color, radius);
        shape.setStroke(dp(1), stroke);
        return shape;
    }

    private LinearLayout.LayoutParams spaced(int height) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, height);
        params.topMargin = dp(12);
        return params;
    }

    int dp(int value) {
        return Math.round(value * context.getResources().getDisplayMetrics().density);
    }
}
