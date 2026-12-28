package cl.planocorte.app;

import android.opengl.GLES20;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;

/**
 * Renderizador OpenGL ES 2.0 estilo VR ("Space Setup") sin asignaciones por cuadro:
 * - Muros 3D traslúcidos piso-a-cielo (cyan) con aristas brillantes
 * - Puertas detectadas automáticamente (verde esmeralda)
 * - Ventanas detectadas automáticamente (ámbar)
 */
public class ARCoreWallMeshRenderer {
    private static final int MAX_QUADS = 96;

    private static final String VS =
        "uniform mat4 u_ViewProj;\n" +
        "attribute vec3 a_Position;\n" +
        "void main() {\n" +
        "  gl_Position = u_ViewProj * vec4(a_Position, 1.0);\n" +
        "}\n";

    private static final String FS =
        "precision mediump float;\n" +
        "uniform vec4 u_Color;\n" +
        "void main() {\n" +
        "  gl_FragColor = u_Color;\n" +
        "}\n";

    private int program = 0;
    private int viewProjLoc = -1;
    private int colorLoc = -1;
    private int posLoc = -1;

    private final Object bufLock = new Object();
    // 3 categorías (0=muro, 1=puerta, 2=ventana), cada una con triángulos (6 verts) y líneas (8 verts)
    private final FloatBuffer[] fillBuffers = new FloatBuffer[3];
    private final FloatBuffer[] edgeBuffers = new FloatBuffer[3];
    private final int[] fillCounts = new int[3];
    private final int[] edgeCounts = new int[3];
    private final float[] tmpFill = new float[MAX_QUADS * 6 * 3];
    private final float[] tmpEdge = new float[MAX_QUADS * 8 * 3];
    private float density = 1f;

    public ARCoreWallMeshRenderer() {
        for (int k = 0; k < 3; k++) {
            fillBuffers[k] = ByteBuffer.allocateDirect(MAX_QUADS * 6 * 3 * 4)
                .order(ByteOrder.nativeOrder())
                .asFloatBuffer();
            edgeBuffers[k] = ByteBuffer.allocateDirect(MAX_QUADS * 8 * 3 * 4)
                .order(ByteOrder.nativeOrder())
                .asFloatBuffer();
        }
    }

    public void createOnGlThread(float screenDensity) {
        this.density = Math.max(1f, screenDensity);
        int vs = compile(GLES20.GL_VERTEX_SHADER, VS);
        int fs = compile(GLES20.GL_FRAGMENT_SHADER, FS);
        program = GLES20.glCreateProgram();
        GLES20.glAttachShader(program, vs);
        GLES20.glAttachShader(program, fs);
        GLES20.glLinkProgram(program);

        viewProjLoc = GLES20.glGetUniformLocation(program, "u_ViewProj");
        colorLoc = GLES20.glGetUniformLocation(program, "u_Color");
        posLoc = GLES20.glGetAttribLocation(program, "a_Position");
    }

    public void updateQuads(float[] packed) {
        synchronized (bufLock) {
            for (int k = 0; k < 3; k++) {
                fillCounts[k] = 0;
                edgeCounts[k] = 0;
            }
            if (packed == null || packed.length < 7) return;

            int quadCount = Math.min(packed.length / 7, MAX_QUADS);
            for (int targetKind = 0; targetKind < 3; targetKind++) {
                int fIdx = 0;
                int eIdx = 0;
                for (int i = 0; i < quadCount; i++) {
                    int off = i * 7;
                    int kind = Math.round(packed[off + 6]);
                    if (kind != targetKind) continue;

                    float x1 = packed[off];
                    float z1 = packed[off + 1];
                    float x2 = packed[off + 2];
                    float z2 = packed[off + 3];
                    float y0 = packed[off + 4];
                    float y1 = packed[off + 5];

                    // 2 triángulos (6 vértices)
                    tmpFill[fIdx++] = x1; tmpFill[fIdx++] = y0; tmpFill[fIdx++] = z1;
                    tmpFill[fIdx++] = x2; tmpFill[fIdx++] = y0; tmpFill[fIdx++] = z2;
                    tmpFill[fIdx++] = x2; tmpFill[fIdx++] = y1; tmpFill[fIdx++] = z2;

                    tmpFill[fIdx++] = x1; tmpFill[fIdx++] = y0; tmpFill[fIdx++] = z1;
                    tmpFill[fIdx++] = x2; tmpFill[fIdx++] = y1; tmpFill[fIdx++] = z2;
                    tmpFill[fIdx++] = x1; tmpFill[fIdx++] = y1; tmpFill[fIdx++] = z1;

                    // 4 aristas (8 vértices)
                    tmpEdge[eIdx++] = x1; tmpEdge[eIdx++] = y0; tmpEdge[eIdx++] = z1;
                    tmpEdge[eIdx++] = x2; tmpEdge[eIdx++] = y0; tmpEdge[eIdx++] = z2;

                    tmpEdge[eIdx++] = x2; tmpEdge[eIdx++] = y0; tmpEdge[eIdx++] = z2;
                    tmpEdge[eIdx++] = x2; tmpEdge[eIdx++] = y1; tmpEdge[eIdx++] = z2;

                    tmpEdge[eIdx++] = x2; tmpEdge[eIdx++] = y1; tmpEdge[eIdx++] = z2;
                    tmpEdge[eIdx++] = x1; tmpEdge[eIdx++] = y1; tmpEdge[eIdx++] = z1;

                    tmpEdge[eIdx++] = x1; tmpEdge[eIdx++] = y1; tmpEdge[eIdx++] = z1;
                    tmpEdge[eIdx++] = x1; tmpEdge[eIdx++] = y0; tmpEdge[eIdx++] = z1;
                }

                if (fIdx > 0) {
                    fillBuffers[targetKind].clear();
                    fillBuffers[targetKind].put(tmpFill, 0, fIdx);
                    fillBuffers[targetKind].position(0);
                    fillCounts[targetKind] = fIdx / 3;
                }
                if (eIdx > 0) {
                    edgeBuffers[targetKind].clear();
                    edgeBuffers[targetKind].put(tmpEdge, 0, eIdx);
                    edgeBuffers[targetKind].position(0);
                    edgeCounts[targetKind] = eIdx / 3;
                }
            }
        }
    }

