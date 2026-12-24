package app.auracar;

import android.Manifest;
import android.app.Activity;
import android.accounts.AccountManager;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothSocket;
import android.content.Intent;
import android.content.ComponentName;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.media.AudioManager;
import android.media.MediaMetadata;
import android.media.audiofx.Visualizer;
import android.media.session.MediaController;
import android.media.session.MediaSessionManager;
import android.media.session.PlaybackState;
import android.speech.tts.Voice;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.view.KeyEvent;
import android.view.Surface;
import android.provider.Settings;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.speech.tts.TextToSpeech;
import android.util.Log;
import android.view.View;
import android.view.WindowManager;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.credentials.Credential;
import androidx.credentials.CredentialManager;
import androidx.credentials.CredentialManagerCallback;
import androidx.credentials.GetCredentialRequest;
import androidx.credentials.GetCredentialResponse;
import androidx.credentials.exceptions.GetCredentialException;

import com.google.android.libraries.identity.googleid.GetGoogleIdOption;
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential;

import java.lang.reflect.Method;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;

public class MainActivity extends Activity {
    private static final String TAG = "AURACAR";
    private static MainActivity inst;
    private static final UUID SPP = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");
    private WebView web;
    private BluetoothAdapter btAdapter;
    private BluetoothSocket socket;
    private InputStream btIn;
    private OutputStream btOut;
    private volatile int btGen = 0;
    private volatile boolean btReady = false;
    private volatile boolean btDisconnectedNotified = false;
    private final Object btWriteLock = new Object();
    private final ExecutorService btSendExec = Executors.newSingleThreadExecutor();
    private SpeechRecognizer recognizer;
    private TextToSpeech tts;
    private MediaSessionManager msm;
    private String preferPkg = null;
    private MediaController mc;
    private ComponentName listenerComp;
    private Visualizer vis;
    private final int[] visWave = new int[1024];
    private final byte[] visFft = new byte[1024];
    private volatile int visWaveLen = 0;
    private volatile int visFftLen = 0;
    private volatile long visAt = 0;
    private final Handler uiHandler = new Handler(Looper.getMainLooper());
    private PowerManager.WakeLock wakeLock;
    private SensorManager sensorMgr;
    private SensorEventListener compassL;
    private boolean compassOn = false;
    private long lastHeadingAt = 0;

