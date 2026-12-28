package cl.planocorte.app;

import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.Image;
import android.opengl.GLES20;
import android.opengl.GLSurfaceView;
import android.opengl.Matrix;
import android.os.Bundle;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.Surface;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import androidx.appcompat.app.AppCompatActivity;
import com.google.ar.core.Anchor;
import com.google.ar.core.ArCoreApk;
import com.google.ar.core.Camera;
import com.google.ar.core.CameraIntrinsics;
import com.google.ar.core.Config;
import com.google.ar.core.DepthPoint;
import com.google.ar.core.Frame;
import com.google.ar.core.HitResult;
import com.google.ar.core.Plane;
import com.google.ar.core.Point;
import com.google.ar.core.Pose;
import com.google.ar.core.Session;
import com.google.ar.core.Trackable;
import com.google.ar.core.TrackingState;
import com.google.ar.core.exceptions.CameraNotAvailableException;
import com.google.ar.core.exceptions.DeadlineExceededException;
import com.google.ar.core.exceptions.NotYetAvailableException;
import com.google.ar.core.exceptions.UnavailableException;
import java.io.File;
import java.nio.ByteBuffer;
import java.nio.FloatBuffer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.microedition.khronos.egl.EGLConfig;
import javax.microedition.khronos.opengles.GL10;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Escáner nativo de habitaciones con Google ARCore + motor 3D Rust (ARM64/ARMv7):
 * - 6DoF SLAM + ARCore Raw Depth 16-bit fusionado en vóxeles de 10 cm en vivo (200+ m²)
 * - Detección de planos verticales (paredes) y piso
 * - Extracción automática de paredes desde rebanada alta (sobre muebles) + exportación .OBJ
 */
public class ARCoreRoomScannerActivity extends AppCompatActivity implements GLSurfaceView.Renderer {
    public static final String EXTRA_RESULT_JSON = "arcore_result_json";

    private GLSurfaceView surfaceView;
    private AROverlayView overlayView;
    private TextView statusPill;
    private TextView metricsText;
    private TextView hintText;
    private Button meshToggleButton;
    private Button finishButton;
    private Button undoButton;

    private final ARCoreBackgroundRenderer backgroundRenderer = new ARCoreBackgroundRenderer();
    private final ARCoreWallMeshRenderer wallMeshRenderer = new ARCoreWallMeshRenderer();
    private final ARCoreVoxelMeshRenderer voxelRenderer = new ARCoreVoxelMeshRenderer();
    private final ARCoreAnchorRenderer anchorRenderer = new ARCoreAnchorRenderer();
    private NativeVoxelEngine voxelEngine;
    private ARCoreNeuralEngine neuralEngine;
    private ExecutorService neuralExecutor;
    private final AtomicBoolean neuralBusy = new AtomicBoolean(false);
    private long lastNeuralDispatchMs = 0L;
    private static final int NEURAL_RGB_SIZE = 256;
    private final byte[] tmpUprightRgb = new byte[NEURAL_RGB_SIZE * NEURAL_RGB_SIZE * 3];
    private volatile byte[] lastRawDepthCopy = null;
    private volatile byte[] lastRawConfCopy = null;
    private volatile int lastRawW = 0;
    private volatile int lastRawH = 0;
    private volatile int lastRawDepthRowStride = 0;
    private volatile int lastRawDepthPixStride = 0;
    private volatile int lastRawConfRowStride = 0;
    private volatile int lastRawConfPixStride = 0;
    private volatile boolean showVoxelMesh = true;
    private volatile int confirmedVoxels = 0;
    private volatile int liveWallCount = 0;
    private long lastDepthIngestMs = 0L;
    private long lastVrWallUpdateMs = 0L;
    private float[] latestVrQuads = new float[0];
    private final float[] planesFlatBuf = new float[64 * 8];
    private final int[] centerDepthSamples = new int[25];
    private int centerRawDepthMm = 0;
    private long centerRawDepthMs = 0L;
    private volatile float centerNeuralDepthM = 0f;
    private volatile long centerNeuralDepthMs = 0L;
    private final boolean[] scannedYawSectors = new boolean[12];
    private final float[] anchorRenderXyz = new float[128 * 3];

    private Session session;
    private boolean userRequestedInstall = false;
    private boolean depthSupported = false;

    private int viewWidth = 1;
    private int viewHeight = 1;
    private volatile boolean viewportDirty = false;

    private final Object lock = new Object();
    private final List<Anchor> anchors = new ArrayList<>();
    private final List<WallPlaneSnapshot> latestWallPlanes = new ArrayList<>();
    private float floorYMeters = 0f;
    private boolean hasFloorY = false;
    private float ceilingYMeters = 0f;
    private boolean hasCeilingY = false;
    private float lockedCeilingAnchorY = 0f;
    private boolean hasLockedCeilingAnchorY = false;
    private float lockedFloorAnchorY = 0f;
    private boolean hasLockedFloorAnchorY = false;
    private int measuredCeilingMm = 2400;
    private boolean hasCeilingMeasured = false;

    private final AtomicBoolean pendingCapture = new AtomicBoolean(false);
    private final AtomicBoolean pendingUndo = new AtomicBoolean(false);
    private final AtomicBoolean pendingReset = new AtomicBoolean(false);
    private final AtomicBoolean pendingCeiling = new AtomicBoolean(false);
    private long lastHudUpdateMs = 0L;

    private final float[] projMatrix = new float[16];
    private final float[] viewMatrix = new float[16];
    private final float[] viewProjMatrix = new float[16];
    private final float[] camModelMatrix = new float[16];
    private final float[] tmpWorld = new float[4];
    private final float[] tmpClip = new float[4];

    private static class WallPlaneSnapshot {
        final float cxMm;
        final float czMm;
        final float nx;
        final float nz;
        final float extentXMm;
        final float extentZMm;

        WallPlaneSnapshot(float cxMm, float czMm, float nx, float nz, float extentXMm, float extentZMm) {
            this.cxMm = cxMm;
            this.czMm = czMm;
            this.nx = nx;
            this.nz = nz;
            this.extentXMm = extentXMm;
            this.extentZMm = extentZMm;
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        if (NativeVoxelEngine.isAvailable()) {
            voxelEngine = new NativeVoxelEngine();
        }
        neuralExecutor = Executors.newSingleThreadExecutor();
        neuralEngine = new ARCoreNeuralEngine(this);
        neuralEngine.startAsyncInit();

        float d = getResources().getDisplayMetrics().density;
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);

