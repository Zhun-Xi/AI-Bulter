package com.aibulter.app

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Rect
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.MimeTypeMap
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.io.File
import java.util.Locale
import java.util.concurrent.Executors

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

    /** 已从系统返回手势里排除的左侧带状区域（CSS 像素，0 表示没有）。 */
    @Volatile
    var swipe_band_top_css_px = -1f

    @Volatile
    var swipe_band_bottom_css_px = -1f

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

    /**
     * 右滑手势可用的纵向范围（CSS 像素）。
     *
     * top < 0 表示没有可用排除带：可能是三键导航（系统无边缘返回手势，整屏都能滑），
     * 或系统拒绝排除。前端据 top/bottom 决定从哪里起手。
     */
    @JavascriptInterface
    fun getSwipeBand(): String =
        String.format(
            Locale.US,
            "{\"top\":%.2f,\"bottom\":%.2f}",
            swipe_band_top_css_px,
            swipe_band_bottom_css_px,
        )
}

class MainActivity : TauriActivity() {
    private val safe_area_bridge = SafeAreaInsetsBridge()
    private var web_view: WebView? = null
    /** 文件选择在后台线程复制，复制完再回主线程调用网页回调。 */
    private val file_io = Executors.newSingleThreadExecutor()
    private val main_handler = Handler(Looper.getMainLooper())

    private lateinit var pick_zip_launcher: ActivityResultLauncher<Array<String>>
    private lateinit var pick_folder_launcher: ActivityResultLauncher<Uri?>
    private lateinit var pick_attachments_launcher: ActivityResultLauncher<Array<String>>
    private lateinit var pick_attachment_launcher: ActivityResultLauncher<Array<String>>

