package ai.river.pilot.ui

import ai.river.pilot.AppModel
import ai.river.pilot.AppTab
import ai.river.pilot.PairingPreferences
import ai.river.pilot.kit.DirectPairing
import ai.river.pilot.kit.Placement
import ai.river.pilot.kit.RelayClient
import ai.river.pilot.kit.ThreadKey
import ai.river.pilot.kit.ThreadStatus
import android.Manifest
import android.app.Application
import android.app.NotificationManager
import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class, qualifiers = "w411dp-h891dp")
class AndroidParityNavigationTest : RiverPilotJourneyBase() {
    private fun archive(placementEdits: Boolean) {
        connect(placementEdits = placementEdits)
        host.retiredTitle = "old" to "Archived project"
        compose.runOnIdle { model.store.resync(host.id) }
        settled { model.store.host(host.id)?.thread("old")?.placement == Placement.Retired }
        compose.onNodeWithTag("sidebar-options").performClick()
        compose.onNodeWithText("Retired").performScrollTo().performClick()
        waitFor("thread-old")
        compose.onNodeWithText("Archived project").assertIsDisplayed()
    }

    @Test
    fun archiveKeepsOwnersSeparateAndPrefersFullRowsToStaleTitles() {
        connect()
        val mac = checkNotNull(model.store.host(host.id))
        val base = checkNotNull(mac.snapshot)
        val first =
            base.threads
                .first()
                .copy(id = "a", placement = Placement.Retired, lastUsedAt = "2026-12-03T20:10:00Z")
        val next = first.copy(id = "b", lastUsedAt = "2026-12-04T20:10:00Z")
        val active = first.copy(id = "active", placement = Placement.Active)
        val one =
            mac.copy(
                snapshot =
                    base.copy(
                        threads = listOf(first, active, next),
                        retiredTitles =
                            mapOf("a" to "duplicate", "active" to "stale", "z" to "Zulu"),
                    )
            )
        val two =
            mac.copy(
                id = "second",
                snapshot = base.copy(threads = emptyList(), retiredTitles = mapOf("a" to "Alpha")),
            )
        assertEquals(
            listOf(
                ThreadKey(host.id, "b"),
                ThreadKey(host.id, "a"),
                ThreadKey("second", "a"),
                ThreadKey(host.id, "z"),
            ),
            retiredIndex(listOf(one, two)).map { it.key },
        )
    }

    @Test
    fun titleOnlyRestoreTargetsTheOwnerAndRefreshesAfterTheReply() {
        archive(true)
        val before = host.snapshotReads
        host.retiredTitle = null
        compose.onNodeWithTag("restore-old").performClick()
        val action = acted("set_placement")
        assertEquals("old", text(action, "id"))
        assertEquals("active", text(action, "placement"))
        assertEquals(host.id, host.actionCalls.single { it.second == action }.first)
        settled { host.snapshotReads > before }
        waitFor("thread-old", present = false)
    }

    @Test
    fun archiveSearchIncludesTitleOnlyThreads() {
        archive(true)
        val field = compose.onNodeWithTag("archive-search")
        field.performTextInput("missing")
        waitFor("thread-old", present = false)
        compose.onNodeWithText("No matching threads").assertIsDisplayed()
        compose.onNodeWithText("No retired threads").assertDoesNotExist()
        field.performTextReplacement("PROJ")
        waitFor("thread-old")
        compose.onNodeWithTag("restore-old").assertIsDisplayed()
    }

    @Test
    fun legacyArchiveIsReadableWithoutPlacementSupport() {
        archive(false)
        compose.onNodeWithTag("restore-old").assertDoesNotExist()
        compose.onNodeWithTag("thread-old").performClick()
        settled { model.route == ThreadKey(host.id, "old") }
        compose.onNodeWithTag("thread-list").assertDoesNotExist()
    }

    @Test
    @Config(qualifiers = "w1000dp-h850dp")
    fun wideSidebarReplacesDetailAndKeepsEachDraft() {
        connect()
        compose.onNodeWithText("Select a thread").assertIsDisplayed()
        fun select(id: String) {
            compose.onNodeWithTag("thread-$id").performScrollTo().performClick()
            val key = ThreadKey(host.id, id)
            settled { model.route == key && model.messageDraft(key).ready }
            compose.onNodeWithTag("thread-list").assertIsDisplayed()
            compose.onNodeWithTag("composer").assertIsDisplayed()
        }
        select(host.waitingThread)
        compose.onNodeWithTag("composer").performTextInput("keep this draft")
        select(host.runningThread)
        select(host.waitingThread)
        compose.onNodeWithTag("composer").assertTextContains("keep this draft")
        compose.runOnIdle { model.back() }
        compose.onNodeWithText("Select a thread").assertIsDisplayed()
        assertNull(model.route)
    }

