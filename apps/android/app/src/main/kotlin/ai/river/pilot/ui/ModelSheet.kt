package ai.river.pilot.ui

import ai.river.pilot.AppModel
import ai.river.pilot.R
import ai.river.pilot.kit.ModelList
import ai.river.pilot.kit.ModelSection
import ai.river.pilot.kit.ModelSectionRow
import ai.river.pilot.kit.ModelSettings
import ai.river.pilot.kit.RiverPilotThread
import ai.river.pilot.kit.ThreadKey
import ai.river.pilot.kit.sections
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconToggleButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle

/** Every model a thread's computer offers. */
@Composable
internal fun ThreadModelSheet(
    model: AppModel,
    key: ThreadKey,
    thread: RiverPilotThread,
    onDismiss: () -> Unit,
) {
    val store = model.store
    val change by
        remember(store, key) { store.observeModelChange(key) }
            .collectAsStateWithLifecycle(remember(store, key) { store.modelChange(key) })
    ModelSheet(
        catalog = rememberModelCatalog(store, key.host, active = true),
        settings = thread.modelSettings,
        pinned = model.pinnedModels,
        onPin = model::togglePinnedModel,
        onDismiss = onDismiss,
        enabled = change?.isPending != true,
    ) {
        store.setModel(key.host, key.thread, it)
    }
}

internal val RiverPilotThread.modelSettings: ModelSettings
    get() = ModelSettings(model, effort.orEmpty(), chosenWindow)

/** Finds, chooses and pins a model. Its effort and context window belong to the composer's menu. */
@Composable
internal fun ModelSheet(
    catalog: ModelCatalog,
    settings: ModelSettings?,
    pinned: List<String>,
    onPin: (String) -> Unit,
    onDismiss: () -> Unit,
    enabled: Boolean = true,
    /** For a thread not started yet. */
    draft: Boolean = false,
    initialQuery: String = "",
    onChoose: (ModelSettings) -> Unit,
) {
    PilotSheet(onDismiss, expandable = true, fillViewport = true) {
        SheetHeader(stringResource(R.string.model_all_title), onDismiss)
        Column(
            Modifier.fillMaxWidth()
                .weight(1f)
                .imePadding()
                .padding(horizontal = RiverPilotMetrics.pageMargin)
                .testTag("model-sheet")
        ) {
            when (catalog) {
                ModelCatalog.Loading ->
                    Row(
                        Modifier.padding(vertical = 16.dp),
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                        Text(
                            stringResource(R.string.model_loading),
                            color = RiverPilotPalette.muted,
                        )
                    }
                is ModelCatalog.Failed ->
                    TextButton(catalog.retry, Modifier.testTag("model-retry")) {
                        Text(stringResource(R.string.model_load_failed))
                    }
                is ModelCatalog.Loaded ->
                    ModelRows(catalog.list, settings, pinned, onPin, enabled, initialQuery) {
                        onDismiss()
                        catalog.list.change(it, settings, draft)?.let(onChoose)
                    }
            }
        }
    }
}

@Composable
private fun ModelRows(
    list: ModelList,
    settings: ModelSettings?,
    pinned: List<String>,
    onPin: (String) -> Unit,
    enabled: Boolean,
    initialQuery: String,
    onChoose: (ModelSettings?) -> Unit,
) {
    var query by rememberSaveable { mutableStateOf(initialQuery) }
    var showOlder by rememberSaveable { mutableStateOf(false) }
    val current = list.settings(settings)
    val sections =
        remember(list, current.model, query, pinned) { list.sections(current.model, query, pinned) }
    val scroll = rememberLazyListState()
    ModelSearch(query) { query = it }
    LazyColumn(
        Modifier.fillMaxWidth().selectableGroup(),
        state = scroll,
        contentPadding = PaddingValues(bottom = 12.dp),
    ) {
        if (sections.isEmpty())
            item(key = "empty") {
                Text(
                    stringResource(R.string.model_none),
                    Modifier.padding(horizontal = 12.dp, vertical = 16.dp).testTag("model-empty"),
                    color = RiverPilotPalette.muted,
                )
            }
        for (section in sections) {
            val older = section.id == ModelSection.OLDER
            if (older)
                item(key = section.id) {
                    OlderModels(section.rows.size, showOlder) { showOlder = !showOlder }
                }
            else if (section.title != null)
                item(key = section.id) { SectionTitle(section.id, section.title.orEmpty()) }
            if (!older || showOlder)
                items(section.rows, key = { "model:${it.option.id}" }) { row ->
                    ModelRow(
                        row,
                        selected = row.option.id == current.model,
                        enabled = enabled,
                        // A pin shows only where the computer lists the model.
                        onPin =
                            if (list.option(row.option.id) == null) null
                            else {
                                {
                                    // At the top, stay there, so a first pin shows where it went.
                                    if (!scroll.canScrollBackward) scroll.requestScrollToItem(0)
                                    onPin(row.option.id)
                                }
                            },
                    ) {
                        val id = row.option.id
                        onChoose(if (id == current.model) settings else list.switched(current, id))
                    }
                }
        }
    }
}