    override fun onCreate(savedInstanceState: Bundle?) {
        // 网页只有浅色主题：系统栏固定用深色图标，避免跟随系统深色模式变成白图标压在白底上。
        // SystemBarStyle.light 的含义是「浅色底 + 深色图标」（dark 是深色底 + 浅色图标）。
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
        )
        super.onCreate(savedInstanceState)
        registerModelImportPickers()
        registerAttachmentPicker()
        pruneAttachmentCache()
        installSafeAreaListener()
    }

    override fun onWebViewCreate(webView: WebView) {
        web_view = webView
        webView.addJavascriptInterface(safe_area_bridge, SAFE_AREA_BRIDGE_NAME)
        webView.addJavascriptInterface(ModelImportBridge(), MODEL_IMPORT_BRIDGE_NAME)
        webView.addJavascriptInterface(AttachmentBridge(), ATTACHMENT_BRIDGE_NAME)
        installOverlayBackBridge(webView)
        installSwipeExclusion(webView)
    }

    /**
     * 把屏幕左侧一条带状区域从系统返回手势里排除，供网页的「右滑开抽屉」使用。
     *
     * Android 10+ 的返回手势由 SystemUI 在最上层监听：应用能收到 pointerdown，
     * 但横移超过 touch slop 后指针会被 pilfer，网页只收到 pointercancel，
     * 前端再怎么 preventDefault 都拦不住。唯一可靠的办法是系统手势排除区。
     *
     * 限制：系统对每条边可排除的高度有上限（AOSP 约 200dp），所以只能排除一段，
     * 不能让整条左缘都能滑。这里取「除顶部标题与底部标签栏之外的中间带」，
     * 高度按限制动态取；前端只在这条带内启用右滑。
     *
     * 坐标系是 View 本地坐标：WebView 是内容根视图，(0, y, width, y+height) 即物理左缘。
     */
    private fun installSwipeExclusion(webView: WebView) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            // API 29 才引入；更低版本三键导航没有边缘返回手势，前端右滑可直接用。
            return
        }
        fun apply() {
            val width = webView.width
            val height = webView.height
            if (width <= 0 || height <= 0) {
                return
            }
            val density = resources.displayMetrics.density
            val edge_px = (SWIPE_EXCLUSION_EDGE_DP * density).toInt().coerceAtLeast(1)
            // 排除带高度：AOSP 对每条边的可排除**高度**有上限（约 200dp），宽度没有类似限制。
            // 所以把整条竖带做宽、只受高度约束：宽度给到 40dp，手指不必贴着屏幕边缘起手。
            val limit_px = (SYSTEM_GESTURE_EXCLUSION_LIMIT_DP * density).toInt()
            // 尽量用满上限，同时避开状态栏与底部手势条（各留 8dp 余量）。
            val safe_top_px = (8 * density).toInt()
            val safe_bottom_px = (8 * density).toInt()
            val usable_height = (height - safe_top_px - safe_bottom_px).coerceAtLeast(edge_px)
            val band_height = minOf(limit_px, usable_height).coerceAtLeast(edge_px)
            // 纵向居中：让用户在屏幕中部随手一划就能拉出来，而不是只能从某个固定高度起手。
            val band_top = (safe_top_px + (usable_height - band_height) / 2).coerceAtLeast(0)
            val rect = Rect(0, band_top, edge_px, band_top + band_height)
            // 同时挂到根容器与 WebView：部分设备只认「直接接收触摸的 View」上的排除区，
            // WebView 内部有独立触摸层，单独设置可能不生效。
            ViewCompat.setSystemGestureExclusionRects(webView, listOf(rect))
            val content_root = findViewById<View>(android.R.id.content)
            if (content_root != null) {
                ViewCompat.setSystemGestureExclusionRects(content_root, listOf(rect))
            }
            // 把这条带的 CSS 像素范围告诉网页，前端只在这里启用右滑。
            safe_area_bridge.swipe_band_top_css_px = band_top / density
            safe_area_bridge.swipe_band_bottom_css_px = (band_top + band_height) / density
        }
        webView.post { apply() }
        webView.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> apply() }
    }

    override fun onDestroy() {
        file_io.shutdownNow()
        super.onDestroy()
    }

    /**
     * 向量模型离线导入的两个系统选择器。
     *
     * 系统选择器返回的是 content:// URI，不能当文件路径交给 Rust 读；
     * 这里先按「zip 文件」或「整个文件夹」把内容复制到应用缓存目录，
     * 再把真实路径回传给网页，后续解压/校验完全复用现有 Rust 逻辑。
     */
    private fun registerModelImportPickers() {
        pick_zip_launcher = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            handleModelSourcePicked("zip", uri)
        }
        pick_folder_launcher = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
            handleModelSourcePicked("folder", uri)
        }
    }

    private fun handleModelSourcePicked(kind: String, uri: Uri?) {
        if (uri == null) {
            deliverModelPickResult(kind, path = null, error = null)
            return
        }
        val context = applicationContext
        file_io.execute {
            val result = runCatching {
                val target_dir = File(cacheDir, "model-import").apply { mkdirs() }
                // 每次清空，避免上一轮的旧文件顶替本轮缺项。
                target_dir.listFiles()?.forEach { it.deleteRecursively() }
                if (kind == "zip") {
                    val target = File(target_dir, "model.zip")
                    context.contentResolver.openInputStream(uri)?.use { input ->
                        target.outputStream().use { output -> input.copyTo(output) }
                    } ?: error("无法读取所选文件")
                    target.absolutePath
                } else {
                    copyModelFolderFrom(context, uri, target_dir)
                }
            }
            deliverModelPickResult(
                kind,
                result.getOrNull(),
                result.exceptionOrNull()?.message,
            )
        }
    }

    /** 遍历文件夹 URI，只复制模型必需的 5 个文件；返回承载它们的目录路径。 */
    private fun copyModelFolderFrom(context: Context, tree_uri: Uri, target_dir: File): String {
        val model_dir = File(target_dir, "model").apply { mkdirs() }
        val document_id = DocumentsContract.getTreeDocumentId(tree_uri)
        val children_uri = DocumentsContract.buildChildDocumentsUriUsingTree(tree_uri, document_id)
        val required = setOf(
            "model.onnx",
            "tokenizer.json",
            "config.json",
            "special_tokens_map.json",
            "tokenizer_config.json",
        )
        var copied = 0
        context.contentResolver.query(
            children_uri,
            arrayOf(
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
            ),
            null,
            null,
            null,
        )?.use { cursor ->
            while (cursor.moveToNext()) {
                val name = cursor.getString(1) ?: continue
                val mime = cursor.getString(2) ?: ""
                if (required.contains(name) && mime != DocumentsContract.Document.MIME_TYPE_DIR) {
                    val child_uri = DocumentsContract.buildDocumentUriUsingTree(tree_uri, cursor.getString(0))
                    context.contentResolver.openInputStream(child_uri)?.use { input ->
                        File(model_dir, name).outputStream().use { output -> input.copyTo(output) }
                    }
                    copied += 1
                }
                if (copied == required.size) break
            }
        }
        if (copied == 0) {
            error("所选文件夹里没有模型文件（需要 model.onnx 等 5 个文件）")
        }
        return model_dir.absolutePath
    }

    /** 回主线程调用网页注册的一次性回调；用户取消时 path 与 error 都为 null。 */
    private fun deliverModelPickResult(kind: String, path: String?, error: String?) {
        main_handler.post {
            val payload = org.json.JSONObject()
                .put("kind", kind)
                .put("path", path ?: org.json.JSONObject.NULL)
                .put("error", error ?: org.json.JSONObject.NULL)
            web_view?.evaluateJavascript(
                "(window.__aiBulterModelPicked && window.__aiBulterModelPicked($payload))",
                null,
            )
        }
    }

    /** 网页调用：window.aiBulterModelImport.pick("zip") / pick("folder")。 */
    inner class ModelImportBridge {
        @JavascriptInterface
        fun pick(kind: String) {
            main_handler.post {
                when (kind) {
                    "folder" -> pick_folder_launcher.launch(null)
                    else -> pick_zip_launcher.launch(arrayOf("application/zip", "application/octet-stream"))
                }
            }
        }
    }

    /**
     * 对话/日程附件的系统选择器。
     *
     * plugin-dialog 在 Android 走 ACTION_GET_CONTENT，回传的是 content:// URI，
     * Rust 的 std::fs 读不了（表现为 "No such file or directory"）。这里由原生把
     * 选中内容复制到应用私有目录，再把真实路径交给网页，后续解析链路完全不变。
     */
    private fun registerAttachmentPicker() {
        pick_attachments_launcher =
            registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
                handleAttachmentsPicked(uris)
            }
        // 单选必须用 OpenDocument：多选器点一下只是「勾选」，还要再按确认，
        // 与用户对「选一个文件」的预期不符。
        pick_attachment_launcher =
            registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
                handleAttachmentsPicked(uri?.let { listOf(it) } ?: emptyList())
            }
    }

    private fun handleAttachmentsPicked(uris: List<Uri>?) {
        if (uris.isNullOrEmpty()) {
            deliverAttachmentsPicked(emptyList(), null)
            return
        }
        val context = applicationContext
        file_io.execute {
            val target_dir = File(filesDir, ATTACHMENT_DIR_NAME).apply { mkdirs() }
            val copied = mutableListOf<Pair<String, String>>()
            var first_error: String? = null
            for (uri in uris) {
                val result = runCatching { copyAttachmentFrom(context, uri, target_dir) }
                if (result.isSuccess) {
                    copied.add(result.getOrThrow())
                } else if (first_error == null) {
                    first_error = result.exceptionOrNull()?.message ?: "无法读取所选文件"
                }
            }
            deliverAttachmentsPicked(copied, first_error)
        }
    }

    /** 复制单个 content:// 文档到目标目录；返回（展示名, 绝对路径）。 */
    private fun copyAttachmentFrom(
        context: Context,
        uri: Uri,
        target_dir: File,
    ): Pair<String, String> {
        val display_name = queryDisplayName(context, uri)
        val safe_name = sanitizeFileName(display_name)
        val target = File(target_dir, "${java.util.UUID.randomUUID()}-$safe_name")
        var copied_bytes = 0L
        context.contentResolver.openInputStream(uri)?.use { input ->
            target.outputStream().use { output ->
                val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
                while (true) {
                    val read = input.read(buffer)
                    if (read <= 0) break
                    copied_bytes += read
                    // 与后端 MAX_MEDIA_BYTES 对齐：超限立即中止，避免大视频撑爆私有目录。
                    if (copied_bytes > MAX_ATTACHMENT_BYTES) {
                        target.delete()
                        error("$display_name 超过 ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB 上限")
                    }
                    output.write(buffer, 0, read)
                }
            }
        } ?: error("$display_name 无法读取")
        if (copied_bytes == 0L) {
            target.delete()
            error("$display_name 是空文件")
        }
        return Pair(display_name, target.absolutePath)
    }

    /** 从 DocumentsProvider 取展示名；取不到时退回 URI 末段。 */
    private fun queryDisplayName(context: Context, uri: Uri): String {
        runCatching {
            context.contentResolver.query(
                uri,
                arrayOf(OpenableColumns.DISPLAY_NAME),
                null,
                null,
                null,
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (index >= 0) {
                        val name = cursor.getString(index)
                        if (!name.isNullOrBlank()) return name
                    }
                }
            }
        }
        // 第三方 provider 常把文件名编码进 URI 末段（可能带 <uuid>- 前缀）。
        val segment = uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() }
            ?: return "attachment"
        return stripUuidPrefix(segment)
    }

    /** 去掉 `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx-` 这种自动生成的 uuid 前缀。 */
    private fun stripUuidPrefix(name: String): String =
        name.replaceFirst(
            Regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}-"),
            "",
        )

    /** 去掉路径分隔符与控制字符，并限制长度；保留扩展名让后端按类型分派。 */
    private fun sanitizeFileName(raw: String): String {
        val cleaned = raw
            .replace(Regex("[\\\\/:*?\"<>|\\p{Cntrl}]"), "_")
            .trim()
            .trimStart('.')
        val fallback = if (cleaned.isEmpty()) "attachment" else cleaned
        return if (fallback.length <= 120) fallback else fallback.takeLast(120)
    }

    /**
     * 启动时清掉 7 天前的附件副本。
     *
     * 媒体附件在发送时还会被 Rust 按 source_path 再读一次，所以不能用 cacheDir；
     * 但 filesDir 不会被系统自动清理，必须自己扫，避免 20MB 视频无限堆积。
     */
    private fun pruneAttachmentCache() {
        val context = applicationContext
        file_io.execute {
            val dir = File(context.filesDir, ATTACHMENT_DIR_NAME)
            if (!dir.isDirectory) return@execute
            val cutoff = System.currentTimeMillis() - ATTACHMENT_KEEP_MS
            dir.listFiles()?.forEach { file ->
                if (file.lastModified() < cutoff) file.delete()
            }
        }
    }

    /** 回主线程把复制结果交给网页；用户取消时 files 为空、error 为 null。 */
    private fun deliverAttachmentsPicked(
        files: List<Pair<String, String>>,
        error: String?,
    ) {
        main_handler.post {
            val array = org.json.JSONArray()
            for ((name, path) in files) {
                array.put(
                    org.json.JSONObject()
                        .put("name", name)
                        .put("path", path),
                )
            }
            val payload = org.json.JSONObject()
                .put("files", array)
                .put("error", error ?: org.json.JSONObject.NULL)
            web_view?.evaluateJavascript(
                "(window.__aiBulterAttachmentsPicked && window.__aiBulterAttachmentsPicked($payload))",
                null,
            )
        }
    }

    /** 网页调用：window.aiBulterAttachments.pick(mimeTypesJson, multiple)。 */
    inner class AttachmentBridge {
        @JavascriptInterface
        fun pick(mimeTypesJson: String, multiple: Boolean) {
            val mime_types = parseMimeTypes(mimeTypesJson)
            main_handler.post {
                if (multiple) {
                    pick_attachments_launcher.launch(mime_types)
                } else {
                    pick_attachment_launcher.launch(mime_types)
                }
            }
        }
    }

    /** 把网页传来的扩展名数组转 MIME；"*" 与无法识别的项统一落到任意文件。 */
    private fun parseMimeTypes(mimeTypesJson: String): Array<String> {
        val parsed = runCatching { org.json.JSONArray(mimeTypesJson) }.getOrNull()
            ?: return arrayOf("*/*")
        val mime_types = mutableListOf<String>()
        for (index in 0 until parsed.length()) {
            val value = parsed.optString(index).trim()
            if (value.isEmpty()) continue
            if (value == "*") {
                return arrayOf("*/*")
            }
            if (value.contains('/')) {
                mime_types.add(value)
                continue
            }
            MimeTypeMap.getSingleton()
                .getMimeTypeFromExtension(value.lowercase(Locale.US))
                ?.let { mime_types.add(it) }
        }
        return if (mime_types.isEmpty()) arrayOf("*/*") else mime_types.toTypedArray()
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
        const val MODEL_IMPORT_BRIDGE_NAME = "aiBulterModelImport"
        const val ATTACHMENT_BRIDGE_NAME = "aiBulterAttachments"
        /** 附件副本目录（filesDir 下）；启动时按 7 天清扫。 */
        const val ATTACHMENT_DIR_NAME = "attachments"
        const val ATTACHMENT_KEEP_MS = 7L * 24 * 60 * 60 * 1000
        /** 与后端 MAX_MEDIA_BYTES 一致：单文件 20 MB。 */
        const val MAX_ATTACHMENT_BYTES = 20L * 1024 * 1024
        /**
         * 排除带的左缘宽度（dp）。
         *
         * 系统只限制每条边可排除的**高度**（约 200dp），宽度可以放宽；
         * 24dp 太窄，手指很难落在里面，是「右滑拉不出抽屉」的主因之一。
         * 40dp 在常见手机上约等于一个指腹宽度。
         */
        const val SWIPE_EXCLUSION_EDGE_DP = 40f
        /** 系统对每条边可排除高度的常见上限（dp）；超过部分由系统静默忽略。 */
        const val SYSTEM_GESTURE_EXCLUSION_LIMIT_DP = 200f
    }
}
