package cl.planocorte.app;

import android.opengl.GLES20;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;

/**
 * Renderizador OpenGL ES 2.0 sincronizado cuadro-a-cuadro con la cámara ARCore (cero lag 2D):
 * - Líneas sólidas 3D entre esquinas ancladas P1..Pn
 * - Línea elástica 3D desde Pn hasta el punto objetivo (o cierre verde hacia P1)
 * - Pines 3D circulares con borde oscuro + punto objetivo de confianza en tiempo real
 */
public class ARCoreAnchorRenderer {
    private static final int MAX_ANCHORS = 128;

    private static final String LINE_VS =
        "uniform mat4 u_ViewProj;\n" +
        "attribute vec3 a_Position;\n" +
        "void main() {\n" +
        "  gl_Position = u_ViewProj * vec4(a_Position, 1.0);\n" +
        "}\n";

    private static final String LINE_FS =
        "precision mediump float;\n" +
        "uniform vec4 u_Color;\n" +
        "void main() {\n" +
        "  gl_FragColor = u_Color;\n" +
        "}\n";

    private static final String POINT_VS =
        "uniform mat4 u_ViewProj;\n" +
        "uniform float u_PointSize;\n" +
        "attribute vec3 a_Position;\n" +
        "void main() {\n" +
        "  gl_Position = u_ViewProj * vec4(a_Position, 1.0);\n" +
        "  gl_PointSize = u_PointSize;\n" +
        "}\n";

    private static final String POINT_FS =
        "precision mediump float;\n" +
        "uniform vec4 u_FillColor;\n" +
        "uniform vec4 u_RingColor;\n" +
        "void main() {\n" +
        "  vec2 c = gl_PointCoord - vec2(0.5);\n" +
        "  float dist = length(c);\n" +
        "  if (dist > 0.5) discard;\n" +
        "  gl_FragColor = dist > 0.34 ? u_RingColor : u_FillColor;\n" +
        "}\n";

    private int lineProgram = 0;
    private int lineViewProjLoc = -1;
    private int lineColorLoc = -1;
    private int linePosLoc = -1;

    private int pointProgram = 0;
    private int pointViewProjLoc = -1;
    private int pointSizeLoc = -1;
    private int pointFillLoc = -1;
    private int pointRingLoc = -1;
    private int pointPosLoc = -1;

    private final FloatBuffer anchorBuffer;
    private final FloatBuffer liveLineBuffer;
    private final FloatBuffer aimPointBuffer;
    private final FloatBuffer snapRingBuffer;
    private float density = 1f;

    public ARCoreAnchorRenderer() {
        anchorBuffer = ByteBuffer.allocateDirect(MAX_ANCHORS * 3 * 4)
            .order(ByteOrder.nativeOrder())
            .asFloatBuffer();
        liveLineBuffer = ByteBuffer.allocateDirect(2 * 3 * 4)
            .order(ByteOrder.nativeOrder())
            .asFloatBuffer();
        aimPointBuffer = ByteBuffer.allocateDirect(3 * 4)
            .order(ByteOrder.nativeOrder())
            .asFloatBuffer();
        snapRingBuffer = ByteBuffer.allocateDirect(3 * 4)
            .order(ByteOrder.nativeOrder())
            .asFloatBuffer();
    }

