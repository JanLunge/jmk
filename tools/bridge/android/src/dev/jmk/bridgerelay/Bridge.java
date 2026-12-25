package dev.jmk.bridgerelay;

import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanFilter;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelUuid;
import android.util.Log;

import java.util.Collections;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;

/**
 * The Bluetooth side: finds the bridge, connects, keeps its status and
 * writes packets to it, one GATT operation at a time. Reconnects by itself.
 * The protocol is in firmware/nrf52840/src/bridge.rs.
 */
final class Bridge {
    static final UUID SERVICE = UUID.fromString("4a4d4b10-2c1f-4e7b-9d53-6b1f0a7c5e01");
    static final UUID INPUT = UUID.fromString("4a4d4b11-2c1f-4e7b-9d53-6b1f0a7c5e01");
    static final UUID STATUS = UUID.fromString("4a4d4b12-2c1f-4e7b-9d53-6b1f0a7c5e01");
    static final UUID CCCD = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");
    private static final String TAG = "JmkBridgeRelay";

    interface Listener {
        void changed();
    }

    private final Context context;
    private final Listener listener;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Semaphore busy = new Semaphore(1);

    private volatile BluetoothGatt gatt;
    private volatile BluetoothGattCharacteristic input;
    private volatile BluetoothGattCharacteristic status;
    private volatile byte[] lastStatus;
    private volatile String state = "starting";
    private volatile String name = "";
    private volatile int mtu = 23;
    private volatile boolean scanning;
    private volatile boolean stopped;

    // The GATT operation in flight and its result.
    private volatile CountDownLatch pending;
    private volatile int pendingResult;
    private volatile byte[] pendingValue;

    Bridge(Context context, Listener listener) {
        this.context = context.getApplicationContext();
        this.listener = listener;
    }

    String state() {
        return state;
    }

    String name() {
        return name;
    }

    int mtu() {
        return mtu;
    }

    /** The status characteristic's bytes, or null without a connection. */
    byte[] status() {
        return gatt != null && input != null ? lastStatus : null;
    }

    private void note(String text) {
        state = text;
        Log.i(TAG, text);
        main.post(listener::changed);
    }

    void start() {
        stopped = false;
        scan();
    }

    void stop() {
        stopped = true;
        stopScan();
        BluetoothGatt g = gatt;
        gatt = null;
        if (g != null) {
            g.disconnect();
            g.close();
        }
        note("stopped");
    }

    private BluetoothAdapter adapter() {
        BluetoothManager manager = context.getSystemService(BluetoothManager.class);
        return manager == null ? null : manager.getAdapter();
    }

    private final ScanCallback scanCallback = new ScanCallback() {
        @Override
        public void onScanResult(int type, ScanResult result) {
            if (!scanning) return;
            stopScan();
            connect(result.getDevice());
        }

        @Override
        public void onScanFailed(int error) {
            scanning = false;
            note("scan failed (" + error + "), retrying");
            main.postDelayed(Bridge.this::scan, 3000);
        }
    };

