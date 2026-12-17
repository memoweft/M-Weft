package com.memoweft.weftmate.mobile

import com.memoweft.weftmate.mobile.core.PhoneActionCache
import com.memoweft.weftmate.mobile.core.PhoneLineStreamBuffer
import com.memoweft.weftmate.mobile.core.PhonePilotDsl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PhonePilotDslUnitTest {
    @Test
    fun parsesStreamingDslLinesAndStripsThinkBlocks() {
        val buf = PhoneLineStreamBuffer()
        val lines = buildList {
            addAll(buf.feed("<think>思考过程\n忽略</think>open_app \"美团\"\ntype_id 4 \"蜜雪"))
            addAll(buf.feed("冰城\"\nwait_change 180000\ndone \"已加入购物车\"\n"))
            addAll(buf.flush())
        }
        assertEquals(listOf("open_app \"美团\"", "type_id 4 \"蜜雪冰城\"", "wait_change 180000", "done \"已加入购物车\""), lines)

        val a1 = PhonePilotDsl.parseLine(lines[0])!!
        assertEquals("open_app", a1.cmd)
        assertEquals("美团", a1.args.getString("target"))

        val a2 = PhonePilotDsl.parseLine(lines[1])!!
        assertEquals("type_id", a2.cmd)
        assertEquals(4, a2.args.getInt("id"))
        assertEquals("蜜雪冰城", a2.args.getString("text"))

        val a3 = PhonePilotDsl.parseLine(lines[2])!!
        assertEquals("wait_change", a3.cmd)
        assertEquals(180000L, a3.args.getLong("timeoutMs"))
    }

    @Test
    fun actionCacheRecordsHitsAndInvalidatesAfterTwoFailures() {
        val cache = PhoneActionCache(null)
        cache.recordSuccess("com.sankuai.meituan", "meituan#abcd", "点蜜雪冰城", listOf("click_id 2", "type_id 3 \"蜜雪冰城\""))
        assertEquals(listOf("click_id 2", "type_id 3 \"蜜雪冰城\""), cache.lookup("com.sankuai.meituan", "meituan#abcd", "点蜜雪冰城"))
        cache.recordFailure("com.sankuai.meituan", "meituan#abcd", "点蜜雪冰城")
        assertEquals(2, cache.lookup("com.sankuai.meituan", "meituan#abcd", "点蜜雪冰城")?.size)
        cache.recordFailure("com.sankuai.meituan", "meituan#abcd", "点蜜雪冰城")
        assertNull(cache.lookup("com.sankuai.meituan", "meituan#abcd", "点蜜雪冰城"))
    }
}