        surfaceView = new GLSurfaceView(this);
        surfaceView.setPreserveEGLContextOnPause(true);
        surfaceView.setEGLContextClientVersion(2);
        surfaceView.setEGLConfigChooser(8, 8, 8, 8, 16, 0);
        surfaceView.setRenderer(this);
        surfaceView.setRenderMode(GLSurfaceView.RENDERMODE_CONTINUOUSLY);
        root.addView(surfaceView, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        overlayView = new AROverlayView(this);
        root.addView(overlayView, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        // --- Barra superior ---
        LinearLayout topBar = new LinearLayout(this);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.TOP);
        int pad = Math.round(14 * d);
        topBar.setPadding(pad, Math.round(36 * d), pad, pad);

        LinearLayout leftCol = new LinearLayout(this);
        leftCol.setOrientation(LinearLayout.VERTICAL);

        LinearLayout pillRow = new LinearLayout(this);
        pillRow.setOrientation(LinearLayout.HORIZONTAL);
        statusPill = makePillText("ARCore iniciando...", Color.argb(200, 12, 12, 16), Color.rgb(125, 211, 252), d);
        metricsText = makePillText("0 vóx · 0 pts", Color.argb(190, 12, 12, 16), Color.WHITE, d);
        LinearLayout.LayoutParams mr = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        mr.leftMargin = Math.round(6 * d);
        pillRow.addView(statusPill);
        pillRow.addView(metricsText, mr);

        hintText = makePillText(
            "Camina lento para pintar la malla 3D y detectar paredes",
            Color.argb(185, 12, 12, 16), Color.rgb(226, 232, 240), d);
        LinearLayout.LayoutParams ht = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        ht.topMargin = Math.round(6 * d);

        leftCol.addView(pillRow);
        leftCol.addView(hintText, ht);

        LinearLayout.LayoutParams leftLp = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        topBar.addView(leftCol, leftLp);

        Button closeBtn = new Button(this);
        closeBtn.setText("✕");
        closeBtn.setTextColor(Color.WHITE);
        closeBtn.setTextSize(18f);
        closeBtn.setBackground(roundRect(Color.argb(195, 12, 12, 16), Color.argb(80, 255, 255, 255), 20 * d, d));
        closeBtn.setOnClickListener(v -> finishWithError("Escaneo cancelado por el usuario.", true));
        LinearLayout.LayoutParams cbLp = new LinearLayout.LayoutParams(Math.round(42 * d), Math.round(42 * d));
        cbLp.leftMargin = Math.round(8 * d);
        topBar.addView(closeBtn, cbLp);

        root.addView(topBar, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.TOP));

        // --- Dock inferior ---
        LinearLayout dock = new LinearLayout(this);
        dock.setOrientation(LinearLayout.HORIZONTAL);
        dock.setGravity(Gravity.CENTER);
        dock.setPadding(Math.round(10 * d), pad, Math.round(10 * d), Math.round(28 * d));

        undoButton = new Button(this);
        undoButton.setText("↩");
        undoButton.setTextColor(Color.WHITE);
        undoButton.setTextSize(17f);
        undoButton.setBackground(roundRect(Color.argb(195, 12, 12, 16), Color.argb(85, 255, 255, 255), 22 * d, d));
        undoButton.setOnClickListener(v -> {
            v.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
            pendingUndo.set(true);
        });
        undoButton.setOnLongClickListener(v -> {
            v.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS);
            pendingReset.set(true);
            return true;
        });
        LinearLayout.LayoutParams smallLp = new LinearLayout.LayoutParams(Math.round(44 * d), Math.round(44 * d));
        smallLp.rightMargin = Math.round(8 * d);
        dock.addView(undoButton, smallLp);

        meshToggleButton = new Button(this);
        meshToggleButton.setText("Malla");
        meshToggleButton.setAllCaps(false);
        meshToggleButton.setTextColor(Color.rgb(125, 211, 252));
        meshToggleButton.setTextSize(11.5f);
        meshToggleButton.setBackground(roundRect(Color.argb(200, 14, 48, 72), Color.argb(160, 56, 189, 248), 22 * d, d));
        meshToggleButton.setOnClickListener(v -> {
            showVoxelMesh = !showVoxelMesh;
            meshToggleButton.setTextColor(showVoxelMesh ? Color.rgb(125, 211, 252) : Color.WHITE);
            meshToggleButton.setBackground(roundRect(
                showVoxelMesh ? Color.argb(200, 14, 48, 72) : Color.argb(195, 12, 12, 16),
                showVoxelMesh ? Color.argb(160, 56, 189, 248) : Color.argb(85, 255, 255, 255),
                22 * d, d));
        });
        LinearLayout.LayoutParams meshLp = new LinearLayout.LayoutParams(Math.round(58 * d), Math.round(44 * d));
        meshLp.rightMargin = Math.round(8 * d);
        dock.addView(meshToggleButton, meshLp);

        Button ceilingBtn = new Button(this);
        ceilingBtn.setText("Cielo");
        ceilingBtn.setAllCaps(false);
        ceilingBtn.setTextColor(Color.WHITE);
        ceilingBtn.setTextSize(11.5f);
        ceilingBtn.setBackground(roundRect(Color.argb(195, 12, 12, 16), Color.argb(85, 255, 255, 255), 22 * d, d));
        ceilingBtn.setOnClickListener(v -> {
            v.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
            pendingCeiling.set(true);
        });
        LinearLayout.LayoutParams ceilLp = new LinearLayout.LayoutParams(Math.round(54 * d), Math.round(44 * d));
        ceilLp.rightMargin = Math.round(10 * d);
        dock.addView(ceilingBtn, ceilLp);

        Button addBtn = new Button(this);
        addBtn.setText("+");
        addBtn.setTextColor(Color.rgb(9, 9, 11));
        addBtn.setTextSize(28f);
        addBtn.setTypeface(Typeface.DEFAULT_BOLD);
        addBtn.setBackground(roundRect(Color.WHITE, Color.argb(150, 255, 255, 255), 34 * d, d * 2));
        addBtn.setOnClickListener(v -> {
            v.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
            pendingCapture.set(true);
        });
        LinearLayout.LayoutParams addLp = new LinearLayout.LayoutParams(Math.round(66 * d), Math.round(66 * d));
        addLp.rightMargin = Math.round(10 * d);
        dock.addView(addBtn, addLp);

        finishButton = new Button(this);
        finishButton.setText("Escaneando...");
        finishButton.setAllCaps(false);
        finishButton.setTextColor(Color.WHITE);
        finishButton.setTextSize(12.5f);
        finishButton.setTypeface(Typeface.DEFAULT_BOLD);
        finishButton.setEnabled(false);
        finishButton.setBackground(roundRect(Color.argb(180, 30, 34, 42), Color.argb(80, 255, 255, 255), 22 * d, d));
        finishButton.setOnClickListener(v -> finishWithSuccess());
        LinearLayout.LayoutParams finLp = new LinearLayout.LayoutParams(Math.round(108 * d), Math.round(46 * d));
        dock.addView(finishButton, finLp);

