package cl.planocorte.app;

import ai.onnxruntime.NodeInfo;
import ai.onnxruntime.OnnxTensor;
import ai.onnxruntime.OnnxValue;
import ai.onnxruntime.OrtEnvironment;
import ai.onnxruntime.OrtSession;
import ai.onnxruntime.TensorInfo;
import android.content.Context;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.FloatBuffer;
import java.util.Collections;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Motor de redes neuronales en el dispositivo (ONNX Runtime Android, 100% offline):
 * - SegFormer-B0 ADE20K (4.4 MB cuantizado): segmenta pared / piso / cielo / puerta / ventana / mueble.
 * - Depth Anything V2 Small (27.2 MB INT8): estima profundidad densa en paredes blancas lisas.
 *
 * Ambos modelos se leen desde assets/ai_models/ (empaquetados en el APK por CI),
 * con copia en filesDir y respaldo de descarga automática desde Hugging Face.
 */
public class ARCoreNeuralEngine implements AutoCloseable {
    public static final int SEM_UNKNOWN = 0;
    public static final int SEM_WALL = 1;
    public static final int SEM_FLOOR = 2;
    public static final int SEM_CEILING = 3;
    public static final int SEM_DOOR = 4;
    public static final int SEM_WINDOW = 5;
    public static final int SEM_OBSTACLE = 6;

    private static final String SEG_ASSET = "ai_models/segformer_b0_ade_q.onnx";
    private static final String SEG_FILE = "segformer_b0_ade_q.onnx";
    private static final String SEG_URL =
        "https://huggingface.co/Xenova/segformer-b0-finetuned-ade-512-512/resolve/main/onnx/model_quantized.onnx";

    private static final String DEPTH_ASSET = "ai_models/depth_anything_v2_metric_indoor_q.onnx";
    private static final String DEPTH_FILE = "depth_anything_v2_metric_indoor_q.onnx";
    private static final String DEPTH_URL =
        "https://huggingface.co/Rishabh12j/depth-anything-v2-metric-indoor-small-ONNX/resolve/main/onnx/model_quantized.onnx";
    private static final boolean DEPTH_IS_METRIC = true;

    private static final float[] MEAN = new float[]{0.485f, 0.456f, 0.406f};
    private static final float[] STD = new float[]{0.229f, 0.224f, 0.225f};

    public static class NeuralResult {
        public final float[] depthSensorUv; // null si depth no corrió (en metros inversos 1/z si es métrico)
        public final int ndW;
        public final int ndH;
        public final byte[] semSensorUv;    // null si seg no corrió
        public final int semW;
        public final int semH;
        public final float centerDepthMeters;

        NeuralResult(float[] depthSensorUv, int ndW, int ndH, byte[] semSensorUv, int semW, int semH, float centerDepthMeters) {
            this.depthSensorUv = depthSensorUv;
            this.ndW = ndW;
            this.ndH = ndH;
            this.semSensorUv = semSensorUv;
            this.semW = semW;
            this.semH = semH;
            this.centerDepthMeters = centerDepthMeters;
        }
    }

    private final Context appContext;
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private volatile boolean segReady = false;
    private volatile boolean depthReady = false;
    private volatile String statusLabel = "Cargando IA...";

    private OrtEnvironment env;
    private OrtSession segSession;
    private String segInputName = "pixel_values";
    private int segW = 256;
    private int segH = 256;

    private OrtSession depthSession;
    private String depthInputName = "pixel_values";
    private int depthW = 224;
    private int depthH = 224;

    private float[] segInputBuf = null;
    private float[] depthInputBuf = null;

    public ARCoreNeuralEngine(Context context) {
        this.appContext = context.getApplicationContext();
    }

    public boolean isReady() {
        return !closed.get() && (segReady || depthReady);
    }

    public String getStatusLabel() {
        return statusLabel;
    }

