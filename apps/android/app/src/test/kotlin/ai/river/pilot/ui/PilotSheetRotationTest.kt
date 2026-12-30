package ai.river.pilot.ui

import ai.river.pilot.AppModel
import ai.river.pilot.PairingPreferences
import ai.river.pilot.kit.DirectPairing
import ai.river.pilot.kit.RelayClient
import android.app.Application
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.LocalSaveableStateRegistry
import androidx.compose.runtime.saveable.SaveableStateRegistry
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.WindowInfo
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], qualifiers = "w411dp-h840dp")
class PilotSheetRotationTest : RiverPilotJourneyBase() {
    private var windowWidthDp by mutableIntStateOf(411)
    private var windowHeightDp by mutableIntStateOf(840)
    private var mounted by mutableStateOf(true)
    private var registry by mutableStateOf(SaveableStateRegistry(null) { true })

    private fun mountRotatable() {
        val app = RuntimeEnvironment.getApplication() as Application
        val url = "wss://127.0.0.1/client"
        host = MobileFixtureHost(true, null)
        relay = RelayClient(url, { host }, Dispatchers.Default.limitedParallelism(1))
        PairingPreferences(app)
            .save(DirectPairing(url, ByteArray(32), host.id, "Fixture Mac", "phone"))
        compose.runOnUiThread {
            model = AppModel(app, relay)
            model.store.start()
        }
        compose.setContent {
            val baseDensity = LocalDensity.current.density
            val baseWindow = LocalWindowInfo.current
            val density = Density(baseDensity, fontScale.floatValue)
            val window =
                object : WindowInfo by baseWindow {
                    override val containerSize: IntSize
                        get() =
                            with(density) {
                                IntSize(windowWidthDp.dp.roundToPx(), windowHeightDp.dp.roundToPx())
                            }

                    override val containerDpSize: DpSize
                        get() = DpSize(windowWidthDp.dp, windowHeightDp.dp)
                }
            CompositionLocalProvider(
                LocalDensity provides density,
                LocalWindowInfo provides window,
                LocalSaveableStateRegistry provides registry,
            ) {
                if (mounted) RiverPilotTheme { RootScreen(model) }
            }
        }
        settled { model.store.host(host.id)?.let { it.snapshot != null && !it.syncing } == true }
    }

    private fun recreateAt(widthDp: Int, heightDp: Int) {
        var saved: Map<String, List<Any?>> = emptyMap()
        compose.runOnIdle {
            saved = registry.performSave()
            mounted = false
        }
        compose.waitForIdle()
        compose.runOnIdle {
            windowWidthDp = widthDp
            windowHeightDp = heightDp
            registry = SaveableStateRegistry(saved) { true }
            mounted = true
        }
        compose.waitForIdle()
    }

    private fun hasExpand() = SemanticsMatcher.keyIsDefined(SemanticsActions.Expand)

    private fun hasCollapse() = SemanticsMatcher.keyIsDefined(SemanticsActions.Collapse)

    @Test
    fun newThreadSheetAtHalfHeightSurvivesRotationToLandscapeAndBackKeepingTypedText() {
        mountRotatable()
        compose.onNodeWithTag("new-message").performClick()
        settled { model.messageDraft(null).ready }
        compose.onNode(hasExpand()).assertExists()
        compose.onNodeWithTag("new-message-text").performTextInput("Keep this draft across turns")
        settled { model.messageDraft(null).text == "Keep this draft across turns" }

        recreateAt(widthDp = 840, heightDp = 400)
        waitFor("new-message-text")
        compose.onNode(hasExpand()).assertDoesNotExist()
        compose.onNode(hasCollapse()).assertDoesNotExist()
        compose.onNodeWithTag("new-message-text").assertTextContains("Keep this draft across turns")

        recreateAt(widthDp = 411, heightDp = 840)
        waitFor("new-message-text")
        compose.onNode(hasCollapse()).assertExists()
        compose.onNode(hasExpand()).assertDoesNotExist()
        compose.onNodeWithTag("new-message-text").assertTextContains("Keep this draft across turns")
    }