@Composable
private fun ModelSearch(query: String, onChange: (String) -> Unit) {
    val focus = LocalFocusManager.current
    RiverPilotTextField(
        value = query,
        onValueChange = onChange,
        placeholder = stringResource(R.string.model_search_hint),
        modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp).testTag("model-search"),
        fieldStyle = FieldStyle.Search,
        leadingIcon = {
            Icon(Icons.Filled.Search, null, Modifier.size(18.dp), tint = RiverPilotPalette.muted)
        },
        trailingIcon =
            if (query.isEmpty()) null
            else {
                {
                    IconButton({ onChange("") }, Modifier.testTag("model-search-clear")) {
                        Icon(
                            Icons.Filled.Close,
                            stringResource(R.string.model_search_clear),
                            Modifier.size(18.dp),
                            tint = RiverPilotPalette.muted,
                        )
                    }
                }
            },
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
        keyboardActions = KeyboardActions(onSearch = { focus.clearFocus() }),
    )
}

@Composable
private fun SectionTitle(id: String, title: String) {
    Text(
        title,
        Modifier.fillMaxWidth()
            .padding(start = 12.dp, top = 14.dp, bottom = 4.dp)
            .semantics { heading() }
            .testTag("model-section-$id"),
        style = MaterialTheme.typography.labelMedium,
        color = RiverPilotPalette.muted,
    )
}

@Composable
private fun ModelRow(
    row: ModelSectionRow,
    selected: Boolean,
    enabled: Boolean,
    onPin: (() -> Unit)?,
    onChoose: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(if (selected) RiverPilotPalette.colors.control else Color.Transparent),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            Modifier.weight(1f)
                .selectable(
                    selected,
                    enabled = enabled,
                    role = Role.RadioButton,
                    onClick = onChoose,
                )
                .testTag("model-${row.option.id}")
                .heightIn(min = RiverPilotMetrics.touchTarget)
                .padding(start = 12.dp, top = 8.dp, bottom = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text(
                    row.displayName,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                val detail = row.rawId ?: row.source
                if (detail != null)
                    Text(
                        detail,
                        style = MaterialTheme.typography.bodySmall,
                        color = RiverPilotPalette.muted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
            }
            if (selected) Icon(ThreadGlyph.Check.image, null, Modifier.size(20.dp))
        }
        if (onPin == null) {
            Spacer(Modifier.width(12.dp))
            return@Row
        }
        val label = stringResource(R.string.model_pin, row.displayName)
        IconToggleButton(
            row.pinned,
            { onPin() },
            Modifier.testTag("pin-${row.option.id}").semantics { contentDescription = label },
        ) {
            if (row.pinned) StarGlyph(RiverPilotPalette.muted, Modifier.size(18.dp))
            else
                Icon(
                    ThreadGlyph.Star.image,
                    null,
                    Modifier.size(18.dp),
                    tint = RiverPilotPalette.subtle,
                )
        }
    }
}

@Composable
private fun OlderModels(count: Int, expanded: Boolean, onToggle: () -> Unit) {
    Box(
        Modifier.padding(top = 8.dp)
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .clickable(role = Role.Button, onClick = onToggle)
            .testTag("model-older")
            .heightIn(min = RiverPilotMetrics.touchTarget)
            .padding(horizontal = 12.dp),
        contentAlignment = Alignment.CenterStart,
    ) {
        Text(
            if (expanded) stringResource(R.string.model_hide_older)
            else pluralStringResource(R.plurals.model_show_older, count, count),
            style = MaterialTheme.typography.bodyMedium,
            color = RiverPilotPalette.muted,
        )
    }
}
