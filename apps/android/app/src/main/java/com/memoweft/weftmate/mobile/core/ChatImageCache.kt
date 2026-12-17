package com.memoweft.weftmate.mobile.core

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream

/**
 * Persistent bounded cache of sent & received chat images so both phone-direct
 * and Windows-computer conversations display crisp thumbnails instantly, and
 * full-resolution images can be opened, zoomed, annotated, and re-sent to AI.
 */
object ChatImageCache {
    private const val MAX_CACHE_BYTES = 64L * 1024 * 1024
    private val lock = Any()
    @Volatile
    private var cacheDir: File? = null
    @Volatile
    private var indexFile: File? = null
    private val byMessageId = linkedMapOf<String, MutableList<MessageImageItem>>()
    private val byHashOrId = linkedMapOf<String, String>()

    fun init(context: Context) {
        synchronized(lock) {
            if (cacheDir != null) return
            val dir = File(context.applicationContext.filesDir, "sent-chat-images").apply { mkdirs() }
            cacheDir = dir
            val idx = File(dir, "index.json")
            indexFile = idx
            if (idx.isFile) {
                runCatching {
                    val root = JSONObject(idx.readText(Charsets.UTF_8))
                    val msgs = root.optJSONObject("messages")
                    msgs?.keys()?.forEach { msgId ->
                        val arr = msgs.optJSONArray(msgId) ?: return@forEach
                        val list = mutableListOf<MessageImageItem>()
                        for (i in 0 until arr.length()) {
                            val o = arr.optJSONObject(i) ?: continue
                            val path = o.optString("localPath")
                            if (path.isNotBlank() && File(path).isFile) {
                                list += MessageImageItem(
                                    id = o.optString("id"),
                                    name = o.optString("name"),
                                    localPath = path,
                                    remoteSessionId = o.optString("remoteSessionId"),
                                    remoteDurableId = o.optString("remoteDurableId"),
                                )
                            }
                        }
                        if (list.isNotEmpty()) byMessageId[msgId] = list
                    }
                    val hashes = root.optJSONObject("hashes")
                    hashes?.keys()?.forEach { k ->
                        val p = hashes.optString(k)
                        if (p.isNotBlank() && File(p).isFile) byHashOrId[k] = p
                    }
                }
            }
        }
    }

    fun archiveImageFile(
        context: Context,
        sourceFile: File,
        attachmentId: String,
        name: String,
        sha256: String = "",
        messageId: String = "",
    ): MessageImageItem? {
        init(context)
        val dir = cacheDir ?: return null
        if (!sourceFile.isFile || sourceFile.length() <= 0L) return null
        val target = File(dir, "img_${attachmentId.replace(Regex("[^A-Za-z0-9_-]"), "_")}.jpg")
        val ok = runCatching {
            if (!target.isFile || target.length() == 0L) {
                val bmp = decodeOrientedBitmap(sourceFile, maxEdge = 1600) ?: return null
                try {
                    FileOutputStream(target).use { out ->
                        bmp.compress(Bitmap.CompressFormat.JPEG, 88, out)
                    }
                } finally {
                    bmp.recycle()
                }
            }
            true
        }.getOrDefault(false)
        if (!ok || !target.isFile) return null

        val item = MessageImageItem(
            id = attachmentId,
            name = name.ifBlank { "图片" },
            localPath = target.absolutePath,
            remoteDurableId = if (sha256.isNotBlank()) "sha256:$sha256" else "",
        )
        synchronized(lock) {
            if (messageId.isNotBlank()) {
                val list = byMessageId.getOrPut(messageId) { mutableListOf() }
                if (list.none { it.id == item.id }) list += item
            }
            byHashOrId[attachmentId] = target.absolutePath
            if (sha256.isNotBlank()) {
                byHashOrId[sha256] = target.absolutePath
                byHashOrId["sha256:$sha256"] = target.absolutePath
            }
            pruneAndPersistLocked()
        }
        return item
    }

    fun saveRemoteBytes(
        context: Context,
        durableKey: String,
        bytes: ByteArray,
    ): String? {
        init(context)
        val dir = cacheDir ?: return null
        if (bytes.isEmpty()) return null
        val safeKey = durableKey.replace(Regex("[^A-Za-z0-9_-]"), "_").take(80)
        val target = File(dir, "remote_$safeKey.jpg")
        runCatching {
            FileOutputStream(target).use { it.write(bytes) }
        }.onFailure { return null }
        synchronized(lock) {
            byHashOrId[durableKey] = target.absolutePath
            pruneAndPersistLocked()
        }
        return target.absolutePath
    }

