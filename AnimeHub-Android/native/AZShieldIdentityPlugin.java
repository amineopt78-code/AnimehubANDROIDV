package com.animehub.mobile;

import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.os.Build;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.security.MessageDigest;
import java.util.Locale;

@CapacitorPlugin(name = "AZShieldIdentity")
public class AZShieldIdentityPlugin extends Plugin {
    @PluginMethod
    public void getSigningCertificateSha256(PluginCall call) {
        try {
            PackageManager manager = getContext().getPackageManager();
            PackageInfo info;
            Signature[] signatures;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                info = manager.getPackageInfo(getContext().getPackageName(), PackageManager.GET_SIGNING_CERTIFICATES);
                if (info.signingInfo == null) throw new IllegalStateException("Signing information unavailable");
                signatures = info.signingInfo.hasMultipleSigners()
                        ? info.signingInfo.getApkContentsSigners()
                        : info.signingInfo.getSigningCertificateHistory();
            } else {
                info = manager.getPackageInfo(getContext().getPackageName(), PackageManager.GET_SIGNATURES);
                signatures = info.signatures;
            }
            if (signatures == null || signatures.length == 0) {
                throw new IllegalStateException("No APK signing certificate found");
            }
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(signatures[0].toByteArray());
            StringBuilder fingerprint = new StringBuilder();
            for (byte value : digest) {
                if (fingerprint.length() > 0) fingerprint.append(':');
                fingerprint.append(String.format(Locale.ROOT, "%02X", value & 0xff));
            }
            JSObject result = new JSObject();
            result.put("certificateSha256", fingerprint.toString());
            call.resolve(result);
        } catch (Exception error) {
            call.reject("تعذر قراءة بصمة توقيع APK", error);
        }
    }
}
