package com.srsoverseas.erp;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Insets;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Message;
import android.print.PrintAttributes;
import android.print.PrintManager;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;
import android.window.OnBackInvokedDispatcher;

import androidx.core.content.FileProvider;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.Collections;

/** The factory ERP on a phone: the live site, plus what a browser tab cannot do inside an app (print, files, microphone, WhatsApp). */
public class MainActivity extends Activity {
    private static final int PICK_FILE = 1;
    private static final int ASK_MIC = 2;
    private static final String HOST = Uri.parse(BuildConfig.HOME).getHost();
    private static final String ORIGIN = "https://" + HOST;

    /**
     * Runs in every page of the ERP. window.print() does nothing in a WebView, and a WebView cannot save files itself.
     * Files are fetched once by the page: the Tally export marks its entries as sent, so it must not be asked for twice.
     */
    private static final String BRIDGE = "(function(){if(window.__srs||!window.SRSApp)return;window.__srs=1;"
            + "window.print=function(){SRSApp.print(document.title||'SRS ERP');};"
            + "function save(b,n){var r=new FileReader();r.onload=function(){SRSApp.save(String(r.result).split(',')[1]||'',n,b.type||'');};r.onerror=function(){SRSApp.failed();};r.readAsDataURL(b);}"
            + "function take(p,n){return p.then(function(r){if(r.redirected||(r.headers.get('content-type')||'').indexOf('text/html')===0){location.href=r.url;return;}"
            + "if(!r.ok)throw 0;var m=/filename=\"?([^\";]+)/.exec(r.headers.get('content-disposition')||'');return r.blob().then(function(b){save(b,(m&&m[1])||n||'file');});}).catch(function(){SRSApp.failed();});}"
            + "window.__srsDownload=function(u){take(fetch(u,{credentials:'same-origin'}));};"
            + "var c=HTMLAnchorElement.prototype.click;HTMLAnchorElement.prototype.click=function(){if(this.download&&this.href.indexOf('blob:')===0){take(fetch(this.href),this.download);return;}return c.call(this);};"
            + "document.addEventListener('submit',function(e){var f=e.target,a=f.getAttribute('action')||'';if(a.indexOf('/api/')!==0||(f.method||'').toLowerCase()!=='post')return;"
            + "e.preventDefault();e.stopPropagation();if(f.__busy)return;f.__busy=1;take(fetch(a,{method:'POST',body:new FormData(f,e.submitter||undefined),credentials:'same-origin'})).then(function(){f.__busy=0;});},true);"
            + "})();";

