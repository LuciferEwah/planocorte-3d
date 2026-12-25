package cl.planocorte.app;

import java.nio.ByteBuffer;

/**
 * Puente JNI hacia el motor nativo Rust ARM64/ARMv7 (libplanocorte_ar.so).
 * Fusiona mapas de profundidad ARCore Raw Depth 16-bit en vóxeles 3D de 10 cm (200+ m²),
 * extrae paredes desde una rebanada alta (sobre muebles) y exporta una malla .OBJ.
 */
public class NativeVoxelEngine implements AutoCloseable {
    private static final boolean LOADED;

    static {
        boolean ok = false;
        try {
            System.loadLibrary("planocorte_ar");
            ok = true;
        } catch (UnsatisfiedLinkError ignored) {
            ok = false;
        }
        LOADED = ok;
    }

    public static boolean isAvailable() {
        return LOADED;
    }

    private static native long nativeCreate();
    private static native int nativeIngestDepth(
        long handle,
        ByteBuffer depthBuf,
        int depthRowStride,
        int depthPixelStride,
        ByteBuffer confBuf,
        int confRowStride,
        int confPixelStride,
        int width,
        int height,
        float fx,
        float fy,
        float cx,
        float cy,
        float[] camMatrixColMajor
    );
    private static native float[] nativeGetPreviewPoints(long handle, int maxPoints, float camX, float camZ);
    private static native float[] nativeRaycastVoxel(
        long handle,
        float ox,
        float oy,
        float oz,
        float dx,
        float dy,
        float dz
    );
    private static native int nativeIngestVerticalPlanes(long handle, float[] planesFlat);
    private static native float[] nativeGetLiveWalls(
        long handle,
        boolean hasFloorY,
        float floorY,
        int ceilingHeightMm
    );
    private static native int nativeIngestNeuralFrame(
        long handle,
        byte[] depthBytes,
        int depthRowStride,
        int depthPixelStride,
        byte[] confBytes,
        int confRowStride,
        int confPixelStride,
        int dw,
        int dh,
        float[] neuralDepth,
        int ndW,
        int ndH,
        byte[] semBytes,
        int semW,
        int semH,
        float fx,
        float fy,
        float cx,
        float cy,
        float[] camMatrixColMajor
    );
    private static native String nativeFinalizeJson(
        long handle,
        boolean hasFloorY,
        float floorY,
        int ceilingHeightMm,
        String objOutPath
    );
    private static native void nativeReset(long handle);
    private static native void nativeDestroy(long handle);

    private long handle = 0L;

    public NativeVoxelEngine() {
        if (LOADED) {
            this.handle = nativeCreate();
        }
    }

    public synchronized boolean isReady() {
        return LOADED && handle != 0L;
    }

    public synchronized int ingestDepth(
        ByteBuffer depthBuf,
        int depthRowStride,
        int depthPixelStride,
        ByteBuffer confBuf,
        int confRowStride,
        int confPixelStride,
        int width,
        int height,
        float fx,
        float fy,
        float cx,
        float cy,
        float[] camMatrixColMajor
    ) {
        if (handle == 0L || depthBuf == null || confBuf == null || camMatrixColMajor == null) {
            return 0;
        }
        if (!depthBuf.isDirect() || !confBuf.isDirect()) {
            return 0;
        }
        return nativeIngestDepth(
            handle,
            depthBuf,
            depthRowStride,
            depthPixelStride,
            confBuf,
            confRowStride,
            confPixelStride,
            width,
            height,
            fx,
            fy,
            cx,
            cy,
            camMatrixColMajor
        );
    }

    public synchronized float[] getPreviewPoints(int maxPoints, float camX, float camZ) {
        if (handle == 0L) return new float[0];
        float[] pts = nativeGetPreviewPoints(handle, maxPoints, camX, camZ);
        return pts != null ? pts : new float[0];
    }

    /** Lanza un rayo 3D DDA contra vóxeles confirmados (count >= 2). Devuelve [wx, wy, wz, dist] o null. */
    public synchronized float[] raycastVoxel(float ox, float oy, float oz, float dx, float dy, float dz) {
        if (handle == 0L) return null;
        return nativeRaycastVoxel(handle, ox, oy, oz, dx, dy, dz);
    }

    /** Inyecta planos verticales ARCore (8 floats por plano: [x1, z1, x2, z2, yMin, yMax, nx, nz]). */
    public synchronized int ingestVerticalPlanes(float[] planesFlat) {
        if (handle == 0L || planesFlat == null) return 0;
        return nativeIngestVerticalPlanes(handle, planesFlat);
    }

    /** Devuelve muros 3D VR + puertas/ventanas en vivo (7 floats por quad: [x1, z1, x2, z2, yBot, yTop, kind]). */
    public synchronized float[] getLiveWalls(boolean hasFloorY, float floorY, int ceilingHeightMm) {
        if (handle == 0L) return new float[0];
        float[] quads = nativeGetLiveWalls(handle, hasFloorY, floorY, ceilingHeightMm);
        return quads != null ? quads : new float[0];
    }

    /** Fusiona inferencia neuronal (Depth Anything V2 + SegFormer ADE20K) calibrada con ARCore. */
    public synchronized int ingestNeuralFrame(
        byte[] depthBytes,
        int depthRowStride,
        int depthPixelStride,
        byte[] confBytes,
        int confRowStride,
        int confPixelStride,
        int dw,
        int dh,
        float[] neuralDepth,
        int ndW,
        int ndH,
        byte[] semBytes,
        int semW,
        int semH,
        float fx,
        float fy,
        float cx,
        float cy,
        float[] camMatrixColMajor
    ) {
        if (handle == 0L || camMatrixColMajor == null) return 0;
        return nativeIngestNeuralFrame(
            handle,
            depthBytes,
            depthRowStride,
            depthPixelStride,
            confBytes,
            confRowStride,
            confPixelStride,
            dw,
            dh,
            neuralDepth,
            ndW,
            ndH,
            semBytes,
            semW,
            semH,
            fx,
            fy,
            cx,
            cy,
            camMatrixColMajor
        );
    }

    public synchronized String finalizeToJson(
        boolean hasFloorY,
        float floorY,
        int ceilingHeightMm,
        String objOutPath
    ) {
        if (handle == 0L) return null;
        return nativeFinalizeJson(handle, hasFloorY, floorY, ceilingHeightMm, objOutPath != null ? objOutPath : "");
    }

    public synchronized void reset() {
        if (handle != 0L) {
            nativeReset(handle);
        }
    }

    @Override
    public synchronized void close() {
        if (handle != 0L) {
            nativeDestroy(handle);
            handle = 0L;
        }
    }
}
