package com.memoweft.weftmate.mobile

import com.memoweft.weftmate.mobile.core.parseUiAutomatorXmlToTree
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class RootUiXmlParserUnitTest {
    @Test
    fun parsesWeChatHierarchyWithLeftRightBubblesEditableInputAndSendButton() {
        val sampleXml = """
            <?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
            <hierarchy rotation="0">
              <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.tencent.mm" content-desc="" clickable="false" enabled="true" bounds="[0,0][1080,2400]">
                <node index="1" text="Account" resource-id="com.tencent.mm:id/obn" class="android.widget.TextView" package="com.tencent.mm" content-desc="" clickable="false" enabled="true" bounds="[420,110][660,180]" />
                <node index="2" text="我想你了" resource-id="com.tencent.mm:id/bkl" class="android.widget.TextView" package="com.tencent.mm" content-desc="" clickable="true" enabled="true" bounds="[140,900][420,1010]" />
                <node index="3" text="我也在" resource-id="com.tencent.mm:id/bkl" class="android.widget.TextView" package="com.tencent.mm" content-desc="" clickable="true" enabled="true" bounds="[700,1120][940,1220]" />
                <node index="4" text="" resource-id="com.tencent.mm:id/bkk" class="android.widget.EditText" package="com.tencent.mm" content-desc="输入框" clickable="true" enabled="true" bounds="[120,2180][820,2290]" />
                <node index="5" text="发送" resource-id="com.tencent.mm:id/bql" class="android.widget.Button" package="com.tencent.mm" content-desc="" clickable="true" enabled="true" bounds="[860,2180][1040,2290]" />
              </node>
            </hierarchy>
        """.trimIndent()

        val tree = parseUiAutomatorXmlToTree(sampleXml, screenW = 1080, screenH = 2400)
        assertEquals("com.tencent.mm", tree.getString("packageName"))
        assertEquals("root_uiautomator", tree.getString("source"))
        val nodes = tree.getJSONArray("nodes")
        assertEquals(5, nodes.length())

        val incoming = nodes.getJSONObject(1)
        assertEquals("我想你了", incoming.getString("text"))
        assertEquals("left", incoming.getString("side"))

        val outgoing = nodes.getJSONObject(2)
        assertEquals("我也在", outgoing.getString("text"))
        assertEquals("right", outgoing.getString("side"))

        val input = nodes.getJSONObject(3)
        assertTrue(input.getBoolean("editable"))
        assertEquals(470, input.getInt("cx"))
        assertEquals(2235, input.getInt("cy"))

        val sendBtn = nodes.getJSONObject(4)
        assertEquals("发送", sendBtn.getString("text"))
        assertTrue(sendBtn.getBoolean("clickable"))
    }

    @Test
    fun filtersEmptyLayoutContainersSoContactsAndSearchIconsSurvive() {
        val sb = StringBuilder()
        sb.append("<hierarchy rotation=\"0\">")
        // 50 unlabeled clickable layout wrappers (common in large list UIs)
        for (i in 0 until 50) {
            sb.append(
                "<node index=\"$i\" text=\"\" resource-id=\"\" class=\"android.widget.LinearLayout\" " +
                    "package=\"com.tencent.mm\" content-desc=\"\" clickable=\"true\" enabled=\"true\" " +
                    "bounds=\"[0,${100 + i * 20}][1080,${180 + i * 20}]\" />"
            )
        }
        // Compact unlabeled icon button (should survive)
        sb.append(
            "<node index=\"51\" text=\"\" resource-id=\"com.tencent.mm:id/search_btn\" class=\"android.widget.ImageView\" " +
                "package=\"com.tencent.mm\" content-desc=\"搜索\" clickable=\"true\" enabled=\"true\" bounds=\"[860,110][950,200]\" />"
        )
        // Actual contact label (should survive)
        sb.append(
            "<node index=\"52\" text=\"Account\" resource-id=\"com.tencent.mm:id/name\" class=\"android.widget.TextView\" " +
                "package=\"com.tencent.mm\" content-desc=\"\" clickable=\"false\" enabled=\"true\" bounds=\"[180,320][420,390]\" />"
        )
        sb.append("</hierarchy>")

        val tree = parseUiAutomatorXmlToTree(sb.toString(), screenW = 1080, screenH = 2400)
        val nodes = tree.getJSONArray("nodes")
        assertEquals(2, nodes.length())
        assertEquals("搜索", nodes.getJSONObject(0).getString("desc"))
        assertEquals("Account", nodes.getJSONObject(1).getString("text"))
    }
}
