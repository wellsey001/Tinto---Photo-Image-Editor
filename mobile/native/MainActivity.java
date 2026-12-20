package com.tinto.photoeditor;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(SharedInPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
