package com.memoweft.weftmate.mobile

import android.util.Log

/**
 * Bridge into the shared pure-Rust `libweft_mobile_ffi.so` library (weft-core + weft-memory).
 * Gracefully degrades to Kotlin fallback if the native `.so` has not yet been packaged in this APK.
 */
object WeftRustCore {
    private const val TAG = "WeftRustCore"

    @Volatile
    var isNativeLoaded: Boolean = false
        private set

    init {
        try {
            System.loadLibrary("weft_mobile_ffi")
            isNativeLoaded = true
        } catch (err: UnsatisfiedLinkError) {
            Log.i(TAG, "libweft_mobile_ffi.so not bundled in APK; using Kotlin fallback: ${err.message}")
            isNativeLoaded = false
        }
    }

    external fun nativeVersion(): String
    external fun nativeMaskSecretJson(input: String): String
    external fun nativeAssessQualityJson(input: String, layer: String): String

    fun versionOrFallback(): String {
        return if (isNativeLoaded) {
            runCatching { nativeVersion() }.getOrDefault("kotlin-fallback")
        } else {
            "kotlin-fallback"
        }
    }
}
