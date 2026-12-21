package com.memoweft.weftmate.mobile.core

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.health.connect.HealthConnectManager
import android.health.connect.ReadRecordsRequestUsingFilters
import android.health.connect.TimeInstantRangeFilter
import android.health.connect.datatypes.ExerciseSessionRecord
import android.health.connect.datatypes.HeartRateRecord
import android.health.connect.datatypes.OxygenSaturationRecord
import android.health.connect.datatypes.SleepSessionRecord
import android.health.connect.datatypes.StepsRecord
import android.health.connect.datatypes.TotalCaloriesBurnedRecord
import android.os.Build
import android.os.OutcomeReceiver
import androidx.annotation.RequiresApi
import androidx.core.content.ContextCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import kotlin.coroutines.resume

data class DailyHealthSummary(
    val day: String,
    val steps: Long? = null,
    val sleepMinutes: Double? = null,
    val restingHeartRateBpm: Double? = null,
    val exerciseMinutes: Double? = null,
    val activeEnergyKcal: Double? = null,
    val spo2Pct: Double? = null,
    val source: String = "Health Connect",
) {
    val hasAnyData: Boolean
        get() = steps != null || sleepMinutes != null || restingHeartRateBpm != null ||
            exerciseMinutes != null || activeEnergyKcal != null || spo2Pct != null

    /**
     * Converts to the exact Windows host schema validated by src/personal-health/records-schema.mjs (v2).
     */
    fun toHostBatchItem(): JSONObject {
        val health = JSONObject()
            .put("version", 2)
            .put("status", if (hasAnyData) "available" else "unavailable")
            .put("steps", steps ?: JSONObject.NULL)
            .put("sleepMinutes", sleepMinutes ?: JSONObject.NULL)
            .put("restingHeartRateBpm", restingHeartRateBpm ?: JSONObject.NULL)
            .put("exerciseMinutes", exerciseMinutes ?: JSONObject.NULL)
            .put("workouts", JSONArray())
        if (hasAnyData) {
            if (activeEnergyKcal != null) health.put("activeEnergyKcal", activeEnergyKcal)
            if (spo2Pct != null) health.put("spo2Pct", spo2Pct)
        }
        return JSONObject()
            .put("day", day)
            .put("health", health)
    }

    fun toDisplayText(): String = buildString {
        append("$day：")
        val parts = mutableListOf<String>()
        steps?.let { parts += "步数 $it 步" }
        sleepMinutes?.let { parts += String.format("睡眠 %.1f 小时", it / 60.0) }
        restingHeartRateBpm?.let { parts += String.format("静息心率 %.0f bpm", it) }
        spo2Pct?.let { parts += String.format("血氧 %.1f%%", it) }
        exerciseMinutes?.let { parts += String.format("运动 %.0f 分钟", it) }
        activeEnergyKcal?.let { parts += String.format("消耗 %.0f 千卡", it) }
        if (parts.isEmpty()) append("暂无健康记录") else append(parts.joinToString(" · "))
    }
}

/**
 * Pure Android Framework Health Connect reader (API 34+ / Android 14 & 15)
 * with graceful fallback and direct schema-compatible sync to Windows M-Weft host.
 */
object HealthEngine {
    val HEALTH_PERMISSIONS: Array<String> = arrayOf(
        "android.permission.health.READ_STEPS",
        "android.permission.health.READ_HEART_RATE",
        "android.permission.health.READ_SLEEP",
        "android.permission.health.READ_OXYGEN_SATURATION",
        "android.permission.health.READ_EXERCISE",
        "android.permission.health.READ_TOTAL_CALORIES_BURNED",
    )

