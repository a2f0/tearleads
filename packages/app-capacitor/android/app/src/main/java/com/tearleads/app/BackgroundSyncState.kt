package com.tearleads.app

import org.json.JSONObject

internal enum class BackgroundSyncOutcome(val wireName: String) {
    SETTLED("settled"),
    BUDGET_EXHAUSTED("budget_exhausted"),
    CANCELLED("cancelled"),
    SIGN_IN_REQUIRED("sign_in_required"),
    OFFLINE_OR_ERROR("offline_or_error"),
    SKIPPED("skipped"),
    ;

    companion object {
        fun fromWire(raw: String?): BackgroundSyncOutcome =
            entries.firstOrNull { it.wireName == raw } ?: OFFLINE_OR_ERROR
    }
}

internal data class BackgroundSyncRunSummary(
    val outcome: BackgroundSyncOutcome,
    val httpRequestsCompleted: Long,
    val invalidatedSlices: List<String>,
    val renewedTokenPersisted: Boolean,
) {
    companion object {
        val SKIPPED = BackgroundSyncRunSummary(BackgroundSyncOutcome.SKIPPED, 0L, emptyList(), false)
        val CANCELLED = BackgroundSyncRunSummary(BackgroundSyncOutcome.CANCELLED, 0L, emptyList(), false)
        val ERROR = BackgroundSyncRunSummary(BackgroundSyncOutcome.OFFLINE_OR_ERROR, 0L, emptyList(), false)
    }
}

internal enum class BackgroundSyncTaskKind(
    val wireName: String,
    val defaultBudgetMs: Long,
    val shouldCrawl: Boolean,
) {
    EXIT_DRAIN("exit_drain", 20_000L, false),
    PERIODIC("periodic", 60_000L, true),
    ;

    companion object {
        fun fromWire(raw: String?): BackgroundSyncTaskKind =
            entries.firstOrNull { it.wireName == raw } ?: PERIODIC
    }
}

internal enum class BackgroundSyncActiveMode {
    DRAIN,
    HEADLESS,
}

internal enum class BackgroundSyncPhase(val wireName: String) {
    IDLE("idle"),
    DRAINING("draining"),
    RUNNING_HEADLESS("runningHeadless"),
    CANCELLING("cancelling"),
}

internal sealed class BackgroundSyncRunnerState {
    data object Idle : BackgroundSyncRunnerState()
    data class Draining(val runId: Long, val activeHandle: Long?) : BackgroundSyncRunnerState()
    data class RunningHeadless(
        val runId: Long,
        val taskKind: BackgroundSyncTaskKind,
        val handle: Long?,
    ) : BackgroundSyncRunnerState()
    data class Cancelling(
        val runId: Long,
        val mode: BackgroundSyncActiveMode,
        val handle: Long?,
    ) : BackgroundSyncRunnerState()

    val phase: BackgroundSyncPhase
        get() = when (this) {
            Idle -> BackgroundSyncPhase.IDLE
            is Draining -> BackgroundSyncPhase.DRAINING
            is RunningHeadless -> BackgroundSyncPhase.RUNNING_HEADLESS
            is Cancelling -> BackgroundSyncPhase.CANCELLING
        }

    val isHeadlessActive: Boolean
        get() = when (this) {
            is RunningHeadless -> true
            is Cancelling -> mode == BackgroundSyncActiveMode.HEADLESS
            Idle, is Draining -> false
        }

    val cancelTarget: Pair<Long, Long>?
        get() = if (this is Cancelling && handle != null) runId to handle else null

    fun isCancelled(runId: Long): Boolean = this is Cancelling && this.runId == runId

    fun matches(runId: Long): Boolean = when (this) {
        Idle -> false
        is Draining -> this.runId == runId
        is RunningHeadless -> this.runId == runId
        is Cancelling -> this.runId == runId
    }
}

internal sealed class BackgroundSyncRunnerEvent {
    data class BeginDrain(val runId: Long, val handle: Long) : BackgroundSyncRunnerEvent()
    data class DrainHandleChanged(val runId: Long, val handle: Long?) : BackgroundSyncRunnerEvent()
    data class BeginHeadless(
        val runId: Long,
        val taskKind: BackgroundSyncTaskKind,
    ) : BackgroundSyncRunnerEvent()
    data class HeadlessHandleOpened(val runId: Long, val handle: Long) : BackgroundSyncRunnerEvent()
    data class HandleStoppedRunning(val runId: Long) : BackgroundSyncRunnerEvent()
    data object RequestCancel : BackgroundSyncRunnerEvent()
    data class RunFinished(val runId: Long) : BackgroundSyncRunnerEvent()
}

