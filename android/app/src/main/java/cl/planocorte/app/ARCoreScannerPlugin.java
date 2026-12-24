package cl.planocorte.app;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.ar.core.ArCoreApk;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.nio.charset.StandardCharsets;
import org.json.JSONException;

/**
 * Plugin nativo Capacitor 6 para invocar el escáner Google ARCore Raw Depth + Rust 3D Voxel Mesh.
 */
@CapacitorPlugin(
    name = "ARCoreScanner",
    permissions = {
        @Permission(alias = "camera", strings = { Manifest.permission.CAMERA })
    }
)
public class ARCoreScannerPlugin extends Plugin {
    private static final long MAX_OBJ_BYTES = 8L * 1024L * 1024L;

    @PluginMethod
    public void checkAvailability(PluginCall call) {
        JSObject ret = new JSObject();
        try {
            ArCoreApk.Availability avail = ArCoreApk.getInstance().checkAvailability(getContext());
            boolean supported = avail.isSupported();
            boolean installed = avail == ArCoreApk.Availability.SUPPORTED_INSTALLED;
            ret.put("available", supported);
            ret.put("installed", installed);
            ret.put("status", avail.name());
            if (!supported) {
                ret.put("reason", "Este dispositivo Android no tiene soporte ARCore.");
            } else if (!installed) {
                ret.put("reason", "ARCore compatible (se pedirá instalar Servicios AR de Google).");
            } else {
                ret.put("reason", "ARCore 6DoF + Raw Depth + Rust 3D listo.");
            }
        } catch (Exception e) {
            ret.put("available", false);
            ret.put("installed", false);
            ret.put("reason", "No se pudo verificar ARCore: " + e.getMessage());
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void startRoomScan(PluginCall call) {
        if (getPermissionState("camera") != PermissionState.GRANTED) {
            requestPermissionForAlias("camera", call, "onCameraPermissionResult");
            return;
        }
        launchScanner(call);
    }

    @PermissionCallback
    private void onCameraPermissionResult(PluginCall call) {
        if (getPermissionState("camera") == PermissionState.GRANTED) {
            launchScanner(call);
        } else {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("cancelled", false);
            ret.put("message", "Se necesita permiso de cámara para escanear con ARCore.");
            call.resolve(ret);
        }
    }

    private void launchScanner(PluginCall call) {
        Intent intent = new Intent(getActivity(), ARCoreRoomScannerActivity.class);
        startActivityForResult(call, intent, "onRoomScanResult");
    }

    @ActivityCallback
    private void onRoomScanResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        String json = data != null ? data.getStringExtra(ARCoreRoomScannerActivity.EXTRA_RESULT_JSON) : null;
        if (json != null && !json.isEmpty()) {
            try {
                JSObject obj = new JSObject(json);
                // Leer malla .OBJ generada por Rust desde cacheDir (evita límite 1 MB de Intent Binder)
                if (obj.has("meshObjPath")) {
                    String path = obj.getString("meshObjPath");
                    obj.remove("meshObjPath");
                    if (path != null && !path.isEmpty()) {
                        File f = new File(path);
                        if (f.exists() && f.length() > 0 && f.length() <= MAX_OBJ_BYTES) {
                            String objText = readUtf8File(f);
                            if (objText != null && !objText.isEmpty()) {
                                obj.put("meshObjText", objText);
                            }
                        }
                        // Limpiar archivo temporal
                        //noinspection ResultOfMethodCallIgnored
                        f.delete();
                    }
                }
                call.resolve(obj);
                return;
            } catch (JSONException ignored) {}
        }

        JSObject ret = new JSObject();
        ret.put("ok", false);
        ret.put("cancelled", result.getResultCode() == Activity.RESULT_CANCELED);
        ret.put("message", "Escaneo ARCore finalizado sin datos.");
        call.resolve(ret);
    }

    private static String readUtf8File(File file) {
        try (FileInputStream fis = new FileInputStream(file);
             ByteArrayOutputStream bos = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = fis.read(buf)) >= 0) {
                bos.write(buf, 0, n);
            }
            return new String(bos.toByteArray(), StandardCharsets.UTF_8);
        } catch (Exception e) {
            return null;
        }
    }
}
