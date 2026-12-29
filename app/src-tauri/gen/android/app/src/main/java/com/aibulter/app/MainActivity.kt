package com.aibulter.app

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.ImageDecoder
import android.net.Uri
import android.os.Bundle
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.provider.Settings
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.MimeTypeMap
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.io.File
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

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
    private var web_view: WebView? = null
    /** 文件选择在后台线程复制，复制完再回主线程调用网页回调。 */
    private val file_io = Executors.newSingleThreadExecutor()
    private val main_handler = Handler(Looper.getMainLooper())

    private lateinit var pick_zip_launcher: ActivityResultLauncher<Array<String>>
    private lateinit var pick_folder_launcher: ActivityResultLauncher<Uri?>
    private lateinit var pick_attachments_launcher: ActivityResultLauncher<Array<String>>
    private lateinit var pick_attachment_launcher: ActivityResultLauncher<Array<String>>
    private lateinit var pick_gallery_images_launcher: ActivityResultLauncher<PickVisualMediaRequest>
    private lateinit var pick_gallery_image_launcher: ActivityResultLauncher<PickVisualMediaRequest>
    private lateinit var take_picture_launcher: ActivityResultLauncher<Uri>
    /** 正在等待相机写入的照片路径；相机返回后据此回传。 */
    private var pending_photo_path: String? = null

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
        webView.addJavascriptInterface(AppInstallerBridge(), APP_INSTALLER_BRIDGE_NAME)
        installOverlayBackBridge(webView)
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
        // 相册：系统照片选择器（Android 13+ 原生 Photo Picker，旧版本由 Activity 库回退），
        // 只筛图片、不需要相册权限；结果与文件选择器走同一条复制/回传链路。
        pick_gallery_images_launcher =
            registerForActivityResult(ActivityResultContracts.PickMultipleVisualMedia()) { uris ->
                handleAttachmentsPicked(uris)
            }
        pick_gallery_image_launcher =
            registerForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
                handleAttachmentsPicked(uri?.let { listOf(it) } ?: emptyList())
            }
        // 相机：TakePicture 直接把照片写进我们指定的私有文件，成功与否都走同一条回传链路。
        // 用自定义契约而不是 TakePicture 本身：原生的 createIntent 不带 URI 授权标志，
        // 部分机型的相机应用会因 SecurityException 写不进 EXTRA_OUTPUT。
        take_picture_launcher =
            registerForActivityResult(CapturePhotoContract()) { success ->
                handlePhotoCaptured(success)
            }
    }

    /**
     * 相机契约：在 TakePicture 的基础上补上 URI 读写授权。
     *
     * 不少相机应用（尤其厂商定制版）会检查 Intent 上的授权标志，
     * 只靠 FileProvider 的 `grantUriPermissions` 不够；再挂一份 ClipData
     * 是为了兼容那些只从 ClipData 读 URI 的旧实现。
     */
    private inner class CapturePhotoContract : ActivityResultContracts.TakePicture() {
        override fun createIntent(context: Context, input: Uri): Intent {
            return super.createIntent(context, input).apply {
                addFlags(
                    Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
                        Intent.FLAG_GRANT_READ_URI_PERMISSION,
                )
                clipData = ClipData.newRawUri("", input)
            }
        }
    }

    /**
     * 打开系统相机拍一张。
     *
     * 目标文件先在应用私有目录里建好，用 FileProvider 暴露给相机应用写；
     * 拍照成功后直接把真实路径交给网页，与选文件走的是同一条解析链路。
     * 没有相机应用时回传错误，网页据此提示。
     */
    private fun startPhotoCapture() {
        val target_dir = File(filesDir, ATTACHMENT_DIR_NAME).apply { mkdirs() }
        val target = File(target_dir, "${java.util.UUID.randomUUID()}-photo.jpg")
        // 先建出空文件：部分相机应用只在文件已存在时才肯写入。
        val created = runCatching { target.createNewFile() }.getOrDefault(false)
        if (!created) {
            deliverAttachmentsPicked(emptyList(), "无法创建照片文件")
            return
        }
        val uri = runCatching {
            FileProvider.getUriForFile(this, "$packageName.fileprovider", target)
        }.getOrNull()
        if (uri == null) {
            target.delete()
            deliverAttachmentsPicked(emptyList(), "无法创建照片文件")
            return
        }
        pending_photo_path = target.absolutePath
        try {
            take_picture_launcher.launch(uri)
        } catch (error: Exception) {
            pending_photo_path = null
            target.delete()
            deliverAttachmentsPicked(emptyList(), "没有可用的相机应用")
        }
    }

    /** 相机返回：成功就直接回传真实路径，失败则删掉空文件按取消处理。 */
    private fun handlePhotoCaptured(success: Boolean) {
        val path = pending_photo_path
        pending_photo_path = null
        if (path == null) {
            deliverAttachmentsPicked(emptyList(), null)
            return
        }
        val file = File(path)
        if (!success || !file.exists() || file.length() == 0L) {
            file.delete()
            deliverAttachmentsPicked(emptyList(), null)
            return
        }
        deliverAttachmentsPicked(listOf(Pair(file.name, file.absolutePath)), null)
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
        // 相册常见 HEIC/HEIF，后端只认 png/jpg/webp/gif；这里统一转成 JPEG 再回传。
        if (isHeicImage(context, uri, display_name)) {
            return copyHeicAsJpeg(context, uri, display_name, target_dir)
        }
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

    /** 判断所选内容是否为 HEIC/HEIF：优先看 Provider 的 MIME，取不到再看扩展名。 */
    private fun isHeicImage(context: Context, uri: Uri, display_name: String): Boolean {
        val mime = runCatching { context.contentResolver.getType(uri) }
            .getOrNull()
            ?.lowercase(Locale.US)
        if (mime == "image/heic" || mime == "image/heif") return true
        val lower = display_name.lowercase(Locale.US)
        return lower.endsWith(".heic") || lower.endsWith(".heif")
    }

    /**
     * 把 HEIC/HEIF 解码并转存为 JPEG。
     *
     * - 用系统 ImageDecoder（API 28+）：顺带按 EXIF 方向转正，避免照片横躺；
     * - 长边降采样到 [HEIC_MAX_SIDE] 内，防止超大原图 OOM 或转出超限文件；
     * - 展示名与落盘文件都改成 `.jpg`：Rust 端按路径扩展名判断 MIME 与图片类型。
     */
    private fun copyHeicAsJpeg(
        context: Context,
        uri: Uri,
        display_name: String,
        target_dir: File,
    ): Pair<String, String> {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
            error("当前系统版本不支持读取 HEIC 照片（$display_name）")
        }
        val decoded = runCatching {
            val source = ImageDecoder.createSource(context.contentResolver, uri)
            ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
                val max_side = maxOf(info.size.width, info.size.height)
                if (max_side > HEIC_MAX_SIDE) {
                    decoder.setTargetSampleSize((max_side + HEIC_MAX_SIDE - 1) / HEIC_MAX_SIDE)
                }
            }
        }.getOrElse { error ->
            error("无法读取 HEIC 照片（$display_name）：${error.message ?: "解码失败"}")
        }
        val jpeg_name = replace_extension(display_name, "jpg")
        val safe_name = sanitizeFileName(jpeg_name)
        val target = File(target_dir, "${java.util.UUID.randomUUID()}-$safe_name")
        val compressed: Boolean
        try {
            compressed = target.outputStream().use { output ->
                decoded.compress(Bitmap.CompressFormat.JPEG, HEIC_JPEG_QUALITY, output)
            }
        } finally {
            decoded.recycle()
        }
        if (!compressed) {
            target.delete()
            error("$display_name 转码失败")
        }
        val copied_bytes = target.length()
        if (copied_bytes == 0L) {
            target.delete()
            error("$display_name 转码失败")
        }
        if (copied_bytes > MAX_ATTACHMENT_BYTES) {
            target.delete()
            error("$display_name 超过 ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB 上限")
        }
        return Pair(jpeg_name, target.absolutePath)
    }

    /** 替换扩展名；无扩展名时直接追加。 */
    private fun replace_extension(name: String, extension: String): String {
        val dot = name.lastIndexOf('.')
        val base = if (dot > 0) name.substring(0, dot) else name
        return "$base.$extension"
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

        /** 网页调用：window.aiBulterAttachments.pickImages(multiple)，打开系统相册选图片。 */
        @JavascriptInterface
        fun pickImages(multiple: Boolean) {
            val request = PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)
            main_handler.post {
                if (multiple) {
                    pick_gallery_images_launcher.launch(request)
                } else {
                    pick_gallery_image_launcher.launch(request)
                }
            }
        }

        /** 网页调用：window.aiBulterAttachments.capture()，打开相机拍一张。 */
        @JavascriptInterface
        fun capture() {
            main_handler.post { startPhotoCapture() }
        }
    }

    /**
     * 应用内更新安装桥：window.aiBulterAppInstaller.install(apkPath) -> JSON 字符串。
     *
     * 安全约束：只允许安装应用私有目录（filesDir / cacheDir）里的 `.apk` 文件，
     * 拒绝网页传入的任意系统路径；FileProvider 授权 + 未知来源权限检查都放在主线程执行。
     */
    inner class AppInstallerBridge {
        @JavascriptInterface
        fun install(filePath: String): String {
            val result = java.util.concurrent.atomic.AtomicReference<String>(
                "{\"ok\":false,\"code\":\"timeout\",\"message\":\"启动安装器超时\"}"
            )
            val latch = CountDownLatch(1)
            main_handler.post {
                val response = runCatching { launchApkInstaller(filePath) }
                    .getOrElse { error ->
                        org.json.JSONObject()
                            .put("ok", false)
                            .put("code", "launchFailed")
                            .put("message", error.message ?: "无法启动系统安装器")
                    }
                result.set(response.toString())
                latch.countDown()
            }
            try {
                latch.await(15, TimeUnit.SECONDS)
            } catch (_: InterruptedException) {
                // 保持默认超时结果
            }
            return result.get()
        }

        private fun launchApkInstaller(filePath: String): org.json.JSONObject {
            val target = File(filePath)
            if (!target.isFile || target.length() == 0L || !target.name.endsWith(".apk")) {
                return org.json.JSONObject()
                    .put("ok", false)
                    .put("code", "invalidFile")
                    .put("message", "安装包不存在或不是有效的 APK 文件")
            }
            val canonical = target.canonicalFile
            val allowedRoots = listOf(filesDir, cacheDir)
                .mapNotNull { runCatching { it.canonicalFile }.getOrNull() }
            val insidePrivateDir = allowedRoots.any { root ->
                canonical.path.startsWith(root.path + File.separator)
            }
            if (!insidePrivateDir) {
                return org.json.JSONObject()
                    .put("ok", false)
                    .put("code", "forbiddenPath")
                    .put("message", "安装包不在应用私有目录内")
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                !packageManager.canRequestPackageInstalls()
            ) {
                val settingsIntent = Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:$packageName"),
                ).apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
                startActivity(settingsIntent)
                return org.json.JSONObject()
                    .put("ok", false)
                    .put("code", "permissionRequired")
                    .put("message", "请在系统设置中允许 AI-Bulter 安装未知来源应用，返回后再次点击「安装」")
            }

            val uri = FileProvider.getUriForFile(
                this@MainActivity,
                "$packageName.fileprovider",
                canonical,
            )
            val viewIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(
                    Intent.FLAG_ACTIVITY_NEW_TASK or
                        Intent.FLAG_GRANT_READ_URI_PERMISSION,
                )
                // 兼容只从 ClipData 读取授权 URI 的部分系统安装器实现。
                clipData = ClipData.newRawUri("APK", uri)
            }
            startActivity(viewIntent)
            return org.json.JSONObject().put("ok", true)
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
        const val APP_INSTALLER_BRIDGE_NAME = "aiBulterAppInstaller"
        /** 附件副本目录（filesDir 下）；启动时按 7 天清扫。 */
        const val ATTACHMENT_DIR_NAME = "attachments"
        const val ATTACHMENT_KEEP_MS = 7L * 24 * 60 * 60 * 1000
        /** 与后端 MAX_MEDIA_BYTES 一致：单文件 20 MB。 */
        const val MAX_ATTACHMENT_BYTES = 20L * 1024 * 1024
        /** HEIC 转 JPEG 时长边上限与压缩质量。 */
        const val HEIC_MAX_SIDE = 4096
        const val HEIC_JPEG_QUALITY = 92
    }
}
