package dev.jmk.bridgerelay;

import android.Manifest;
import android.app.Activity;
import android.app.PendingIntent;
import android.app.PictureInPictureParams;
import android.app.RemoteAction;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.IntentFilter;
import android.graphics.drawable.Icon;
import android.os.Build;
import android.util.Rational;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.ImageFormat;
import android.graphics.Matrix;
import android.graphics.Rect;
import android.graphics.SurfaceTexture;
import android.graphics.YuvImage;
import android.hardware.Camera;
import android.hardware.display.DisplayManager;
import android.os.Bundle;
import android.view.OrientationEventListener;
import android.view.Surface;
import android.view.TextureView;
import android.view.WindowManager;
import android.widget.Toast;

import java.io.ByteArrayOutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.security.SecureRandom;
import java.util.Collections;
import java.util.List;

/**
 * JMK Bridge Relay: keeps the Bluetooth connection to a typing bridge and
 * lets an agent elsewhere (over Tailscale) type through it and see the
 * target's screen through this phone's camera. See tools/bridge/README.md.
 */
@SuppressWarnings("deprecation") // android.hardware.Camera: plain preview frames are all this needs.
public final class MainActivity extends Activity implements Bridge.Listener, HttpRelay.Camera {
    private static final String[] PERMISSIONS = {
        Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT, Manifest.permission.CAMERA,
    };
    private static Bridge bridge;
    private static HttpRelay relay;
    private static String token;
    // The bridge and the relay outlive the activity (Android recreates it,
    // for one when it starts floating): they reach whichever one is current.
    private static MainActivity current;

