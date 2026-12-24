package cl.planocorte.app;

import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.opengl.GLES20;
import android.opengl.GLSurfaceView;
import android.opengl.Matrix;
import android.os.Bundle;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.Surface;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import androidx.appcompat.app.AppCompatActivity;
import com.google.ar.core.Anchor;
import com.google.ar.core.ArCoreApk;
import com.google.ar.core.Camera;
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
import java.nio.FloatBuffer;
import java.util.ArrayList;
import java.util.Collection;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.microedition.khronos.egl.EGLConfig;
import javax.microedition.khronos.opengles.GL10;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Escáner nativo de habitaciones con Google ARCore:
 * - 6DoF SLAM + ARCore Depth API (profundidad real en milímetros)
 * - Detección en vivo de planos verticales (paredes) y piso
 * - Anclajes 3D en esquinas de techo/pared/piso (inmunes a muebles)
 */
public class ARCoreRoomScannerActivity extends AppCompatActivity implements GLSurfaceView.Renderer {
    public static final String EXTRA_RESULT_JSON = "arcore_result_json";

    private GLSurfaceView surfaceView;
    private AROverlayView overlayView;
    private TextView statusPill;
    private TextView metricsText;
    private TextView hintText;
    private Button finishButton;
    private Button undoButton;

    private final ARCoreBackgroundRenderer backgroundRenderer = new ARCoreBackgroundRenderer();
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
    private int measuredCeilingMm = 2400;
    private boolean hasCeilingMeasured = false;

    private final AtomicBoolean pendingCapture = new AtomicBoolean(false);
    private final AtomicBoolean pendingUndo = new AtomicBoolean(false);
    private final AtomicBoolean pendingCeiling = new AtomicBoolean(false);
    private long lastHudUpdateMs = 0L;

    private final float[] projMatrix = new float[16];
    private final float[] viewMatrix = new float[16];
    private final float[] viewProjMatrix = new float[16];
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
        metricsText = makePillText("0 paredes · 0 pts", Color.argb(190, 12, 12, 16), Color.WHITE, d);
        LinearLayout.LayoutParams mr = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        mr.leftMargin = Math.round(6 * d);
        pillRow.addView(statusPill);
        pillRow.addView(metricsText, mr);

        hintText = makePillText(
            "Mueve lento para detectar paredes y apunta a cada esquina",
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
        dock.setPadding(pad, pad, pad, Math.round(28 * d));

        undoButton = new Button(this);
        undoButton.setText("↩");
        undoButton.setTextColor(Color.WHITE);
        undoButton.setTextSize(18f);
        undoButton.setBackground(roundRect(Color.argb(195, 12, 12, 16), Color.argb(85, 255, 255, 255), 24 * d, d));
        undoButton.setOnClickListener(v -> {
            v.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
            pendingUndo.set(true);
        });
        LinearLayout.LayoutParams smallLp = new LinearLayout.LayoutParams(Math.round(48 * d), Math.round(48 * d));
        smallLp.rightMargin = Math.round(10 * d);
        dock.addView(undoButton, smallLp);

        Button ceilingBtn = new Button(this);
        ceilingBtn.setText("Cielo");
        ceilingBtn.setAllCaps(false);
        ceilingBtn.setTextColor(Color.WHITE);
        ceilingBtn.setTextSize(12f);
        ceilingBtn.setBackground(roundRect(Color.argb(195, 12, 12, 16), Color.argb(85, 255, 255, 255), 24 * d, d));
        ceilingBtn.setOnClickListener(v -> {
            v.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
            pendingCeiling.set(true);
        });
        LinearLayout.LayoutParams ceilLp = new LinearLayout.LayoutParams(Math.round(64 * d), Math.round(48 * d));
        ceilLp.rightMargin = Math.round(12 * d);
        dock.addView(ceilingBtn, ceilLp);

        Button addBtn = new Button(this);
        addBtn.setText("+");
        addBtn.setTextColor(Color.rgb(9, 9, 11));
        addBtn.setTextSize(30f);
        addBtn.setTypeface(Typeface.DEFAULT_BOLD);
        addBtn.setBackground(roundRect(Color.WHITE, Color.argb(150, 255, 255, 255), 36 * d, d * 2));
        addBtn.setOnClickListener(v -> {
            v.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
            pendingCapture.set(true);
        });
        LinearLayout.LayoutParams addLp = new LinearLayout.LayoutParams(Math.round(70 * d), Math.round(70 * d));
        addLp.rightMargin = Math.round(12 * d);
        dock.addView(addBtn, addLp);

        finishButton = new Button(this);
        finishButton.setText("Escaneando...");
        finishButton.setAllCaps(false);
        finishButton.setTextColor(Color.WHITE);
        finishButton.setTextSize(13f);
        finishButton.setTypeface(Typeface.DEFAULT_BOLD);
        finishButton.setEnabled(false);
        finishButton.setBackground(roundRect(Color.argb(180, 30, 34, 42), Color.argb(80, 255, 255, 255), 24 * d, d));
        finishButton.setOnClickListener(v -> finishWithSuccess());
        LinearLayout.LayoutParams finLp = new LinearLayout.LayoutParams(Math.round(124 * d), Math.round(48 * d));
        dock.addView(finishButton, finLp);

        root.addView(dock, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM));