    private final MediaController.Callback mediaCb = new MediaController.Callback() {
        @Override public void onMetadataChanged(MediaMetadata metadata) { emitMedia(); }
        @Override public void onPlaybackStateChanged(PlaybackState state) { emitMedia(); }
        @Override public void onSessionDestroyed() { mc = null; emitMedia(); }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        inst = this;
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().setStatusBarColor(Color.BLACK);
        getWindow().setNavigationBarColor(Color.BLACK);

        btAdapter = BluetoothAdapter.getDefaultAdapter();
        sensorMgr = (SensorManager) getSystemService(SENSOR_SERVICE);
        msm = (MediaSessionManager) getSystemService(MEDIA_SESSION_SERVICE);
        listenerComp = new ComponentName(this, MediaListenerService.class);

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#03080F"));
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setGeolocationEnabled(true);
        s.setAllowFileAccess(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        if (Build.VERSION.SDK_INT >= 26) s.setSafeBrowsingEnabled(false);
        WebView.setWebContentsDebuggingEnabled(true);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                Uri u = req.getUrl();
                String scheme = u.getScheme() == null ? "" : u.getScheme();
                boolean web = scheme.equals("http") || scheme.equals("https");
                /* iframes (vídeo do YouTube / wrapper do app) carregam dentro do WebView */
                if (!req.isForMainFrame() && web) {
                    return false;
                }
                if (web || scheme.equals("geo") || scheme.equals("tel")
                        || scheme.equals("mailto") || scheme.equals("intent")) {
                    openExternal(u.toString());
                    return true;
                }
                return false;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback cb) {
                cb.invoke(origin, true, false);
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                request.grant(request.getResources());
            }
        });

        web.addJavascriptInterface(new NativeBridge(), "AuraCar");
        web.addJavascriptInterface(new BtBridge(), "AuraCarBt");
        web.addJavascriptInterface(new SpeechBridge(), "AuraCarSpeech");
        web.addJavascriptInterface(new MediaBridge(), "AuraCarMedia");

        setContentView(web);
        hideSystemUi();
        web.loadUrl("file:///android_asset/index.html");

        tts = new TextToSpeech(this, status -> {
            if (status == TextToSpeech.SUCCESS) {
                tts.setLanguage(new Locale("pt", "BR"));
                pickBestVoice();
            }
        });

        requestNeededPermissions();
    }

    /* bússola: direção real do aparelho para girar a seta sem atraso */
    private void startCompass() {
        if (sensorMgr == null || compassOn) return;
        try {
            if (compassL == null) {
                compassL = new SensorEventListener() {
                    @Override
                    public void onSensorChanged(SensorEvent event) {
                        long now = System.currentTimeMillis();
                        if (now - lastHeadingAt < 40) return;
                        lastHeadingAt = now;
                        try {
                            float[] r = new float[9];
                            float[] out = new float[9];
                            SensorManager.getRotationMatrixFromVector(r, event.values);
                            int rot = getWindowManager().getDefaultDisplay().getRotation();
                            int ax = SensorManager.AXIS_X, ay = SensorManager.AXIS_Y;
                            if (rot == Surface.ROTATION_90) { ax = SensorManager.AXIS_Y; ay = SensorManager.AXIS_MINUS_X; }
                            else if (rot == Surface.ROTATION_180) { ax = SensorManager.AXIS_MINUS_X; ay = SensorManager.AXIS_MINUS_Y; }
                            else if (rot == Surface.ROTATION_270) { ax = SensorManager.AXIS_MINUS_Y; ay = SensorManager.AXIS_X; }
                            SensorManager.remapCoordinateSystem(r, ax, ay, out);
                            float[] o = new float[3];
                            SensorManager.getOrientation(out, o);
                            float deg = (float) Math.toDegrees(o[0]);
                            if (deg < 0) deg += 360f;
                            js("window.__heading && window.__heading(" + deg + ")");
                        } catch (Exception ignored) {}
                    }
                    @Override public void onAccuracyChanged(Sensor sensor, int accuracy) {}
                };
            }
            Sensor rotVec = sensorMgr.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR);
            if (rotVec == null) rotVec = sensorMgr.getDefaultSensor(Sensor.TYPE_ORIENTATION);
            if (rotVec != null) {
                sensorMgr.registerListener(compassL, rotVec, SensorManager.SENSOR_DELAY_GAME);
                compassOn = true;
            }
        } catch (Exception ignored) {}
    }

    private void stopCompass() {
        try {
            if (sensorMgr != null && compassL != null) sensorMgr.unregisterListener(compassL);
        } catch (Exception ignored) {}
        compassOn = false;
    }

    /* escolhe a voz pt-BR mais natural/neural disponível no aparelho */
    private void pickBestVoice() {
        try {
            if (tts == null) return;
            Voice best = null;
            int bestScore = -1;
            for (Voice v : tts.getVoices()) {
                Locale l = v.getLocale();
                if (l == null || !"pt".equals(l.getLanguage())) continue;
                String n = (v.getName() == null ? "" : v.getName()).toLowerCase();
                int score = 0;
                if ("BR".equalsIgnoreCase(l.getCountry())) score += 25;
                if (n.contains("neural") || n.contains("natural") || n.contains("wavenet")
                        || n.contains("expressive") || n.contains("network")) score += 45;
                boolean fem = n.contains("female") || n.contains("feminin") || n.contains("ptd")
                        || n.contains("francisca") || n.contains("luciana") || n.contains("maria")
                        || n.contains("helena") || n.contains("camila") || n.contains("joana")
                        || n.contains("beatriz") || n.contains("isabela");
                boolean masc = !fem && (n.contains("male") || n.contains("masculin") || n.contains("pte")
                        || n.contains("antonio") || n.contains("daniel") || n.contains("thiago")
                        || n.contains("ricardo") || n.contains("felipe") || n.contains("joao"));
                if (fem) score += 85;                         // mantém a voz feminina em todo o app
                else if (masc) score -= 65;
                if (n.contains("premium") || n.contains("enhanced")) score += 15;
                if (v.getQuality() >= Voice.QUALITY_HIGH) score += 30;
                else if (v.getQuality() >= Voice.QUALITY_NORMAL) score += 12;
                if (v.isNetworkConnectionRequired()) score += 6;
                if (v.getFeatures() != null
                        && v.getFeatures().contains(TextToSpeech.Engine.KEY_FEATURE_NETWORK_SYNTHESIS)) score += 5;
                if (score > bestScore) { bestScore = score; best = v; }
            }
            if (best != null) tts.setVoice(best);
            tts.setSpeechRate(0.90f);
            tts.setPitch(0.96f);
        } catch (Exception ignored) {}
    }

    private void requestNeededPermissions() {
        List<String> need = new ArrayList<>();
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED)
            need.add(Manifest.permission.ACCESS_FINE_LOCATION);
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED)
            need.add(Manifest.permission.RECORD_AUDIO);
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED)
            need.add("android.permission.POST_NOTIFICATIONS");
        if (Build.VERSION.SDK_INT >= 31
                && checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED)
            need.add(Manifest.permission.BLUETOOTH_CONNECT);
        if (!need.isEmpty()) requestPermissions(need.toArray(new String[0]), 10);
    }

    private void hideSystemUi() {
        getWindow().getDecorView().setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                        | View.SYSTEM_UI_FLAG_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                        | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) hideSystemUi();
    }

    @Override
    public void onBackPressed() {
        if (web == null) { finish(); return; }
        web.evaluateJavascript("(window.__auracarBack && window.__auracarBack()) ? 'true' : 'false'", value -> {
            if (value == null || !value.contains("true")) finish();
        });
    }

    private void js(final String code) {
        runOnUiThread(() -> {
            if (web != null) web.evaluateJavascript(code, null);
        });
    }

    /** chamado pelo NotificationListenerService quando o Maps inicia/termina a navegação */
    public static void emitMaps(String json) {
        MainActivity a = inst;
        if (a != null) a.js("window.__mapsNav && window.__mapsNav(" + JSONObject.quote(json) + ")");
    }

    @Override
    protected void onDestroy() {
        if (inst == this) inst = null;
        try {
            synchronized (MainActivity.this) {
                btGen++;
                closeQuietlyLocked();
            }
        } catch (Exception ignored) {}
        try { btSendExec.shutdownNow(); } catch (Exception ignored) {}
        super.onDestroy();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == 12) {
            boolean ok = hasBtPermission();
            if (!ok && grantResults != null && grantResults.length > 0
                    && grantResults[0] == PackageManager.PERMISSION_GRANTED) ok = true;
            js("window.__btPerm && window.__btPerm(" + (ok ? "true" : "false") + ")");
        }
    }

    private void pickAccount() {
        runOnUiThread(() -> {
            try {
                Intent intent = AccountManager.newChooseAccountIntent(
                        null, null, new String[]{"com.google"}, true, null, null, null, null);
                startActivityForResult(intent, 1001);
            } catch (Exception e) {
                emitGoogleError("Não foi possível abrir as contas: " + e.getMessage());
            }
        });
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == 1001) {
            if (resultCode == RESULT_OK && data != null) {
                String email = data.getStringExtra(AccountManager.KEY_ACCOUNT_NAME);
                if (email == null) email = data.getStringExtra("accountName");
                if (email != null) {
                    try {
                        JSONObject o = new JSONObject();
                        o.put("email", email);
                        o.put("name", email.contains("@") ? email.substring(0, email.indexOf('@')) : email);
                        js("window.__google && window.__google(" + JSONObject.quote(o.toString()) + ")");
                    } catch (Exception ignored) {}
                }
            } else {
                js("window.__google && window.__google('{\"error\":\"cancelado\"}')");
            }
        }
    }

    private void googleSignIn() {
        runOnUiThread(() -> {
            try {
                CredentialManager manager = CredentialManager.create(this);
                GetGoogleIdOption option = new GetGoogleIdOption.Builder()
                        .setFilterByAuthorizedAccounts(false)
                        .setServerClientId(getString(R.string.google_client_id))
                        .setAutoSelectEnabled(false)
                        .build();
                GetCredentialRequest request = new GetCredentialRequest.Builder()
                        .addCredentialOption(option)
                        .build();
                Executor exec = command -> runOnUiThread(command);
                manager.getCredentialAsync(this, request, null, exec,
                        new CredentialManagerCallback<GetCredentialResponse, GetCredentialException>() {
                            @Override
                            public void onResult(GetCredentialResponse result) {
                                try {
                                    Credential c = result.getCredential();
                                    if (GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL.equals(c.getType())) {
                                        GoogleIdTokenCredential g = GoogleIdTokenCredential.createFrom(c.getData());
                                        JSONObject o = new JSONObject();
                                        o.put("email", g.getId());
                                        o.put("name", g.getDisplayName() == null ? "" : g.getDisplayName());
                                        o.put("photo", g.getProfilePictureUri() == null ? "" : g.getProfilePictureUri().toString());
                                        js("window.__google && window.__google(" + JSONObject.quote(o.toString()) + ")");
                                    } else {
                                        emitGoogleError("Tipo de credencial nao suportado");
                                    }
                                } catch (Exception e) {
                                    emitGoogleError(e.getMessage());
                                }
                            }

                            @Override
                            public void onError(GetCredentialException e) {
                                String msg = e.getMessage() == null ? "falha no login" : e.getMessage();
                                emitGoogleError(msg);
                                if (!msg.toLowerCase().contains("cancel")) pickAccount();
                            }
                        });
            } catch (Exception e) {
                emitGoogleError(e.getMessage());
                pickAccount();
            }
        });
    }

    private void emitGoogleError(String msg) {
        try {
            JSONObject o = new JSONObject();
            o.put("error", msg == null ? "falha no login" : msg);
            js("window.__google && window.__google(" + JSONObject.quote(o.toString()) + ")");
        } catch (Exception ignored) {}
    }

    private void openExternal(String url) {
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
        } catch (Exception e) {
            Log.e(TAG, "openExternal: " + e.getMessage());
        }
    }

    /* ---------------- bridges ---------------- */

    public class NativeBridge {
        @JavascriptInterface
        public void openExternal(String url) {
            MainActivity.this.openExternal(url);
        }

        @JavascriptInterface
        public void signIn() {
            googleSignIn();
        }

        @JavascriptInterface
        public String version() {
            try {
                PackageInfo p = getPackageManager().getPackageInfo(getPackageName(), 0);
                long code = Build.VERSION.SDK_INT >= 28 ? p.getLongVersionCode() : p.versionCode;
                JSONObject o = new JSONObject();
                o.put("code", code);
                o.put("name", p.versionName == null ? "" : p.versionName);
                return o.toString();
            } catch (Exception e) {
                return "{\"code\":0,\"name\":\"\"}";
            }
        }

        /** mantém a tela/CPU ativos durante navegação e gravação da viagem */
        @JavascriptInterface
        public void compass(boolean on) {
            if (on) startCompass(); else stopCompass();
        }

        @JavascriptInterface
        public void keepAwake(boolean on) {
            runOnUiThread(() -> {
                try {
                    PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
                    if (on) {
                        if (wakeLock == null) {
                            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "auracar:trip");
                            wakeLock.setReferenceCounted(false);
                        }
                        if (!wakeLock.isHeld()) wakeLock.acquire();
                    } else if (wakeLock != null && wakeLock.isHeld()) {
                        wakeLock.release();
                    }
                } catch (Exception ignored) {}
            });
        }

        @JavascriptInterface
        public void openBluetoothSettings() {
            runOnUiThread(() -> {
                try {
                    Intent i = new Intent(Settings.ACTION_BLUETOOTH_SETTINGS);
                    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(i);
                } catch (Exception e) {
                    Log.e(TAG, "openBluetoothSettings: " + e.getMessage());
                    try {
                        Intent i = new Intent(Settings.ACTION_SETTINGS);
                        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(i);
                    } catch (Exception ignored) {}
                }
            });
        }

        @JavascriptInterface
        public void appSettings() {
            runOnUiThread(() -> {
                try {
                    Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.parse("package:" + getPackageName()));
                    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(i);
                } catch (Exception ignored) {}
            });
        }
    }

    private boolean hasBtPermission() {
        if (Build.VERSION.SDK_INT < 31) return true;
        try {
            return checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED;
        } catch (Exception e) {
            return false;
        }
    }

    private static String normalizeBtCommand(String cmd) {
        String c = cmd == null ? "" : cmd;
        while (c.endsWith("\r") || c.endsWith("\n")) c = c.substring(0, c.length() - 1);
        return c + "\r";
    }

    private void notifyBtDisconnected(int gen) {
        boolean notify = false;
        synchronized (MainActivity.this) {
            if (gen == btGen && !btDisconnectedNotified) {
                btDisconnectedNotified = true;
                notify = true;
            }
        }
        if (notify) js("window.__bt && window.__bt('disconnected')");
    }

    public class BtBridge {
        @JavascriptInterface
        public String pairedDevices() {
            JSONArray arr = new JSONArray();
            try {
                if (btAdapter == null || !hasBtPermission()) return "[]";
                Set<BluetoothDevice> devices = btAdapter.getBondedDevices();
                if (devices != null) {
                    for (BluetoothDevice d : devices) {
                        JSONObject o = new JSONObject();
                        try { o.put("name", d.getName() == null ? "" : d.getName()); }
                        catch (Exception e) { o.put("name", ""); }
                        try { o.put("address", d.getAddress()); }
                        catch (Exception e) { o.put("address", ""); }
                        arr.put(o);
                    }
                }
            } catch (Exception e) {
                Log.e(TAG, "pairedDevices: " + e.getMessage());
            }
            return arr.toString();
        }

        @JavascriptInterface
        public String status() {
            JSONObject o = new JSONObject();
            boolean available = btAdapter != null;
            boolean permission = hasBtPermission();
            boolean enabled = false;
            boolean bonded = false;
            try {
                if (available && permission) {
                    try {
                        enabled = btAdapter.isEnabled();
                    } catch (SecurityException se) {
                        permission = false;
                    }
                    if (permission) {
                        try {
                            Set<BluetoothDevice> ds = btAdapter.getBondedDevices();
                            bonded = ds != null && !ds.isEmpty();
                        } catch (Exception ignored) {}
                    }
                }
                o.put("available", available);
                o.put("enabled", enabled);
                o.put("permission", permission);
                o.put("bonded", bonded);
            } catch (Exception e) {
                try {
                    o.put("available", false);
                    o.put("enabled", false);
                    o.put("permission", false);
                    o.put("bonded", false);
                } catch (Exception ignored) {}
            }
            return o.toString();
        }

        @JavascriptInterface
        public void requestPermission() {
            if (Build.VERSION.SDK_INT < 31 || hasBtPermission()) {
                js("window.__btPerm && window.__btPerm(true)");
                return;
            }
            runOnUiThread(() -> {
                try {
                    requestPermissions(new String[]{Manifest.permission.BLUETOOTH_CONNECT}, 12);
                } catch (Exception e) {
                    js("window.__btPerm && window.__btPerm(false)");
                }
            });
        }

        @JavascriptInterface
        public void connect(final String address) {
            if (!hasBtPermission()) {
                js("window.__bt && window.__bt(" + JSONObject.quote("error:Permita o acesso a Dispositivos próximos para conectar o ELM327") + ")");
                return;
            }
            if (btAdapter == null) {
                js("window.__bt && window.__bt(" + JSONObject.quote("error:Bluetooth indisponível neste aparelho") + ")");
                return;
            }
            try {
                if (!btAdapter.isEnabled()) {
                    js("window.__bt && window.__bt(" + JSONObject.quote("error:Ative o Bluetooth do celular") + ")");
                    return;
                }
            } catch (SecurityException se) {
                js("window.__bt && window.__bt(" + JSONObject.quote("error:Permita o acesso a Dispositivos próximos para conectar o ELM327") + ")");
                return;
            }
            if (address == null || address.trim().isEmpty()) {
                js("window.__bt && window.__bt(" + JSONObject.quote("error:Aparelho Bluetooth inválido") + ")");
                return;
            }
            final int gen;
            synchronized (MainActivity.this) {
                gen = ++btGen;
                closeQuietlyLocked();
                btDisconnectedNotified = false;
            }
            new Thread(() -> {
                BluetoothSocket connected = null;
                Exception lastErr = null;
                try {
                    BluetoothDevice dev = btAdapter.getRemoteDevice(address);
                    if (dev == null) throw new Exception("Aparelho Bluetooth não encontrado");
                    for (int attempt = 0; attempt < 3 && connected == null; attempt++) {
                        if (gen != btGen) return;
                        BluetoothSocket cand = null;
                        try {
                            if (attempt == 0) {
                                cand = dev.createRfcommSocketToServiceRecord(SPP);
                            } else if (attempt == 1) {
                                cand = dev.createInsecureRfcommSocketToServiceRecord(SPP);
                            } else {
                                Method m = dev.getClass().getMethod("createRfcommSocket", int.class);
                                cand = (BluetoothSocket) m.invoke(dev, 1);
                            }
                        } catch (Exception e) {
                            lastErr = e;
                            continue;
                        }
                        if (cand == null) continue;
                        final BluetoothSocket attemptSocket = cand;
                        synchronized (MainActivity.this) {
                            if (gen != btGen) {
                                try { attemptSocket.close(); } catch (Exception ignored) {}
                                return;
                            }
                            socket = attemptSocket;
                            btReady = false;
                        }
                        Runnable watchdog = () -> {
                            synchronized (MainActivity.this) {
                                if (gen == btGen && !btReady && socket == attemptSocket) {
                                    try { attemptSocket.close(); } catch (Exception ignored) {}
                                }
                            }
                        };
                        uiHandler.postDelayed(watchdog, 12000);
                        try {
                            attemptSocket.connect();
                            uiHandler.removeCallbacks(watchdog);
                            if (gen != btGen) {
                                try { attemptSocket.close(); } catch (Exception ignored) {}
                                return;
                            }
                            connected = attemptSocket;
                        } catch (Exception e) {
                            uiHandler.removeCallbacks(watchdog);
                            lastErr = e;
                            try { attemptSocket.close(); } catch (Exception ignored) {}
                            synchronized (MainActivity.this) {
                                if (socket == attemptSocket) socket = null;
                            }
                        }
                    }
                    if (connected == null) throw lastErr != null ? lastErr : new Exception("falha ao conectar");
                    InputStream in;
                    OutputStream out;
                    try {
                        in = connected.getInputStream();
                        out = connected.getOutputStream();
                    } catch (Exception e) {
                        try { connected.close(); } catch (Exception ignored) {}
                        throw e;
                    }
                    if (in == null || out == null) {
                        try { connected.close(); } catch (Exception ignored) {}
                        throw new Exception("falha ao abrir os canais do Bluetooth");
                    }
                    synchronized (MainActivity.this) {
                        if (gen != btGen) {
                            try { connected.close(); } catch (Exception ignored) {}
                            return;
                        }
                        socket = connected;
                        btIn = in;
                        btOut = out;
                        btReady = true;
                        btDisconnectedNotified = false;
                    }
                    js("window.__bt && window.__bt('connected')");
                    readLoop(gen, in);
                } catch (Exception e) {
                    String msg = e.getMessage() == null || e.getMessage().trim().isEmpty()
                            ? "falha ao conectar" : e.getMessage();
                    boolean notify = false;
                    synchronized (MainActivity.this) {
                        if (gen == btGen) {
                            closeQuietlyLocked();
                            if (!btDisconnectedNotified) {
                                btDisconnectedNotified = true;
                                notify = true;
                            }
                        }
                    }
                    Log.e(TAG, "bt connect: " + msg);
                    if (notify) js("window.__bt && window.__bt(" + JSONObject.quote("error:" + msg) + ")");
                }
            }).start();
        }

        @JavascriptInterface
        public void send(final String cmd) {
            if (cmd == null) return;
            final int gen = btGen;
            final String data = normalizeBtCommand(cmd);
            try {
                btSendExec.execute(() -> {
                    try {
                        synchronized (MainActivity.this) {
                            if (gen != btGen) return;
                        }
                        OutputStream out;
                        synchronized (MainActivity.this) { out = btOut; }
                        if (out == null) {
                            notifyBtDisconnected(gen);
                            return;
                        }
                        synchronized (btWriteLock) {
                            synchronized (MainActivity.this) {
                                if (gen != btGen || btOut != out) return;
                            }
                            out.write(data.getBytes(StandardCharsets.US_ASCII));
                            out.flush();
                        }
                    } catch (Exception e) {
                        Log.e(TAG, "send: " + e.getMessage());
                        notifyBtDisconnected(gen);
                    }
                });
            } catch (Exception e) {
                Log.e(TAG, "send queue: " + e.getMessage());
            }
        }

        @JavascriptInterface
        public void disconnect() {
            synchronized (MainActivity.this) {
                btGen++;
                closeQuietlyLocked();
                btDisconnectedNotified = true;
            }
            js("window.__bt && window.__bt('disconnected')");
        }
    }

    private void readLoop(final int gen, final InputStream in) {
        byte[] buf = new byte[1024];
        try {
            int n;
            while (gen == btGen && (n = in.read(buf)) > 0) {
                String chunk = new String(buf, 0, n, StandardCharsets.US_ASCII);
                js("window.__btData && window.__btData(" + JSONObject.quote(chunk) + ")");
            }
        } catch (Exception ignored) {}
        synchronized (MainActivity.this) {
            if (gen == btGen) closeQuietlyLocked();
        }
        notifyBtDisconnected(gen);
    }

    private void closeQuietlyLocked() {
        try { if (btIn != null) btIn.close(); } catch (Exception ignored) {}
        try { if (btOut != null) btOut.close(); } catch (Exception ignored) {}
        try { if (socket != null) socket.close(); } catch (Exception ignored) {}
        btIn = null; btOut = null; socket = null; btReady = false;
    }

    public class MediaBridge {
        @JavascriptInterface
        public boolean hasAccess() {
            try { msm.getActiveSessions(listenerComp); return true; }
            catch (Exception e) { return false; }
        }

        @JavascriptInterface
        public String list() {
            try {
                MediaController c = chooseController();
                bindController(c);
                return mediaJson(c);
            } catch (Exception e) {
                return "{\"active\":false}";
            }
        }

        @JavascriptInterface
        public String sessions() {
            JSONArray arr = new JSONArray();
            try {
                for (MediaController c : msm.getActiveSessions(listenerComp)) {
                    JSONObject o = new JSONObject(mediaJson(c));
                    o.put("app", appName(c.getPackageName()));
                    arr.put(o);
                }
            } catch (Exception ignored) {}
            return arr.toString();
        }

        @JavascriptInterface
        public void select(String pkg) {
            preferPkg = pkg;
            try {
                for (MediaController c : msm.getActiveSessions(listenerComp)) {
                    if (pkg != null && pkg.equals(c.getPackageName())) {
                        bindController(c);
                        emitMedia();
                        return;
                    }
                }
            } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public void playPause() {
            MediaController c = chooseController(); bindController(c);
            if (c == null) return;
            PlaybackState st = c.getPlaybackState();
            boolean playing = st != null && st.getState() == PlaybackState.STATE_PLAYING;
            if (playing) c.getTransportControls().pause();
            else c.getTransportControls().play();
        }

        @JavascriptInterface
        public void next() { MediaController c = chooseController(); bindController(c); if (c != null) c.getTransportControls().skipToNext(); }

        @JavascriptInterface
        public void prev() { MediaController c = chooseController(); bindController(c); if (c != null) c.getTransportControls().skipToPrevious(); }

        @JavascriptInterface
        public void seek(long ms) { MediaController c = chooseController(); bindController(c); if (c != null) c.getTransportControls().seekTo(ms); }

        @JavascriptInterface
        public void visStart() { runOnUiThread(() -> MainActivity.this.startSpectrum()); }

        @JavascriptInterface
        public void visStop() { runOnUiThread(() -> MainActivity.this.stopSpectrum()); }

        @JavascriptInterface
        public String spectrum() { return spectrumJson(); }

        /** controle básico sem acesso a notificações (Android 13+/15) */
        @JavascriptInterface
        public void mediaKey(String act) {
            runOnUiThread(() -> {
                try {
                    AudioManager am = (AudioManager) getSystemService(AUDIO_SERVICE);
                    int code;
                    if ("next".equals(act)) code = KeyEvent.KEYCODE_MEDIA_NEXT;
                    else if ("prev".equals(act)) code = KeyEvent.KEYCODE_MEDIA_PREVIOUS;
                    else if ("stop".equals(act)) code = KeyEvent.KEYCODE_MEDIA_STOP;
                    else code = KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE;
                    long t = SystemClock.uptimeMillis();
                    am.dispatchMediaKeyEvent(new KeyEvent(t, t, KeyEvent.ACTION_DOWN, code, 0));
                    am.dispatchMediaKeyEvent(new KeyEvent(t, t, KeyEvent.ACTION_UP, code, 0));
                } catch (Exception ignored) {}
            });
        }

        @JavascriptInterface
        public void appSettings() {
            runOnUiThread(() -> {
                try {
                    Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.parse("package:" + getPackageName()));
                    startActivity(i);
                } catch (Exception ignored) {}
            });
        }

        @JavascriptInterface
        public void requestAccess() {
            runOnUiThread(() -> {
                try { startActivity(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)); }
                catch (Exception e) { emitGoogleError("Não foi possível abrir o acesso a notificações"); }
            });
        }
    }

    /* captura do som que está tocando (mix de saída) para o efeito da capa */
    private synchronized void startSpectrum() {
        if (vis != null) return;
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return;
        try {
            final Visualizer v = new Visualizer(0);
            int[] range = Visualizer.getCaptureSizeRange();
            int size = Math.min(1024, Math.max(256, range[1]));
            v.setCaptureSize(size);
            v.setDataCaptureListener(new Visualizer.OnDataCaptureListener() {
                @Override public void onWaveFormDataCapture(Visualizer visualizer, byte[] waveform, int samplingRate) {
                    int n = Math.min(waveform.length, visWave.length);
                    for (int i = 0; i < n; i++) visWave[i] = waveform[i] & 0xFF;
                    visWaveLen = n;
                    visAt = System.currentTimeMillis();
                }
                @Override public void onFftDataCapture(Visualizer visualizer, byte[] fft, int samplingRate) {
                    int n = Math.min(fft.length, visFft.length);
                    System.arraycopy(fft, 0, visFft, 0, n);
                    visFftLen = n;
                    visAt = System.currentTimeMillis();
                }
            }, Visualizer.getMaxCaptureRate() / 3, true, true);
            v.setEnabled(true);
            vis = v;
        } catch (Exception e) {
            vis = null;
        }
    }

    private synchronized void stopSpectrum() {
        try { if (vis != null) { vis.setEnabled(false); vis.release(); } } catch (Exception ignored) {}
        vis = null;
        visAt = 0;
    }

    private String spectrumJson() {
        try {
            if (vis == null || System.currentTimeMillis() - visAt > 2500) return "{\"on\":false}";
            int n = visWaveLen;
            double sum = 0, peak = 0;
            for (int i = 0; i < n; i++) {
                double d = (visWave[i] - 128) / 128.0;
                sum += d * d;
                peak = Math.max(peak, Math.abs(d));
            }
            double rms = n > 0 ? Math.sqrt(sum / n) : 0;
            JSONArray arr = new JSONArray();
            int bands = 28;
            int bins = Math.max(1, visFftLen / 2);
            for (int b = 0; b < bands; b++) {
                double f0 = Math.pow((double) b / bands, 1.5);
                double f1 = Math.pow((double) (b + 1) / bands, 1.5);
                int i0 = (int) (f0 * bins * 0.55);
                int i1 = Math.max(i0 + 1, (int) (f1 * bins * 0.55));
                double acc = 0; int cnt = 0;
                for (int i = i0; i < i1 && i < bins; i++) {
                    double re = visFft[i * 2] / 128.0, im = visFft[i * 2 + 1] / 128.0;
                    acc += Math.sqrt(re * re + im * im);
                    cnt++;
                }
                double mag = cnt > 0 ? acc / cnt : 0;
                double v = Math.sqrt(mag);
                arr.put((int) Math.max(0, Math.min(255, Math.round(v * 255))));
            }
            JSONObject o = new JSONObject();
            o.put("on", true);
            o.put("rms", Math.round(Math.min(1, rms * 1.6) * 255));
            o.put("peak", Math.round(Math.min(1, peak) * 255));
            o.put("b", arr);
            return o.toString();
        } catch (Exception e) {
            return "{\"on\":false}";
        }
    }

    private MediaController chooseController() {
        try {
            java.util.List<MediaController> list = msm.getActiveSessions(listenerComp);
            if (list == null || list.isEmpty()) return null;
            if (preferPkg != null) {
                for (MediaController c : list) {
                    if (preferPkg.equals(c.getPackageName())) return c;
                }
            }
            for (MediaController c : list) {
                PlaybackState st = c.getPlaybackState();
                if (st != null && st.getState() == PlaybackState.STATE_PLAYING) return c;
            }
            for (MediaController c : list) {
                if (c.getPackageName() != null && c.getPackageName().contains("youtube.music")) return c;
            }
            return list.get(0);
        } catch (Exception e) {
            return null;
        }
    }

    private void bindController(MediaController c) {
        if (mc == c) return;
        if (mc != null) { try { mc.unregisterCallback(mediaCb); } catch (Exception ignored) {} }
        mc = c;
        if (mc != null) { try { mc.registerCallback(mediaCb, uiHandler); } catch (Exception ignored) {} }
    }

    private String mediaJson(MediaController c) {
        try {
            if (c == null) return "{\"active\":false}";
            MediaMetadata md = c.getMetadata();
            PlaybackState st = c.getPlaybackState();
            String title = md == null ? "" : str(md.getString(MediaMetadata.METADATA_KEY_TITLE));
            String artist = md == null ? "" : str(md.getString(MediaMetadata.METADATA_KEY_ARTIST));
            String album = md == null ? "" : str(md.getString(MediaMetadata.METADATA_KEY_ALBUM));
            long dur = md == null ? 0 : md.getLong(MediaMetadata.METADATA_KEY_DURATION);
            boolean playing = st != null && st.getState() == PlaybackState.STATE_PLAYING;
            long pos = st == null ? 0 : st.getPosition();
            float spd = st == null ? 0f : st.getPlaybackSpeed();
            /* o estado guarda a posição do último evento: projeta até agora */
            if (playing && spd > 0f && st != null) {
                long upd = st.getLastPositionUpdateTime();
                long now = SystemClock.elapsedRealtime();
                if (upd > 0 && now > upd) pos += (long) ((now - upd) * spd);
            }
            if (dur > 0 && pos > dur) pos = dur;
            if (pos < 0) pos = 0;
            JSONObject o = new JSONObject();
            o.put("active", !(title.isEmpty() && artist.isEmpty()));
            o.put("package", str(c.getPackageName()));
            o.put("title", title);
            o.put("artist", artist);
            o.put("album", album);
            o.put("app", appName(c.getPackageName()));
            o.put("playing", playing);
            o.put("position", pos);
            o.put("duration", dur);
            o.put("speed", spd);
            o.put("updated", st == null ? 0L : st.getLastPositionUpdateTime());
            return o.toString();
        } catch (Exception e) {
            return "{\"active\":false}";
        }
    }

    private static String str(String s) { return s == null ? "" : s; }

    private String voiceLabel(Voice v) {
        String n = v.getName() == null ? "" : v.getName();
        String rede = v.isNetworkConnectionRequired() ? "Rede" : "Aparelho";
        String q = v.getQuality() >= Voice.QUALITY_HIGH ? "alta"
                : (v.getQuality() >= Voice.QUALITY_NORMAL ? "média" : "baixa");
        return n + " · " + rede + " · qualidade " + q;
    }

    private String appName(String pkg) {
        if (pkg == null || pkg.isEmpty()) return "";
        /* nomes amigáveis: evita mostrar o pacote na tela */
        if (pkg.contains("youtube.music")) return "YouTube Music";
        if (pkg.equals("com.spotify.music") || pkg.contains("spotify")) return "Spotify";
        if (pkg.contains("deezer")) return "Deezer";
        if (pkg.contains("amazon")) return "Amazon Music";
        if (pkg.contains("soundcloud")) return "SoundCloud";
        if (pkg.contains("vlc")) return "VLC";
        if (pkg.contains("podcast")) return "Podcasts";
        try {
            PackageManager pm = getPackageManager();
            String label = pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString();
            if (label == null || label.isEmpty() || label.equals(pkg) || label.contains(".")) return "";
            return label;
        } catch (Exception e) {
            return "";
        }
    }

    private void emitMedia() {
        try {
            if (mc == null) { js("window.__mediaUpdate && window.__mediaUpdate('{\"active\":false}')"); return; }
            js("window.__mediaUpdate && window.__mediaUpdate(" + JSONObject.quote(mediaJson(mc)) + ")");
        } catch (Exception ignored) {}
    }

    public class SpeechBridge {
        @JavascriptInterface
        public void listen() {
            runOnUiThread(() -> {
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 11);
                    js("window.__speechState && window.__speechState('error')");
                    return;
                }
                try {
                    if (recognizer == null) {
                        recognizer = SpeechRecognizer.createSpeechRecognizer(MainActivity.this);
                        recognizer.setRecognitionListener(new RecognitionListener() {
                            public void onReadyForSpeech(Bundle params) {}
                            public void onBeginningOfSpeech() {}
                            public void onRmsChanged(float rmsdB) {}
                            public void onBufferReceived(byte[] buffer) {}
                            public void onEndOfSpeech() {}
                            public void onError(int error) {
                                js("window.__speechState && window.__speechState('error')");
                            }
                            public void onResults(Bundle results) {
                                ArrayList<String> list = results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                                String text = (list != null && !list.isEmpty()) ? list.get(0) : "";
                                js("window.__speech && window.__speech(" + JSONObject.quote(text) + ")");
                                js("window.__speechState && window.__speechState('end')");
                            }
                            public void onPartialResults(Bundle partialResults) {}
                            public void onEvent(int eventType, Bundle params) {}
                        });
                    }
                    Intent i = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
                    i.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
                    i.putExtra(RecognizerIntent.EXTRA_LANGUAGE, "pt-BR");
                    i.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false);
                    i.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
                    js("window.__speechState && window.__speechState('listening')");
                    recognizer.startListening(i);
                } catch (Exception e) {
                    js("window.__speechState && window.__speechState('error')");
                }
            });
        }

        @JavascriptInterface
        public void speak(String text) {
            if (tts == null) return;
            if (tts.getVoice() == null) pickBestVoice();
            try { tts.stop(); } catch (Exception ignored) {}
            tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "auracar");
        }

        @JavascriptInterface
        public String voices() {
            JSONArray a = new JSONArray();
            try {
                if (tts == null) return "[]";
                for (Voice v : tts.getVoices()) {
                    Locale l = v.getLocale();
                    if (l == null || !"pt".equals(l.getLanguage())) continue;
                    JSONObject o = new JSONObject();
                    o.put("name", v.getName());
                    o.put("label", voiceLabel(v));
                    a.put(o);
                }
            } catch (Exception ignored) {}
            return a.toString();
        }

        @JavascriptInterface
        public void setVoice(String name) {
            try {
                if (tts == null || name == null || name.isEmpty()) return;
                for (Voice v : tts.getVoices()) {
                    if (name.equals(v.getName())) { tts.setVoice(v); return; }
                }
            } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public void stop() {
            runOnUiThread(() -> {
                if (recognizer != null) recognizer.cancel();
                if (tts != null) { try { tts.stop(); } catch (Exception ignored) {} }
            });
        }
    }
}