    private static final String TOGGLE_CAMERA = "dev.jmk.bridgerelay.TOGGLE_CAMERA";
    private Screen screen;
    private TextureView preview;
    // The floating window's pause button.
    private final BroadcastReceiver toggle = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            setCameraPaused(!cameraPaused);
        }
    };
    private final Runnable tick = this::tick;
    private volatile Camera camera;
    private int sensorOrientation;
    private int previewWidth;
    private int previewHeight;
    // The agent's picture is turned by how the phone is held, not by how the
    // display is turned, so it is upright even with auto-rotate off.
    private volatile int deviceDegrees;
    private OrientationEventListener orientation;
    private DisplayManager.DisplayListener displayListener;
    // Paused: the camera is off and the agent gets no picture.
    private static boolean cameraPaused;

    // The newest preview frame (NV21).
    private final Object frameLock = new Object();
    private byte[] frame;
    private int frameWidth;
    private int frameHeight;
    private int frameRotation;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        // On a stand, pointed at a screen, the phone may lock: keep showing.
        setShowWhenLocked(true);
        setTurnScreenOn(true);
        current = this;
        screen = new Screen(this);
        preview = screen.preview;
        screen.reconnect.setOnClickListener(v -> {
            if (bridge != null) {
                bridge.stop();
                bridge.start();
            }
        });
        screen.copy.setOnClickListener(v -> {
            String address = tailscaleAddress();
            String line = "jmk-bridge --via http://" + (address == null ? "PHONE" : address) + ":" + HttpRelay.PORT
                    + " --token " + token;
            getSystemService(ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("jmk-bridge", line));
            Toast.makeText(this, "Copied the agent's link with the token", Toast.LENGTH_SHORT).show();
        });
        screen.pause.setOnClickListener(v -> setCameraPaused(!cameraPaused));
        screen.floatButton.setOnClickListener(v -> enterPictureInPictureMode(pipParams()));
        screen.showCamera(cameraPaused);
        setContentView(screen.root);
        getWindow().setStatusBarColor(Screen.BACKGROUND);
        getWindow().setNavigationBarColor(Screen.BACKGROUND);

        orientation = new OrientationEventListener(this) {
            @Override
            public void onOrientationChanged(int degrees) {
                // Flat on a table there is no answer: keep the last one.
                if (degrees == ORIENTATION_UNKNOWN) return;
                deviceDegrees = ((degrees + 45) / 90 * 90) % 360;
            }
        };
        displayListener = new DisplayManager.DisplayListener() {
            @Override
            public void onDisplayAdded(int id) {
            }

            @Override
            public void onDisplayRemoved(int id) {
            }

            @Override
            public void onDisplayChanged(int id) {
                // Also catches a turn by 180 degrees, which changes no configuration.
                turnPreview();
            }
        };

        if (token == null) token = newToken();
        IntentFilter filter = new IntentFilter(TOGGLE_CAMERA);
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(toggle, filter, Context.RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(toggle, filter);
        }
        if (missingPermissions()) {
            requestPermissions(PERMISSIONS, 1);
        } else {
            startRelay();
        }
    }

    private void setCameraPaused(boolean paused) {
        cameraPaused = paused;
        if (paused) {
            closeCamera();
            synchronized (frameLock) {
                frame = null;
            }
        } else if (!missingPermissions()) {
            openCamera();
        }
        showPaused();
    }

    private void showPaused() {
        screen.showCamera(cameraPaused);
        changed();
        updatePip();
    }

    /** The floating window: the camera's shape, and a pause button. */
    private PictureInPictureParams pipParams() {
        boolean upright = (sensorOrientation - displayDegrees() + 360) % 180 != 0;
        int w = previewWidth == 0 ? 16 : previewWidth;
        int h = previewHeight == 0 ? 9 : previewHeight;
        Rational shape = upright ? new Rational(h, w) : new Rational(w, h);
        PendingIntent intent = PendingIntent.getBroadcast(this, 0,
                new Intent(TOGGLE_CAMERA).setPackage(getPackageName()),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        RemoteAction action = new RemoteAction(
                Icon.createWithResource(this,
                        cameraPaused ? android.R.drawable.ic_media_play : android.R.drawable.ic_media_pause),
                cameraPaused ? "Share camera" : "Pause camera",
                cameraPaused ? "Let the agent see the camera" : "Stop the agent seeing the camera",
                intent);
        return new PictureInPictureParams.Builder()
                .setAspectRatio(shape)
                .setActions(Collections.singletonList(action))
                // Leaving the app floats the camera instead of stopping it.
                .setAutoEnterEnabled(!cameraPaused)
                .setSeamlessResizeEnabled(true)
                .build();
    }

    private void updatePip() {
        try {
            setPictureInPictureParams(pipParams());
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onPictureInPictureModeChanged(boolean floating, android.content.res.Configuration config) {
        super.onPictureInPictureModeChanged(floating, config);
        screen.floating(floating);
        preview.post(this::turnPreview);
    }

    private boolean missingPermissions() {
        for (String p : PERMISSIONS) {
            if (checkSelfPermission(p) != PackageManager.PERMISSION_GRANTED) return true;
        }
        return false;
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        if (code == 2) return; // The notification: optional.
        if (missingPermissions()) {
            screen.bridge.show(Screen.BAD, "Needs Bluetooth and camera permission: allow them in the app's settings");
        } else {
            startRelay();
            openCamera();
        }
    }

    private void startRelay() {
        if (bridge == null) {
            bridge = new Bridge(this, () -> {
                if (current != null) current.changed();
            });
            bridge.start();
        }
        if (relay == null) {
            relay = new HttpRelay(bridge, () -> {
                MainActivity activity = current;
                if (activity == null) {
                    throw new IllegalStateException("the relay app is closed on the phone, so the camera is off");
                }
                return activity.jpeg();
            }, token);
            relay.start();
        }
        // Keeps the relay answering while the app is in the background.
        startForegroundService(new Intent(this, RelayService.class));
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, 2);
        }
        changed();
    }

    private static String newToken() {
        String alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
        SecureRandom random = new SecureRandom();
        StringBuilder text = new StringBuilder();
        for (int i = 0; i < 12; i++) text.append(alphabet.charAt(random.nextInt(alphabet.length())));
        return text.toString();
    }

    private static String tailscaleAddress() {
        try {
            for (NetworkInterface nic : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                for (InetAddress a : Collections.list(nic.getInetAddresses())) {
                    if (a instanceof Inet4Address && HttpRelay.allowed(a) && !a.isLoopbackAddress()) {
                        return a.getHostAddress();
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    @Override
    public void changed() {
        if (bridge == null || screen == null) return;
        byte[] status = bridge.status();
        String state = bridge.state();
        boolean ready = state.startsWith("ready");
        boolean failed = state.startsWith("not paired") || state.contains("off") || state.contains("missing")
                || state.contains("other firmware");
        screen.bridge.show(ready ? Screen.GOOD : failed ? Screen.BAD : Screen.WAIT,
                ready ? "Connected" + ((status != null && status.length > 1 && (status[1] & 1) != 0)
                        ? " · pairing window open" : "") : capital(state));
        if (status != null && status.length >= 7) {
            int usb = status[3];
            screen.computer.show(usb == 2 ? Screen.GOOD : usb == 1 ? Screen.WAIT : Screen.BAD,
                    (usb == 2 ? "Listening" : usb == 1 ? "Asleep" : "No computer on USB")
                            + ((status[2] & 2) != 0 ? " · Caps Lock on" : ""));
        } else {
            screen.computer.show(Screen.MUTED, "Unknown until the bridge connects");
        }
        String address = tailscaleAddress();
        if (address == null) {
            screen.agent.show(Screen.BAD, "Tailscale is off: the agent can't reach this phone");
            screen.link.setText("Tailscale not connected");
        } else {
            String last = relay == null ? "" : relay.lastRequest;
            screen.agent.show(last.startsWith("none") ? Screen.WAIT : Screen.GOOD,
                    last.startsWith("none") ? "Waiting for the agent" : "Last: " + last.replaceFirst(" from .*", ""));
            screen.link.setText(address + ":" + HttpRelay.PORT + "  ·  " + token);
        }
    }

    private static String capital(String text) {
        return text.isEmpty() ? text : Character.toUpperCase(text.charAt(0)) + text.substring(1);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (!missingPermissions()) openCamera();
        if (orientation.canDetectOrientation()) orientation.enable();
        getSystemService(DisplayManager.class).registerDisplayListener(displayListener, null);
        changed();
        preview.removeCallbacks(tick);
        preview.postDelayed(tick, 1000);
    }

    private void tick() {
        if (isFinishing() || isDestroyed()) return;
        changed();
        preview.postDelayed(tick, 1000);
    }

    @Override
    protected void onPause() {
        super.onPause();
        // In split screen or floating the activity stays visible and keeps the camera.
        if (!isInMultiWindowMode() && !isInPictureInPictureMode()) closeCamera();
    }

    @Override
    protected void onStop() {
        super.onStop();
        orientation.disable();
        getSystemService(DisplayManager.class).unregisterDisplayListener(displayListener);
        closeCamera();
    }

    private void openCamera() {
        if (camera != null || cameraPaused) return;
        if (preview.isAvailable()) {
            startCamera(preview.getSurfaceTexture());
        } else {
            preview.setSurfaceTextureListener(new TextureView.SurfaceTextureListener() {
                @Override
                public void onSurfaceTextureAvailable(SurfaceTexture surface, int w, int h) {
                    startCamera(surface);
                }

                @Override
                public void onSurfaceTextureSizeChanged(SurfaceTexture surface, int w, int h) {
                    turnPreview();
                }

                @Override
                public boolean onSurfaceTextureDestroyed(SurfaceTexture surface) {
                    closeCamera();
                    return true;
                }

                @Override
                public void onSurfaceTextureUpdated(SurfaceTexture surface) {
                }
            });
        }
    }

    private void startCamera(SurfaceTexture surface) {
        if (camera != null || cameraPaused || missingPermissions()) return;
        try {
            int id = 0;
            Camera.CameraInfo info = new Camera.CameraInfo();
            for (int i = 0; i < Camera.getNumberOfCameras(); i++) {
                Camera.getCameraInfo(i, info);
                if (info.facing == Camera.CameraInfo.CAMERA_FACING_BACK) {
                    id = i;
                    break;
                }
            }
            Camera.getCameraInfo(id, info);
            camera = Camera.open(id);
            Camera.Parameters params = camera.getParameters();
            Camera.Size best = null;
            for (Camera.Size size : params.getSupportedPreviewSizes()) {
                long area = (long) size.width * size.height;
                if (size.width <= 1920 && size.height <= 1080
                        && (best == null || area > (long) best.width * best.height)) {
                    best = size;
                }
            }
            if (best != null) params.setPreviewSize(best.width, best.height);
            params.setPreviewFormat(ImageFormat.NV21);
            List<String> modes = params.getSupportedFocusModes();
            if (modes.contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE)) {
                params.setFocusMode(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE);
            }
            camera.setParameters(params);
            sensorOrientation = info.orientation;
            Camera.Size size = camera.getParameters().getPreviewSize();
            previewWidth = size.width;
            previewHeight = size.height;
            turnPreview();
            int bytes = size.width * size.height * 3 / 2;
            camera.addCallbackBuffer(new byte[bytes]);
            camera.addCallbackBuffer(new byte[bytes]);
            camera.setPreviewCallbackWithBuffer((data, cam) -> {
                synchronized (frameLock) {
                    if (frame == null || frame.length != data.length) frame = new byte[data.length];
                    System.arraycopy(data, 0, frame, 0, data.length);
                    frameWidth = size.width;
                    frameHeight = size.height;
                    frameRotation = (sensorOrientation + deviceDegrees) % 360;
                }
                cam.addCallbackBuffer(data);
            });
            camera.setPreviewTexture(surface);
            camera.startPreview();
            updatePip();
        } catch (Exception e) {
            screen.bridge.show(Screen.BAD, "Camera: " + e);
            closeCamera();
        }
    }

    /** Turns the preview with the display and keeps the picture's proportions. */
    private void turnPreview() {
        if (camera == null) return;
        int turn = (sensorOrientation - displayDegrees() + 360) % 360;
        try {
            camera.setDisplayOrientation(turn);
        } catch (Exception ignored) {
        }
        // The view stretches the picture to fill it: scale it back to fit.
        float vw = preview.getWidth();
        float vh = preview.getHeight();
        if (vw == 0 || vh == 0 || previewWidth == 0) return;
        float cw = turn % 180 == 0 ? previewWidth : previewHeight;
        float ch = turn % 180 == 0 ? previewHeight : previewWidth;
        float scale = Math.min(vw / cw, vh / ch);
        Matrix matrix = new Matrix();
        matrix.setScale(cw * scale / vw, ch * scale / vh, vw / 2, vh / 2);
        preview.setTransform(matrix);
    }

    private int displayDegrees() {
        switch (getDisplay() == null ? Surface.ROTATION_0 : getDisplay().getRotation()) {
            case Surface.ROTATION_90:
                return 90;
            case Surface.ROTATION_180:
                return 180;
            case Surface.ROTATION_270:
                return 270;
            default:
                return 0;
        }
    }

    private void closeCamera() {
        if (camera == null) return;
        try {
            camera.setPreviewCallbackWithBuffer(null);
            camera.stopPreview();
            camera.release();
        } catch (Exception ignored) {
        }
        camera = null;
        // Never hand the agent an old picture as if it were the screen now.
        synchronized (frameLock) {
            frame = null;
        }
    }

    @Override
    public void onConfigurationChanged(android.content.res.Configuration config) {
        super.onConfigurationChanged(config);
        // The display turned or the phone was unfolded.
        preview.post(this::turnPreview);
    }

    /** The newest camera frame as an upright JPEG. */
    @Override
    public byte[] jpeg() {
        byte[] nv21;
        int w;
        int h;
        int rotation;
        if (cameraPaused) throw new IllegalStateException("the camera is paused on the phone");
        if (camera == null) {
            throw new IllegalStateException("the relay app is in the background on the phone, so the camera is off");
        }
        synchronized (frameLock) {
            if (frame == null) return null;
            nv21 = frame.clone();
            w = frameWidth;
            h = frameHeight;
            rotation = frameRotation;
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        new YuvImage(nv21, ImageFormat.NV21, w, h, null).compressToJpeg(new Rect(0, 0, w, h), 90, out);
        if (rotation == 0) return out.toByteArray();
        Bitmap bitmap = BitmapFactory.decodeByteArray(out.toByteArray(), 0, out.size());
        Matrix matrix = new Matrix();
        matrix.postRotate(rotation);
        Bitmap upright = Bitmap.createBitmap(bitmap, 0, 0, bitmap.getWidth(), bitmap.getHeight(), matrix, true);
        ByteArrayOutputStream rotated = new ByteArrayOutputStream();
        upright.compress(Bitmap.CompressFormat.JPEG, 90, rotated);
        bitmap.recycle();
        upright.recycle();
        return rotated.toByteArray();
    }

    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        // Switching apps from the taskbar or recents does not float the camera
        // by itself, only the Home gesture does: float it here too.
        if (!cameraPaused && camera != null && !isInPictureInPictureMode()) {
            try {
                enterPictureInPictureMode(pipParams());
            } catch (Exception ignored) {
            }
        }
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        if (current == this) current = null;
        unregisterReceiver(toggle);
    }

    @Override
    public void onBackPressed() {
        // Leaving keeps the relay running. With the camera shared, it floats.
        if (!cameraPaused && camera != null) {
            enterPictureInPictureMode(pipParams());
        } else {
            moveTaskToBack(true);
        }
    }
}