        setContentView(root);
    }

    private TextView makePillText(String text, int bg, int fg, float d) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextColor(fg);
        tv.setTextSize(11.5f);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setPadding(Math.round(10 * d), Math.round(5 * d), Math.round(10 * d), Math.round(5 * d));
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
        if (session != null) {
            session.close();
            session = null;
        }
    }

    @Override
    public void onSurfaceCreated(GL10 gl, EGLConfig config) {
        GLES20.glClearColor(0f, 0f, 0f, 1f);
        backgroundRenderer.createOnGlThread();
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

            camera.getProjectionMatrix(projMatrix, 0, 0.1f, 50.0f);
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

            // 1) Recolectar planos verticales (paredes) y piso
            Collection<Plane> allPlanes = session.getAllTrackables(Plane.class);
            List<WallPlaneSnapshot> wallSnaps = new ArrayList<>();
            AROverlayView.OverlayState overlay = new AROverlayView.OverlayState();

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
                } else if (plane.getType() == Plane.Type.VERTICAL) {
                    float ex = plane.getExtentX();
                    float ez = plane.getExtentZ();
                    if (ex * ez < 0.25f) continue;

                    // En ARCore, el eje +Y local del Plane es siempre su normal de superficie
                    float[] nAxis = pPose.getYAxis();
                    float nLen = (float) Math.hypot(nAxis[0], nAxis[2]);
                    if (nLen > 0.2f) {
                        wallSnaps.add(new WallPlaneSnapshot(
                            pPose.tx() * 1000f,
                            pPose.tz() * 1000f,
                            nAxis[0] / nLen,
                            nAxis[2] / nLen,
                            ex * 1000f,
                            ez * 1000f
                        ));
                    }

                    FloatBuffer polyBuf = plane.getPolygon();
                    int vCount = polyBuf.limit() / 2;
                    if (vCount >= 3) {
                        float[] screenPoly = new float[vCount * 2];
                        boolean anyVisible = false;
                        float[] localPt = new float[3];
                        float[] worldPt = new float[3];
                        for (int i = 0; i < vCount; i++) {
                            localPt[0] = polyBuf.get(i * 2);
                            localPt[1] = 0f;
                            localPt[2] = polyBuf.get(i * 2 + 1);
                            pPose.transformPoint(localPt, 0, worldPt, 0);
                            float[] proj = projectWorld(worldPt[0], worldPt[1], worldPt[2]);
                            screenPoly[i * 2] = proj[0];
                            screenPoly[i * 2 + 1] = proj[1];
                            if (proj[2] > 0.5f) anyVisible = true;
                        }
                        if (anyVisible) {
                            overlay.verticalPlanePolys.add(screenPoly);
                        }
                    }
                }
            }

            synchronized (lock) {
                latestWallPlanes.clear();
                latestWallPlanes.addAll(wallSnaps);
            }

            // 2) Hit-test central priorizando DepthPoint (profundidad real mm en paredes y techo)
            HitResult bestHit = null;
            String hitLabel = "";
            List<HitResult> hits = frame.hitTest(viewWidth * 0.5f, viewHeight * 0.5f);
            for (HitResult hit : hits) {
                Trackable t = hit.getTrackable();
                if (t instanceof DepthPoint) {
                    bestHit = hit;
                    hitLabel = "Depth";
                    break;
                }
            }
            if (bestHit == null) {
                for (HitResult hit : hits) {
                    Trackable t = hit.getTrackable();
                    if (t instanceof Plane) {
                        Plane p = (Plane) t;
                        if (p.isPoseInPolygon(hit.getHitPose())) {
                            bestHit = hit;
                            hitLabel = p.getType() == Plane.Type.VERTICAL ? "Pared" : "Piso";
                            break;
                        }
                    }
                }
            }
            if (bestHit == null) {
                for (HitResult hit : hits) {
                    Trackable t = hit.getTrackable();
                    if (t instanceof Point &&
                        ((Point) t).getOrientationMode() == Point.OrientationMode.ESTIMATED_SURFACE_NORMAL) {
                        bestHit = hit;
                        hitLabel = "Punto";
                        break;
                    }
                }
            }

            Pose hitPose = bestHit != null ? bestHit.getHitPose() : null;
            if (hitPose != null) {
                overlay.hasHit = true;
                overlay.hitDistMeters = bestHit.getDistance();
                overlay.hitSource = hitLabel;
                overlay.aimScreenPt = projectWorld(hitPose.tx(), hitPose.ty(), hitPose.tz());

                if (pendingCeiling.getAndSet(false)) {
                    float refFloor = hasFloorY ? floorYMeters : (camera.getPose().ty() - 1.45f);
                    int estMm = Math.round((hitPose.ty() - refFloor) * 1000f);
                    measuredCeilingMm = Math.max(1800, Math.min(5000, estMm));
                    hasCeilingMeasured = true;
                }

                if (pendingCapture.getAndSet(false)) {
                    synchronized (lock) {
                        // Si ya hay >= 3 puntos y apuntamos cerca de P1, cerramos el plano
                        if (anchors.size() >= 3) {
                            Pose p1 = anchors.get(0).getPose();
                            float dP1 = (float) Math.hypot(hitPose.tx() - p1.tx(), hitPose.tz() - p1.tz());
                            if (dP1 <= 0.40f) {
                                runOnUiThread(this::finishWithSuccess);
                                return;
                            }
                        }
                        anchors.add(bestHit.createAnchor());
                        if (!hasCeilingMeasured && hasFloorY && hitPose.ty() - floorYMeters >= 1.7f) {
                            measuredCeilingMm = Math.max(1800, Math.min(5000,
                                Math.round((hitPose.ty() - floorYMeters) * 1000f)));
                        }
                    }
                }
            } else {
                pendingCapture.set(false);
                pendingCeiling.set(false);
            }

            // 3) Proyectar puntos anclados y distancias reales en metros
            int anchorCount;
            synchronized (lock) {
                anchorCount = anchors.size();
                Pose prevPose = null;
                for (Anchor a : anchors) {
                    Pose p = a.getPose();
                    overlay.anchorScreenPts.add(projectWorld(p.tx(), p.ty(), p.tz()));
                    if (prevPose != null) {
                        overlay.segmentMeters.add(
                            (float) Math.hypot(p.tx() - prevPose.tx(), p.tz() - prevPose.tz()));
                    }
                    prevPose = p;
                }

                if (prevPose != null && hitPose != null) {
                    if (anchorCount >= 3) {
                        Pose p1 = anchors.get(0).getPose();
                        float dP1 = (float) Math.hypot(hitPose.tx() - p1.tx(), hitPose.tz() - p1.tz());
                        if (dP1 <= 0.40f) {
                            overlay.snapToP1 = true;
                            overlay.liveSegmentMeters =
                                (float) Math.hypot(p1.tx() - prevPose.tx(), p1.tz() - prevPose.tz());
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

            overlayView.updateState(overlay);

            String hint;
            if (overlay.snapToP1) {
                hint = "¡Cerca de P1! Toca + para cerrar el plano exacto";
            } else if (anchorCount >= 3) {
                hint = "Listo para crear plano o sigue marcando esquinas";
            } else if (wallSnaps.size() >= 3) {
                hint = "Paredes detectadas por ARCore · puedes Crear plano";
            } else {
                hint = "Apunta a cada esquina del techo o pared y toca +";
            }
            updateHudThrottled(wallSnaps.size(), anchorCount, hint);

        } catch (CameraNotAvailableException | NotYetAvailableException | DeadlineExceededException ignored) {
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
        if (now - lastHudUpdateMs < 200L) return;
        lastHudUpdateMs = now;
        final boolean ready = anchorCount >= 3 || wallCount >= 3;
        final int ceilMm = measuredCeilingMm;

        runOnUiThread(() -> {
            statusPill.setText(depthSupported ? "ARCore Depth ✓" : "ARCore Planos ✓");
            metricsText.setText(String.format(Locale.US,
                "%d paredes · %d pts · Cielo %.2fm", wallCount, anchorCount, ceilMm / 1000f));
            hintText.setText(hint);
            undoButton.setEnabled(anchorCount > 0);
            finishButton.setEnabled(ready);
            finishButton.setText(ready ? "Crear plano" : "Escaneando...");
            float d = getResources().getDisplayMetrics().density;
            finishButton.setBackground(roundRect(
                ready ? Color.rgb(22, 163, 74) : Color.argb(180, 30, 34, 42),
                ready ? Color.rgb(34, 197, 94) : Color.argb(80, 255, 255, 255),
                24 * d, d));
        });
    }

    private void finishWithSuccess() {
        try {
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("ceilingHeightMm", measuredCeilingMm);
            out.put("depthUsed", depthSupported);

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
            out.put("source", anchorCount >= 3 ? "corners" : "planes");

            Intent data = new Intent();
            data.putExtra(EXTRA_RESULT_JSON, out.toString());
            setResult(RESULT_OK, data);
            finish();
        } catch (JSONException e) {
            finishWithError("Error generando plano ARCore: " + e.getMessage(), false);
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
