package cl.planocorte.app;

import android.opengl.GLES20;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;

/**
 * Renderizador OpenGL ES 2.0 ultrarrápido para la nube de vóxeles 3D en tiempo real.
 * Colorea suavemente por altura: esmeralda (piso) -> cyan (paredes) -> blanco (cielo).
 */
public class ARCoreVoxelMeshRenderer {
    private static final String VERTEX_SHADER =
        "uniform mat4 u_ViewProj;\n" +
        "uniform float u_FloorY;\n" +
        "attribute vec3 a_Position;\n" +
        "varying float v_HeightNorm;\n" +
        "void main() {\n" +
        "  vec4 clip = u_ViewProj * vec4(a_Position, 1.0);\n" +
        "  gl_Position = clip;\n" +
        "  gl_PointSize = clamp(22.0 / max(clip.w, 0.5), 4.0, 14.0);\n" +
        "  v_HeightNorm = clamp((a_Position.y - u_FloorY) / 2.4, 0.0, 1.0);\n" +
        "}\n";

    private static final String FRAGMENT_SHADER =
        "precision mediump float;\n" +
        "varying float v_HeightNorm;\n" +
        "void main() {\n" +
        "  vec2 c = gl_PointCoord - vec2(0.5);\n" +
        "  if (dot(c, c) > 0.25) discard;\n" +
        "  vec3 floorCol = vec3(0.06, 0.73, 0.51);\n" +
        "  vec3 wallCol  = vec3(0.22, 0.74, 0.97);\n" +
        "  vec3 ceilCol  = vec3(0.95, 0.97, 1.00);\n" +
        "  vec3 col = v_HeightNorm < 0.5\n" +
        "    ? mix(floorCol, wallCol, v_HeightNorm * 2.0)\n" +
        "    : mix(wallCol, ceilCol, (v_HeightNorm - 0.5) * 2.0);\n" +
        "  gl_FragColor = vec4(col, 0.78);\n" +
        "}\n";

    private int program = 0;
    private int viewProjUniform = -1;
    private int floorYUniform = -1;
    private int posAttrib = -1;

    private final Object bufLock = new Object();
    private FloatBuffer pointBuffer = null;
    private int pointCapacityFloats = 0;
    private int pointCount = 0;

    public void createOnGlThread() {
        int vs = compile(GLES20.GL_VERTEX_SHADER, VERTEX_SHADER);
        int fs = compile(GLES20.GL_FRAGMENT_SHADER, FRAGMENT_SHADER);
        program = GLES20.glCreateProgram();
        GLES20.glAttachShader(program, vs);
        GLES20.glAttachShader(program, fs);
        GLES20.glLinkProgram(program);

        viewProjUniform = GLES20.glGetUniformLocation(program, "u_ViewProj");
        floorYUniform = GLES20.glGetUniformLocation(program, "u_FloorY");
        posAttrib = GLES20.glGetAttribLocation(program, "a_Position");
    }

    public void updatePoints(float[] xyz) {
        if (xyz == null || xyz.length < 3) {
            synchronized (bufLock) {
                pointCount = 0;
            }
            return;
        }
        int floats = (xyz.length / 3) * 3;
        synchronized (bufLock) {
            if (pointBuffer == null || floats > pointCapacityFloats) {
                int newCap = Math.max(floats, 28000 * 3);
                pointBuffer = ByteBuffer.allocateDirect(newCap * 4)
                    .order(ByteOrder.nativeOrder())
                    .asFloatBuffer();
                pointCapacityFloats = newCap;
            }
            pointBuffer.clear();
            pointBuffer.put(xyz, 0, floats);
            pointBuffer.position(0);
            pointCount = floats / 3;
        }
    }

    public void clear() {
        synchronized (bufLock) {
            pointCount = 0;
        }
    }

    public void draw(float[] viewProjMatrix, float floorYMeters) {
        if (program == 0) return;
        synchronized (bufLock) {
            if (pointBuffer == null || pointCount == 0) return;

            GLES20.glEnable(GLES20.GL_BLEND);
            GLES20.glBlendFunc(GLES20.GL_SRC_ALPHA, GLES20.GL_ONE_MINUS_SRC_ALPHA);
            GLES20.glDisable(GLES20.GL_DEPTH_TEST);

            GLES20.glUseProgram(program);
            GLES20.glUniformMatrix4fv(viewProjUniform, 1, false, viewProjMatrix, 0);
            GLES20.glUniform1f(floorYUniform, floorYMeters);

            pointBuffer.position(0);
            GLES20.glVertexAttribPointer(posAttrib, 3, GLES20.GL_FLOAT, false, 0, pointBuffer);
            GLES20.glEnableVertexAttribArray(posAttrib);

            GLES20.glDrawArrays(GLES20.GL_POINTS, 0, pointCount);

            GLES20.glDisableVertexAttribArray(posAttrib);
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
