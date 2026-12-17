package com.memoweft.weftmate.mobile.core

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Geocoder
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.CancellationSignal
import android.os.Looper
import androidx.core.content.ContextCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import java.util.Locale
import kotlin.coroutines.resume

data class LocationSnapshot(
    val latitude: Double,
    val longitude: Double,
    val accuracyMeters: Float,
    val provider: String,
    val address: String,
    val city: String,
    val district: String,
    val timestampMs: Long,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("latitude", latitude)
        .put("longitude", longitude)
        .put("accuracyMeters", accuracyMeters.toDouble())
        .put("provider", provider)
        .put("address", address)
        .put("city", city)
        .put("district", district)
        .put("timestampMs", timestampMs)

    fun shortSummary(): String = when {
        address.isNotBlank() -> address
        city.isNotBlank() -> "$city $district".trim()
        else -> String.format(Locale.US, "%.5f, %.5f", latitude, longitude)
    }
}

/**
 * Pure Android Framework on-demand location & reverse-geocoding helper.
 * Zero Google Play Services dependency; never runs in the background.
 */
object LocationEngine {

    fun hasPermission(context: Context): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED

    @SuppressLint("MissingPermission")
    suspend fun fetchCurrentLocation(context: Context): LocationSnapshot = withContext(Dispatchers.IO) {
        if (!hasPermission(context)) {
            throw IllegalStateException("未授予位置信息权限，请先在「权限与后台运行」中开启")
        }
        val lm = context.getSystemService(Context.LOCATION_SERVICE) as LocationManager
        val providers = buildList {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && lm.isProviderEnabled(LocationManager.FUSED_PROVIDER)) {
                add(LocationManager.FUSED_PROVIDER)
            }
            if (lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) add(LocationManager.NETWORK_PROVIDER)
            if (lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) add(LocationManager.GPS_PROVIDER)
        }
        if (providers.isEmpty()) {
            throw IllegalStateException("系统定位服务未开启，请先打开手机定位开关")
        }

        // Fast path: check recent cached fix (< 2 minutes)
        val bestLast = providers.mapNotNull { runCatching { lm.getLastKnownLocation(it) }.getOrNull() }
            .maxByOrNull { it.time }
        val now = System.currentTimeMillis()
        val loc = if (bestLast != null && now - bestLast.time <= 120_000L) {
            bestLast
        } else {
            withTimeoutOrNull(8_000L) { requestFreshFix(context, lm, providers.first()) }
                ?: bestLast
                ?: throw IllegalStateException("暂时无法获取定位信号，请在窗边或开启网络定位后重试")
        }

        val (address, city, district) = reverseGeocode(context, loc.latitude, loc.longitude)
        val snap = LocationSnapshot(
            latitude = loc.latitude,
            longitude = loc.longitude,
            accuracyMeters = loc.accuracy,
            provider = loc.provider ?: "unknown",
            address = address,
            city = city,
            district = district,
            timestampMs = loc.time.takeIf { it > 0L } ?: now,
        )
        RuntimeLog.i("Location", "定位成功: ${snap.shortSummary()} (±${snap.accuracyMeters.toInt()}m)")
        snap
    }

    @SuppressLint("MissingPermission")
    private suspend fun requestFreshFix(
        context: Context,
        lm: LocationManager,
        provider: String,
    ): Location? = suspendCancellableCoroutine { cont ->
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val signal = CancellationSignal()
            cont.invokeOnCancellation { signal.cancel() }
            runCatching {
                lm.getCurrentLocation(provider, signal, context.mainExecutor) { location ->
                    if (cont.isActive) cont.resume(location)
                }
            }.onFailure {
                if (cont.isActive) cont.resume(null)
            }
        } else {
            val listener = object : LocationListener {
                override fun onLocationChanged(location: Location) {
                    lm.removeUpdates(this)
                    if (cont.isActive) cont.resume(location)
                }
            }
            cont.invokeOnCancellation { runCatching { lm.removeUpdates(listener) } }
            runCatching {
                @Suppress("DEPRECATION")
                lm.requestSingleUpdate(provider, listener, Looper.getMainLooper())
            }.onFailure {
                if (cont.isActive) cont.resume(null)
            }
        }
    }

    private fun reverseGeocode(context: Context, lat: Double, lon: Double): Triple<String, String, String> {
        if (!Geocoder.isPresent()) return Triple("", "", "")
        return runCatching {
            val geocoder = Geocoder(context, Locale.CHINA)
            @Suppress("DEPRECATION")
            val list = geocoder.getFromLocation(lat, lon, 1)
            val a = list?.firstOrNull() ?: return Triple("", "", "")
            val city = a.locality.orEmpty().ifBlank { a.adminArea.orEmpty() }
            val district = a.subLocality.orEmpty()
            val line = a.getAddressLine(0).orEmpty()
                .ifBlank { listOf(a.adminArea, a.locality, a.subLocality, a.thoroughfare, a.featureName).filterNotNull().distinct().joinToString("") }
            Triple(line, city, district)
        }.getOrDefault(Triple("", "", ""))
    }
}