    private fun pressSystemBack(): ComponentActivity =
        compose.runOnIdle {
            (ActivityLifecycleMonitorRegistry.getInstance()
                    .getActivitiesInStage(Stage.RESUMED)
                    .single() as ComponentActivity)
                .also { it.onBackPressedDispatcher.onBackPressed() }
        }

    @Test
    fun backFromSecondaryTabsReturnsToThreadsBeforeLeavingTheApp() {
        connect()
        for (tab in listOf(AppTab.Docs, AppTab.PullRequests, AppTab.Search)) {
            compose.onNodeWithTag("tab-${tab.name}").performClick()
            assertEquals(tab, model.selectedTab)
            val activity = pressSystemBack()
            compose.waitForIdle()
            assertFalse("Back on $tab should not finish the activity", activity.isFinishing)
            assertEquals(AppTab.Threads, model.selectedTab)
        }
        // Expanded search collapses on the first Back, then returns to Threads on the second.
        compose.onNodeWithTag("tab-Search").performClick()
        compose.onNodeWithTag("search-open").performClick()
        compose.onNodeWithTag("search-field").assertIsDisplayed()
        assertFalse(pressSystemBack().isFinishing)
        compose.waitForIdle()
        assertEquals(AppTab.Search, model.selectedTab)
        compose.onNodeWithTag("search-field").assertDoesNotExist()
        assertFalse(pressSystemBack().isFinishing)
        compose.waitForIdle()
        assertEquals(AppTab.Threads, model.selectedTab)
        // A detail pushed on a secondary tab pops to that tab first, then returns to Threads.
        compose.onNodeWithTag("tab-Docs").performClick()
        compose.runOnIdle { model.open(ThreadKey(host.id, host.runningThread)) }
        compose.waitForIdle()
        assertFalse(pressSystemBack().isFinishing)
        compose.waitForIdle()
        assertEquals(AppTab.Docs, model.selectedTab)
        assertNull(model.currentRoute)
        assertFalse(pressSystemBack().isFinishing)
        compose.waitForIdle()
        assertEquals(AppTab.Threads, model.selectedTab)
        // From the first tab root, Back leaves the app.
        assertTrue(pressSystemBack().isFinishing)
    }

    @Test
    @Config(qualifiers = "w1000dp-h850dp")
    fun wideBackFromDocsReturnsToThreadsSplitBeforeLeavingTheApp() {
        connect()
        val key = ThreadKey(host.id, host.runningThread)
        compose.onNodeWithTag("thread-${key.thread}").performScrollTo().performClick()
        settled { model.route == key }
        compose.onNodeWithTag("tab-Docs").performClick()
        assertEquals(AppTab.Docs, model.selectedTab)
        assertFalse(pressSystemBack().isFinishing)
        compose.waitForIdle()
        assertEquals(AppTab.Threads, model.selectedTab)
        assertEquals(key, model.route)
        compose.onNodeWithTag("thread-list").assertIsDisplayed()
        assertFalse(pressSystemBack().isFinishing)
        compose.waitForIdle()
        assertNull(model.route)
        assertTrue(pressSystemBack().isFinishing)
    }

    @Test
    fun backSkipsDeletedThreadsButKeepsRetiredOnes() {
        connect()
        host.retiredTitle = "old" to "Archived project"
        compose.runOnIdle { model.store.resync(host.id) }
        settled { model.store.host(host.id)?.thread("old")?.placement == Placement.Retired }
        val retired = ThreadKey(host.id, "old")
        val deleted = ThreadKey(host.id, host.runningThread)
        val goneOffline = ThreadKey(host.id, host.approvalThread)
        val live = ThreadKey(host.id, host.waitingThread)
        compose.runOnIdle {
            model.open(retired)
            model.open(deleted)
            model.open(live)
        }
        host.removeThread(deleted.thread)
        settled { model.store.isDeleted(deleted.thread) }
        assertFalse(pressSystemBack().isFinishing)
        compose.waitForIdle()
        assertEquals(retired, model.route)
        assertFalse(pressSystemBack().isFinishing)
        compose.waitForIdle()
        assertNull(model.route)
        // A thread omitted from a fresh snapshot (deleted offline) is skipped on Back and tab
        // return.
        compose.runOnIdle {
            model.open(goneOffline)
            model.open(live)
        }
        host.removeThread(goneOffline.thread, announce = false)
        compose.runOnIdle { model.store.resync(host.id) }
        settled {
            val owner = model.store.host(host.id)
            owner != null && owner.hasCurrentSnapshot && owner.thread(goneOffline.thread) == null
        }
        assertFalse(pressSystemBack().isFinishing)
        compose.waitForIdle()
        assertNull(model.route)
        compose.runOnIdle {
            model.open(goneOffline)
            model.select(AppTab.Docs)
        }
        assertFalse(pressSystemBack().isFinishing)
        compose.waitForIdle()
        assertEquals(AppTab.Threads, model.selectedTab)
        assertNull(model.route)
    }