    public void createOnGlThread(float screenDensity) {
        this.density = Math.max(1f, screenDensity);

        int lvs = compile(GLES20.GL_VERTEX_SHADER, LINE_VS);
        int lfs = compile(GLES20.GL_FRAGMENT_SHADER, LINE_FS);
        lineProgram = GLES20.glCreateProgram();
        GLES20.glAttachShader(lineProgram, lvs);
        GLES20.glAttachShader(lineProgram, lfs);
        GLES20.glLinkProgram(lineProgram);
        lineViewProjLoc = GLES20.glGetUniformLocation(lineProgram, "u_ViewProj");
        lineColorLoc = GLES20.glGetUniformLocation(lineProgram, "u_Color");
        linePosLoc = GLES20.glGetAttribLocation(lineProgram, "a_Position");

        int pvs = compile(GLES20.GL_VERTEX_SHADER, POINT_VS);
        int pfs = compile(GLES20.GL_FRAGMENT_SHADER, POINT_FS);
        pointProgram = GLES20.glCreateProgram();
        GLES20.glAttachShader(pointProgram, pvs);
        GLES20.glAttachShader(pointProgram, pfs);
        GLES20.glLinkProgram(pointProgram);
        pointViewProjLoc = GLES20.glGetUniformLocation(pointProgram, "u_ViewProj");
        pointSizeLoc = GLES20.glGetUniformLocation(pointProgram, "u_PointSize");
        pointFillLoc = GLES20.glGetUniformLocation(pointProgram, "u_FillColor");
        pointRingLoc = GLES20.glGetUniformLocation(pointProgram, "u_RingColor");
        pointPosLoc = GLES20.glGetAttribLocation(pointProgram, "a_Position");
    }

