package cl.planocorte.app;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.DashPathEffect;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.view.View;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Capa gráfica 2D de alta fluidez sobre el stream ARCore:
 * - Polígonos cyan translúcidos de planos verticales (paredes) detectados por ARCore
 * - Puntos 6DoF anclados P1..Pn con medidas reales en metros
 * - Retícula Measure-3D verde al enganchar profundidad real o pared
 */
public class AROverlayView extends View {
    public static class WallLabel {
        public final float x;
        public final float y;
        public final String text;
        public final int kind; // 0 = wall, 1 = door, 2 = window

        public WallLabel(float x, float y, String text, int kind) {
            this.x = x;
            this.y = y;
            this.text = text;
            this.kind = kind;
        }
    }

    public static class OverlayState {
        public final List<float[]> verticalPlanePolys = new ArrayList<>();
        public final List<WallLabel> vrWallLabels = new ArrayList<>();
        public final List<float[]> minimapWalls = new ArrayList<>();
        public float camX = 0f;
        public float camZ = 0f;
        public float camDirX = 0f;
        public float camDirZ = -1f;
        public boolean hasCamPose = false;
        public final List<float[]> anchorScreenPts = new ArrayList<>();
        public final List<Float> segmentMeters = new ArrayList<>();
        public float[] aimScreenPt = null;
        public float liveSegmentMeters = 0f;
        public boolean snapToP1 = false;
        public boolean hasHit = false;
        public boolean highConfidence = false;
        public float hitDistMeters = 0f;
        public String hitSource = "";
    }

    private volatile OverlayState state = new OverlayState();

    private final Paint planeFillPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint planeStrokePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint wallLinePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint dashedLinePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint snapLinePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint anchorFillPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint anchorStrokePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint pillBgPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint pillGreenPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint pillAmberPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint textPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint labelPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint reticlePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Path tmpPath = new Path();
    private final RectF tmpRect = new RectF();

    public AROverlayView(Context context) {
        super(context);
        float d = context.getResources().getDisplayMetrics().density;

        planeFillPaint.setColor(Color.argb(46, 56, 189, 248));
        planeFillPaint.setStyle(Paint.Style.FILL);

        planeStrokePaint.setColor(Color.argb(190, 56, 189, 248));
        planeStrokePaint.setStyle(Paint.Style.STROKE);
        planeStrokePaint.setStrokeWidth(1.8f * d);

        wallLinePaint.setColor(Color.WHITE);
        wallLinePaint.setStyle(Paint.Style.STROKE);
        wallLinePaint.setStrokeWidth(2.8f * d);
        wallLinePaint.setStrokeCap(Paint.Cap.ROUND);

        dashedLinePaint.setColor(Color.argb(210, 255, 255, 255));
        dashedLinePaint.setStyle(Paint.Style.STROKE);
        dashedLinePaint.setStrokeWidth(2.2f * d);
        dashedLinePaint.setPathEffect(new DashPathEffect(new float[]{8f * d, 6f * d}, 0f));

        snapLinePaint.setColor(Color.rgb(34, 197, 94));
        snapLinePaint.setStyle(Paint.Style.STROKE);
        snapLinePaint.setStrokeWidth(3.2f * d);

        anchorFillPaint.setColor(Color.WHITE);
        anchorFillPaint.setStyle(Paint.Style.FILL);

        anchorStrokePaint.setColor(Color.argb(200, 0, 0, 0));
        anchorStrokePaint.setStyle(Paint.Style.STROKE);
        anchorStrokePaint.setStrokeWidth(2f * d);

        pillBgPaint.setColor(Color.argb(195, 10, 12, 16));
        pillBgPaint.setStyle(Paint.Style.FILL);

        pillGreenPaint.setColor(Color.argb(230, 22, 163, 74));
        pillGreenPaint.setStyle(Paint.Style.FILL);

        pillAmberPaint.setColor(Color.argb(230, 217, 119, 6));
        pillAmberPaint.setStyle(Paint.Style.FILL);

        textPaint.setColor(Color.WHITE);
        textPaint.setTextSize(12f * d);
        textPaint.setTextAlign(Paint.Align.CENTER);
        textPaint.setFakeBoldText(true);

        labelPaint.setColor(Color.WHITE);
        labelPaint.setTextSize(11f * d);
        labelPaint.setTextAlign(Paint.Align.CENTER);
        labelPaint.setFakeBoldText(true);

        reticlePaint.setStyle(Paint.Style.STROKE);
        reticlePaint.setStrokeWidth(2.2f * d);
    }

    public void updateState(OverlayState next) {
        this.state = next;
        postInvalidate();
    }

