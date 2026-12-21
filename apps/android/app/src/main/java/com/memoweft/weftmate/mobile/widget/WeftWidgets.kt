package com.memoweft.weftmate.mobile.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews
import com.memoweft.weftmate.mobile.NativeActivity
import com.memoweft.weftmate.mobile.R
import com.memoweft.weftmate.mobile.core.AppPreferences
import org.json.JSONObject

object WeftWidgetUpdater {
    const val EXTRA_WIDGET_ACTION = "mweft_widget_action"
    const val ACTION_OPEN_CHAT = "open_chat"
    const val ACTION_NEW_CHAT = "new_chat"
    const val ACTION_START_VOICE = "start_voice"
    const val ACTION_PICK_ATTACH = "pick_attach"

    fun saveAndRefresh(
        context: Context,
        displayName: String,
        hostSummary: String,
        recentTitle: String,
        recentPreview: String,
    ) {
        val snapshot = JSONObject()
            .put("displayName", displayName)
            .put("hostSummary", hostSummary)
            .put("recentTitle", recentTitle)
            .put("recentPreview", recentPreview)
            .toString()
        AppPreferences(context).setWidgetSnapshotJson(snapshot)
        refreshAll(context)
    }

    fun refreshAll(context: Context) {
        val manager = AppWidgetManager.getInstance(context)
        val quickIds = manager.getAppWidgetIds(ComponentName(context, WeftQuickWidgetProvider::class.java))
        if (quickIds.isNotEmpty()) {
            WeftQuickWidgetProvider.updateWidgets(context, manager, quickIds)
        }
        val statusIds = manager.getAppWidgetIds(ComponentName(context, WeftStatusWidgetProvider::class.java))
        if (statusIds.isNotEmpty()) {
            WeftStatusWidgetProvider.updateWidgets(context, manager, statusIds)
        }
    }

    internal fun launchPendingIntent(context: Context, action: String, reqCode: Int): PendingIntent {
        val intent = Intent(context, NativeActivity::class.java).apply {
            this.action = "com.memoweft.weftmate.widget.$action"
            putExtra(EXTRA_WIDGET_ACTION, action)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        return PendingIntent.getActivity(
            context,
            reqCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    internal fun readSnapshot(context: Context): JSONObject {
        val raw = AppPreferences(context).widgetSnapshotJson()
        return runCatching { if (raw.isNotBlank()) JSONObject(raw) else JSONObject() }.getOrDefault(JSONObject())
    }
}

class WeftQuickWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        updateWidgets(context, appWidgetManager, appWidgetIds)
    }

    companion object {
        fun updateWidgets(context: Context, manager: AppWidgetManager, ids: IntArray) {
            val snap = WeftWidgetUpdater.readSnapshot(context)
            val status = snap.optString("hostSummary").ifBlank { "随时待命" }
            for (id in ids) {
                val views = RemoteViews(context.packageName, R.layout.widget_weft_quick)
                views.setTextViewText(R.id.widget_quick_status, status)
                views.setOnClickPendingIntent(
                    R.id.widget_quick_root,
                    WeftWidgetUpdater.launchPendingIntent(context, WeftWidgetUpdater.ACTION_OPEN_CHAT, 2001),
                )
                views.setOnClickPendingIntent(
                    R.id.widget_btn_chat,
                    WeftWidgetUpdater.launchPendingIntent(context, WeftWidgetUpdater.ACTION_NEW_CHAT, 2002),
                )
                views.setOnClickPendingIntent(
                    R.id.widget_btn_voice,
                    WeftWidgetUpdater.launchPendingIntent(context, WeftWidgetUpdater.ACTION_START_VOICE, 2003),
                )
                views.setOnClickPendingIntent(
                    R.id.widget_btn_attach,
                    WeftWidgetUpdater.launchPendingIntent(context, WeftWidgetUpdater.ACTION_PICK_ATTACH, 2004),
                )
                manager.updateAppWidget(id, views)
            }
        }
    }
}

class WeftStatusWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        updateWidgets(context, appWidgetManager, appWidgetIds)
    }

    companion object {
        fun updateWidgets(context: Context, manager: AppWidgetManager, ids: IntArray) {
            val snap = WeftWidgetUpdater.readSnapshot(context)
            val user = snap.optString("displayName").ifBlank { "M-Weft 织忆" }
            val host = snap.optString("hostSummary").ifBlank { "手机直连模式" }
            val recentTitle = snap.optString("recentTitle").ifBlank { "最近对话" }
            val recentPreview = snap.optString("recentPreview").ifBlank { "点击打开 M-Weft 继续对话或随时发问。" }
            for (id in ids) {
                val views = RemoteViews(context.packageName, R.layout.widget_weft_status)
                views.setTextViewText(R.id.widget_status_user, user)
                views.setTextViewText(R.id.widget_status_host, host)
                views.setTextViewText(R.id.widget_status_recent_title, recentTitle)
                views.setTextViewText(R.id.widget_status_recent_preview, recentPreview)
                views.setOnClickPendingIntent(
                    R.id.widget_status_root,
                    WeftWidgetUpdater.launchPendingIntent(context, WeftWidgetUpdater.ACTION_OPEN_CHAT, 2011),
                )
                views.setOnClickPendingIntent(
                    R.id.widget_status_new,
                    WeftWidgetUpdater.launchPendingIntent(context, WeftWidgetUpdater.ACTION_NEW_CHAT, 2012),
                )
                views.setOnClickPendingIntent(
                    R.id.widget_status_btn_chat,
                    WeftWidgetUpdater.launchPendingIntent(context, WeftWidgetUpdater.ACTION_OPEN_CHAT, 2013),
                )
                views.setOnClickPendingIntent(
                    R.id.widget_status_btn_voice,
                    WeftWidgetUpdater.launchPendingIntent(context, WeftWidgetUpdater.ACTION_START_VOICE, 2014),
                )
                views.setOnClickPendingIntent(
                    R.id.widget_status_btn_attach,
                    WeftWidgetUpdater.launchPendingIntent(context, WeftWidgetUpdater.ACTION_PICK_ATTACH, 2015),
                )
                manager.updateAppWidget(id, views)
            }
        }
    }
}