    public void clear() {
        synchronized (bufLock) {
            for (int k = 0; k < 3; k++) {
                fillCounts[k] = 0;
                edgeCounts[k] = 0;
            }
        }
    }

    public void draw(float[] viewProjMatrix) {
        if (program == 0) return;

        synchronized (bufLock) {
            boolean any = fillCounts[0] > 0 || fillCounts[1] > 0 || fillCounts[2] > 0;
            if (!any) return;

            GLES20.glEnable(GLES20.GL_BLEND);
            GLES20.glBlendFunc(GLES20.GL_SRC_ALPHA, GLES20.GL_ONE_MINUS_SRC_ALPHA);
            GLES20.glDisable(GLES20.GL_CULL_FACE);
            GLES20.glDepthMask(false);
            GLES20.glDisable(GLES20.GL_DEPTH_TEST);

            GLES20.glUseProgram(program);
            GLES20.glUniformMatrix4fv(viewProjLoc, 1, false, viewProjMatrix, 0);

            for (int k = 0; k < 3; k++) {
                int fc = fillCounts[k];
                int ec = edgeCounts[k];
                if (fc > 0) {
                    if (k == 0) {
                        // Muro bloqueado permanentemente: verde esmeralda translúcido
                        GLES20.glUniform4f(colorLoc, 0.13f, 0.77f, 0.37f, 0.24f);
                    } else if (k == 1) {
                        // Puerta detectada: cyan celeste para no confundir con muros bloqueados
                        GLES20.glUniform4f(colorLoc, 0.14f, 0.72f, 0.98f, 0.28f);
                    } else {
                        GLES20.glUniform4f(colorLoc, 0.96f, 0.65f, 0.10f, 0.28f);
                    }
                    fillBuffers[k].position(0);
                    GLES20.glVertexAttribPointer(posLoc, 3, GLES20.GL_FLOAT, false, 0, fillBuffers[k]);
                    GLES20.glEnableVertexAttribArray(posLoc);
                    GLES20.glDrawArrays(GLES20.GL_TRIANGLES, 0, fc);
                    GLES20.glDisableVertexAttribArray(posLoc);
                }
                if (ec > 0) {
                    GLES20.glLineWidth(Math.min(7f, (k == 0 ? 2.8f : 2.6f) * density));
                    if (k == 0) {
                        GLES20.glUniform4f(colorLoc, 0.20f, 0.94f, 0.48f, 0.96f);
                    } else if (k == 1) {
                        GLES20.glUniform4f(colorLoc, 0.35f, 0.88f, 1.0f, 0.96f);
                    } else {
                        GLES20.glUniform4f(colorLoc, 0.98f, 0.75f, 0.18f, 0.98f);
                    }
                    edgeBuffers[k].position(0);
                    GLES20.glVertexAttribPointer(posLoc, 3, GLES20.GL_FLOAT, false, 0, edgeBuffers[k]);
                    GLES20.glEnableVertexAttribArray(posLoc);
                    GLES20.glDrawArrays(GLES20.GL_LINES, 0, ec);
                    GLES20.glDisableVertexAttribArray(posLoc);
                }
            }

            GLES20.glDepthMask(true);
            GLES20.glDisable(GLES20.GL_BLEND);
        }
    }

    private static int compile(int type, String code) {
        int s = GLES20.glCreateShader(type);
        GLES20.glShaderSource(s, code);
        GLES20.glCompileShader(s);
        return s;
    }
}
