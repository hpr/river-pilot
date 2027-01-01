package ai.river.pilot.ui

import ai.river.pilot.kit.Item
import ai.river.pilot.kit.ItemKind
import ai.river.pilot.kit.ItemState
import ai.river.pilot.kit.RelayClient
import ai.river.pilot.kit.ThreadStore
import android.graphics.Bitmap
import android.graphics.Color
import android.os.SystemClock
import android.view.View
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.test.espresso.Espresso.onView
import androidx.test.espresso.NoMatchingRootException
import androidx.test.espresso.NoMatchingViewException
import androidx.test.espresso.UiController
import androidx.test.espresso.ViewAction
import androidx.test.espresso.ViewInteraction
import androidx.test.espresso.action.ViewActions.click
import androidx.test.espresso.assertion.ViewAssertions.matches
import androidx.test.espresso.matcher.RootMatchers.isPlatformPopup
import androidx.test.espresso.matcher.ViewMatchers.isDisplayed
import androidx.test.espresso.matcher.ViewMatchers.isEnabled
import androidx.test.espresso.matcher.ViewMatchers.isRoot
import androidx.test.espresso.matcher.ViewMatchers.withContentDescription
import androidx.test.espresso.matcher.ViewMatchers.withText
import androidx.test.ext.junit.runners.AndroidJUnit4
import java.io.ByteArrayOutputStream
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import org.hamcrest.Matcher
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class CaptionSelectionTest {
    @get:Rule val compose = createComposeRule()

    @After fun tearDown() = clearPictureCache()

    @Test
    fun pictureCaptionLongPressKeepsSelectionAndCopyMessage() {
        val attachment =
            ai.river.pilot.kit.Attachment("/fixture/chart.png", "chart.png", "image/png")
        primePickedAttachment("fixture", attachment, syntheticPicture())
        val scope = MainScope()
        val relay =
            RelayClient(
                "wss://invalid.test/client",
                { error("The picture test is offline") },
                Dispatchers.Default.limitedParallelism(1),
            )
        val store = ThreadStore(relay, scope, Dispatchers.Main.immediate)
        val links =
            MarkdownLinks(
                pictures = PictureSource(store, "fixture", attachment.path.substringBeforeLast('/'))
            )
        val message =
            Item(
                "picture",
                threadId = "test",
                kind = ItemKind.Assistant,
                text = "$CAPTION\n\n![$PICTURE_LABEL](${attachment.path})",
                state = ItemState.Complete,
            )
        try {
            compose.setContent {
                RiverPilotTheme {
                    CompositionLocalProvider(LocalMarkdownLinks provides links) {
                        TextMessage(message, null, TurnPlace(), false, { _, _ -> }, {}, {}, {})
                    }
                }
            }

            compose.onNodeWithTag("picture").assertIsDisplayed().performClick()
            // The viewer merges its descendants into a full-screen node. Touch the caption's
            // own bounds rather than the center of that merged node (the image controls).
            compose
                .onNodeWithText(PICTURE_LABEL, useUnmergedTree = true)
                .assertIsDisplayed()
                .performTouchInput { longClick(durationMillis = 1500) }
            compose.waitForIdle()
            // The native selection toolbar is not a Compose semantics node on this API level.
            awaitNativePopupItem(withText("Copy")).check(matches(isEnabled())).perform(click())
            compose.onNodeWithContentDescription("Close image preview").performClick()
            compose.onNodeWithText(CAPTION).assertIsDisplayed().performTouchInput {
                longClick(durationMillis = 1500)
            }
            awaitNativePopupItem(withContentDescription("More options")).perform(click())
            awaitNativePopupItem(withText("Copy message")).perform(click())
        } finally {
            scope.cancel()
        }
    }

    private fun awaitNativePopupItem(matcher: Matcher<View>): ViewInteraction {
        // Popup layout and entry transitions can outlive Espresso's idle signal. Yield to the
        // real UI queue while polling for visibility; click() alone does not retry that condition.
        val deadline = SystemClock.uptimeMillis() + POPUP_TIMEOUT_MILLIS
        var lastFailure: Throwable? = null
        while (SystemClock.uptimeMillis() < deadline) {
            try {
                val item = onView(matcher).inRoot(isPlatformPopup())
                item.check(matches(isDisplayed()))
                return item
            } catch (failure: AssertionError) {
                lastFailure = failure
            } catch (failure: NoMatchingViewException) {
                lastFailure = failure
            } catch (failure: NoMatchingRootException) {
                lastFailure = failure
            }
            onView(isRoot())
                .perform(
                    object : ViewAction {
                        override fun getDescription() = "advance the UI queue for a native popup"

                        override fun getConstraints(): Matcher<View> = isRoot()

                        override fun perform(uiController: UiController, view: View) {
                            uiController.loopMainThreadUntilIdle()
                            if (SystemClock.uptimeMillis() < deadline) {
                                uiController.loopMainThreadForAtLeast(FRAME_MILLIS)
                            }
                        }
                    }
                )
        }
        throw AssertionError("Native popup item did not become visible", lastFailure)
    }

    private fun syntheticPicture(): ByteArray {
        val bitmap = Bitmap.createBitmap(160, 120, Bitmap.Config.ARGB_8888)
        bitmap.eraseColor(Color.rgb(24, 64, 128))
        return ByteArrayOutputStream().use { output ->
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, output)
            bitmap.recycle()
            output.toByteArray()
        }
    }

    private companion object {
        const val CAPTION = "Caption for selection in the real message"
        const val PICTURE_LABEL = "Synthetic chart caption"
        const val POPUP_TIMEOUT_MILLIS = 10_000L
        const val FRAME_MILLIS = 16L
    }
}