    /** Inicializa los modelos ONNX en segundo plano (sin bloquear cámara ni OpenGL). */
    public void startAsyncInit() {
        Thread t = new Thread(() -> {
            try {
                env = OrtEnvironment.getEnvironment();
                int cores = Runtime.getRuntime().availableProcessors();
                int threads = Math.min(4, Math.max(2, cores / 2));

                File modelDir = new File(appContext.getFilesDir(), "ai_models");
                if (!modelDir.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    modelDir.mkdirs();
                }

                // 1) SegFormer-B0 ADE20K (4.4 MB -> carga casi instantánea)
                File segF = ensureModelFile(modelDir, SEG_FILE, SEG_ASSET, SEG_URL, 1_000_000L);
                if (segF != null && !closed.get()) {
                    try {
                        OrtSession.SessionOptions opts = new OrtSession.SessionOptions();
                        opts.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT);
                        opts.setIntraOpNumThreads(threads);
                        OrtSession s = env.createSession(segF.getAbsolutePath(), opts);
                        int[] dims = resolveInputDims(s, 256, 256);
                        segInputName = resolveInputName(s, "pixel_values");
                        segH = dims[0];
                        segW = dims[1];
                        segInputBuf = new float[3 * segH * segW];
                        segSession = s;
                        segReady = true;
                        statusLabel = "CNN Seg ✓";
                    } catch (Throwable ignored) {
                        segReady = false;
                    }
                }

                // 2) Depth Anything V2 Small INT8 (27.2 MB)
                File depthF = ensureModelFile(modelDir, DEPTH_FILE, DEPTH_ASSET, DEPTH_URL, 5_000_000L);
                if (depthF != null && !closed.get()) {
                    try {
                        OrtSession.SessionOptions opts = new OrtSession.SessionOptions();
                        opts.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT);
                        opts.setIntraOpNumThreads(threads);
                        OrtSession s = env.createSession(depthF.getAbsolutePath(), opts);
                        int[] dims = resolveInputDims(s, 224, 224);
                        depthInputName = resolveInputName(s, "pixel_values");
                        depthH = dims[0];
                        depthW = dims[1];
                        depthInputBuf = new float[3 * depthH * depthW];
                        depthSession = s;
                        depthReady = true;
                    } catch (Throwable ignored) {
                        depthReady = false;
                    }
                }

                if (closed.get()) {
                    close();
                    return;
                }
                if (segReady && depthReady) {
                    statusLabel = "CNN Depth + Seg ✓";
                } else if (segReady) {
                    statusLabel = "CNN Seg ✓";
                } else if (depthReady) {
                    statusLabel = "CNN Depth ✓";
                } else {
                    statusLabel = "Solo ARCore";
                }
            } catch (Throwable tErr) {
                statusLabel = "Solo ARCore";
            }
        }, "PlanoCorte-ONNX-Init");
        t.setPriority(Thread.NORM_PRIORITY - 1);
        t.start();
    }

    /**
     * Ejecuta inferencia sobre un cuadro RGB vertical (portrait) y des-rota las salidas
     * 90° CCW de vuelta a orientación UV del sensor ARCore para alinear con intrínsecos.
     */
    public NeuralResult runInference(byte[] uprightRgb, int rgbW, int rgbH, int sensorRotationCw) {
        if (closed.get() || env == null || uprightRgb == null || rgbW <= 0 || rgbH <= 0) {
            return null;
        }
        if (uprightRgb.length < rgbW * rgbH * 3) {
            return null;
        }

        byte[] semOut = null;
        int outSemW = 0;
        int outSemH = 0;
        if (segReady && segSession != null) {
            try {
                fillNchwTensor(uprightRgb, rgbW, rgbH, segInputBuf, segW, segH);
                try (OnnxTensor inp = OnnxTensor.createTensor(
                        env, FloatBuffer.wrap(segInputBuf), new long[]{1, 3, segH, segW});
                     OrtSession.Result res = segSession.run(Collections.singletonMap(segInputName, inp))) {
                    OnnxValue v0 = res.get(0);
                    if (v0 instanceof OnnxTensor) {
                        OnnxTensor ot = (OnnxTensor) v0;
                        long[] shape = ot.getInfo().getShape();
                        FloatBuffer fb = ot.getFloatBuffer();
                        if (shape.length == 4) {
                            int numCls = (int) shape[1];
                            int oh = (int) shape[2];
                            int ow = (int) shape[3];
                            int plane = oh * ow;
                            if (numCls > 1 && plane > 0 && fb.remaining() >= numCls * plane) {
                                byte[] uprightCls = new byte[plane];
                                int basePos = fb.position();
                                for (int p = 0; p < plane; p++) {
                                    int bestC = 0;
                                    float bestVal = Float.NEGATIVE_INFINITY;
                                    for (int c = 0; c < numCls; c++) {
                                        float val = fb.get(basePos + c * plane + p);
                                        if (val > bestVal) {
                                            bestVal = val;
                                            bestC = c;
                                        }
                                    }
                                    uprightCls[p] = (byte) mapAde20kToSemantic(bestC);
                                }
                                // Des-rotar mapa semántico de vuelta a UV del sensor ARCore
                                outSemW = (sensorRotationCw == 90 || sensorRotationCw == 270) ? oh : ow;
                                outSemH = (sensorRotationCw == 90 || sensorRotationCw == 270) ? ow : oh;
                                semOut = unrotateByteMap(uprightCls, ow, oh, outSemW, outSemH, sensorRotationCw);
                            }
                        }
                    }
                }
            } catch (Throwable ignored) {
                semOut = null;
            }
        }

        float[] depthOut = null;
        int outNdW = 0;
        int outNdH = 0;
        float centerDepthM = 0f;
        if (depthReady && depthSession != null) {
            try {
                fillNchwTensor(uprightRgb, rgbW, rgbH, depthInputBuf, depthW, depthH);
                try (OnnxTensor inp = OnnxTensor.createTensor(
                        env, FloatBuffer.wrap(depthInputBuf), new long[]{1, 3, depthH, depthW});
                     OrtSession.Result res = depthSession.run(Collections.singletonMap(depthInputName, inp))) {
                    OnnxValue v0 = res.get(0);
                    if (v0 instanceof OnnxTensor) {
                        OnnxTensor ot = (OnnxTensor) v0;
                        long[] shape = ot.getInfo().getShape();
                        FloatBuffer fb = ot.getFloatBuffer();
                        int oh = 0;
                        int ow = 0;
                        if (shape.length == 3) {
                            oh = (int) shape[1];
                            ow = (int) shape[2];
                        } else if (shape.length == 4) {
                            oh = (int) shape[2];
                            ow = (int) shape[3];
                        }
                        if (oh > 0 && ow > 0 && fb.remaining() >= oh * ow) {
                            float[] uprightDepth = new float[oh * ow];
                            fb.get(uprightDepth, 0, oh * ow);
                            if (DEPTH_IS_METRIC) {
                                // Extraer mediana central métrica (metros) y convertir a metros inversos 1/z para Rust
                                float[] patch = new float[25];
                                int pCount = 0;
                                int cx = ow / 2;
                                int cy = Math.round(oh * 0.44f);
                                for (int dy = -2; dy <= 2; dy++) {
                                    for (int dx = -2; dx <= 2; dx++) {
                                        int px = Math.max(0, Math.min(ow - 1, cx + dx));
                                        int py = Math.max(0, Math.min(oh - 1, cy + dy));
                                        float val = uprightDepth[py * ow + px];
                                        if (Float.isFinite(val) && val >= 0.25f && val <= 12.0f) {
                                            patch[pCount++] = val;
                                        }
                                    }
                                }
                                if (pCount > 0) {
                                    java.util.Arrays.sort(patch, 0, pCount);
                                    centerDepthM = patch[pCount / 2];
                                }
                                for (int k = 0; k < uprightDepth.length; k++) {
                                    float z = uprightDepth[k];
                                    if (Float.isFinite(z) && z >= 0.2f) {
                                        float zClamped = Math.max(0.25f, Math.min(12.0f, z));
                                        uprightDepth[k] = 1.0f / zClamped;
                                    } else {
                                        uprightDepth[k] = Float.NaN;
                                    }
                                }
                            }
                            // Redimensionar/des-rotar a resolución ágil <= 128 px para fusión rápida en Rust
                            int targetW = (sensorRotationCw == 90 || sensorRotationCw == 270) ? Math.min(128, oh) : Math.min(128, ow);
                            int targetH = (sensorRotationCw == 90 || sensorRotationCw == 270) ? Math.min(128, ow) : Math.min(128, oh);
                            outNdW = targetW;
                            outNdH = targetH;
                            depthOut = unrotateFloatMap(uprightDepth, ow, oh, outNdW, outNdH, sensorRotationCw);
                        }
                    }
                }
            } catch (Throwable ignored) {
                depthOut = null;
            }
        }

        if (semOut == null && depthOut == null) return null;
        return new NeuralResult(depthOut, outNdW, outNdH, semOut, outSemW, outSemH, centerDepthM);
    }

    private static int mapAde20kToSemantic(int cls) {
        switch (cls) {
            case 0: return SEM_WALL;
            case 3: return SEM_FLOOR;
            case 5: return SEM_CEILING;
            case 14: return SEM_DOOR;
            case 8: return SEM_WINDOW;
            default: return SEM_OBSTACLE;
        }
    }

    private static void fillNchwTensor(byte[] srcRgb, int srcW, int srcH, float[] dst, int dstW, int dstH) {
        int plane = dstW * dstH;
        for (int y = 0; y < dstH; y++) {
            int sy = Math.min(srcH - 1, (y * srcH) / dstH);
            int srcRow = sy * srcW * 3;
            int dstRow = y * dstW;
            for (int x = 0; x < dstW; x++) {
                int sx = Math.min(srcW - 1, (x * srcW) / dstW);
                int sOff = srcRow + sx * 3;
                float r = ((srcRgb[sOff] & 0xFF) / 255.0f - MEAN[0]) / STD[0];
                float g = ((srcRgb[sOff + 1] & 0xFF) / 255.0f - MEAN[1]) / STD[1];
                float b = ((srcRgb[sOff + 2] & 0xFF) / 255.0f - MEAN[2]) / STD[2];
                int dOff = dstRow + x;
                dst[dOff] = r;
                dst[plane + dOff] = g;
                dst[plane * 2 + dOff] = b;
            }
        }
    }

    private static byte[] unrotateByteMap(byte[] src, int sw, int sh, int dw, int dh, int rotCw) {
        byte[] dst = new byte[dw * dh];
        for (int sy = 0; sy < dh; sy++) {
            float sv = (sy + 0.5f) / dh;
            for (int sx = 0; sx < dw; sx++) {
                float su = (sx + 0.5f) / dw;
                float upU = su;
                float upV = sv;
                if (rotCw == 90) {
                    upU = 1.0f - sv;
                    upV = su;
                } else if (rotCw == 270) {
                    upU = sv;
                    upV = 1.0f - su;
                } else if (rotCw == 180) {
                    upU = 1.0f - su;
                    upV = 1.0f - sv;
                }
                int ux = Math.min(sw - 1, Math.max(0, (int) (upU * sw)));
                int uy = Math.min(sh - 1, Math.max(0, (int) (upV * sh)));
                dst[sy * dw + sx] = src[uy * sw + ux];
            }
        }
        return dst;
    }

    private static float[] unrotateFloatMap(float[] src, int sw, int sh, int dw, int dh, int rotCw) {
        float[] dst = new float[dw * dh];
        for (int sy = 0; sy < dh; sy++) {
            float sv = (sy + 0.5f) / dh;
            for (int sx = 0; sx < dw; sx++) {
                float su = (sx + 0.5f) / dw;
                float upU = su;
                float upV = sv;
                if (rotCw == 90) {
                    upU = 1.0f - sv;
                    upV = su;
                } else if (rotCw == 270) {
                    upU = sv;
                    upV = 1.0f - su;
                } else if (rotCw == 180) {
                    upU = 1.0f - su;
                    upV = 1.0f - sv;
                }
                int ux = Math.min(sw - 1, Math.max(0, (int) (upU * sw)));
                int uy = Math.min(sh - 1, Math.max(0, (int) (upV * sh)));
                dst[sy * dw + sx] = src[uy * sw + ux];
            }
        }
        return dst;
    }

    private static String resolveInputName(OrtSession session, String fallback) {
        try {
            Map<String, NodeInfo> map = session.getInputInfo();
            if (map != null && !map.isEmpty()) {
                return map.keySet().iterator().next();
            }
        } catch (Throwable ignored) {}
        return fallback;
    }

    private static int[] resolveInputDims(OrtSession session, int defaultH, int defaultW) {
        try {
            Map<String, NodeInfo> map = session.getInputInfo();
            if (map != null && !map.isEmpty()) {
                NodeInfo ni = map.values().iterator().next();
                if (ni.getInfo() instanceof TensorInfo) {
                    long[] shape = ((TensorInfo) ni.getInfo()).getShape();
                    if (shape.length == 4) {
                        int h = shape[2] > 0 ? (int) shape[2] : defaultH;
                        int w = shape[3] > 0 ? (int) shape[3] : defaultW;
                        return new int[]{Math.min(518, Math.max(128, h)), Math.min(518, Math.max(128, w))};
                    }
                }
            }
        } catch (Throwable ignored) {}
        return new int[]{defaultH, defaultW};
    }

    private File ensureModelFile(File dir, String fileName, String assetPath, String urlStr, long minBytes) {
        File out = new File(dir, fileName);
        if (out.exists() && out.length() >= minBytes) {
            return out;
        }
        // 1) Copiar desde assets del APK (100% offline desde el primer inicio)
        try (InputStream in = appContext.getAssets().open(assetPath)) {
            File tmp = new File(dir, fileName + ".tmp");
            try (FileOutputStream fos = new FileOutputStream(tmp)) {
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) >= 0) {
                    fos.write(buf, 0, n);
                }
            }
            if (tmp.length() >= minBytes && tmp.renameTo(out)) {
                return out;
            }
            //noinspection ResultOfMethodCallIgnored
            tmp.delete();
        } catch (Throwable ignored) {
            // Si no venía en assets, intentar descarga de respaldo
        }
        // 2) Respaldo de descarga desde Hugging Face
        try {
            URL url = new URL(urlStr);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(15_000);
            conn.setReadTimeout(60_000);
            conn.setInstanceFollowRedirects(true);
            if (conn.getResponseCode() >= 200 && conn.getResponseCode() < 300) {
                File tmp = new File(dir, fileName + ".tmp");
                try (InputStream in = conn.getInputStream();
                     FileOutputStream fos = new FileOutputStream(tmp)) {
                    byte[] buf = new byte[16384];
                    int n;
                    while ((n = in.read(buf)) >= 0) {
                        fos.write(buf, 0, n);
                    }
                }
                if (tmp.length() >= minBytes && tmp.renameTo(out)) {
                    return out;
                }
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            }
        } catch (Throwable ignored) {}
        return out.exists() && out.length() >= minBytes ? out : null;
    }

    @Override
    public void close() {
        closed.set(true);
        segReady = false;
        depthReady = false;
        try {
            if (segSession != null) {
                segSession.close();
                segSession = null;
            }
        } catch (Throwable ignored) {}
        try {
            if (depthSession != null) {
                depthSession.close();
                depthSession = null;
            }
        } catch (Throwable ignored) {}
    }
}
