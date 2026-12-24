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
import org.json.JSONException;

/**
 * Plugin nativo Capacitor 6 para invocar el escáner Google ARCore Depth + Planos Verticales.
 */
@CapacitorPlugin(
    name = "ARCoreScanner",
    permissions = {
        @Permission(alias = "camera", strings = { Manifest.permission.CAMERA })
    }
)
public class ARCoreScannerPlugin extends Plugin {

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
                ret.put("reason", "ARCore 6DoF + Depth listo en este dispositivo.");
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
                call.resolve(new JSObject(json));
                return;
            } catch (JSONException ignored) {}
        }

        JSObject ret = new JSObject();
        ret.put("ok", false);
        ret.put("cancelled", result.getResultCode() == Activity.RESULT_CANCELED);
        ret.put("message", "Escaneo ARCore finalizado sin datos.");
        call.resolve(ret);
    }
}
