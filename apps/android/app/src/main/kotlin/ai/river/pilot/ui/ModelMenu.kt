package ai.river.pilot.ui

import ai.river.pilot.AppModel
import ai.river.pilot.R
import ai.river.pilot.kit.ModelDisplay
import ai.river.pilot.kit.ModelList
import ai.river.pilot.kit.ModelSettings
import ai.river.pilot.kit.NewThreadOptions
import ai.river.pilot.kit.ThreadStore
import ai.river.pilot.kit.quickModels
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.rememberSliderState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import kotlinx.coroutines.CancellationException

internal sealed interface ModelCatalog {
    data object Loading : ModelCatalog

    data class Failed(val retry: () -> Unit) : ModelCatalog

    data class Loaded(val list: ModelList) : ModelCatalog
}

/** The host's catalog while [active]: the last copy at once, then a fresh one if that is stale. */
@Composable
internal fun rememberModelCatalog(store: ThreadStore, host: String, active: Boolean): ModelCatalog {
    fun cached() = store.cachedModels(host)?.let(ModelCatalog::Loaded)
    var catalog by
        remember(store, host) { mutableStateOf<ModelCatalog>(cached() ?: ModelCatalog.Loading) }
    var attempt by remember(store, host) { mutableIntStateOf(0) }
    LaunchedEffect(store, host, active, attempt) {
        if (!active) return@LaunchedEffect
        val known = cached()
        catalog = known ?: ModelCatalog.Loading
        try {
            catalog = ModelCatalog.Loaded(store.models(host))
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (failure: Exception) {
            // A failed refresh leaves the known models in place.
            if (known == null) {
                store.error.value = failure.message
                catalog = ModelCatalog.Failed { attempt++ }
            }
        }
    }
    return catalog
}

/**
 * The composer's model menu: pinned and recent models, with the current one's effort and context
 * window under them. Choosing a model closes the menu. A thread's effort and window can be adjusted
 * together, and are sent as one change with the model chosen or when the menu closes. A draft has
 * nothing to send, so it keeps each adjustment as it is made.
 */
@Composable
internal fun ModelMenu(
    expanded: Boolean,
    onDismiss: () -> Unit,
    catalog: ModelCatalog,
    /** Null for a draft that runs its computer's default. */
    settings: ModelSettings?,
    pinned: List<String>,
    recent: List<String>,
    onAll: () -> Unit,
    onChoose: (ModelSettings) -> Unit,
    enabled: Boolean = true,
    running: Boolean = false,
    /** For a thread not started yet. Marks the computer's default model. */
    draft: Boolean = false,
    button: @Composable () -> Unit,
) {
    val list = (catalog as? ModelCatalog.Loaded)?.list
    // New state per opening: the closing menu keeps drawing what it closed on.
    var adjusted by remember(expanded) { mutableStateOf<ModelSettings?>(null) }
    // The catalog can refresh while the menu is open, so a choice is checked again as it is made.
    fun choose(next: ModelSettings) {
        list?.change(next, settings, draft)?.let(onChoose)
    }
    fun adjust(next: ModelSettings) {
        adjusted = next
        if (draft) choose(next)
    }
    fun close(next: ModelSettings? = adjusted) {
        onDismiss()
        if (next != null) choose(next)
    }
    PilotMenu(
        expanded,
        { close() },
        Modifier.testTag("model-menu"),
        width = 300.dp,
        button = button,
    ) {
        when (catalog) {
            ModelCatalog.Loading ->
                Row(
                    Modifier.heightIn(min = RiverPilotMetrics.touchTarget)
                        .padding(horizontal = 20.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                    MenuNote(stringResource(R.string.model_loading))
                }
            is ModelCatalog.Failed ->
                PilotMenuItem(
                    null,
                    stringResource(R.string.model_load_failed),
                    Modifier.testTag("model-retry"),
                    onClick = catalog.retry,
                )
            is ModelCatalog.Loaded -> {
                val current = catalog.list.resolved(adjusted ?: settings, settings, draft)
                val option = catalog.list.option(current.model)
                val efforts = option?.efforts.orEmpty()
                val windows = option?.contextWindows.orEmpty()
                if (running)
                    MenuNote(
                        stringResource(R.string.model_busy_note),
                        Modifier.padding(horizontal = 20.dp, vertical = 6.dp)
                            .testTag("model-busy-note"),
                    )
                QuickModels(catalog.list, current.model, pinned, recent, enabled, draft) {
                    close(if (it == current.model) current else catalog.list.switched(current, it))
                }
                PilotMenuDivider()
                if (efforts.size > 1)
                    EffortSlider(efforts, current.effort, enabled) {
                        adjust(current.copy(effort = it))
                    }
                if (windows.size > 1)
                    WindowChoice(windows, current.contextWindow, enabled) {
                        adjust(current.copy(contextWindow = it))
                    }
                if (efforts.size > 1 || windows.size > 1) PilotMenuDivider()
                PilotMenuItem(
                    null,
                    stringResource(R.string.model_all),
                    Modifier.testTag("model-all"),
                ) {
                    close()
                    onAll()
                }
            }
        }
    }
}

@Composable
private fun QuickModels(
    list: ModelList,
    selected: String,
    pinned: List<String>,
    recent: List<String>,
    enabled: Boolean,
    markDefault: Boolean,
    onChoose: (String) -> Unit,
) {
    val rows =
        remember(list, selected, pinned, recent) { list.quickModels(selected, pinned, recent) }
    val names = rows.groupingBy { it.displayName }.eachCount()
    val pinnedLabel = stringResource(R.string.model_pinned)
    val defaultLabel = stringResource(R.string.destination_default)
    Column(Modifier.selectableGroup()) {
        for (row in rows) {
            PilotMenuItem(
                null,
                row.displayName,
                Modifier.testTag("model-${row.option.id}"),
                enabled = enabled,
                selected = row.option.id == selected,
                maxLines = 1,
                detail =
                    // The provider only tells apart models that would otherwise read the same.
                    row.rawId
                        ?: row.source.takeIf { names.getValue(row.displayName) > 1 }
                        ?: defaultLabel.takeIf {
                            markDefault && row.option.id == list.defaultModel
                        },
                trailing =
                    if (row.pinned) {
                        {
                            StarGlyph(
                                RiverPilotPalette.muted,
                                Modifier.size(14.dp).semantics { contentDescription = pinnedLabel },
                            )
                        }
                    } else null,
            ) {
                onChoose(row.option.id)
            }
        }
    }
}

private val effortThumb = 26.dp

/** The desktop's effort control: a capsule filled up to a round thumb, with a dot at each stop. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun EffortSlider(
    efforts: List<String>,
    effort: String,
    enabled: Boolean,
    onChange: (String) -> Unit,
) {
    val title = stringResource(R.string.model_effort)
    val label = ModelDisplay.effortLabel(effort)
    val index = efforts.indexOf(effort).coerceAtLeast(0)
    val haptic = LocalHapticFeedback.current
    val slider =
        key(efforts) {
            rememberSliderState(
                value = index.toFloat(),
                trackRange = 0f..efforts.lastIndex.toFloat(),
                steps = efforts.size - 2,
            )
        }
    SideEffect { slider.value = index.toFloat() }
    Column(Modifier.padding(horizontal = 20.dp).padding(top = 6.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(title, style = MaterialTheme.typography.bodyMedium)
            Text(
                label,
                Modifier.testTag("model-effort-value"),
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.Medium,
            )
        }
        Slider(
            state = slider,
            onValueChange = {
                val next = efforts[it.roundToInt()]
                if (next != effort) {
                    haptic.performHapticFeedback(HapticFeedbackType.SegmentTick)
                    onChange(next)
                }
            },
            modifier =
                Modifier.testTag("model-effort").semantics {
                    contentDescription = title
                    stateDescription = label
                },
            enabled = enabled,
            thumb = {
                Surface(
                    Modifier.size(effortThumb),
                    shape = CircleShape,
                    color = Color.White,
                    border = BorderStroke(0.5.dp, RiverPilotPalette.border),
                    shadowElevation = 2.dp,
                ) {}
            },
            track = { EffortTrack(index, efforts.lastIndex, enabled) },
        )
    }
}

@Composable
private fun EffortTrack(index: Int, last: Int, enabled: Boolean) {
    val colors = RiverPilotPalette.colors
    Canvas(Modifier.fillMaxWidth().height(effortThumb).alpha(if (enabled) 1f else 0.5f)) {
        // The slider insets its track by half a thumb, so the capsule's round ends lie outside it.
        val cap = size.height / 2
        fun capsule(color: Color, end: Float) =
            drawRoundRect(
                color,
                Offset(-cap, 0f),
                Size(end + 2 * cap, size.height),
                CornerRadius(cap),
            )
        scale(if (layoutDirection == LayoutDirection.Rtl) -1f else 1f, 1f) {
            capsule(colors.ink.copy(alpha = 0.10f), size.width)
            capsule(colors.accent, size.width * index / last)
            for (stop in 0..last) {
                val passed = stop <= index
                drawCircle(
                    if (passed) colors.canvas.copy(alpha = 0.4f)
                    else colors.ink.copy(alpha = 0.45f),
                    2.5.dp.toPx(),
                    Offset(size.width * stop / last, center.y),
                )
            }
        }
    }
}

/** The first window is the model's default, which is sent as no choice. */
@Composable
private fun WindowChoice(
    windows: List<Long>,
    chosen: Long?,
    enabled: Boolean,
    onChange: (Long?) -> Unit,
) {
    FlowRow(
        Modifier.fillMaxWidth().padding(horizontal = 20.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        itemVerticalAlignment = Alignment.CenterVertically,
    ) {
        Text(stringResource(R.string.model_window), style = MaterialTheme.typography.bodyMedium)
        Row(Modifier.selectableGroup(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            for (window in windows) {
                val selected = window == (chosen ?: windows[0])
                Box(
                    Modifier.clip(CircleShape)
                        .selectable(selected, enabled = enabled, role = Role.RadioButton) {
                            onChange(window.takeIf { it != windows[0] })
                        }
                        .testTag("window-$window")
                        .sizeIn(
                            minWidth = RiverPilotMetrics.touchTarget,
                            minHeight = RiverPilotMetrics.touchTarget,
                        ),
                    contentAlignment = Alignment.Center,
                ) {
                    val colors = RiverPilotPalette.colors
                    Surface(
                        shape = CircleShape,
                        color = if (selected) colors.accent else Color.Transparent,
                        contentColor = if (selected) colors.canvas else colors.ink,
                        border = BorderStroke(1.dp, if (selected) colors.accent else colors.border),
                    ) {
                        Text(
                            ModelList.windowLabel(window),
                            Modifier.padding(horizontal = 14.dp, vertical = 6.dp),
                            style = MaterialTheme.typography.bodySmall,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun MenuNote(text: String, modifier: Modifier = Modifier) {
    Text(
        text,
        modifier,
        style = MaterialTheme.typography.bodySmall,
        color = RiverPilotPalette.muted,
    )
}

/** A new thread's model. Choices stay in the draft until the thread starts. */
@Composable
internal fun DraftModelMenu(
    model: AppModel,
    options: NewThreadOptions,
    expanded: Boolean,
    onDismiss: () -> Unit,
    onChoose: (ModelSettings) -> Unit,
    button: @Composable () -> Unit,
) {
    val store = model.store
    val host = options.host
    var browsing by rememberSaveable(host) { mutableStateOf(false) }
    val catalog = rememberModelCatalog(store, host, expanded || browsing)
    val choose = { picked: ModelSettings ->
        store.recordChosenModel(host, picked.model)
        onChoose(picked)
    }
    ModelMenu(
        expanded = expanded,
        onDismiss = onDismiss,
        catalog = catalog,
        settings = options.settings,
        pinned = model.pinnedModels,
        recent = remember(host, expanded) { store.recentModels(host) },
        onAll = { browsing = true },
        onChoose = choose,
        draft = true,
        button = button,
    )
    if (browsing)
        ModelSheet(
            catalog = catalog,
            settings = options.settings,
            pinned = model.pinnedModels,
            onPin = model::togglePinnedModel,
            onDismiss = { browsing = false },
            draft = true,
            onChoose = choose,
        )
}
