package cl.planocorte.app;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ARCoreScannerPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
