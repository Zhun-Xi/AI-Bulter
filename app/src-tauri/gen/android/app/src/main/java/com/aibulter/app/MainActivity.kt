package com.aibulter.app

import android.graphics.Color
import android.os.Bundle
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.util.Locale

/**
 * 安全区桥：把「系统栏 + 刘海」换算成 CSS 像素，供网页的 --safe-* 变量取用。
 *
 * WebView 的 env(safe-area-inset-*) 在 Android 上只报顶部的刘海，
 * 底部手势条与横屏时的左右都缺失，所以由原生量好；网页启动和尺寸变化时来取。
 * 接口随 WebView 注入，页面重新加载也不会丢。
 */
class SafeAreaInsetsBridge {
    private var top_css_px = 0f
    private var right_css_px = 0f
    private var bottom_css_px = 0f
    private var left_css_px = 0f

    /** 记下当前安全区；软键盘弹出时底部归零，键盘本身就是底边。 */
    fun updateInsets(insets: WindowInsetsCompat, density: Float, is_ime_visible: Boolean) {
        val system_area = insets.getInsets(
            WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
        )
        fun toCssPx(physical_px: Int): Float = if (density > 0f) physical_px / density else 0f

        top_css_px = toCssPx(system_area.top)
        right_css_px = toCssPx(system_area.right)
        bottom_css_px = if (is_ime_visible) 0f else toCssPx(system_area.bottom)
        left_css_px = toCssPx(system_area.left)
    }

    /** 仅供网页读取：{"top":51.4,"right":0,"bottom":24,"left":0}，单位是 CSS 像素。 */
    @JavascriptInterface
    fun getCssInsets(): String =
        String.format(
            Locale.US,
            "{\"top\":%.2f,\"right\":%.2f,\"bottom\":%.2f,\"left\":%.2f}",
            top_css_px,
            right_css_px,
            bottom_css_px,
            left_css_px,
        )
}

class MainActivity : TauriActivity() {
    private val safe_area_bridge = SafeAreaInsetsBridge()

    override fun onCreate(savedInstanceState: Bundle?) {
        // 网页只有浅色主题：系统栏固定用深色图标，避免跟随系统深色模式变成白图标压在白底上。
        // SystemBarStyle.light 的含义是「浅色底 + 深色图标」（dark 是深色底 + 浅色图标）。
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
        )
        super.onCreate(savedInstanceState)
        installSafeAreaListener()
    }

    override fun onWebViewCreate(webView: WebView) {
        webView.addJavascriptInterface(safe_area_bridge, SAFE_AREA_BRIDGE_NAME)
        installOverlayBackBridge(webView)
    }

    /**
     * 在内容根节点上监听 insets 并交给安全区桥。
     * 不挂在 WebView 自己身上：它还要靠 insets 画 env(safe-area-inset-top)；
     * 这里原样返回、不消费，insets 继续下发到子视图。
     */
    private fun installSafeAreaListener() {
        val content_view = findViewById<View>(android.R.id.content) ?: return
        ViewCompat.setOnApplyWindowInsetsListener(content_view) { view, insets ->
            safe_area_bridge.updateInsets(
                insets,
                view.resources.displayMetrics.density,
                insets.isVisible(WindowInsetsCompat.Type.ime()),
            )
            insets
        }
    }

    /**
     * 网页里的浮层（弹窗、抽屉、下拉）优先吃返回键。
     *
     * wry 的默认回调在它之前注册，这里后注册的回调排在最前：
     * 网页回答「关掉了一个浮层」就到此为止；否则让自己暂时失效，
     * 把这次返回交还给 wry（网页历史后退，没有历史则退出）。
     */
    private fun installOverlayBackBridge(webView: WebView) {
        var is_handling_back = false
        val callback = object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                // 网页的应答是异步的：应答回来之前忽略连按，避免第二次按下穿过浮层直接退出。
                if (is_handling_back) {
                    return
                }
                is_handling_back = true
                webView.evaluateJavascript(
                    "(window.__aiBulterBack ? window.__aiBulterBack() : false)"
                ) { result ->
                    is_handling_back = false
                    if (result == "true") {
                        return@evaluateJavascript
                    }
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                    isEnabled = true
                }
            }
        }
        onBackPressedDispatcher.addCallback(this, callback)
    }

    private companion object {
        const val SAFE_AREA_BRIDGE_NAME = "aiBulterSafeArea"
    }
}