    @Test
    fun arrangeWarpsSheetAtHalfHeightSurvivesRotationToLandscapeAndBack() {
        mountRotatable()
        compose.onNodeWithTag("sidebar-options").performClick()
        compose.onNodeWithText("Arrange warps…").performScrollTo().performClick()
        waitFor("arrange-list")
        compose.onNode(hasExpand()).assertExists()

        recreateAt(widthDp = 840, heightDp = 400)
        compose.onNodeWithTag("arrange-list").assertIsDisplayed()
        compose.onNode(hasExpand()).assertDoesNotExist()
        compose.onNode(hasCollapse()).assertDoesNotExist()

        recreateAt(widthDp = 411, heightDp = 840)
        compose.onNodeWithTag("arrange-list").assertIsDisplayed()
        compose.onNode(hasCollapse()).assertExists()
        compose.onNode(hasExpand()).assertDoesNotExist()
    }

    @Test
    fun expandedSheetStaysFullHeightAcrossLandscapeAndBackToPortrait() {
        mountRotatable()
        compose.onNodeWithTag("sidebar-options").performClick()
        compose.onNodeWithText("Arrange warps…").performScrollTo().performClick()
        waitFor("arrange-list")
        compose.onNode(hasExpand()).performSemanticsAction(SemanticsActions.Expand)
        compose.waitForIdle()
        compose.onNode(hasCollapse()).assertExists()
        compose.onNode(hasExpand()).assertDoesNotExist()

        recreateAt(widthDp = 840, heightDp = 400)
        compose.onNodeWithTag("arrange-list").assertIsDisplayed()
        compose.onNode(hasExpand()).assertDoesNotExist()
        compose.onNode(hasCollapse()).assertDoesNotExist()

        recreateAt(widthDp = 411, heightDp = 840)
        compose.onNodeWithTag("arrange-list").assertIsDisplayed()
        compose.onNode(hasCollapse()).assertExists()
        compose.onNode(hasExpand()).assertDoesNotExist()
    }

    @Test
    fun liveWindowHeightAndFontScaleChangesKeepSheetOpenAndPreserveFullHeight() {
        mountRotatable()
        compose.onNodeWithTag("new-message").performClick()
        settled { model.messageDraft(null).ready }
        compose.onNode(hasExpand()).assertExists()
        compose.onNodeWithTag("new-message-text").performTextInput("Live resize draft")
        settled { model.messageDraft(null).text == "Live resize draft" }

        // Split-screen or foldable height drop without recreating the activity.
        compose.runOnIdle { windowHeightDp = 400 }
        compose.waitForIdle()
        compose.onNodeWithTag("new-message-text").assertIsDisplayed()
        compose.onNode(hasExpand()).assertDoesNotExist()
        compose.onNode(hasCollapse()).assertDoesNotExist()
        compose.onNodeWithTag("new-message-text").assertTextContains("Live resize draft")

        // Back to full height without recreating the activity: full height stays full height.
        compose.runOnIdle { windowHeightDp = 840 }
        compose.waitForIdle()
        compose.onNodeWithTag("new-message-text").assertIsDisplayed()
        compose.onNode(hasCollapse()).assertExists()
        compose.onNode(hasExpand()).assertDoesNotExist()
        compose.onNodeWithTag("new-message-text").assertTextContains("Live resize draft")

        // Larger font scale disables medium height (840dp < 640dp * 1.5), then returns.
        compose.runOnIdle { fontScale.floatValue = 1.5f }
        compose.waitForIdle()
        compose.onNodeWithTag("new-message-text").assertIsDisplayed()
        compose.onNode(hasExpand()).assertDoesNotExist()
        compose.onNode(hasCollapse()).assertDoesNotExist()

        compose.runOnIdle { fontScale.floatValue = 1f }
        compose.waitForIdle()
        compose.onNodeWithTag("new-message-text").assertIsDisplayed()
        compose.onNode(hasCollapse()).assertExists()
        compose.onNode(hasExpand()).assertDoesNotExist()
        compose.onNodeWithTag("new-message-text").assertTextContains("Live resize draft")
    }
}