    @Test
    fun newlyCreatedThreadNotYetInSnapshotSurvivesBackAndSelect() {
        connect()
        host.replyToCall = { _, call, _ ->
            if (call == "create_thread") JsonObject(emptyMap()) else null
        }
        val created = runBlocking {
            model.store.startThread(host.id, "just-created", "req-1", "Start work")
        }
        val live = ThreadKey(host.id, host.waitingThread)
        compose.runOnIdle {
            model.open(created)
            model.open(live)
        }
        assertFalse(pressSystemBack().isFinishing)
        compose.waitForIdle()
        assertEquals(created, model.route)
        compose.runOnIdle { model.select(AppTab.Docs) }
        assertFalse(pressSystemBack().isFinishing)
        compose.waitForIdle()
        assertEquals(AppTab.Threads, model.selectedTab)
        assertEquals(created, model.route)
        assertTrue(model.store.isPendingStart(created))
        compose.runOnIdle { model.store.resync(host.id) }
        settled { !model.store.isPendingStart(created) }
    }

    @Test
    fun restoredBackStackSkipsThreadsDeletedWhileOfflineOrDead() {
        connect()
        val goneWhileDead = ThreadKey(host.id, host.runningThread)
        val goneAfterRestore = ThreadKey(host.id, host.approvalThread)
        val live = ThreadKey(host.id, host.waitingThread)
        compose.runOnIdle {
            model.open(goneWhileDead)
            model.open(goneAfterRestore)
            model.open(live)
        }
        // One thread further back is deleted while the process is dead, another after restore.
        recreateModel(
            MobileFixtureHost(true, null).also {
                it.removeThread(goneWhileDead.thread, announce = false)
            }
        )
        settled { model.store.host(host.id)?.hasCurrentSnapshot == true }
        host.removeThread(goneAfterRestore.thread, announce = false)
        compose.runOnIdle { model.store.resync(host.id) }
        settled {
            val owner = model.store.host(host.id)
            owner != null &&
                owner.hasCurrentSnapshot &&
                owner.thread(goneAfterRestore.thread) == null
        }
        assertFalse(pressSystemBack().isFinishing)
        compose.waitForIdle()
        assertNull(model.route)
    }

    private fun postWaitingAlertTap(): Intent {
        val app = RuntimeEnvironment.getApplication() as Application
        shadowOf(app).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        val notifications = checkNotNull(app.getSystemService(NotificationManager::class.java))
        notifications.cancelAll()
        val pair = model.pairings.single()
        val live = checkNotNull(model.store.host(host.id)?.snapshot)
        val waiting = live.threads.single { it.id == host.waitingThread }
        val base = live.copy(threads = listOf(waiting), items = emptyList(), alerts = emptyMap())
        runBlocking {
            model.alerts.choose(true)
            model.alerts.observe(
                pair,
                base.copy(threads = listOf(waiting.copy(status = ThreadStatus.Running))),
                false,
                { true },
            ) {
                error("no page")
            }
            model.alerts.observe(pair, base, true, { true }) { error("no page") }
        }
        return shadowOf(notifications.activeNotifications.single().notification.contentIntent)
            .savedIntent
    }

    @Test
    fun tappedNotificationClosesInboxAndArchiveSoBackShowsActiveThreads() {
        archive(true)
        val tap = postWaitingAlertTap()
        compose.onNodeWithTag("needs-inbox-open").performClick()
        waitFor("needs-list")
        compose.runOnIdle { model.alerts.open(tap) }
        settled { model.route == ThreadKey(host.id, host.waitingThread) }
        assertFalse(pressSystemBack().isFinishing)
        waitFor("thread-list")
        compose.onNodeWithTag("needs-list").assertDoesNotExist()
        compose.onNodeWithTag("archive-search").assertDoesNotExist()
    }

