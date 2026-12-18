package com.memoweft.weftmate.mobile

import com.memoweft.weftmate.mobile.core.AndroidTurnCoordinator
import com.memoweft.weftmate.mobile.core.ControlPhase
import com.memoweft.weftmate.mobile.core.EnqueueTurnResult
import com.memoweft.weftmate.mobile.core.QueuedTurnSource
import com.memoweft.weftmate.mobile.core.SteerConflictOutcome
import com.memoweft.weftmate.mobile.core.TimelineRow
import com.memoweft.weftmate.mobile.core.TurnIntent
import com.memoweft.weftmate.mobile.core.projectHostTimeline
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AndroidTurnCoordinatorAndThinkingUnitTest {

    @Test
    fun `turn coordinator enforces max 5 queue, 3s dedupe, promote, cancel, and pause on kill`() {
        var now = 10_000L
        val coordinator = AndroidTurnCoordinator(clockMs = { now })

        // Duplicate within 3s is ignored
        val r1 = coordinator.enqueue("帮我查明天天气", QueuedTurnSource.ChatComposer)
        assertTrue(r1 is EnqueueTurnResult.Accepted)
        val dup = coordinator.enqueue("帮我查明天天气", QueuedTurnSource.ChatComposer)
        assertEquals(EnqueueTurnResult.Duplicate, dup)

        // Fill up to 5 items
        now += 4_000L
        for (i in 2..5) {
            val res = coordinator.enqueue("任务 $i", QueuedTurnSource.ChatComposer)
            assertTrue(res is EnqueueTurnResult.Accepted)
        }
        assertEquals(5, coordinator.size())

        // 6th item returns QueueFull(5)
        val full = coordinator.enqueue("任务 6", QueuedTurnSource.ChatComposer)
        assertEquals(EnqueueTurnResult.QueueFull(5), full)

        // Pause prevents auto pop; resume restores FIFO
        coordinator.pauseQueue("已急停")
        assertTrue(coordinator.isPaused())
        assertNull(coordinator.popNextIfReady())
        assertTrue(coordinator.resumeQueue())
        assertFalse(coordinator.isPaused())

        // Promote specific item to immediate steer
        val thirdId = coordinator.snapshot()[2].id
        val promoted = coordinator.promoteToSteer(thirdId)
        assertEquals("任务 3", promoted?.text)
        assertEquals(4, coordinator.size())

        // Pop FIFO order
        assertEquals("帮我查明天天气", coordinator.popNextIfReady()?.text)
        assertEquals("任务 2", coordinator.popNextIfReady()?.text)

        // Cancel remaining item & clear
        val nextId = coordinator.snapshot().first().id
        assertEquals("任务 4", coordinator.cancel(nextId)?.text)
        assertEquals(1, coordinator.clearAll())
        assertEquals(0, coordinator.size())
    }

    @Test
    fun `smart default intent and step-conflict state machine protect sensitive confirmations and paused takeover`() {
        assertEquals(TurnIntent.Steer, AndroidTurnCoordinator.classifyDefaultIntent("不对，换成三分糖去冰", phoneControlActive = false))
        assertEquals(TurnIntent.Queue, AndroidTurnCoordinator.classifyDefaultIntent("顺便帮我查一下明天的快递", phoneControlActive = true))
        assertEquals(TurnIntent.Steer, AndroidTurnCoordinator.classifyDefaultIntent("点第一个门店", phoneControlActive = true))
        assertEquals(TurnIntent.Queue, AndroidTurnCoordinator.classifyDefaultIntent("帮我写个周报模板", phoneControlActive = false))

        assertEquals(
            SteerConflictOutcome.HoldForSensitiveConfirm,
            AndroidTurnCoordinator.resolveSteerConflict(ControlPhase.Confirming, hasPendingConfirm = true, isPaused = false),
        )
        assertEquals(
            SteerConflictOutcome.HoldWhilePaused,
            AndroidTurnCoordinator.resolveSteerConflict(ControlPhase.Paused, hasPendingConfirm = false, isPaused = true),
        )
        assertEquals(
            SteerConflictOutcome.InjectAfterCurrentAtomicStep,
            AndroidTurnCoordinator.resolveSteerConflict(ControlPhase.Acting, hasPendingConfirm = false, isPaused = false),
        )
        assertEquals(
            SteerConflictOutcome.InterruptAndInjectNow,
            AndroidTurnCoordinator.resolveSteerConflict(ControlPhase.Thinking, hasPendingConfirm = false, isPaused = false),
        )
    }

    @Test
    fun `sse collector streams reasoning_content and split inline think tags cleanly`() {
        val phases = mutableListOf<String>()
        var latestReasoning = ""
        var latestAnswer = ""
        val collector = SseMessageCollector(
            onProgress = { latestAnswer = it },
            onPhase = { phases += it },
            onReasoning = { latestReasoning = it },
        )
        collector.accept("""{"choices":[{"delta":{"reasoning_content":"先分析需求"}}]}""")
        collector.accept("""{"choices":[{"delta":{"reasoning_content":"，再给方案"}}]}""")
        collector.accept("""{"choices":[{"delta":{"content":"最终答复"}}]}""")
        assertEquals("先分析需求，再给方案", latestReasoning)
        assertEquals("最终答复", latestAnswer)
        assertTrue(phases.contains("reasoning"))
        assertTrue(phases.contains("answering"))

        // Split inline <think>...</think> across chunks
        var inlineReasoning = ""
        var inlineAnswer = ""
        val inlineCollector = SseMessageCollector(
            onProgress = { inlineAnswer = it },
            onPhase = {},
            onReasoning = { inlineReasoning = it },
        )
        inlineCollector.accept("""{"choices":[{"delta":{"content":"<thi"}}]}""")
        inlineCollector.accept("""{"choices":[{"delta":{"content":"nk>内部推理步骤"}}]}""")
        inlineCollector.accept("""{"choices":[{"delta":{"content":"</thi"}}]}""")
        inlineCollector.accept("""{"choices":[{"delta":{"content":"nk>正式回答内容"}}]}""")
        inlineCollector.message()
        assertEquals("内部推理步骤", inlineReasoning)
        assertEquals("正式回答内容", inlineAnswer)
    }

    @Test
    fun `host timeline projector maps __thinking steps and live running turns to thinking status instead of raw tool rows`() {
        val runningEvents = listOf(
            JSONObject()
                .put("eventId", "u1")
                .put("type", "user.message")
                .put("data", JSONObject().put("text", "帮我总结今天的工作")),
            JSONObject()
                .put("eventId", "t1")
                .put("type", "turn.started")
                .put("data", JSONObject().put("turn", 1)),
            JSONObject()
                .put("eventId", "th1")
                .put("type", "step.started")
                .put("data", JSONObject().put("toolName", "__thinking").put("detail", "先查看今天改过的文件")),
        )
        val liveRows = projectHostTimeline(runningEvents, sessionRunning = true)
        assertFalse(liveRows.any { it is TimelineRow.ProgressGroup })
        val liveAssistant = liveRows.lastOrNull() as? TimelineRow.AssistantMessage
        assertNotNull(liveAssistant)
        assertTrue(liveAssistant!!.streaming)
        assertEquals("reasoning", liveAssistant.phase)
        assertEquals("先查看今天改过的文件", liveAssistant.reasoning)

        // When final reply arrives, reasoning attaches cleanly to AssistantMessage
        val completedEvents = runningEvents + JSONObject()
            .put("eventId", "a1")
            .put("type", "assistant.message")
            .put("data", JSONObject().put("text", "今天完成了 1.2.8 发布"))
        val doneRows = projectHostTimeline(completedEvents, sessionRunning = false)
        val finalAssistant = doneRows.lastOrNull() as? TimelineRow.AssistantMessage
        assertNotNull(finalAssistant)
        assertFalse(finalAssistant!!.streaming)
        assertEquals("今天完成了 1.2.8 发布", finalAssistant.text)
        assertEquals("先查看今天改过的文件", finalAssistant.reasoning)
    }
}
