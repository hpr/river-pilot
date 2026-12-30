package ai.river.pilot.ui

import ai.river.pilot.kit.ModelList
import ai.river.pilot.kit.ModelOption
import ai.river.pilot.kit.ModelSettings
import ai.river.pilot.kit.PinnedModels
import android.app.Application
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasScrollToNodeAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.isPopup
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class, qualifiers = "w400dp-h800dp")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ModelSheetTest {
    @get:Rule val compose = createComposeRule()

    private fun largeCatalog(): ModelList {
        val models = buildList {
            add(
                ModelOption(
                    id = "openai/gpt-5.5",
                    owner = "openai",
                    model = "gpt-5.5",
                    provider = "openai",
                    providerName = "OpenAI",
                    efforts = listOf("low", "medium", "high", "xhigh"),
                    contextWindows = listOf(400_000L, 1_000_000L),
                )
            )
            add(
                ModelOption(
                    id = "openai/gpt-5.4",
                    owner = "openai",
                    model = "gpt-5.4",
                    provider = "openai",
                    providerName = "OpenAI",
                    efforts = listOf("low", "medium", "high"),
                )
            )
            add(
                ModelOption(
                    id = "anthropic/claude-opus-4-6",
                    owner = "anthropic",
                    model = "claude-opus-4-6",
                    provider = "anthropic",
                    providerName = "Anthropic",
                    efforts = listOf("low", "medium", "high", "xhigh"),
                    contextWindows = listOf(200_000L, 1_000_000L),
                )
            )
            add(
                ModelOption(
                    id = "anthropic/claude-opus-4-5",
                    owner = "anthropic",
                    model = "claude-opus-4-5",
                    provider = "anthropic",
                    providerName = "Anthropic",
                    efforts = listOf("low", "medium", "high"),
                )
            )
            for (i in 1..22) {
                add(
                    ModelOption(
                        id = "google/gemini-model-$i",
                        owner = "google",
                        model = "gemini-model-$i",
                        provider = "google",
                        providerName = "Google",
                        efforts = listOf("low", "high"),
                    )
                )
            }
        }
        return ModelList(
            models = models,
            defaultModel = "openai/gpt-5.5",
            defaultEffort = "medium",
            providers = listOf("openai", "anthropic", "google"),
        )
    }

    private val chosen = mutableListOf<ModelSettings>()
    private val pins = mutableStateOf(emptyList<String>())
    private val saved = mutableStateOf<ModelSettings?>(null)
    private var browsed = false
    private val catalog by lazy { mutableStateOf(largeCatalog()) }

    private fun showMenu(
        settings: ModelSettings? = ModelSettings("openai/gpt-5.5", "medium", null),
        running: Boolean = false,
        enabled: Boolean = true,
        draft: Boolean = false,
    ) {
        val expanded = mutableStateOf(false)
        saved.value = settings
        compose.setContent {
            RiverPilotTheme {
                ModelMenu(
                    expanded.value,
                    { expanded.value = false },
                    ModelCatalog.Loaded(catalog.value),
                    if (draft) saved.value else settings,
                    pins.value,
                    recent = listOf("anthropic/claude-opus-4-6"),
                    onAll = { browsed = true },
                    onChoose = {
                        chosen.add(it)
                        saved.value = it
                    },
                    enabled = enabled,
                    running = running,
                    draft = draft,
                ) {
                    TextButton({ expanded.value = true }, Modifier.testTag("open")) { Text("Open") }
                }
            }
        }
        tag("open").performClick()
    }

    private fun showSheet(
        settings: ModelSettings = ModelSettings("openai/gpt-5.5", "xhigh", 1_000_000L)
    ) {
        compose.setContent {
            RiverPilotTheme {
                ModelSheet(
                    ModelCatalog.Loaded(catalog.value),
                    settings,
                    pins.value,
                    { pins.value = PinnedModels.toggle(pins.value, it) },
                    onDismiss = {},
                    onChoose = chosen::add,
                )
            }
        }
    }

    private fun tag(tag: String) = compose.onNodeWithTag(tag)

    @Test
    fun theMenuSwitchesModelInOneTapAndKeepsSettingsTheNewOneTakes() {
        pins.value = listOf("openai/gpt-5.4")
        showMenu(ModelSettings("openai/gpt-5.5", "xhigh", 1_000_000L), running = true)
        tag("model-busy-note").assertIsDisplayed()
        tag("model-openai/gpt-5.5").assertIsSelected()
        compose.onNodeWithContentDescription("Pinned").assertExists()
        tag("model-google/gemini-model-9").assertDoesNotExist()
        tag("model-anthropic/claude-opus-4-6").performClick()
        tag("model-menu").assertDoesNotExist()
        tag("open").performClick()
        tag("model-openai/gpt-5.4").performClick()
        tag("open").performClick()
        tag("model-openai/gpt-5.5").performClick()
        assertEquals(
            listOf(
                ModelSettings("anthropic/claude-opus-4-6", "xhigh", 1_000_000L),
                ModelSettings("openai/gpt-5.4", "high", null),
            ),
            chosen,
        )
    }

    private fun effort(stop: Int) =
        tag("model-effort").performSemanticsAction(SemanticsActions.SetProgress) {
            it(stop.toFloat())
        }

    private fun closeMenu() {
        // The popup window is a little larger than the menu; its edge counts as outside.
        compose.onNode(isPopup()).performTouchInput { click(Offset(2f, 2f)) }
        tag("model-menu").assertDoesNotExist()
    }

    @Test
    fun effortAndWindowAreSetTogetherAndSentOnceWhenTheMenuCloses() {
        showMenu()
        tag("model-effort-value").assertTextEquals("Medium")
        effort(2)
        effort(3)
        tag("model-effort-value").assertTextEquals("Extra High")
        tag("window-400000").assertIsSelected()
        tag("window-1000000").performClick().assertIsSelected()
        tag("model-menu").assertIsDisplayed()
        assertTrue(chosen.isEmpty())
        closeMenu()
        assertEquals(listOf(ModelSettings("openai/gpt-5.5", "xhigh", 1_000_000L)), chosen)
        // Settings put back where they were are no change.
        tag("open").performClick()
        effort(0)
        effort(1)
        closeMenu()
        assertEquals(1, chosen.size)
    }

    @Test
    fun adjustedSettingsGoWithTheModelChosenNext() {
        showMenu()
        effort(3)
        tag("model-anthropic/claude-opus-4-6").performClick()
        assertEquals(listOf(ModelSettings("anthropic/claude-opus-4-6", "xhigh", null)), chosen)
    }

    @Test
    fun anEffortChangeKeepsASavedWindowTheCatalogNoLongerLists() {
        showMenu(ModelSettings("openai/gpt-5.5", "medium", 272_000L))
        effort(2)
        tag("model-all").performClick()
        assertEquals(listOf(ModelSettings("openai/gpt-5.5", "high", 272_000L)), chosen)
        assertTrue(browsed)
    }

    @Test
    fun aDraftStartsOnTheMarkedDefaultModelAndKeepsItWhenTappedAgain() {
        showMenu(settings = null, draft = true)
        compose.onNodeWithText("Default").assertIsDisplayed()
        tag("model-openai/gpt-5.5").assertIsSelected().performClick()
        assertTrue(chosen.isEmpty())
        tag("open").performClick()
        tag("model-anthropic/claude-opus-4-6").performClick()
        assertEquals(listOf(ModelSettings("anthropic/claude-opus-4-6", "medium", null)), chosen)
    }

    @Test
    fun aDraftKeepsEachAdjustmentAsItIsMade() {
        showMenu(settings = null, draft = true)
        effort(2)
        assertEquals(listOf(ModelSettings("openai/gpt-5.5", "high", null)), chosen)
        tag("model-menu").assertIsDisplayed()
    }

    @Test
    fun confirmingADraftsModelDropsAWindowItsComputerWouldRefuse() {
        showMenu(ModelSettings("openai/gpt-5.5", "medium", 272_000L), draft = true)
        tag("window-400000").assertIsSelected()
        tag("model-openai/gpt-5.5").performClick()
        assertEquals(listOf(ModelSettings("openai/gpt-5.5", "medium", null)), chosen)
    }

    private fun refreshWithoutTheTopTiers() {
        compose.runOnIdle {
            catalog.value =
                catalog.value.copy(
                    models =
                        catalog.value.models.map {
                            if (it.id != "openai/gpt-5.5") it
                            else
                                it.copy(
                                    efforts = listOf("low", "medium", "high"),
                                    contextWindows = listOf(400_000L),
                                )
                        }
                )
        }
    }

    @Test
    fun aDraftsAdjustmentIsCorrectedOnCloseWhenARefreshTakesItAway() {
        showMenu(settings = null, draft = true)
        tag("window-1000000").performClick()
        refreshWithoutTheTopTiers()
        closeMenu()
        assertEquals(listOf(1_000_000L, null), chosen.map { it.contextWindow })
        assertEquals(ModelSettings("openai/gpt-5.5", "medium", null), saved.value)
    }

    @Test
    fun anAdjustmentIsCheckedAgainstACatalogThatRefreshedUnderIt() {
        showMenu()
        effort(3)
        tag("window-1000000").performClick()
        refreshWithoutTheTopTiers()
        tag("model-effort-value").assertTextEquals("High")
        closeMenu()
        assertEquals(listOf(ModelSettings("openai/gpt-5.5", "high", null)), chosen)
    }

    @Test
    fun aModelTheComputerDoesNotListCannotBePinned() {
        showSheet(ModelSettings("local", "medium", null))
        tag("pin-openai/gpt-5.5").assertIsDisplayed()
        compose.onNode(hasScrollToNodeAction()).performScrollToNode(hasTestTag("model-local"))
        tag("model-local").assertIsDisplayed().assertIsSelected()
        tag("pin-local").assertDoesNotExist()
    }

    @Test
    fun nothingCanBeChosenWhileAChangeIsSaving() {
        showMenu(enabled = false)
        tag("model-anthropic/claude-opus-4-6").assertIsNotEnabled()
        tag("model-effort").assertIsNotEnabled()
    }

    @Test
    fun theSheetPinsModelsAtTheTopAndKeepsOlderOnesAway() {
        showSheet()
        tag("model-section-pinned").assertDoesNotExist()
        tag("pin-anthropic/claude-opus-4-6").assertIsOff().performClick()
        tag("model-section-pinned").assertIsDisplayed()
        tag("pin-anthropic/claude-opus-4-6").assertIsOn()
        assertTrue(chosen.isEmpty())
        val list = compose.onNode(hasScrollToNodeAction())
        list.performScrollToNode(hasTestTag("model-older"))
        tag("model-openai/gpt-5.4").assertDoesNotExist()
        tag("model-older").performClick()
        list.performScrollToNode(hasTestTag("model-openai/gpt-5.4"))
        tag("model-openai/gpt-5.4").performClick()
        assertEquals(listOf(ModelSettings("openai/gpt-5.4", "high", null)), chosen)
    }

    @Test
    fun searchFindsOlderModelsByProviderAndClears() {
        showSheet()
        tag("model-search-clear").assertDoesNotExist()
        tag("model-search").performTextInput("anthropic 4.5")
        tag("model-anthropic/claude-opus-4-5").assertIsDisplayed()
        tag("model-openai/gpt-5.5").assertDoesNotExist()
        tag("model-search").performTextInput(" zzz")
        tag("model-empty").assertIsDisplayed()
        tag("model-search-clear").performClick()
        tag("model-openai/gpt-5.5").assertIsDisplayed().assertIsSelected()
    }
}