internal sealed class BackgroundSyncRunnerEffect {
    data object Accepted : BackgroundSyncRunnerEffect()
    data object RejectedBusy : BackgroundSyncRunnerEffect()
    data class CancelHandle(val handle: Long) : BackgroundSyncRunnerEffect()
}

internal data class BackgroundSyncRunnerTransition(
    val state: BackgroundSyncRunnerState,
    val effects: List<BackgroundSyncRunnerEffect>,
)

internal fun transitionBackgroundSyncRunner(
    state: BackgroundSyncRunnerState,
    event: BackgroundSyncRunnerEvent,
): BackgroundSyncRunnerTransition = when (event) {
    is BackgroundSyncRunnerEvent.BeginDrain -> {
        if (state != BackgroundSyncRunnerState.Idle) {
            BackgroundSyncRunnerTransition(state, listOf(BackgroundSyncRunnerEffect.RejectedBusy))
        } else {
            BackgroundSyncRunnerTransition(
                BackgroundSyncRunnerState.Draining(event.runId, event.handle),
                listOf(BackgroundSyncRunnerEffect.Accepted),
            )
        }
    }
    is BackgroundSyncRunnerEvent.DrainHandleChanged -> when {
        state is BackgroundSyncRunnerState.Draining && state.runId == event.runId ->
            BackgroundSyncRunnerTransition(state.copy(activeHandle = event.handle), emptyList())
        state is BackgroundSyncRunnerState.Cancelling &&
            state.mode == BackgroundSyncActiveMode.DRAIN &&
            state.runId == event.runId ->
            BackgroundSyncRunnerTransition(
                state.copy(handle = event.handle),
                event.handle?.let { listOf(BackgroundSyncRunnerEffect.CancelHandle(it)) } ?: emptyList(),
            )
        else -> BackgroundSyncRunnerTransition(state, emptyList())
    }
    is BackgroundSyncRunnerEvent.BeginHeadless -> {
        if (state != BackgroundSyncRunnerState.Idle) {
            BackgroundSyncRunnerTransition(state, listOf(BackgroundSyncRunnerEffect.RejectedBusy))
        } else {
            BackgroundSyncRunnerTransition(
                BackgroundSyncRunnerState.RunningHeadless(event.runId, event.taskKind, null),
                listOf(BackgroundSyncRunnerEffect.Accepted),
            )
        }
    }
    is BackgroundSyncRunnerEvent.HeadlessHandleOpened -> when {
        state is BackgroundSyncRunnerState.RunningHeadless && state.runId == event.runId ->
            BackgroundSyncRunnerTransition(state.copy(handle = event.handle), emptyList())
        state is BackgroundSyncRunnerState.Cancelling &&
            state.mode == BackgroundSyncActiveMode.HEADLESS &&
            state.runId == event.runId ->
            BackgroundSyncRunnerTransition(
                state.copy(handle = event.handle),
                listOf(BackgroundSyncRunnerEffect.CancelHandle(event.handle)),
            )
        else -> BackgroundSyncRunnerTransition(state, emptyList())
    }
    is BackgroundSyncRunnerEvent.HandleStoppedRunning -> when {
        state is BackgroundSyncRunnerState.Draining && state.runId == event.runId ->
            BackgroundSyncRunnerTransition(state.copy(activeHandle = null), emptyList())
        state is BackgroundSyncRunnerState.RunningHeadless && state.runId == event.runId ->
            BackgroundSyncRunnerTransition(state.copy(handle = null), emptyList())
        state is BackgroundSyncRunnerState.Cancelling && state.runId == event.runId ->
            BackgroundSyncRunnerTransition(state.copy(handle = null), emptyList())
        else -> BackgroundSyncRunnerTransition(state, emptyList())
    }
    BackgroundSyncRunnerEvent.RequestCancel -> when (state) {
        BackgroundSyncRunnerState.Idle -> BackgroundSyncRunnerTransition(state, emptyList())
        is BackgroundSyncRunnerState.Draining -> BackgroundSyncRunnerTransition(
            BackgroundSyncRunnerState.Cancelling(
                state.runId,
                BackgroundSyncActiveMode.DRAIN,
                state.activeHandle,
            ),
            state.activeHandle?.let { listOf(BackgroundSyncRunnerEffect.CancelHandle(it)) } ?: emptyList(),
        )
        is BackgroundSyncRunnerState.RunningHeadless -> BackgroundSyncRunnerTransition(
            BackgroundSyncRunnerState.Cancelling(
                state.runId,
                BackgroundSyncActiveMode.HEADLESS,
                state.handle,
            ),
            state.handle?.let { listOf(BackgroundSyncRunnerEffect.CancelHandle(it)) } ?: emptyList(),
        )
        is BackgroundSyncRunnerState.Cancelling -> BackgroundSyncRunnerTransition(
            state,
            state.handle?.let { listOf(BackgroundSyncRunnerEffect.CancelHandle(it)) } ?: emptyList(),
        )
    }
    is BackgroundSyncRunnerEvent.RunFinished -> {
        if (state.matches(event.runId)) {
            BackgroundSyncRunnerTransition(BackgroundSyncRunnerState.Idle, emptyList())
        } else {
            BackgroundSyncRunnerTransition(state, emptyList())
        }
    }
}