    @Override
    protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);
        OverlayState s = this.state;
        float d = getResources().getDisplayMetrics().density;

        // 1) Planos verticales (paredes) detectados por ARCore
        for (float[] poly : s.verticalPlanePolys) {
            if (poly == null || poly.length < 6) continue;
            tmpPath.reset();
            tmpPath.moveTo(poly[0], poly[1]);
            for (int i = 2; i < poly.length; i += 2) {
                tmpPath.lineTo(poly[i], poly[i + 1]);
            }
            tmpPath.close();
            canvas.drawPath(tmpPath, planeFillPaint);
            canvas.drawPath(tmpPath, planeStrokePaint);
        }

        // 1b) Etiquetas flotantes sobre muros verdes bloqueados + puertas/ventanas detectadas
        for (WallLabel wl : s.vrWallLabels) {
            if (wl.kind == 0) {
                drawPill(canvas, wl.x, wl.y, wl.text, 1, d); // Verde = muro bloqueado
            } else if (wl.kind == 2) {
                drawPill(canvas, wl.x, wl.y, wl.text, 2, d); // Ámbar = ventana
            } else {
                drawPill(canvas, wl.x, wl.y, wl.text, 0, d); // Oscuro = puerta
            }
        }

        // 2) Etiquetas 2D de medidas (las líneas 3D se dibujan en OpenGL con cero lag)
        int count = s.anchorScreenPts.size();
        for (int i = 1; i < count; i++) {
            float[] a = s.anchorScreenPts.get(i - 1);
            float[] b = s.anchorScreenPts.get(i);
            if (a[2] > 0.5f && b[2] > 0.5f && i - 1 < s.segmentMeters.size()) {
                float m = s.segmentMeters.get(i - 1);
                drawPill(canvas, (a[0] + b[0]) * 0.5f, (a[1] + b[1]) * 0.5f,
                    String.format(Locale.US, "%.2f m", m), false, d);
            }
        }

        // 3) Medida elástica flotante desde la última esquina hasta la mira actual
        if (count >= 1 && s.aimScreenPt != null && s.aimScreenPt[2] > 0.5f) {
            float[] last = s.anchorScreenPts.get(count - 1);
            float[] target = s.snapToP1 ? s.anchorScreenPts.get(0) : s.aimScreenPt;
            if (last[2] > 0.5f && target[2] > 0.5f) {
                drawPill(canvas, (last[0] + target[0]) * 0.5f, (last[1] + target[1]) * 0.5f,
                    String.format(Locale.US, "%.2f m", s.liveSegmentMeters), s.snapToP1, d);
            }
        }

        // 4) Etiquetas P1..Pn flotando sobre los pines 3D OpenGL (cero desfase al girar)
        for (int i = 0; i < count; i++) {
            float[] pt = s.anchorScreenPts.get(i);
            if (pt[2] <= 0.5f) continue;
            canvas.drawText("P" + (i + 1), pt[0], pt[1] - 14f * d, labelPaint);
        }

        // 5) Retícula central estilo Measure 3D (verde=preciso, ámbar=aprox, blanco=sin impacto)
        float cx = getWidth() * 0.5f;
        float cy = getHeight() * 0.5f;
        int retColor;
        if (s.snapToP1 || (s.hasHit && s.highConfidence)) {
            retColor = Color.rgb(34, 197, 94);
        } else if (s.hasHit) {
            retColor = Color.rgb(245, 158, 11);
        } else {
            retColor = Color.argb(220, 255, 255, 255);
        }
        reticlePaint.setColor(retColor);
        float r = (s.snapToP1 ? 24f : 20f) * d;
        canvas.drawCircle(cx, cy, r, reticlePaint);
        canvas.drawLine(cx - r - 8f * d, cy, cx - r + 4f * d, cy, reticlePaint);
        canvas.drawLine(cx + r - 4f * d, cy, cx + r + 8f * d, cy, reticlePaint);
        canvas.drawLine(cx, cy - r - 8f * d, cx, cy - r + 4f * d, reticlePaint);
        canvas.drawLine(cx, cy + r - 4f * d, cx, cy + r + 8f * d, reticlePaint);

        anchorFillPaint.setColor(retColor);
        canvas.drawCircle(cx, cy, 3f * d, anchorFillPaint);

        String readout;
        if (s.snapToP1) {
            readout = "Cerrar en P1";
        } else if (s.hasHit) {
            readout = String.format(Locale.US, "%.2f m · %s", s.hitDistMeters, s.hitSource);
        } else {
            readout = "Apunta a una pared o esquina";
        }
        drawPill(canvas, cx, cy + r + 20f * d, readout, s.snapToP1, d);

        // 6) Minimapa 2D en tiempo real mostrando los muros verdes ya bloqueados + tu posición
        if (s.hasCamPose) {
            drawRealtimeMinimap(canvas, s, d);
        }
    }

    private void drawRealtimeMinimap(Canvas canvas, OverlayState s, float d) {
        float boxSize = 114f * d;
        float right = getWidth() - 14f * d;
        float left = right - boxSize;
        float top = 86f * d;
        float bottom = top + boxSize;
        if (left < 10f * d || bottom > getHeight() - 110f * d) return;

        tmpRect.set(left, top, right, bottom);
        canvas.drawRoundRect(tmpRect, 14f * d, 14f * d, pillBgPaint);
        planeStrokePaint.setColor(Color.argb(120, 74, 222, 128));
        planeStrokePaint.setStrokeWidth(1.2f * d);
        canvas.drawRoundRect(tmpRect, 14f * d, 14f * d, planeStrokePaint);

        float minX = s.camX - 1.5f;
        float maxX = s.camX + 1.5f;
        float minZ = s.camZ - 1.5f;
        float maxZ = s.camZ + 1.5f;
        for (float[] w : s.minimapWalls) {
            if (w == null || w.length < 4) continue;
            minX = Math.min(minX, Math.min(w[0], w[2]));
            maxX = Math.max(maxX, Math.max(w[0], w[2]));
            minZ = Math.min(minZ, Math.min(w[1], w[3]));
            maxZ = Math.max(maxZ, Math.max(w[1], w[3]));
        }
        float span = Math.max(Math.max(maxX - minX, maxZ - minZ), 2.5f);
        float pad = 12f * d;
        float inner = boxSize - pad * 2f - 12f * d;
        float scale = inner / span;
        float midX = (minX + maxX) * 0.5f;
        float midZ = (minZ + maxZ) * 0.5f;
        float cx = (left + right) * 0.5f;
        float cy = top + pad + inner * 0.5f;

        snapLinePaint.setStrokeWidth(3.0f * d);
        snapLinePaint.setColor(Color.rgb(34, 197, 94));
        for (float[] w : s.minimapWalls) {
            if (w == null || w.length < 4) continue;
            float x1 = cx + (w[0] - midX) * scale;
            float y1 = cy + (w[1] - midZ) * scale;
            float x2 = cx + (w[2] - midX) * scale;
            float y2 = cy + (w[3] - midZ) * scale;
            canvas.drawLine(x1, y1, x2, y2, snapLinePaint);
        }

        // Tu posición y dirección de mirada
        float ux = cx + (s.camX - midX) * scale;
        float uy = cy + (s.camZ - midZ) * scale;
        float dirLen = (float) Math.hypot(s.camDirX, s.camDirZ);
        if (dirLen > 0.05f) {
            float dx = (s.camDirX / dirLen) * 12f * d;
            float dy = (s.camDirZ / dirLen) * 12f * d;
            planeStrokePaint.setColor(Color.rgb(56, 189, 248));
            planeStrokePaint.setStrokeWidth(2.0f * d);
            canvas.drawLine(ux, uy, ux + dx, uy + dy, planeStrokePaint);
        }
        anchorFillPaint.setColor(Color.WHITE);
        canvas.drawCircle(ux, uy, 3.6f * d, anchorFillPaint);

        labelPaint.setColor(Color.rgb(134, 239, 172));
        labelPaint.setTextSize(9.5f * d);
        canvas.drawText(s.minimapWalls.size() + " muros ✓", cx, bottom - 6f * d, labelPaint);
        labelPaint.setColor(Color.WHITE);
        labelPaint.setTextSize(11f * d);
    }

    private void drawPill(Canvas canvas, float cx, float cy, String text, boolean green, float d) {
        drawPill(canvas, cx, cy, text, green ? 1 : 0, d);
    }

    private void drawPill(Canvas canvas, float cx, float cy, String text, int style, float d) {
        float w = textPaint.measureText(text) + 16f * d;
        float h = 22f * d;
        tmpRect.set(cx - w * 0.5f, cy - h * 0.5f, cx + w * 0.5f, cy + h * 0.5f);
        Paint bg = style == 1 ? pillGreenPaint : (style == 2 ? pillAmberPaint : pillBgPaint);
        canvas.drawRoundRect(tmpRect, h * 0.5f, h * 0.5f, bg);
        Paint.FontMetrics fm = textPaint.getFontMetrics();
        float textY = cy - (fm.ascent + fm.descent) * 0.5f;
        canvas.drawText(text, cx, textY, textPaint);
    }
}
