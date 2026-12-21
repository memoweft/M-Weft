package com.memoweft.weftmate.mobile.core

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.Locale
import java.util.TimeZone

data class UserProfile(
    val cloudAccountId: String = "",
    val email: String = "",
    val displayName: String = "",
    val avatarMimeType: String = "",
    val avatarBase64: String = "",
    val bio: String = "",
    val aiCallName: String = "",
    val gender: String = "",      // "", "male", "female", "other"
    val birthday: String = "",    // YYYY-MM-DD or ""
    val region: String = "",
    val occupation: String = "",
    val phone: String = "",
    val website: String = "",
    val timezone: String = "",
    val language: String = "",
    val revision: Long = 0L,
    val updatedAt: String = "",
) {
    val hasAvatar: Boolean get() = avatarMimeType.isNotBlank() && avatarBase64.isNotBlank()

    fun effectiveName(fallbackEmail: String = email): String =
        displayName.trim().ifBlank {
            fallbackEmail.substringBefore('@').trim().ifBlank { "M-Weft 用户" }
        }

    fun genderLabel(): String = when (gender) {
        "male" -> "男"
        "female" -> "女"
        "other" -> "其他"
        else -> "保密"
    }

    fun toJson(): JSONObject {
        val obj = JSONObject()
            .put("cloudAccountId", cloudAccountId)
            .put("email", email)
            .put("displayName", displayName)
            .put("bio", bio)
            .put("aiCallName", aiCallName)
            .put("gender", gender)
            .put("birthday", birthday)
            .put("region", region)
            .put("occupation", occupation)
            .put("phone", phone)
            .put("website", website)
            .put("timezone", timezone)
            .put("language", language)
            .put("revision", revision)
            .put("updatedAt", updatedAt)
        if (hasAvatar) {
            obj.put(
                "avatar",
                JSONObject()
                    .put("mimeType", avatarMimeType)
                    .put("dataBase64", avatarBase64),
            )
        } else {
            obj.put("avatar", JSONObject.NULL)
        }
        return obj
    }

    companion object {
        fun fromJson(obj: JSONObject?): UserProfile {
            if (obj == null) return UserProfile()
            val avatar = obj.optJSONObject("avatar")
            return UserProfile(
                cloudAccountId = obj.optString("cloudAccountId").trim(),
                email = obj.optString("email").trim(),
                displayName = obj.optString("displayName").trim(),
                avatarMimeType = avatar?.optString("mimeType").orEmpty().trim(),
                avatarBase64 = avatar?.optString("dataBase64").orEmpty().trim(),
                bio = obj.optString("bio").trim(),
                aiCallName = obj.optString("aiCallName").trim(),
                gender = obj.optString("gender").trim().lowercase(Locale.US),
                birthday = obj.optString("birthday").trim(),
                region = obj.optString("region").trim(),
                occupation = obj.optString("occupation").trim(),
                phone = obj.optString("phone").trim(),
                website = obj.optString("website").trim(),
                timezone = obj.optString("timezone").trim().ifBlank { TimeZone.getDefault().id },
                language = obj.optString("language").trim().ifBlank { Locale.getDefault().toLanguageTag() },
                revision = obj.optLong("revision", obj.optLong("profileRevision", 0L)),
                updatedAt = obj.optString("updatedAt").trim(),
            )
        }

        fun decodeAvatarBitmap(base64: String): Bitmap? {
            if (base64.isBlank()) return null
            return runCatching {
                val bytes = Base64.decode(base64, Base64.DEFAULT)
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
            }.getOrNull()
        }

        /**
         * Reads a picked image URI, center-crops to a square, scales to 256x256,
         * and compresses to JPEG under 96 KB so it safely satisfies the 128 KB cloud/host limit.
         */
        suspend fun encodeAvatarFromUri(context: Context, uri: Uri): Pair<String, String> = withContext(Dispatchers.IO) {
            val rawBytes = context.contentResolver.openInputStream(uri)?.use { it.readBytes() }
                ?: throw IllegalStateException("无法读取所选图片")
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, bounds)
            val maxDim = maxOf(bounds.outWidth, bounds.outHeight).coerceAtLeast(1)
            var sample = 1
            while (maxDim / sample > 1024) sample *= 2
            val decoded = BitmapFactory.decodeByteArray(
                rawBytes,
                0,
                rawBytes.size,
                BitmapFactory.Options().apply { inSampleSize = sample },
            ) ?: throw IllegalStateException("不支持的图片格式")

            val side = minOf(decoded.width, decoded.height)
            val x = (decoded.width - side) / 2
            val y = (decoded.height - side) / 2
            val cropped = Bitmap.createBitmap(decoded, x, y, side, side)
            if (cropped != decoded) decoded.recycle()
            encodeAvatarFromBitmap(cropped)
        }

        /**
         * Scales a pre-cropped square Bitmap to 256x256 and compresses to JPEG under 96 KB
         * so it safely satisfies the 128 KB cloud and Windows host avatar limit.
         */
        suspend fun encodeAvatarFromBitmap(source: Bitmap): Pair<String, String> = withContext(Dispatchers.IO) {
            val scaled = if (source.width == 256 && source.height == 256) {
                source
            } else {
                Bitmap.createScaledBitmap(source, 256, 256, true)
            }
            var quality = 88
            var encoded: ByteArray
            while (true) {
                val out = ByteArrayOutputStream()
                scaled.compress(Bitmap.CompressFormat.JPEG, quality, out)
                encoded = out.toByteArray()
                if (encoded.size <= 96 * 1024 || quality <= 45) break
                quality -= 10
            }
            if (scaled !== source) scaled.recycle()
            if (encoded.size > 128 * 1024) throw IllegalStateException("头像体积过大，请换一张图片")
            "image/jpeg" to Base64.encodeToString(encoded, Base64.NO_WRAP)
        }
    }
}