    private FrameLayout root;
    private WebView web;
    private ProgressBar bar;
    private View offline;
    private View splash;
    private boolean failed;
    private String lastUrl = BuildConfig.HOME;
    private ValueCallback<Uri[]> filePick;
    private PermissionRequest micRequest;
    private ConnectivityManager.NetworkCallback network;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        root = new FrameLayout(this);
        root.setBackgroundColor(getColor(R.color.cream));
        setContentView(root);
        // Keep clear of the status bar, the navigation bar and the keyboard.
        root.setOnApplyWindowInsetsListener((v, in) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                Insets i = in.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                v.setPadding(i.left, i.top, i.right, i.bottom);
                return WindowInsets.CONSUMED;
            }
            v.setPadding(in.getSystemWindowInsetLeft(), in.getSystemWindowInsetTop(), in.getSystemWindowInsetRight(), in.getSystemWindowInsetBottom());
            return in.consumeSystemWindowInsets();
        });
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::goBack);
        }
        if (state != null) lastUrl = state.getString("url", BuildConfig.HOME);
        makeWeb();
        web.loadUrl(lastUrl);

        network = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network n) {
                runOnUiThread(() -> {
                    if (failed) retry();
                });
            }
        };
        getSystemService(ConnectivityManager.class).registerDefaultNetworkCallback(network);
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    private void makeWeb() {
        root.removeAllViews();
        web = new WebView(this);
        web.setBackgroundColor(getColor(R.color.cream));
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        s.setSupportMultipleWindows(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setUserAgentString(s.getUserAgentString() + " SRSApp/" + BuildConfig.VERSION_NAME);
        CookieManager.getInstance().setAcceptCookie(true);
        WebView.setWebContentsDebuggingEnabled((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0);
        // Only pages of the ERP are ever opened in here (see open()).
        web.addJavascriptInterface(new Bridge(), "SRSApp");
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(web, BRIDGE, Collections.singleton(ORIGIN));
        }
        web.setWebViewClient(new Client());
        web.setWebChromeClient(new Chrome());
        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        bar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        bar.setProgressTintList(android.content.res.ColorStateList.valueOf(getColor(R.color.gold)));
        bar.setVisibility(View.GONE);
        root.addView(bar, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(4), Gravity.TOP));

        // The logo stays until the first page is drawn, instead of an empty screen.
        splash = new View(this);
        splash.setBackgroundResource(R.drawable.splash);
        root.addView(splash, 1, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        offline = offlineView();
        offline.setVisibility(View.GONE);
        root.addView(offline, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }

    private View offlineView() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setPadding(dp(32), dp(32), dp(32), dp(32));
        box.setBackgroundColor(getColor(R.color.cream));
        box.setClickable(true);
        TextView title = new TextView(this);
        title.setText(R.string.offline_title);
        title.setTextSize(20);
        title.setTextColor(getColor(R.color.green));
        title.setGravity(Gravity.CENTER);
        TextView text = new TextView(this);
        text.setText(R.string.offline_text);
        text.setTextSize(15);
        text.setGravity(Gravity.CENTER);
        text.setPadding(0, dp(12), 0, dp(24));
        Button again = new Button(this);
        again.setText(R.string.retry);
        again.setOnClickListener(v -> retry());
        box.addView(title);
        box.addView(text);
        box.addView(again, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        return box;
    }

    private void retry() {
        failed = false;
        bar.setVisibility(View.VISIBLE);
        web.loadUrl(lastUrl);
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    private static boolean ours(Uri u) {
        return "https".equals(u.getScheme()) && HOST.equalsIgnoreCase(u.getHost());
    }

    /** Files the ERP makes. The WhatsApp link is under /api too, but it only leads on to WhatsApp. */
    private static boolean isFile(Uri u) {
        String p = u.getPath();
        return p != null && p.startsWith("/api/") && !p.startsWith("/api/slips/whatsapp");
    }

    /** True when the address is dealt with outside the page: a file is saved, another site or app opens on its own. */
    private boolean open(Uri u) {
        if (ours(u)) {
            if (!isFile(u)) return false;
            web.evaluateJavascript("window.__srsDownload&&__srsDownload(" + org.json.JSONObject.quote(u.toString()) + ")", null);
            return true;
        }
        String scheme = u.getScheme();
        if (scheme == null || !(scheme.equals("https") || scheme.equals("http") || scheme.equals("tel") || scheme.equals("mailto") || scheme.equals("whatsapp") || scheme.equals("sms"))) return true;
        start(new Intent(Intent.ACTION_VIEW, u));
        return true;
    }

    private void start(Intent i) {
        try {
            startActivity(i);
        } catch (ActivityNotFoundException e) {
            Toast.makeText(this, R.string.no_app, Toast.LENGTH_LONG).show();
        }
    }

    private class Client extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
            return r.isForMainFrame() && open(r.getUrl());
        }

        @Override
        public void onPageStarted(WebView v, String url, Bitmap icon) {
            if (ours(Uri.parse(url))) lastUrl = url;
        }

        @Override
        public void onPageCommitVisible(WebView v, String url) {
            v.evaluateJavascript(BRIDGE, null);
            if (failed) return;
            offline.setVisibility(View.GONE);
            if (splash.getVisibility() == View.VISIBLE) splash.animate().alpha(0f).setDuration(200).withEndAction(() -> splash.setVisibility(View.GONE));
        }

        @Override
        public void doUpdateVisitedHistory(WebView v, String url, boolean reload) {
            if (!failed && ours(Uri.parse(url))) lastUrl = url;
        }

        @Override
        public void onPageFinished(WebView v, String url) {
            v.evaluateJavascript(BRIDGE, null);
            CookieManager.getInstance().flush();
        }

        @Override
        public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) {
            if (!r.isForMainFrame()) return;
            failed = true;
            offline.setVisibility(View.VISIBLE);
        }

        @Override
        public boolean onRenderProcessGone(WebView v, RenderProcessGoneDetail d) {
            // The phone ran short of memory: open the same screen again instead of closing the app.
            root.removeAllViews();
            v.destroy();
            makeWeb();
            web.loadUrl(lastUrl);
            return true;
        }
    }

    private class Chrome extends WebChromeClient {
        @Override
        public void onProgressChanged(WebView v, int p) {
            bar.setProgress(p);
            bar.setVisibility(p < 100 ? View.VISIBLE : View.GONE);
        }

        /** Links that ask for a new tab: the ERP's own open here, the others in their app. */
        @Override
        public boolean onCreateWindow(WebView v, boolean dialog, boolean gesture, Message result) {
            if (!gesture) return false;
            WebView tab = new WebView(MainActivity.this);
            tab.setWebViewClient(new WebViewClient() {
                @Override
                public boolean shouldOverrideUrlLoading(WebView t, WebResourceRequest r) {
                    if (!open(r.getUrl())) web.loadUrl(r.getUrl().toString());
                    t.post(t::destroy);
                    return true;
                }
            });
            ((WebView.WebViewTransport) result.obj).setWebView(tab);
            result.sendToTarget();
            return true;
        }

        @Override
        public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
            if (filePick != null) filePick.onReceiveValue(null);
            filePick = cb;
            // Phones name CSV files differently, so every file can be picked; the ERP checks what is in it.
            Intent i = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
            try {
                startActivityForResult(i, PICK_FILE);
            } catch (ActivityNotFoundException e) {
                filePick = null;
                cb.onReceiveValue(null);
                Toast.makeText(MainActivity.this, R.string.no_app, Toast.LENGTH_LONG).show();
            }
            return true;
        }

        @Override
        public void onPermissionRequest(PermissionRequest r) {
            boolean mic = false;
            for (String x : r.getResources()) mic |= PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(x);
            if (!mic || !ours(r.getOrigin())) {
                r.deny();
            } else if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                r.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            } else {
                micRequest = r;
                requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, ASK_MIC);
            }
        }
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] names, int[] got) {
        if (code != ASK_MIC || micRequest == null) return;
        if (got.length > 0 && got[0] == PackageManager.PERMISSION_GRANTED) {
            micRequest.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
        } else {
            micRequest.deny();
            Toast.makeText(this, R.string.mic_needed, Toast.LENGTH_LONG).show();
        }
        micRequest = null;
    }

    @Override
    protected void onActivityResult(int code, int result, Intent data) {
        if (code != PICK_FILE || filePick == null) return;
        Uri u = result == RESULT_OK && data != null ? data.getData() : null;
        filePick.onReceiveValue(u == null ? null : new Uri[]{u});
        filePick = null;
    }

    private class Bridge {
        @JavascriptInterface
        public void print(String title) {
            runOnUiThread(() -> {
                PrintAttributes a4 = new PrintAttributes.Builder().setMediaSize(PrintAttributes.MediaSize.ISO_A4).build();
                getSystemService(PrintManager.class).print(title, web.createPrintDocumentAdapter(title), a4);
                web.evaluateJavascript("window.dispatchEvent(new Event('afterprint'))", null);
            });
        }

        @JavascriptInterface
        public void save(String base64, String name, String type) {
            // Called off the main thread.
            String clean = name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "-");
            String mime = type.isEmpty() ? "application/octet-stream" : type.split(";")[0];
            try {
                Uri u = write(Base64.decode(base64, Base64.DEFAULT), clean, mime);
                runOnUiThread(() -> saved(u, clean, mime));
            } catch (Exception e) {
                failed();
            }
        }

        @JavascriptInterface
        public void failed() {
            runOnUiThread(() -> Toast.makeText(MainActivity.this, R.string.save_failed, Toast.LENGTH_LONG).show());
        }
    }

    private Uri write(byte[] data, String name, String mime) throws Exception {
        if (Build.VERSION.SDK_INT >= 29) {
            ContentValues v = new ContentValues();
            v.put(MediaStore.Downloads.DISPLAY_NAME, name);
            v.put(MediaStore.Downloads.MIME_TYPE, mime);
            Uri u = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
            if (u == null) throw new IllegalStateException();
            try (OutputStream out = getContentResolver().openOutputStream(u)) {
                out.write(data);
            }
            return u;
        }
        File f = new File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), name);
        try (OutputStream out = new FileOutputStream(f)) {
            out.write(data);
        }
        return FileProvider.getUriForFile(this, getPackageName() + ".files", f);
    }

    private void saved(Uri u, String name, String mime) {
        if (isFinishing()) return;
        new AlertDialog.Builder(this)
                .setTitle(R.string.saved)
                .setMessage(name)
                .setPositiveButton(R.string.open, (d, w) -> start(new Intent(Intent.ACTION_VIEW).setDataAndType(u, mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)))
                .setNeutralButton(R.string.share, (d, w) -> {
                    Intent i = new Intent(Intent.ACTION_SEND).setType(mime).putExtra(Intent.EXTRA_STREAM, u).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    i.setClipData(ClipData.newRawUri(name, u));
                    start(Intent.createChooser(i, name));
                })
                .setNegativeButton(R.string.close, null)
                .show();
    }

    private void goBack() {
        if (!failed && web.canGoBack()) web.goBack();
        else moveTaskToBack(true);
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        goBack();
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        out.putString("url", lastUrl);
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
    }

    @Override
    protected void onDestroy() {
        getSystemService(ConnectivityManager.class).unregisterNetworkCallback(network);
        root.removeAllViews();
        web.destroy();
        super.onDestroy();
    }
}