        root.addView(dock, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM));

        setContentView(root);
    }

    private TextView makePillText(String text, int bg, int fg, float d) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextColor(fg);
        tv.setTextSize(11f);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setPadding(Math.round(9 * d), Math.round(5 * d), Math.round(9 * d), Math.round(5 * d));
        tv.setBackground(roundRect(bg, Color.argb(50, 255, 255, 255), 16 * d, d));
        return tv;
    }

    private GradientDrawable roundRect(int fill, int stroke, float radius, float strokeWidth) {
        GradientDrawable gd = new GradientDrawable();
        gd.setColor(fill);
        gd.setCornerRadius(radius);
        gd.setStroke(Math.max(1, Math.round(strokeWidth * 0.6f)), stroke);
        return gd;
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (session == null) {
            try {
                ArCoreApk.InstallStatus installStatus =
                    ArCoreApk.getInstance().requestInstall(this, !userRequestedInstall);
                if (installStatus == ArCoreApk.InstallStatus.INSTALL_REQUESTED) {
                    userRequestedInstall = true;
                    return;
                }
                session = new Session(this);
                Config config = new Config(session);
                config.setPlaneFindingMode(Config.PlaneFindingMode.HORIZONTAL_AND_VERTICAL);
                config.setFocusMode(Config.FocusMode.AUTO);
                config.setUpdateMode(Config.UpdateMode.LATEST_CAMERA_IMAGE);
                depthSupported = session.isDepthModeSupported(Config.DepthMode.AUTOMATIC);
                if (depthSupported) {
                    config.setDepthMode(Config.DepthMode.AUTOMATIC);
                }
                session.configure(config);
            } catch (UnavailableException e) {
                finishWithError("ARCore no disponible en este dispositivo: " + e.getMessage(), false);
                return;
            } catch (Exception e) {
                finishWithError("No se pudo iniciar ARCore: " + e.getMessage(), false);
                return;
            }
        }

        try {
            session.resume();
        } catch (CameraNotAvailableException e) {
            session = null;
            finishWithError("La cámara no está disponible.", false);
            return;
        }
        surfaceView.onResume();
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (session != null) {
            surfaceView.onPause();
            session.pause();
        }
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        synchronized (lock) {
            for (Anchor a : anchors) {
                a.detach();
            }
            anchors.clear();
        }
        if (neuralExecutor != null) {
            neuralExecutor.shutdownNow();
            neuralExecutor = null;
        }
        if (neuralEngine != null) {
            neuralEngine.close();
            neuralEngine = null;
        }
        if (voxelEngine != null) {
            voxelEngine.close();
            voxelEngine = null;
        }
        if (session != null) {
            session.close();
            session = null;
        }
    }

    @Override
    public void onSurfaceCreated(GL10 gl, EGLConfig config) {
        GLES20.glClearColor(0f, 0f, 0f, 1f);
        backgroundRenderer.createOnGlThread();
        wallMeshRenderer.createOnGlThread(getResources().getDisplayMetrics().density);
        voxelRenderer.createOnGlThread();
        anchorRenderer.createOnGlThread(getResources().getDisplayMetrics().density);
    }

    @Override
    public void onSurfaceChanged(GL10 gl, int width, int height) {
        GLES20.glViewport(0, 0, width, height);
        viewWidth = Math.max(1, width);
        viewHeight = Math.max(1, height);
        viewportDirty = true;
    }

    @Override
    public void onDrawFrame(GL10 gl) {
        GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT | GLES20.GL_DEPTH_BUFFER_BIT);
        if (session == null) return;

        if (viewportDirty) {
            int rotation = Surface.ROTATION_0;
            if (getWindowManager() != null && getWindowManager().getDefaultDisplay() != null) {
                rotation = getWindowManager().getDefaultDisplay().getRotation();
            }
            session.setDisplayGeometry(rotation, viewWidth, viewHeight);
            viewportDirty = false;
        }

        try {
            session.setCameraTextureName(backgroundRenderer.getTextureId());
            Frame frame = session.update();
            backgroundRenderer.draw(frame);

            Camera camera = frame.getCamera();
            if (camera.getTrackingState() != TrackingState.TRACKING) {
                updateHudThrottled(0, getAnchorCount(), "Buscando seguimiento 3D... mueve lento");
                return;
            }

            camera.getProjectionMatrix(projMatrix, 0, 0.1f, 80.0f);
            camera.getViewMatrix(viewMatrix, 0);
            Matrix.multiplyMM(viewProjMatrix, 0, projMatrix, 0, viewMatrix, 0);

            if (pendingUndo.getAndSet(false)) {
                synchronized (lock) {
                    if (!anchors.isEmpty()) {
                        Anchor removed = anchors.remove(anchors.size() - 1);
                        removed.detach();
                    }
                }
            }

            if (pendingReset.getAndSet(false)) {
                synchronized (lock) {
                    for (Anchor a : anchors) {
                        a.detach();
                    }
                    anchors.clear();
                }
                if (voxelEngine != null) {
                    voxelEngine.reset();
                }
                wallMeshRenderer.clear();
                voxelRenderer.clear();
                latestVrQuads = new float[0];
                liveWallCount = 0;
                confirmedVoxels = 0;
                hasCeilingY = false;
                hasLockedCeilingAnchorY = false;
                hasLockedFloorAnchorY = false;
                centerRawDepthMm = 0;
                centerRawDepthMs = 0L;
            }

            // 1) Fusión nativa Rust de Raw Depth 16-bit (~12 Hz) -> vóxeles 3D continuos en toda la sala
            long nowMs = System.currentTimeMillis();
            if (depthSupported && voxelEngine != null && voxelEngine.isReady() && nowMs - lastDepthIngestMs >= 85L) {
                lastDepthIngestMs = nowMs;
                Image depthImg = null;
                Image confImg = null;
                try {
                    depthImg = frame.acquireRawDepthImage16Bits();
                    confImg = frame.acquireRawDepthConfidenceImage();
                    if (depthImg != null && confImg != null) {
                        int dw = depthImg.getWidth();
                        int dh = depthImg.getHeight();
                        CameraIntrinsics intr = camera.getImageIntrinsics();
                        int[] dims = intr.getImageDimensions();
                        float[] focal = intr.getFocalLength();
                        float[] principal = intr.getPrincipalPoint();
                        float scaleX = dims[0] > 0 ? ((float) dw / dims[0]) : 1f;
                        float scaleY = dims[1] > 0 ? ((float) dh / dims[1]) : 1f;

                        Image.Plane dPlane = depthImg.getPlanes()[0];
                        Image.Plane cPlane = confImg.getPlanes()[0];
                        ByteBuffer dBuf = dPlane.getBuffer().slice();
                        ByteBuffer cBuf = cPlane.getBuffer().slice();
                        int dRowStride = dPlane.getRowStride();
                        int dPixStride = dPlane.getPixelStride();
                        int cRowStride = cPlane.getRowStride();
                        int cPixStride = cPlane.getPixelStride();
                        camera.getPose().toMatrix(camModelMatrix, 0);

                        // Mediana 5x5 de Raw Depth de alta confianza en el centro (cero asignaciones)
                        int validSamples = 0;
                        int cxPx = dw / 2;
                        int cyPx = dh / 2;
                        int dCap = dBuf.capacity();
                        int cCap = cBuf.capacity();
                        for (int oy = -2; oy <= 2; oy++) {
                            int py = cyPx + oy;
                            if (py < 0 || py >= dh) continue;
                            for (int ox = -2; ox <= 2; ox++) {
                                int px = cxPx + ox;
                                if (px < 0 || px >= dw) continue;
                                int cOff = py * cRowStride + px * cPixStride;
                                int dOff = py * dRowStride + px * dPixStride;
                                if (cOff < 0 || cOff >= cCap || dOff < 0 || dOff + 1 >= dCap) continue;
                                int conf = cBuf.get(cOff) & 0xFF;
                                if (conf < 150) continue;
                                int dMm = (dBuf.get(dOff) & 0xFF) | ((dBuf.get(dOff + 1) & 0xFF) << 8);
                                if (dMm >= 250 && dMm <= 7500) {
                                    centerDepthSamples[validSamples++] = dMm;
                                }
                            }
                        }
                        if (validSamples >= 5) {
                            Arrays.sort(centerDepthSamples, 0, validSamples);
                            centerRawDepthMm = centerDepthSamples[validSamples / 2];
                            centerRawDepthMs = nowMs;
                        }

                        // Guardar copia compacta de Raw Depth para calibrar CNN Depth Anything V2 en segundo plano
                        if (neuralEngine != null && neuralEngine.isReady() && !neuralBusy.get()) {
                            int dLen = dBuf.capacity();
                            int cLen = cBuf.capacity();
                            if (dLen > 0 && cLen > 0 && dLen <= 400_000 && cLen <= 200_000) {
                                byte[] dCopy = new byte[dLen];
                                byte[] cCopy = new byte[cLen];
                                dBuf.position(0);
                                dBuf.get(dCopy);
                                dBuf.position(0);
                                cBuf.position(0);
                                cBuf.get(cCopy);
                                lastRawDepthCopy = dCopy;
                                lastRawConfCopy = cCopy;
                                lastRawW = dw;
                                lastRawH = dh;
                                lastRawDepthRowStride = dRowStride;
                                lastRawDepthPixStride = dPixStride;
                                lastRawConfRowStride = cRowStride;
                                lastRawConfPixStride = cPixStride;
                            }
                        }

                        confirmedVoxels = voxelEngine.ingestDepth(
                            dBuf,
                            dRowStride,
                            dPixStride,
                            cBuf,
                            cRowStride,
                            cPixStride,
                            dw,
                            dh,
                            focal[0] * scaleX,
                            focal[1] * scaleY,
                            principal[0] * scaleX,
                            principal[1] * scaleY,
                            camModelMatrix
                        );

                        if (showVoxelMesh && confirmedVoxels > 0) {
                            Pose camPose = camera.getPose();
                            voxelRenderer.updatePoints(
                                voxelEngine.getPreviewPoints(28000, camPose.tx(), camPose.tz())
                            );
                        }
                    }
                } catch (NotYetAvailableException ignored) {
                    // Normal en los primeros cuadros mientras ARCore calcula paralaje
                } catch (Throwable ignored) {
                    // No interrumpir el stream de cámara
                } finally {
                    if (depthImg != null) depthImg.close();
                    if (confImg != null) confImg.close();
                }
            }

            // 1b) Inferencia neuronal offline (Depth Anything V2 + SegFormer ADE20K) fuera del hilo OpenGL (~2 Hz)
            if (neuralEngine != null && neuralEngine.isReady() && neuralExecutor != null
                && !neuralBusy.get() && (nowMs - lastNeuralDispatchMs) >= 420L) {
                lastNeuralDispatchMs = nowMs;
                Image camImg = null;
                try {
                    camImg = frame.acquireCameraImage();
                    if (camImg != null && camImg.getPlanes().length >= 3) {
                        final int rotCw = 90;
                        fillUprightRgbFromYuv(camImg, tmpUprightRgb, NEURAL_RGB_SIZE, NEURAL_RGB_SIZE, rotCw);
                        final byte[] rgbSnap = Arrays.copyOf(tmpUprightRgb, tmpUprightRgb.length);
                        final byte[] dSnap = lastRawDepthCopy;
                        final byte[] cSnap = lastRawConfCopy;
                        final int snapRawW = lastRawW;
                        final int snapRawH = lastRawH;
                        final int snapDw = snapRawW > 0 ? snapRawW : NEURAL_RGB_SIZE;
                        final int snapDh = snapRawH > 0 ? snapRawH : NEURAL_RGB_SIZE;
                        final int snapDRow = lastRawDepthRowStride;
                        final int snapDPix = lastRawDepthPixStride;
                        final int snapCRow = lastRawConfRowStride;
                        final int snapCPix = lastRawConfPixStride;

                        CameraIntrinsics intr = camera.getImageIntrinsics();
                        int[] dims = intr.getImageDimensions();
                        float[] focal = intr.getFocalLength();
                        float[] principal = intr.getPrincipalPoint();
                        float sX = dims[0] > 0 ? ((float) snapDw / dims[0]) : 1f;
                        float sY = dims[1] > 0 ? ((float) snapDh / dims[1]) : 1f;
                        final float nFx = focal[0] * sX;
                        final float nFy = focal[1] * sY;
                        final float nCx = principal[0] * sX;
                        final float nCy = principal[1] * sY;
                        final float[] matSnap = new float[16];
                        camera.getPose().toMatrix(matSnap, 0);

                        if (neuralBusy.compareAndSet(false, true)) {
                            neuralExecutor.execute(() -> {
                                try {
                                    ARCoreNeuralEngine ne = neuralEngine;
                                    NativeVoxelEngine ve = voxelEngine;
                                    if (ne != null && ve != null && ve.isReady()) {
                                        ARCoreNeuralEngine.NeuralResult nr = ne.runInference(
                                            rgbSnap, NEURAL_RGB_SIZE, NEURAL_RGB_SIZE, rotCw);
                                        if (nr != null) {
                                            if (nr.centerDepthMeters >= 0.30f && nr.centerDepthMeters <= 10.0f) {
                                                centerNeuralDepthM = nr.centerDepthMeters;
                                                centerNeuralDepthMs = System.currentTimeMillis();
                                            }
                                            int fused = ve.ingestNeuralFrame(
                                                dSnap, snapDRow, snapDPix,
                                                cSnap, snapCRow, snapCPix,
                                                snapRawW, snapRawH,
                                                nr.depthSensorUv, nr.ndW, nr.ndH,
                                                nr.semSensorUv, nr.semW, nr.semH,
                                                nFx, nFy, nCx, nCy,
                                                matSnap
                                            );
                                            if (fused > confirmedVoxels) {
                                                confirmedVoxels = fused;
                                            }
                                        }
                                    }
                                } catch (Throwable ignored) {
                                } finally {
                                    neuralBusy.set(false);
                                }
                            });
                        }
                    }
                } catch (NotYetAvailableException ignored) {
                    // Normal mientras el stream de cámara calienta
                } catch (Throwable ignored) {
                } finally {
                    if (camImg != null) camImg.close();
                }
            }

            // Dibujar muros 3D VR (piso-a-cielo + puertas/ventanas) y nube de vóxeles alineados
            wallMeshRenderer.draw(viewProjMatrix);
            if (showVoxelMesh) {
                float refFloorY = hasFloorY ? floorYMeters : (camera.getPose().ty() - 1.45f);
                voxelRenderer.draw(viewProjMatrix, refFloorY);
            }

            // 2) Recolectar planos verticales (paredes), cielo y piso para fusión híbrida VR
            Collection<Plane> allPlanes = session.getAllTrackables(Plane.class);
            List<WallPlaneSnapshot> wallSnaps = new ArrayList<>();
            AROverlayView.OverlayState overlay = new AROverlayView.OverlayState();
            int planeFloatCount = 0;
            boolean hideRawPlanePolys = liveWallCount > 0;

            for (Plane plane : allPlanes) {
                if (plane.getTrackingState() != TrackingState.TRACKING || plane.getSubsumedBy() != null) {
                    continue;
                }
                Pose pPose = plane.getCenterPose();
                if (plane.getType() == Plane.Type.HORIZONTAL_UPWARD_FACING) {
                    float py = pPose.ty();
                    if (!hasFloorY || py < floorYMeters) {
                        floorYMeters = py;
                        hasFloorY = true;
                    }
                } else if (plane.getType() == Plane.Type.HORIZONTAL_DOWNWARD_FACING) {
                    float py = pPose.ty();
                    if (!hasCeilingY || py > ceilingYMeters) {
                        ceilingYMeters = py;
                        hasCeilingY = true;
                    }
                    if (!hasCeilingMeasured && hasFloorY && ceilingYMeters - floorYMeters >= 1.8f) {
                        measuredCeilingMm = Math.max(1800, Math.min(5000,
                            Math.round((ceilingYMeters - floorYMeters) * 1000f)));
                    }
                } else if (plane.getType() == Plane.Type.VERTICAL) {
                    float ex = plane.getExtentX();
                    float ez = plane.getExtentZ();
                    if (ex * ez < 0.25f) continue;

                    float[] nAxis = pPose.getYAxis();
                    float nLen = (float) Math.hypot(nAxis[0], nAxis[2]);
                    float nx = 0f;
                    float nz = 1f;
                    if (nLen > 0.2f) {
                        nx = nAxis[0] / nLen;
                        nz = nAxis[2] / nLen;
                        wallSnaps.add(new WallPlaneSnapshot(
                            pPose.tx() * 1000f,
                            pPose.tz() * 1000f,
                            nx,
                            nz,
                            ex * 1000f,
                            ez * 1000f
                        ));
                    }

                    FloatBuffer polyBuf = plane.getPolygon();
                    int vCount = polyBuf.limit() / 2;
                    if (vCount >= 3) {
                        float tx = -nz;
                        float tz = nx;
                        float tMin = Float.POSITIVE_INFINITY;
                        float tMax = Float.NEGATIVE_INFINITY;
                        float yMin = Float.POSITIVE_INFINITY;
                        float yMax = Float.NEGATIVE_INFINITY;
                        float cxW = pPose.tx();
                        float czW = pPose.tz();

                        float[] screenPoly = hideRawPlanePolys ? null : new float[vCount * 2];
                        boolean anyVisible = false;
                        float[] localPt = new float[3];
                        float[] worldPt = new float[3];
                        for (int i = 0; i < vCount; i++) {
                            localPt[0] = polyBuf.get(i * 2);
                            localPt[1] = 0f;
                            localPt[2] = polyBuf.get(i * 2 + 1);
                            pPose.transformPoint(localPt, 0, worldPt, 0);

                            float tProj = (worldPt[0] - cxW) * tx + (worldPt[2] - czW) * tz;
                            if (tProj < tMin) tMin = tProj;
                            if (tProj > tMax) tMax = tProj;
                            if (worldPt[1] < yMin) yMin = worldPt[1];
                            if (worldPt[1] > yMax) yMax = worldPt[1];

                            if (screenPoly != null) {
                                float[] proj = projectWorld(worldPt[0], worldPt[1], worldPt[2]);
                                screenPoly[i * 2] = proj[0];
                                screenPoly[i * 2 + 1] = proj[1];
                                if (proj[2] > 0.5f) anyVisible = true;
                            }
                        }
                        if (nLen > 0.2f && planeFloatCount + 8 <= planesFlatBuf.length
                            && (tMax - tMin) >= 0.35f) {
                            planesFlatBuf[planeFloatCount++] = cxW + tx * tMin;
                            planesFlatBuf[planeFloatCount++] = czW + tz * tMin;
                            planesFlatBuf[planeFloatCount++] = cxW + tx * tMax;
                            planesFlatBuf[planeFloatCount++] = czW + tz * tMax;
                            planesFlatBuf[planeFloatCount++] = yMin;
                            planesFlatBuf[planeFloatCount++] = yMax;
                            planesFlatBuf[planeFloatCount++] = nx;
                            planesFlatBuf[planeFloatCount++] = nz;
                        }
                        if (screenPoly != null && anyVisible) {
                            overlay.verticalPlanePolys.add(screenPoly);
                        }
                    }
                }
            }

            // 2b) Fusión automática VR en Rust (~2.2 Hz): planos ARCore + vóxeles -> muros/puertas/ventanas 3D
            if (voxelEngine != null && voxelEngine.isReady() && (nowMs - lastVrWallUpdateMs) >= 450L) {
                lastVrWallUpdateMs = nowMs;
                try {
                    voxelEngine.ingestVerticalPlanes(Arrays.copyOf(planesFlatBuf, planeFloatCount));
                    float refFloorY = hasFloorY ? floorYMeters : (camera.getPose().ty() - 1.45f);
                    float[] quads = voxelEngine.getLiveWalls(
                        hasFloorY || planeFloatCount > 0,
                        refFloorY,
                        measuredCeilingMm
                    );
                    latestVrQuads = quads != null ? quads : new float[0];
                    wallMeshRenderer.updateQuads(latestVrQuads);
                    int wCnt = 0;
                    for (int i = 6; i < latestVrQuads.length; i += 7) {
                        if (Math.round(latestVrQuads[i]) == 0) wCnt++;
                    }
                    liveWallCount = wCnt;
                } catch (Throwable ignored) {
                    // Continuar escaneando sin interrumpir el renderizado
                }
            }

            // Proyectar etiquetas flotantes de largo en metros y aberturas detectadas
            for (int i = 0; i + 6 < latestVrQuads.length; i += 7) {
                float x1 = latestVrQuads[i];
                float z1 = latestVrQuads[i + 1];
                float x2 = latestVrQuads[i + 2];
                float z2 = latestVrQuads[i + 3];
                float y0 = latestVrQuads[i + 4];
                float y1 = latestVrQuads[i + 5];
                int kind = Math.round(latestVrQuads[i + 6]);
                float mx = (x1 + x2) * 0.5f;
                float mz = (z1 + z2) * 0.5f;
                float my = (y0 + y1) * 0.5f;
                float[] proj = projectWorld(mx, my, mz);
                if (proj[2] <= 0.5f || proj[0] < 40f || proj[0] > viewWidth - 40f
                    || proj[1] < 80f || proj[1] > viewHeight - 100f) {
                    continue;
                }
                if (kind == 1) {
                    overlay.vrWallLabels.add(new AROverlayView.WallLabel(proj[0], proj[1], "Puerta", 1));
                } else if (kind == 2) {
                    overlay.vrWallLabels.add(new AROverlayView.WallLabel(proj[0], proj[1], "Ventana", 2));
                } else {
                    float lenM = (float) Math.hypot(x2 - x1, z2 - z1);
                    if (lenM >= 0.5f) {
                        overlay.vrWallLabels.add(new AROverlayView.WallLabel(
                            proj[0], proj[1], String.format(Locale.US, "%.2f m", lenM), 0));
                    }
                }
            }

            synchronized (lock) {
                latestWallPlanes.clear();
                latestWallPlanes.addAll(wallSnaps);
            }

            // 3) Hit-test de precisión de 7 niveles (evita que DepthPoint de baja confianza secuestre esquinas)
            Pose camPose = camera.getPose();
            float rayOx = camPose.tx();
            float rayOy = camPose.ty();
            float rayOz = camPose.tz();
            float[] zAxis = camPose.getZAxis();
            float rayDx = -zAxis[0];
            float rayDy = -zAxis[1];
            float rayDz = -zAxis[2];
            float rayLen = (float) Math.sqrt(rayDx * rayDx + rayDy * rayDy + rayDz * rayDz);
            if (rayLen > 1e-4f) {
                rayDx /= rayLen;
                rayDy /= rayLen;
                rayDz /= rayLen;
            }

            Pose hitPose = null;
            Plane hitPlane = null;
            HitResult bestFeatureHit = null;
            String hitLabel = "";
            float hitDist = 0f;
            boolean hitHighConf = false;

            List<HitResult> hits = frame.hitTest(viewWidth * 0.5f, viewHeight * 0.5f);

            // Tier 1: Plano trackeado (pared, cielo o piso) DENTRO del polígono real
            for (HitResult hit : hits) {
                Trackable t = hit.getTrackable();
                if (t instanceof Plane) {
                    Plane p = (Plane) t;
                    if (p.getTrackingState() == TrackingState.TRACKING
                        && p.getSubsumedBy() == null
                        && p.isPoseInPolygon(hit.getHitPose())) {
                        hitPose = hit.getHitPose();
                        hitPlane = p;
                        hitDist = hit.getDistance();
                        hitHighConf = true;
                        hitLabel = p.getType() == Plane.Type.VERTICAL ? "Pared"
                            : (p.getType() == Plane.Type.HORIZONTAL_DOWNWARD_FACING ? "Cielo" : "Piso");
                        break;
                    }
                }
            }

            // Tier 2: Plano trackeado EXTENDIDO (hasta +0.50 m del borde para enganchar esquinas de cielo/pared)
            if (hitPose == null) {
                for (HitResult hit : hits) {
                    Trackable t = hit.getTrackable();
                    if (t instanceof Plane) {
                        Plane p = (Plane) t;
                        if (p.getTrackingState() == TrackingState.TRACKING && p.getSubsumedBy() == null) {
                            Pose hp = hit.getHitPose();
                            Pose local = p.getCenterPose().inverse().compose(hp);
                            float halfX = p.getExtentX() * 0.5f + 0.50f;
                            float halfZ = p.getExtentZ() * 0.5f + 0.50f;
                            if (Math.abs(local.tx()) <= halfX && Math.abs(local.tz()) <= halfZ) {
                                hitPose = hp;
                                hitPlane = p;
                                hitDist = hit.getDistance();
                                hitHighConf = true;
                                hitLabel = p.getType() == Plane.Type.VERTICAL ? "Esq. Pared"
                                    : (p.getType() == Plane.Type.HORIZONTAL_DOWNWARD_FACING ? "Esq. Cielo" : "Esq. Piso");
                                break;
                            }
                        }
                    }
                }
            }

            // Tier 3: Raycast 3D DDA nativo en Rust contra vóxeles confirmados multi-cuadro (count >= 2)
            if (hitPose == null && voxelEngine != null && voxelEngine.isReady() && confirmedVoxels >= 10) {
                float[] vHit = voxelEngine.raycastVoxel(rayOx, rayOy, rayOz, rayDx, rayDy, rayDz);
                if (vHit != null && vHit.length >= 4) {
                    hitPose = Pose.makeTranslation(vHit[0], vHit[1], vHit[2]);
                    hitDist = vHit[3];
                    hitHighConf = true;
                    hitLabel = "Malla 3D";
                }
            }

            // Tier 4: Mediana 5x5 de Raw Depth de alta confianza (conf >= 150) sobre el rayo central exacto
            if (hitPose == null && centerRawDepthMm >= 250 && (nowMs - centerRawDepthMs) <= 250L) {
                float tM = centerRawDepthMm * 0.001f;
                hitPose = Pose.makeTranslation(
                    rayOx + rayDx * tM,
                    rayOy + rayDy * tM,
                    rayOz + rayDz * tM
                );
                hitDist = tM;
                hitHighConf = true;
                hitLabel = "Depth HD";
            }

            // Tier 4b: Profundidad métrica neuronal offline (Depth Anything V2 Metric Indoor) en paredes lisas sin textura
            if (hitPose == null && centerNeuralDepthM >= 0.35f && centerNeuralDepthM <= 7.0f
                && (nowMs - centerNeuralDepthMs) <= 1200L) {
                float tM = centerNeuralDepthM;
                hitPose = Pose.makeTranslation(
                    rayOx + rayDx * tM,
                    rayOy + rayDy * tM,
                    rayOz + rayDz * tM
                );
                hitDist = tM;
                hitHighConf = true;
                hitLabel = "IA Métrica";
            }

            // Tier 5: Intersección exacta del rayo central con el plano bloqueado de Cielo o Piso (tope 6 m para evitar 9.81 m)
            if (hitPose == null) {
                if (rayDy > 0.08f && (hasCeilingY || hasLockedCeilingAnchorY)) {
                    float refCeilY = hasCeilingY ? ceilingYMeters : lockedCeilingAnchorY;
                    if (refCeilY > rayOy + 0.25f) {
                        float t = (refCeilY - rayOy) / rayDy;
                        if (t >= 0.4f && t <= 6.0f) {
                            hitPose = Pose.makeTranslation(
                                rayOx + rayDx * t, refCeilY, rayOz + rayDz * t);
                            hitDist = t;
                            hitHighConf = true;
                            hitLabel = "Plano Cielo";
                        }
                    }
                } else if (rayDy < -0.08f && (hasFloorY || hasLockedFloorAnchorY)) {
                    float refFloorY = hasFloorY ? floorYMeters : lockedFloorAnchorY;
                    if (refFloorY < rayOy - 0.25f) {
                        float t = (refFloorY - rayOy) / rayDy;
                        if (t >= 0.4f && t <= 6.0f) {
                            hitPose = Pose.makeTranslation(
                                rayOx + rayDx * t, refFloorY, rayOz + rayDz * t);
                            hitDist = t;
                            hitHighConf = true;
                            hitLabel = "Plano Piso";
                        }
                    }
                }
            }

            // Tier 6: Punto de características SLAM 3D con normal de superficie estimada
            if (hitPose == null) {
                for (HitResult hit : hits) {
                    Trackable t = hit.getTrackable();
                    if (t instanceof Point &&
                        ((Point) t).getOrientationMode() == Point.OrientationMode.ESTIMATED_SURFACE_NORMAL) {
                        hitPose = hit.getHitPose();
                        bestFeatureHit = hit;
                        hitDist = hit.getDistance();
                        hitHighConf = true;
                        hitLabel = "Punto 3D";
                        break;
                    }
                }
            }

            // Tier 7: Último recurso DepthPoint suavizado (advertencia ámbar)
            if (hitPose == null) {
                for (HitResult hit : hits) {
                    if (hit.getTrackable() instanceof DepthPoint) {
                        hitPose = hit.getHitPose();
                        hitDist = hit.getDistance();
                        hitHighConf = false;
                        hitLabel = "Aprox · mueve lento";
                        break;
                    }
                }
            }

            if (hitPose != null) {
                overlay.hasHit = true;
                overlay.highConfidence = hitHighConf;
                overlay.hitDistMeters = hitDist;
                overlay.hitSource = hitLabel;
                overlay.aimScreenPt = projectWorld(hitPose.tx(), hitPose.ty(), hitPose.tz());

                if (pendingCeiling.getAndSet(false)) {
                    float refFloor = hasFloorY ? floorYMeters : (rayOy - 1.45f);
                    int estMm = Math.round((hitPose.ty() - refFloor) * 1000f);
                    measuredCeilingMm = Math.max(1800, Math.min(5000, estMm));
                    hasCeilingMeasured = true;
                    if (hitPose.ty() > rayOy + 0.25f) {
                        lockedCeilingAnchorY = hitPose.ty();
                        hasLockedCeilingAnchorY = true;
                    }
                }

                if (pendingCapture.getAndSet(false)) {
                    synchronized (lock) {
                        if (anchors.size() >= 3) {
                            Pose p1 = anchors.get(0).getPose();
                            float dP1 = (float) Math.hypot(hitPose.tx() - p1.tx(), hitPose.tz() - p1.tz());
                            if (dP1 <= 0.40f) {
                                runOnUiThread(this::finishWithSuccess);
                                return;
                            }
                        }
                        try {
                            Anchor created;
                            if (hitPlane != null) {
                                created = hitPlane.createAnchor(hitPose);
                            } else if (bestFeatureHit != null) {
                                created = bestFeatureHit.createAnchor();
                            } else {
                                created = session.createAnchor(hitPose);
                            }
                            anchors.add(created);
                            if (!hasLockedCeilingAnchorY && hitPose.ty() > rayOy + 0.25f) {
                                lockedCeilingAnchorY = hitPose.ty();
                                hasLockedCeilingAnchorY = true;
                            }
                            if (!hasLockedFloorAnchorY && hitPose.ty() < rayOy - 0.25f) {
                                lockedFloorAnchorY = hitPose.ty();
                                hasLockedFloorAnchorY = true;
                            }
                            if (!hasCeilingMeasured && hasFloorY && hitPose.ty() - floorYMeters >= 1.7f) {
                                measuredCeilingMm = Math.max(1800, Math.min(5000,
                                    Math.round((hitPose.ty() - floorYMeters) * 1000f)));
                            }
                        } catch (Exception ignored) {
                            // Evitar cierre si el plano/sesión pierde tracking en ese instante
                        }
                    }
                }
            } else {
                pendingCapture.set(false);
                pendingCeiling.set(false);
            }

            // 4) Renderizar pines/líneas 3D en OpenGL (sincronizado con cámara) + etiquetas 2D
            int anchorCount = 0;
            synchronized (lock) {
                Pose firstActivePose = null;
                Pose prevPose = null;
                for (Anchor a : anchors) {
                    if (a.getTrackingState() == TrackingState.STOPPED) continue;
                    Pose p = a.getPose();
                    if (firstActivePose == null) firstActivePose = p;
                    if (anchorCount < 128) {
                        int off = anchorCount * 3;
                        anchorRenderXyz[off] = p.tx();
                        anchorRenderXyz[off + 1] = p.ty();
                        anchorRenderXyz[off + 2] = p.tz();
                    }
                    overlay.anchorScreenPts.add(projectWorld(p.tx(), p.ty(), p.tz()));
                    if (prevPose != null) {
                        overlay.segmentMeters.add(
                            (float) Math.hypot(p.tx() - prevPose.tx(), p.tz() - prevPose.tz()));
                    }
                    prevPose = p;
                    anchorCount++;
                }

                if (prevPose != null && hitPose != null) {
                    if (anchorCount >= 3 && firstActivePose != null) {
                        float dP1 = (float) Math.hypot(hitPose.tx() - firstActivePose.tx(), hitPose.tz() - firstActivePose.tz());
                        if (dP1 <= 0.40f) {
                            overlay.snapToP1 = true;
                            overlay.liveSegmentMeters =
                                (float) Math.hypot(firstActivePose.tx() - prevPose.tx(), firstActivePose.tz() - prevPose.tz());
                        } else {
                            overlay.liveSegmentMeters =
                                (float) Math.hypot(hitPose.tx() - prevPose.tx(), hitPose.tz() - prevPose.tz());
                        }
                    } else {
                        overlay.liveSegmentMeters =
                            (float) Math.hypot(hitPose.tx() - prevPose.tx(), hitPose.tz() - prevPose.tz());
                    }
                }
            }

            anchorRenderer.draw(
                viewProjMatrix,
                anchorRenderXyz,
                anchorCount,
                hitPose != null,
                hitPose != null ? hitPose.tx() : 0f,
                hitPose != null ? hitPose.ty() : 0f,
                hitPose != null ? hitPose.tz() : 0f,
                hitHighConf,
                overlay.snapToP1
            );

            overlayView.updateState(overlay);

            // Cobertura automática 360° manos libres (12 sectores de 30°)
            int yawSec = (int) Math.floor(((Math.atan2(rayDz, rayDx) + Math.PI) / (2.0 * Math.PI)) * 12.0);
            if (yawSec >= 0 && yawSec < 12) {
                scannedYawSectors[yawSec] = true;
            }
            int coveredCount = 0;
            for (boolean b : scannedYawSectors) {
                if (b) coveredCount++;
            }
            int coveragePct = Math.round((coveredCount / 12f) * 100f);

            String hint;
            if (overlay.snapToP1) {
                hint = "¡Cerca de P1! Toca + para cerrar el plano exacto";
            } else if (coveragePct >= 83 && liveWallCount >= 3) {
                hint = "¡Sala mapeada (" + coveragePct + "%)! Toca Crear plano ✓";
            } else if (liveWallCount >= 3) {
                hint = "Gira despacio 360° (sin tocar nada) · " + coveragePct + "% · " + liveWallCount + " muros VR";
            } else if (confirmedVoxels >= 80) {
                hint = "Auto-escaneo " + coveragePct + "% · gira lento sobre las 4 paredes";
            } else {
                hint = "Gira despacio 360° sin apretar nada · IA mapeando muros";
            }
            updateHudThrottled(wallSnaps.size(), anchorCount, hint);

        } catch (CameraNotAvailableException | DeadlineExceededException ignored) {
            // Reintentar en el siguiente frame
        } catch (Throwable ignored) {
            // Evitar cierre inesperado en dispositivos ARCore gama media
        }
    }

    private int getAnchorCount() {
        synchronized (lock) {
            return anchors.size();
        }
    }

    private float[] projectWorld(float wx, float wy, float wz) {
        tmpWorld[0] = wx;
        tmpWorld[1] = wy;
        tmpWorld[2] = wz;
        tmpWorld[3] = 1f;
        Matrix.multiplyMV(tmpClip, 0, viewProjMatrix, 0, tmpWorld, 0);
        if (tmpClip[3] <= 0.05f) {
            return new float[]{-9999f, -9999f, 0f};
        }
        float ndcX = tmpClip[0] / tmpClip[3];
        float ndcY = tmpClip[1] / tmpClip[3];
        float sx = (ndcX * 0.5f + 0.5f) * viewWidth;
        float sy = (0.5f - ndcY * 0.5f) * viewHeight;
        return new float[]{sx, sy, 1f};
    }

    private void updateHudThrottled(int wallCount, int anchorCount, String hint) {
        long now = System.currentTimeMillis();
        if (now - lastHudUpdateMs < 220L) return;
        lastHudUpdateMs = now;
        final int vox = confirmedVoxels;
        final int vrWalls = liveWallCount;
        final boolean ready = vrWalls >= 3 || anchorCount >= 3 || wallCount >= 3 || vox >= 120;
        final int ceilMm = measuredCeilingMm;
        final boolean rustActive = depthSupported && voxelEngine != null && voxelEngine.isReady();
        final String aiLabel = neuralEngine != null ? neuralEngine.getStatusLabel() : "";

        runOnUiThread(() -> {
            if (rustActive) {
                statusPill.setText(aiLabel.isEmpty() ? "Auto-VR · ARCore + Rust ✓" : "Auto-VR · " + aiLabel);
            } else {
                statusPill.setText(depthSupported ? "ARCore Depth ✓" : "ARCore Planos ✓");
            }
            metricsText.setText(String.format(Locale.US,
                "%d muros VR · %d vóx · %.2fm", vrWalls, vox, ceilMm / 1000f));
            hintText.setText(hint);
            undoButton.setEnabled(anchorCount > 0);
            finishButton.setEnabled(ready);
            finishButton.setText(ready ? "Crear plano" : "Escaneando...");
            float d = getResources().getDisplayMetrics().density;
            finishButton.setBackground(roundRect(
                ready ? Color.rgb(22, 163, 74) : Color.argb(180, 30, 34, 42),
                ready ? Color.rgb(34, 197, 94) : Color.argb(80, 255, 255, 255),
                22 * d, d));
        });
    }

    private void finishWithSuccess() {
        try {
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("depthUsed", depthSupported);

            int finalCeilingMm = measuredCeilingMm;
            JSONArray voxelCorners = new JSONArray();
            JSONArray detectedOpenings = new JSONArray();
            int voxelCount = 0;

            if (voxelEngine != null && voxelEngine.isReady()) {
                File objFile = new File(getCacheDir(), "arcore_voxel_mesh.obj");
                String voxJson = voxelEngine.finalizeToJson(
                    hasFloorY, floorYMeters, measuredCeilingMm, objFile.getAbsolutePath());
                if (voxJson != null && !voxJson.isEmpty()) {
                    JSONObject vObj = new JSONObject(voxJson);
                    voxelCount = vObj.optInt("voxelCount", 0);
                    if (vObj.optBoolean("meshWritten", false) && objFile.exists()) {
                        out.put("meshObjPath", objFile.getAbsolutePath());
                    }
                    if (!hasCeilingMeasured && vObj.has("estimatedCeilingMm")) {
                        finalCeilingMm = Math.max(1800, Math.min(5000, vObj.optInt("estimatedCeilingMm", measuredCeilingMm)));
                    }
                    JSONArray vc = vObj.optJSONArray("voxelWallCornersMm");
                    if (vc != null) {
                        voxelCorners = vc;
                    }
                    JSONArray ops = vObj.optJSONArray("detectedOpenings");
                    if (ops != null) {
                        detectedOpenings = ops;
                    }
                }
            }

            out.put("ceilingHeightMm", finalCeilingMm);
            out.put("voxelCount", voxelCount);
            out.put("voxelWallCornersMm", voxelCorners);
            out.put("detectedOpenings", detectedOpenings);

            JSONArray cornersArr = new JSONArray();
            JSONArray planesArr = new JSONArray();
            int anchorCount;

            synchronized (lock) {
                anchorCount = anchors.size();
                for (Anchor a : anchors) {
                    Pose p = a.getPose();
                    JSONObject c = new JSONObject();
                    c.put("x", Math.round(p.tx() * 1000f));
                    c.put("y", Math.round(p.tz() * 1000f));
                    c.put("z", Math.round(p.ty() * 1000f));
                    cornersArr.put(c);
                }
                for (WallPlaneSnapshot w : latestWallPlanes) {
                    JSONObject wp = new JSONObject();
                    wp.put("cxMm", Math.round(w.cxMm));
                    wp.put("czMm", Math.round(w.czMm));
                    wp.put("nx", w.nx);
                    wp.put("nz", w.nz);
                    wp.put("extentXMm", Math.round(w.extentXMm));
                    wp.put("extentZMm", Math.round(w.extentZMm));
                    planesArr.put(wp);
                }
            }

            out.put("cornersMm", cornersArr);
            out.put("wallPlanes", planesArr);
            String source = anchorCount >= 3 ? "corners" : (voxelCorners.length() >= 3 ? "voxels" : "planes");
            out.put("source", source);

            Intent data = new Intent();
            data.putExtra(EXTRA_RESULT_JSON, out.toString());
            setResult(RESULT_OK, data);
            finish();
        } catch (JSONException e) {
            finishWithError("Error generando plano ARCore: " + e.getMessage(), false);
        }
    }

    /** Convierte YUV_420_888 landscape de ARCore a RGB vertical (portrait) con cero asignaciones. */
    private static void fillUprightRgbFromYuv(Image img, byte[] dstRgb, int dstW, int dstH, int rotCw) {
        int srcW = img.getWidth();
        int srcH = img.getHeight();
        Image.Plane yp = img.getPlanes()[0];
        Image.Plane up = img.getPlanes()[1];
        Image.Plane vp = img.getPlanes()[2];
        ByteBuffer yBuf = yp.getBuffer();
        ByteBuffer uBuf = up.getBuffer();
        ByteBuffer vBuf = vp.getBuffer();
        int yRow = yp.getRowStride();
        int yPix = yp.getPixelStride();
        int uRow = up.getRowStride();
        int uPix = up.getPixelStride();
        int vRow = vp.getRowStride();
        int vPix = vp.getPixelStride();
        int yCap = yBuf.capacity();
        int uCap = uBuf.capacity();
        int vCap = vBuf.capacity();

        int out = 0;
        for (int uy = 0; uy < dstH; uy++) {
            float upV = (uy + 0.5f) / dstH;
            for (int ux = 0; ux < dstW; ux++) {
                float upU = (ux + 0.5f) / dstW;
                float su = upU;
                float sv = upV;
                if (rotCw == 90) {
                    su = upV;
                    sv = 1.0f - upU;
                } else if (rotCw == 270) {
                    su = 1.0f - upV;
                    sv = upU;
                } else if (rotCw == 180) {
                    su = 1.0f - upU;
                    sv = 1.0f - upV;
                }
                int sx = Math.min(srcW - 1, Math.max(0, (int) (su * srcW)));
                int sy = Math.min(srcH - 1, Math.max(0, (int) (sv * srcH)));
                int cx = sx >> 1;
                int cy = sy >> 1;

                int yOff = sy * yRow + sx * yPix;
                int uOff = cy * uRow + cx * uPix;
                int vOff = cy * vRow + cx * vPix;
                int y = (yOff >= 0 && yOff < yCap) ? (yBuf.get(yOff) & 0xFF) : 0;
                int u = (uOff >= 0 && uOff < uCap) ? ((uBuf.get(uOff) & 0xFF) - 128) : 0;
                int v = (vOff >= 0 && vOff < vCap) ? ((vBuf.get(vOff) & 0xFF) - 128) : 0;

                int r = (int) (y + 1.370705f * v);
                int g = (int) (y - 0.337633f * u - 0.698001f * v);
                int b = (int) (y + 1.732446f * u);
                dstRgb[out++] = (byte) (r < 0 ? 0 : (r > 255 ? 255 : r));
                dstRgb[out++] = (byte) (g < 0 ? 0 : (g > 255 ? 255 : g));
                dstRgb[out++] = (byte) (b < 0 ? 0 : (b > 255 ? 255 : b));
            }
        }
    }

    private void finishWithError(String message, boolean cancelled) {
        try {
            JSONObject out = new JSONObject();
            out.put("ok", false);
            out.put("cancelled", cancelled);
            out.put("message", message);
            Intent data = new Intent();
            data.putExtra(EXTRA_RESULT_JSON, out.toString());
            setResult(RESULT_CANCELED, data);
        } catch (JSONException ignored) {}
        finish();
    }
}