    @Test
    fun processRestoreAfterEarlierNotificationDoesNotCloseOpenOverlay() {
        connect()
        val tap = postWaitingAlertTap()
        compose.runOnIdle { model.alerts.open(tap) }
        settled { model.route == ThreadKey(host.id, host.waitingThread) }
        assertFalse(pressSystemBack().isFinishing)
        waitFor("thread-list")
        compose.onNodeWithTag("needs-inbox-open").performClick()
        waitFor("needs-list")
        recreateModel(MobileFixtureHost(true, null))
        settled { model.store.host(host.id)?.hasCurrentSnapshot == true }
        compose.waitForIdle()
        compose.onNodeWithTag("needs-list").assertIsDisplayed()
    }

    @Test
    fun tappedNotificationClosesWarpNewMessageAndKeepsDraftText() {
        connect()
        val tap = postWaitingAlertTap()
        val warp = requireNotNull(model.store.host(host.id)?.thread(host.runningThread)?.warp)
        compose.onNodeWithTag("new-in-$warp").performClick()
        settled { model.messageDraft(null).ready }
        compose.onNodeWithTag("new-message-text").performTextInput("Keep this warp draft")
        settled { model.messageDraft(null).text == "Keep this warp draft" }
        compose.runOnIdle { model.alerts.open(tap) }
        settled { model.route == ThreadKey(host.id, host.waitingThread) }
        assertFalse(pressSystemBack().isFinishing)
        waitFor("thread-list")
        compose.onNodeWithTag("new-message-text").assertDoesNotExist()
        compose.onNodeWithTag("new-in-$warp").performClick()
        settled { model.messageDraft(null).ready }
        compose.onNodeWithTag("new-message-text").assertTextContains("Keep this warp draft")
    }

    @Test
    @Config(qualifiers = "w1000dp-h850dp")
    fun wideTappedNotificationClosesWarpNewMessageOverThreadAndKeepsDraftText() {
        connect()
        val tap = postWaitingAlertTap()
        val warp = requireNotNull(model.store.host(host.id)?.thread(host.runningThread)?.warp)
        compose.onNodeWithTag("new-in-$warp").performClick()
        settled { model.messageDraft(null).ready }
        compose.onNodeWithTag("new-message-text").performTextInput("Keep wide warp draft")
        settled { model.messageDraft(null).text == "Keep wide warp draft" }
        compose.runOnIdle { model.alerts.open(tap) }
        settled { model.route == ThreadKey(host.id, host.waitingThread) }
        compose.waitForIdle()
        compose.onNodeWithTag("new-message-text").assertDoesNotExist()
        assertFalse(pressSystemBack().isFinishing)
        compose.waitForIdle()
        assertNull(model.route)
        compose.onNodeWithTag("new-message-text").assertDoesNotExist()
        compose.onNodeWithTag("new-in-$warp").performClick()
        settled { model.messageDraft(null).ready }
        compose.onNodeWithTag("new-message-text").assertTextContains("Keep wide warp draft")
    }

    @Test
    fun tappedNotificationClosesDockNewMessageAndKeepsDraftText() {
        connect()
        val tap = postWaitingAlertTap()
        compose.onNodeWithTag("new-message").performClick()
        settled { model.messageDraft(null).ready }
        compose.onNodeWithTag("new-message-text").performTextInput("Keep this dock draft")
        settled { model.messageDraft(null).text == "Keep this dock draft" }
        compose.runOnIdle { model.alerts.open(tap) }
        settled { model.route == ThreadKey(host.id, host.waitingThread) }
        assertFalse(pressSystemBack().isFinishing)
        waitFor("thread-list")
        compose.onNodeWithTag("new-message-text").assertDoesNotExist()
        compose.onNodeWithTag("new-message").performClick()
        settled { model.messageDraft(null).ready }
        compose.onNodeWithTag("new-message-text").assertTextContains("Keep this dock draft")
    }

    @Test
    fun arrangeWarpsSheetSurvivesActivityRecreationAfterNotificationTap() {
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
        val restoration = StateRestorationTester(compose)
        restoration.setContent { RiverPilotTheme { RootScreen(model) } }
        settled { model.store.host(host.id)?.let { it.snapshot != null && !it.syncing } == true }
        val tap = postWaitingAlertTap()
        compose.runOnIdle { model.alerts.open(tap) }
        settled { model.route == ThreadKey(host.id, host.waitingThread) }
        assertFalse(pressSystemBack().isFinishing)
        waitFor("thread-list")
        compose.onNodeWithTag("sidebar-options").performClick()
        compose.onNodeWithText("Arrange warps…").performScrollTo().performClick()
        waitFor("arrange-list")
        restoration.emulateSavedInstanceStateRestore()
        compose.waitForIdle()
        compose.onNodeWithTag("arrange-list").assertIsDisplayed()
    }
}