internal data class BackgroundSyncSchedulePlan(
    val schedulePeriodicIntervalMinutes: Long?,
    val cancelAllWork: Boolean,
)

internal fun resolveBackgroundSyncSchedulePlan(hasSealedProfile: Boolean): BackgroundSyncSchedulePlan =
    if (hasSealedProfile) {
        BackgroundSyncSchedulePlan(schedulePeriodicIntervalMinutes = 15L, cancelAllWork = false)
    } else {
        BackgroundSyncSchedulePlan(schedulePeriodicIntervalMinutes = null, cancelAllWork = true)
    }

internal class BackgroundSyncCancellationToken {
    private val lock = Any()
    private var cancelled = false
    private var onCancelHandler: (() -> Unit)? = null

    val isCancelled: Boolean
        get() = synchronized(lock) { cancelled }

    fun cancel() {
        val handler = synchronized(lock) {
            if (cancelled) return
            cancelled = true
            val current = onCancelHandler
            onCancelHandler = null
            current
        }
        handler?.invoke()
    }

    fun bind(handler: () -> Unit): Boolean = synchronized(lock) {
        if (cancelled) {
            false
        } else {
            onCancelHandler = handler
            true
        }
    }

    fun unbind() {
        synchronized(lock) {
            onCancelHandler = null
        }
    }
}

internal fun encodeBackgroundSyncColdStartRequest(
    profile: BackgroundSyncProfile,
    taskKind: BackgroundSyncTaskKind,
    budgetMs: Long,
): ByteArray {
    val json = JSONObject()
        .put("mode", "cold_start")
        .put("apiOrigin", profile.apiOrigin)
        .put("appKind", profile.appKind)
        .put("userId", profile.userId)
        .put("deviceId", profile.deviceId)
        .put("authToken", profile.authToken)
        .put("issuedAtMs", profile.issuedAtMs)
        .put("credentialsProtoBase64", profile.credentialsProtoBase64)
        .put("budgetMs", budgetMs)
        .put("initialCrawl", taskKind.shouldCrawl)
        .put("waitForRealtimeAck", false)
    if (profile.transparencyTrustManifestJson != null) {
        json.put("transparencyTrustManifestJson", profile.transparencyTrustManifestJson)
    }
    return json.toString().toByteArray(Charsets.UTF_8)
}

internal fun parseBackgroundSyncRunSummary(
    responseBytes: ByteArray,
    signingFingerprint: String?,
    store: BackgroundSyncStore,
): BackgroundSyncRunSummary {
    val obj = try {
        JSONObject(String(responseBytes, Charsets.UTF_8))
    } catch (_: Exception) {
        return BackgroundSyncRunSummary.ERROR
    }
    val outcome = BackgroundSyncOutcome.fromWire(obj.optString("outcome", "offline_or_error"))
    val httpCompleted = obj.optLong("httpRequestsCompleted", 0L)
    val slicesArr = obj.optJSONArray("invalidatedSlices")
    val invalidated = buildList {
        if (slicesArr != null) {
            for (i in 0 until slicesArr.length()) {
                val item = slicesArr.optString(i, "")
                if (item.isNotEmpty()) add(item)
            }
        }
    }
    var renewedPersisted = false
    if (signingFingerprint != null) {
        if (outcome == BackgroundSyncOutcome.SIGN_IN_REQUIRED) {
            runCatching { store.clearIfMatching(signingFingerprint) }
        } else {
            val renewedAuth = obj.optString("renewedAuthToken", "").takeIf { it.isNotBlank() }
            if (renewedAuth != null) {
                renewedPersisted = runCatching {
                    store.updateRenewedAuthToken(signingFingerprint, renewedAuth)
                }.getOrDefault(false)
            }
        }
    }
    return BackgroundSyncRunSummary(
        outcome = outcome,
        httpRequestsCompleted = httpCompleted,
        invalidatedSlices = invalidated,
        renewedTokenPersisted = renewedPersisted,
    )
}
