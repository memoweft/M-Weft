package com.memoweft.weftmate.mobile

import android.inputmethodservice.InputMethodService
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import com.memoweft.weftmate.mobile.core.RuntimeLog
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Silent, zero-UI built-in InputMethodService used exclusively on-demand via Root `ime set`
 * to inject arbitrary UTF-8 / Chinese / emoji text directly via InputConnection.commitText()
 * into stubborn editors (e.g. WeChat MMEditText, Taobao, Meituan, Soul), then immediately
 * restore the user's original keyboard.
 */
class WeftInputMethodService : InputMethodService() {

    override fun onCreate() {
        super.onCreate()
        activeInstance = this
    }

    override fun onDestroy() {
        if (activeInstance === this) activeInstance = null
        super.onDestroy()
    }

    override fun onBindInput() {
        super.onBindInput()
        activeInstance = this
        signalIfConnected()
    }

    override fun onStartInput(attribute: EditorInfo?, restarting: Boolean) {
        super.onStartInput(attribute, restarting)
        activeInstance = this
        signalIfConnected()
    }

    override fun onStartInputView(info: EditorInfo?, restarting: Boolean) {
        super.onStartInputView(info, restarting)
        activeInstance = this
        signalIfConnected()
    }

    // Keep zero soft keyboard UI so we never obscure the Send button or chat area during automation.
    override fun onEvaluateInputViewShown(): Boolean = false

    override fun onEvaluateFullscreenMode(): Boolean = false

    override fun onCreateInputView(): View = View(this)

    private fun signalIfConnected() {
        if (currentInputConnection != null) {
            readyLatchRef.getAndSet(null)?.countDown()
        }
    }

    private fun commitTextOnMain(text: String): Boolean {
        val ic: InputConnection = currentInputConnection ?: return false
        return runCatching {
            ic.beginBatchEdit()
            // Clear accidental stray blank/newline-only residue (e.g. from prior Enter key) before inserting clean text
            val before = ic.getTextBeforeCursor(8, 0)?.toString().orEmpty()
            val after = ic.getTextAfterCursor(8, 0)?.toString().orEmpty()
            if ((before.isNotEmpty() || after.isNotEmpty()) && before.isBlank() && after.isBlank()) {
                ic.deleteSurroundingText(before.length, after.length)
            }
            val ok = ic.commitText(text, 1)
            ic.finishComposingText()
            ic.endBatchEdit()
            ok
        }.getOrElse { err ->
            RuntimeLog.w("Control", "WeftIME commitText 异常: ${err.message}")
            false
        }
    }

    companion object {
        private val mainHandler = Handler(Looper.getMainLooper())

        @Volatile
        var activeInstance: WeftInputMethodService? = null
            private set

        private val readyLatchRef = AtomicReference<CountDownLatch?>(null)

        fun hasLiveConnection(): Boolean = activeInstance?.currentInputConnection != null

        fun prepareWaitLatch(): CountDownLatch {
            val latch = CountDownLatch(1)
            readyLatchRef.set(latch)
            if (hasLiveConnection()) {
                latch.countDown()
            }
            return latch
        }

        fun awaitConnection(latch: CountDownLatch, timeoutMs: Long): Boolean {
            if (hasLiveConnection()) return true
            return runCatching { latch.await(timeoutMs, TimeUnit.MILLISECONDS) }.getOrDefault(false) && hasLiveConnection()
        }

        /** Synchronously commits UTF-8 text into the currently bound editor on the main thread. */
        fun commitTextSync(text: String, timeoutMs: Long = 1500L): Boolean {
            val inst = activeInstance ?: return false
            if (Looper.myLooper() == Looper.getMainLooper()) {
                return inst.commitTextOnMain(text)
            }
            val done = CountDownLatch(1)
            val result = AtomicBoolean(false)
            mainHandler.post {
                result.set(inst.commitTextOnMain(text))
                done.countDown()
            }
            runCatching { done.await(timeoutMs, TimeUnit.MILLISECONDS) }
            return result.get()
        }
    }
}