    fun isFrameworkSupported(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE

    fun hasAnyHealthPermission(context: Context): Boolean {
        if (!isFrameworkSupported()) return false
        return HEALTH_PERMISSIONS.any {
            ContextCompat.checkSelfPermission(context, it) == PackageManager.PERMISSION_GRANTED
        }
    }

    fun openHealthConnectSettings(context: Context) {
        val intents = listOf(
            Intent("android.health.connect.action.MANAGE_HEALTH_PERMISSIONS").putExtra(Intent.EXTRA_PACKAGE_NAME, context.packageName),
            Intent("android.health.connect.action.HEALTH_HOME_SETTINGS"),
        )
        for (i in intents) {
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (runCatching { context.startActivity(i); true }.getOrDefault(false)) return
        }
        PermissionsCenter.openAppDetails(context)
    }

    suspend fun readRecentDays(context: Context, days: Int = 7): List<DailyHealthSummary> = withContext(Dispatchers.IO) {
        if (!isFrameworkSupported()) {
            RuntimeLog.w("Health", "当前系统版本 < Android 14，暂不支持原生框架 Health Connect")
            return@withContext emptyList()
        }
        if (!hasAnyHealthPermission(context)) {
            return@withContext emptyList()
        }
        readRecentDaysApi34(context, days.coerceIn(1, 30))
    }

    @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
    private suspend fun readRecentDaysApi34(context: Context, days: Int): List<DailyHealthSummary> {
        val manager = context.getSystemService(HealthConnectManager::class.java) ?: return emptyList()
        val zone = ZoneId.systemDefault()
        val today = LocalDate.now(zone)
        val results = mutableListOf<DailyHealthSummary>()

        for (offset in 0 until days) {
            val date = today.minusDays(offset.toLong())
            val start = date.atStartOfDay(zone).toInstant()
            val end = date.plusDays(1).atStartOfDay(zone).toInstant()
            val sleepStart = date.minusDays(1).atTime(18, 0).atZone(zone).toInstant()

            val steps = readRecordsSafe(context, manager, StepsRecord::class.java, start, end)
                .sumOf { it.count }.takeIf { it > 0L }
            val sleepMins = readRecordsSafe(context, manager, SleepSessionRecord::class.java, sleepStart, end)
                .sumOf { Duration.between(it.startTime, it.endTime).toMinutes().coerceAtLeast(0L) }
                .takeIf { it > 0L }?.toDouble()?.coerceAtMost(1440.0)
            val hrSamples = readRecordsSafe(context, manager, HeartRateRecord::class.java, start, end)
                .flatMap { it.samples }.map { it.beatsPerMinute }
            val restingHr = hrSamples.takeIf { it.isNotEmpty() }?.let { list ->
                val sorted = list.sorted()
                sorted[(sorted.size * 0.15).toInt().coerceIn(0, sorted.lastIndex)].toDouble()
            }
            val spo2Values = readRecordsSafe(context, manager, OxygenSaturationRecord::class.java, start, end)
                .map { it.percentage.value }
            val spo2 = spo2Values.takeIf { it.isNotEmpty() }?.average()?.coerceIn(50.0, 100.0)
            val exMins = readRecordsSafe(context, manager, ExerciseSessionRecord::class.java, start, end)
                .sumOf { Duration.between(it.startTime, it.endTime).toMinutes().coerceAtLeast(0L) }
                .takeIf { it > 0L }?.toDouble()?.coerceAtMost(1440.0)
            val kcal = readRecordsSafe(context, manager, TotalCaloriesBurnedRecord::class.java, start, end)
                .sumOf { it.energy.inCalories / 1000.0 }.takeIf { it > 0.0 }

            results += DailyHealthSummary(
                day = date.toString(),
                steps = steps,
                sleepMinutes = sleepMins,
                restingHeartRateBpm = restingHr,
                exerciseMinutes = exMins,
                activeEnergyKcal = kcal,
                spo2Pct = spo2,
            )
        }
        RuntimeLog.i("Health", "已读取最近 $days 天健康数据，有记录天数=${results.count { it.hasAnyData }}")
        return results
    }

    @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
    private suspend fun <T : android.health.connect.datatypes.Record> readRecordsSafe(
        context: Context,
        manager: HealthConnectManager,
        type: Class<T>,
        start: Instant,
        end: Instant,
    ): List<T> = suspendCancellableCoroutine { cont ->
        runCatching {
            val filter = TimeInstantRangeFilter.Builder().setStartTime(start).setEndTime(end).build()
            val req = ReadRecordsRequestUsingFilters.Builder(type).setTimeRangeFilter(filter).build()
            manager.readRecords(
                req,
                context.mainExecutor,
                object : OutcomeReceiver<android.health.connect.ReadRecordsResponse<T>, android.health.connect.HealthConnectException> {
                    override fun onResult(result: android.health.connect.ReadRecordsResponse<T>) {
                        if (cont.isActive) cont.resume(result.records)
                    }
                    override fun onError(error: android.health.connect.HealthConnectException) {
                        if (cont.isActive) cont.resume(emptyList())
                    }
                },
            )
        }.onFailure {
            if (cont.isActive) cont.resume(emptyList())
        }
    }
}