    private void scan() {
        if (stopped || gatt != null) return;
        BluetoothAdapter a = adapter();
        if (a == null || !a.isEnabled()) {
            note("Bluetooth is off");
            main.postDelayed(this::scan, 3000);
            return;
        }
        // A bonded bridge the phone is already connected to does not advertise.
        for (BluetoothDevice device : a.getBondedDevices()) {
            String n = device.getName();
            if (n != null && n.startsWith("JMK Bridge") && isConnected(device)) {
                connect(device);
                return;
            }
        }
        try {
            ScanFilter filter = new ScanFilter.Builder().setServiceUuid(new ParcelUuid(SERVICE)).build();
            ScanSettings settings =
                    new ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY).build();
            scanning = true;
            a.getBluetoothLeScanner().startScan(Collections.singletonList(filter), settings, scanCallback);
            note("looking for the bridge");
        } catch (SecurityException e) {
            note("Bluetooth permission missing");
        }
    }

    private boolean isConnected(BluetoothDevice device) {
        BluetoothManager manager = context.getSystemService(BluetoothManager.class);
        try {
            return manager.getConnectionState(device, BluetoothProfile.GATT) == BluetoothProfile.STATE_CONNECTED;
        } catch (SecurityException e) {
            return false;
        }
    }

    private void stopScan() {
        if (!scanning) return;
        scanning = false;
        try {
            BluetoothAdapter a = adapter();
            if (a != null && a.getBluetoothLeScanner() != null) a.getBluetoothLeScanner().stopScan(scanCallback);
        } catch (SecurityException ignored) {
        }
    }

    private void connect(BluetoothDevice device) {
        try {
            name = device.getName() == null ? device.getAddress() : device.getName();
            note("connecting to " + name);
            gatt = device.connectGatt(context, false, callback, BluetoothDevice.TRANSPORT_LE);
        } catch (SecurityException e) {
            note("Bluetooth permission missing");
        }
    }

    private void lost(String why) {
        BluetoothGatt g = gatt;
        gatt = null;
        input = null;
        status = null;
        lastStatus = null;
        CountDownLatch p = pending;
        if (p != null) {
            pendingResult = -1;
            p.countDown();
        }
        if (g != null) {
            try {
                g.close();
            } catch (SecurityException ignored) {
            }
        }
        note(why);
        if (!stopped) main.postDelayed(this::scan, 2000);
    }

    private final BluetoothGattCallback callback = new BluetoothGattCallback() {
        @Override
        public void onConnectionStateChange(BluetoothGatt g, int result, int newState) {
            if (newState == BluetoothProfile.STATE_CONNECTED) {
                note("connected, setting up");
                try {
                    g.requestMtu(67);
                } catch (SecurityException e) {
                    lost("Bluetooth permission missing");
                }
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                lost("disconnected (" + result + "), looking again");
            }
        }

        @Override
        public void onMtuChanged(BluetoothGatt g, int newMtu, int result) {
            mtu = newMtu;
            try {
                g.discoverServices();
            } catch (SecurityException e) {
                lost("Bluetooth permission missing");
            }
        }

        @Override
        public void onServicesDiscovered(BluetoothGatt g, int result) {
            BluetoothGattService service = g.getService(SERVICE);
            if (service == null) {
                lost("no bridge service: other firmware?");
                return;
            }
            input = service.getCharacteristic(INPUT);
            status = service.getCharacteristic(STATUS);
            // Set up off the binder thread: each step waits for its answer.
            new Thread(Bridge.this::setUp, "bridge-setup").start();
        }

        @Override
        public void onCharacteristicRead(BluetoothGatt g, BluetoothGattCharacteristic c, byte[] value, int result) {
            pendingValue = value;
            finish(result);
        }

        @Override
        public void onCharacteristicWrite(BluetoothGatt g, BluetoothGattCharacteristic c, int result) {
            finish(result);
        }

        @Override
        public void onDescriptorWrite(BluetoothGatt g, BluetoothGattDescriptor d, int result) {
            finish(result);
        }

        @Override
        public void onCharacteristicChanged(BluetoothGatt g, BluetoothGattCharacteristic c, byte[] value) {
            if (STATUS.equals(c.getUuid())) {
                lastStatus = value;
                main.post(listener::changed);
            }
        }
    };

    private void finish(int result) {
        pendingResult = result;
        CountDownLatch p = pending;
        if (p != null) p.countDown();
    }

    private interface Op {
        boolean start(BluetoothGatt g) throws SecurityException;
    }

    /** Run one GATT operation and wait for its callback; the GATT status, or -1. */
    private int run(Op op, long timeoutMs) throws InterruptedException {
        busy.acquire();
        try {
            BluetoothGatt g = gatt;
            if (g == null) return -1;
            CountDownLatch latch = new CountDownLatch(1);
            pending = latch;
            pendingResult = -1;
            try {
                if (!op.start(g)) return -2;
            } catch (SecurityException e) {
                return -3;
            }
            if (!latch.await(timeoutMs, TimeUnit.MILLISECONDS)) return -4;
            return pendingResult;
        } finally {
            pending = null;
            busy.release();
        }
    }

    private void setUp() {
        try {
            // Not bonded yet: ask Android to pair, which shows its prompt
            // for the passkey. An encrypted read alone does not always.
            BluetoothGatt current = gatt;
            BluetoothDevice device = current == null ? null : current.getDevice();
            if (device != null && device.getBondState() != BluetoothDevice.BOND_BONDED) {
                note("pairing: enter the bridge's passkey when Android asks");
                if (device.getBondState() == BluetoothDevice.BOND_NONE) device.createBond();
                long until = System.currentTimeMillis() + 60000;
                while (device.getBondState() != BluetoothDevice.BOND_BONDED && System.currentTimeMillis() < until) {
                    Thread.sleep(250);
                    if (device.getBondState() == BluetoothDevice.BOND_NONE && gatt == null) break;
                }
            }
            // Encrypts with the bond (or pairs, on phones that do it so).
            int read = -1;
            for (int attempt = 0; attempt < 3 && read != BluetoothGatt.GATT_SUCCESS; attempt++) {
                if (attempt > 0) note("waiting for pairing");
                read = run(g -> g.readCharacteristic(status), 60000);
                if (read != BluetoothGatt.GATT_SUCCESS) Thread.sleep(1500);
            }
            if (read != BluetoothGatt.GATT_SUCCESS) {
                // Trying again by itself would keep the bridge busy: it
                // serves one connection, and the laptop could not get in.
                stop();
                note("not paired (" + read + "). Open the bridge's pairing window, then tap Reconnect");
                return;
            }
            lastStatus = pendingValue;
            int on = run(g -> {
                g.setCharacteristicNotification(status, true);
                BluetoothGattDescriptor d = status.getDescriptor(CCCD);
                return d != null
                        && g.writeDescriptor(d, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE)
                                == BluetoothGatt.GATT_SUCCESS;
            }, 10000);
            note(on == BluetoothGatt.GATT_SUCCESS ? "ready: " + name : "ready without updates (" + on + ")");
        } catch (InterruptedException | SecurityException e) {
            note("setup failed: " + e);
        }
    }

    /** Write one packet; returns once the bridge has queued it. */
    void write(byte[] packet) throws Exception {
        if (gatt == null || input == null) throw new IllegalStateException("bridge not connected");
        // The bridge answers when its queue has room: allow for a full queue.
        int result = run(
                g -> g.writeCharacteristic(input, packet, BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT)
                        == BluetoothGatt.GATT_SUCCESS,
                60000);
        if (result != BluetoothGatt.GATT_SUCCESS) throw new IllegalStateException("write failed (" + result + ")");
    }

    /** Read the status afresh. */
    byte[] readStatus() throws Exception {
        if (gatt == null || status == null) throw new IllegalStateException("bridge not connected");
        int result = run(g -> g.readCharacteristic(status), 10000);
        if (result != BluetoothGatt.GATT_SUCCESS) throw new IllegalStateException("read failed (" + result + ")");
        lastStatus = pendingValue;
        return lastStatus;
    }
}