    fun saveLegacyThumbnailBytes(
        context: Context,
        messageId: String,
        attachmentId: String,
        name: String,
        jpegBytes: ByteArray,
    ): MessageImageItem? {
        init(context)
        val dir = cacheDir ?: return null
        val target = File(dir, "thumb_${attachmentId.replace(Regex("[^A-Za-z0-9_-]"), "_")}.jpg")
        if (!target.isFile) {
            runCatching { FileOutputStream(target).use { it.write(jpegBytes) } }.onFailure { return null }
        }
        return MessageImageItem(id = attachmentId, name = name, localPath = target.absolutePath)
    }

    fun imagesForMessage(messageId: String): List<MessageImageItem> = synchronized(lock) {
        byMessageId[messageId]?.filter { it.localPath.isNotBlank() && File(it.localPath).isFile }.orEmpty()
    }

    fun findLocalPath(vararg keys: String): String = synchronized(lock) {
        for (k in keys) {
            if (k.isBlank()) continue
            val p = byHashOrId[k]
            if (!p.isNullOrBlank() && File(p).isFile) return@synchronized p
        }
        ""
    }

    fun decodeOrientedBitmap(file: File, maxEdge: Int = 2048): Bitmap? {
        if (!file.isFile) return null
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.absolutePath, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        val maxDim = maxOf(bounds.outWidth, bounds.outHeight)
        while (maxDim / sample > maxEdge) sample *= 2
        val raw = BitmapFactory.decodeFile(
            file.absolutePath,
            BitmapFactory.Options().apply { inSampleSize = sample },
        ) ?: return null
        val orientation = runCatching {
            ExifInterface(file.absolutePath).getAttributeInt(
                ExifInterface.TAG_ORIENTATION,
                ExifInterface.ORIENTATION_NORMAL,
            )
        }.getOrDefault(ExifInterface.ORIENTATION_NORMAL)
        return applyExifOrientation(raw, orientation)
    }

    fun decodeOrientedBitmapFromUri(context: Context, uri: Uri, maxEdge: Int = 2048): Bitmap? {
        val rawBytes = context.contentResolver.openInputStream(uri)?.use { it.readBytes() } ?: return null
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        val maxDim = maxOf(bounds.outWidth, bounds.outHeight)
        while (maxDim / sample > maxEdge) sample *= 2
        val raw = BitmapFactory.decodeByteArray(
            rawBytes,
            0,
            rawBytes.size,
            BitmapFactory.Options().apply { inSampleSize = sample },
        ) ?: return null
        val orientation = runCatching {
            ExifInterface(rawBytes.inputStream()).getAttributeInt(
                ExifInterface.TAG_ORIENTATION,
                ExifInterface.ORIENTATION_NORMAL,
            )
        }.getOrDefault(ExifInterface.ORIENTATION_NORMAL)
        return applyExifOrientation(raw, orientation)
    }

    private fun applyExifOrientation(bitmap: Bitmap, orientation: Int): Bitmap {
        val matrix = Matrix()
        when (orientation) {
            ExifInterface.ORIENTATION_ROTATE_90 -> matrix.postRotate(90f)
            ExifInterface.ORIENTATION_ROTATE_180 -> matrix.postRotate(180f)
            ExifInterface.ORIENTATION_ROTATE_270 -> matrix.postRotate(270f)
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.preScale(-1f, 1f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> matrix.preScale(1f, -1f)
            else -> return bitmap
        }
        val rotated = Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true)
        if (rotated !== bitmap) bitmap.recycle()
        return rotated
    }

    private fun pruneAndPersistLocked() {
        val dir = cacheDir ?: return
        val files = dir.listFiles()?.filter { it.isFile && it.name.endsWith(".jpg") }?.sortedBy { it.lastModified() }.orEmpty()
        var total = files.sumOf { it.length() }
        for (f in files) {
            if (total <= MAX_CACHE_BYTES) break
            total -= f.length()
            f.delete()
        }
        val idx = indexFile ?: return
        runCatching {
            val root = JSONObject()
            val msgs = JSONObject()
            byMessageId.forEach { (k, list) ->
                val arr = JSONArray()
                list.filter { File(it.localPath).isFile }.forEach { item ->
                    arr.put(
                        JSONObject()
                            .put("id", item.id)
                            .put("name", item.name)
                            .put("localPath", item.localPath)
                            .put("remoteSessionId", item.remoteSessionId)
                            .put("remoteDurableId", item.remoteDurableId),
                    )
                }
                if (arr.length() > 0) msgs.put(k, arr)
            }
            val hashes = JSONObject()
            byHashOrId.forEach { (k, p) -> if (File(p).isFile) hashes.put(k, p) }
            root.put("messages", msgs).put("hashes", hashes)
            idx.writeText(root.toString(), Charsets.UTF_8)
        }
    }
}