    public void draw(
        float[] viewProjMatrix,
        float[] anchorXyz,
        int anchorCount,
        boolean hasAim,
        float aimX,
        float aimY,
        float aimZ,
        boolean highConfidence,
        boolean snapToP1
    ) {
        if (lineProgram == 0 || pointProgram == 0) return;

        int count = Math.min(anchorCount, MAX_ANCHORS);
        GLES20.glDisable(GLES20.GL_DEPTH_TEST);
        GLES20.glEnable(GLES20.GL_BLEND);
        GLES20.glBlendFunc(GLES20.GL_SRC_ALPHA, GLES20.GL_ONE_MINUS_SRC_ALPHA);

        if (count > 0 && anchorXyz != null) {
            anchorBuffer.clear();
            anchorBuffer.put(anchorXyz, 0, count * 3);
            anchorBuffer.position(0);

            // 1) Líneas sólidas 3D entre esquinas P1..Pn
            if (count >= 2) {
                GLES20.glUseProgram(lineProgram);
                GLES20.glUniformMatrix4fv(lineViewProjLoc, 1, false, viewProjMatrix, 0);
                GLES20.glLineWidth(Math.min(8f, 3.0f * density));
                GLES20.glUniform4f(lineColorLoc, 1.0f, 1.0f, 1.0f, 0.96f);
                GLES20.glVertexAttribPointer(linePosLoc, 3, GLES20.GL_FLOAT, false, 0, anchorBuffer);
                GLES20.glEnableVertexAttribArray(linePosLoc);
                GLES20.glDrawArrays(GLES20.GL_LINE_STRIP, 0, count);
                GLES20.glDisableVertexAttribArray(linePosLoc);
            }

            // 2) Línea elástica 3D desde Pn hasta mira (o cierre verde hacia P1)
            if (hasAim) {
                int lastOff = (count - 1) * 3;
                float tx = snapToP1 ? anchorXyz[0] : aimX;
                float ty = snapToP1 ? anchorXyz[1] : aimY;
                float tz = snapToP1 ? anchorXyz[2] : aimZ;

                liveLineBuffer.clear();
                liveLineBuffer.put(anchorXyz[lastOff]);
                liveLineBuffer.put(anchorXyz[lastOff + 1]);
                liveLineBuffer.put(anchorXyz[lastOff + 2]);
                liveLineBuffer.put(tx);
                liveLineBuffer.put(ty);
                liveLineBuffer.put(tz);
                liveLineBuffer.position(0);

                GLES20.glUseProgram(lineProgram);
                GLES20.glUniformMatrix4fv(lineViewProjLoc, 1, false, viewProjMatrix, 0);
                GLES20.glLineWidth(Math.min(8f, (snapToP1 ? 3.5f : 2.2f) * density));
                if (snapToP1) {
                    GLES20.glUniform4f(lineColorLoc, 0.13f, 0.77f, 0.37f, 0.96f);
                } else if (highConfidence) {
                    GLES20.glUniform4f(lineColorLoc, 1.0f, 1.0f, 1.0f, 0.80f);
                } else {
                    GLES20.glUniform4f(lineColorLoc, 0.96f, 0.62f, 0.04f, 0.78f);
                }
                GLES20.glVertexAttribPointer(linePosLoc, 3, GLES20.GL_FLOAT, false, 0, liveLineBuffer);
                GLES20.glEnableVertexAttribArray(linePosLoc);
                GLES20.glDrawArrays(GLES20.GL_LINES, 0, 2);
                GLES20.glDisableVertexAttribArray(linePosLoc);
            }
        }

        // 3) Punto objetivo 3D de bloqueo de superficie (mientras apunta)
        if (hasAim && !snapToP1) {
            aimPointBuffer.clear();
            aimPointBuffer.put(aimX);
            aimPointBuffer.put(aimY);
            aimPointBuffer.put(aimZ);
            aimPointBuffer.position(0);

            GLES20.glUseProgram(pointProgram);
            GLES20.glUniformMatrix4fv(pointViewProjLoc, 1, false, viewProjMatrix, 0);
            GLES20.glUniform1f(pointSizeLoc, Math.min(34f, 11.5f * density));
            if (highConfidence) {
                GLES20.glUniform4f(pointFillLoc, 0.13f, 0.77f, 0.37f, 0.95f);
            } else {
                GLES20.glUniform4f(pointFillLoc, 0.96f, 0.62f, 0.04f, 0.95f);
            }
            GLES20.glUniform4f(pointRingLoc, 0.0f, 0.0f, 0.0f, 0.85f);
            GLES20.glVertexAttribPointer(pointPosLoc, 3, GLES20.GL_FLOAT, false, 0, aimPointBuffer);
            GLES20.glEnableVertexAttribArray(pointPosLoc);
            GLES20.glDrawArrays(GLES20.GL_POINTS, 0, 1);
            GLES20.glDisableVertexAttribArray(pointPosLoc);
        }

        // 4) Pines 3D P1..Pn (con halo verde si hay cierre hacia P1)
        if (count > 0 && anchorXyz != null) {
            GLES20.glUseProgram(pointProgram);
            GLES20.glUniformMatrix4fv(pointViewProjLoc, 1, false, viewProjMatrix, 0);

            if (snapToP1) {
                snapRingBuffer.clear();
                snapRingBuffer.put(anchorXyz[0]);
                snapRingBuffer.put(anchorXyz[1]);
                snapRingBuffer.put(anchorXyz[2]);
                snapRingBuffer.position(0);

                GLES20.glUniform1f(pointSizeLoc, Math.min(72f, 26.0f * density));
                GLES20.glUniform4f(pointFillLoc, 0.13f, 0.77f, 0.37f, 0.30f);
                GLES20.glUniform4f(pointRingLoc, 0.13f, 0.77f, 0.37f, 0.95f);
                GLES20.glVertexAttribPointer(pointPosLoc, 3, GLES20.GL_FLOAT, false, 0, snapRingBuffer);
                GLES20.glEnableVertexAttribArray(pointPosLoc);
                GLES20.glDrawArrays(GLES20.GL_POINTS, 0, 1);
                GLES20.glDisableVertexAttribArray(pointPosLoc);
            }

            anchorBuffer.position(0);
            GLES20.glUniform1f(pointSizeLoc, Math.min(54f, 17.5f * density));
            GLES20.glUniform4f(pointFillLoc, 1.0f, 1.0f, 1.0f, 1.0f);
            GLES20.glUniform4f(pointRingLoc, 0.0f, 0.0f, 0.0f, 0.88f);
            GLES20.glVertexAttribPointer(pointPosLoc, 3, GLES20.GL_FLOAT, false, 0, anchorBuffer);
            GLES20.glEnableVertexAttribArray(pointPosLoc);
            GLES20.glDrawArrays(GLES20.GL_POINTS, 0, count);
            GLES20.glDisableVertexAttribArray(pointPosLoc);
        }

        GLES20.glDisable(GLES20.GL_BLEND);
    }

    private static int compile(int type, String code) {
        int s = GLES20.glCreateShader(type);
        GLES20.glShaderSource(s, code);
        GLES20.glCompileShader(s);
        return s;
    }
}
