package com.personalaios.glasses

import android.app.Application
import android.content.Context
import android.content.pm.ServiceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Looper
import io.livekit.android.room.Room
import io.livekit.android.room.DefaultsManager
import io.livekit.android.room.datastream.incoming.ByteStreamReceiver
import io.livekit.android.room.participant.LocalParticipant
import io.livekit.android.room.participant.AudioTrackPublishDefaults
import io.livekit.android.room.participant.AudioTrackPublishOptions
import io.livekit.android.room.track.LocalAudioTrack
import io.livekit.android.room.track.LocalTrackPublication
import io.livekit.android.room.track.Track
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.flowOf
import kotlin.coroutines.Continuation
import kotlin.coroutines.intrinsics.startCoroutineUninterceptedOrReturn
import kotlin.coroutines.intrinsics.suspendCoroutineUninterceptedOrReturn
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.mockito.ArgumentMatchers.any
import org.mockito.Mockito.*
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.LooperMode
import org.robolectric.util.ReflectionHelpers
import java.security.MessageDigest
import java.time.Duration

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [32], application = Application::class, manifest = Config.NONE)
@LooperMode(LooperMode.Mode.PAUSED)
class PaymentDeadlineTest {
    private fun notice(id: String = "pay-A", ttl: Long = 100, state: String = "awaiting_owner") = JSONObject()
        .put("operation", "payment_notice").put("notice", JSONObject().put("payment_id", id).put("state", state)
            .put("voice_hint", true).put("expires_in_ms", ttl))

    private class Fixture : AutoCloseable {
        val service = Robolectric.buildService(CompanionService::class.java).get()
        val scope: CoroutineScope = ReflectionHelpers.getField(service, "scope")
        val cards = HudCards("glasses")
        val room = mock(Room::class.java)
        val participant = mock(LocalParticipant::class.java)
        val audioDefaults = AudioTrackPublishDefaults()
        val track = mock(LocalAudioTrack::class.java)
        val live = LiveSession(mock(Context::class.java), scope, {}, {}, { _, _ -> })
        init {
            `when`(room.state).thenReturn(Room.State.CONNECTED)
            `when`(room.localParticipant).thenReturn(participant)
            `when`(participant.audioTrackPublishDefaults).thenReturn(audioDefaults)
            ReflectionHelpers.setField(participant, "defaultsManager", mock(DefaultsManager::class.java))
            `when`(participant.getTrackPublication(Track.Source.MICROPHONE)).thenReturn(mock(LocalTrackPublication::class.java))
            ReflectionHelpers.setField(live, "room", room)
            ReflectionHelpers.setField(live, "localMicrophone", track)
            ReflectionHelpers.setField(service, "session", live)
            ReflectionHelpers.setField(service, "inbox", cards)
            CompanionService.state.value = HudState(paired = true, listening = true)
        }
        fun snapshot() { ReflectionHelpers.callInstanceMethod<Unit>(service, "snapshot") }
        suspend fun applyMicrophone() = suspendCoroutineUninterceptedOrReturn<Unit> { continuation ->
            val method = CompanionService::class.java.getDeclaredMethod("syncMicrophone", Continuation::class.java)
            method.isAccessible = true
            method.invoke(service, continuation)
        }
        fun elapse(ms: Long) {
            // Production deadlines use System.nanoTime; the Android handler runs on the paused test looper.
            Thread.sleep(ms)
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(ms))
        }
        override fun close() { scope.cancel(); CompanionService.state.value = HudState() }
    }

    @Test fun deadlineAloneUnpublishesStopsAndDisposesTheActualMicrophoneTrack() {
        Fixture().use { f ->
            f.cards.accept(notice(ttl = 100))
            f.snapshot()
            assertEquals(Microphone.On, microphone(CompanionService.state.value))
            verify(f.participant, never()).unpublishTrack(f.track, stopOnUnpublish = false)
            f.elapse(150)
            verify(f.participant).unpublishTrack(f.track, stopOnUnpublish = false)
            verify(f.track).stopPrewarm(); verify(f.track).stop(); verify(f.track).dispose()
            assertNull(CompanionService.state.value.payment)
            assertNull(ReflectionHelpers.getField<LocalAudioTrack?>(f.live, "localMicrophone"))
        }
    }

    @Test fun replacingTheGenerationCancelsItsOldDeadlineAndOldNoticeCannotRenewIt() {
        Fixture().use { f ->
            f.cards.accept(notice(ttl = 100)); f.snapshot()
            f.cards.accept(notice("pay-B", ttl = 400)); f.snapshot()
            f.cards.accept(notice("pay-A", ttl = 900)); f.snapshot()
            assertEquals("pay-B", CompanionService.state.value.payment!!.paymentId)
            f.elapse(150)
            verify(f.participant, never()).unpublishTrack(f.track, stopOnUnpublish = false)
            assertEquals("pay-B", CompanionService.state.value.payment!!.paymentId)
            f.elapse(300)
            verify(f.participant).unpublishTrack(f.track, stopOnUnpublish = false)
        }
    }

    @Test fun stateChangesAndExpiredReplaysCannotExtendTheOriginalCaptureDeadline() {
        val cards = HudCards("glasses")
        cards.accept(notice(ttl = 100), 0)
        cards.accept(notice(ttl = 500, state = "verifying"), 20)
        cards.accept(notice(ttl = 500), 101)
        assertNull(cards.payment(101))
        cards.clearPayment()
        cards.accept(notice(ttl = 500), 102)
        assertNull(cards.payment(102))
        cards.accept(notice("pay-new", ttl = 100), 103)
        assertEquals("pay-new", cards.payment(103)!!.paymentId)
    }

    @Test fun paymentDeadlineDoesNotRemoveAnIndependentlyRequestedMicrophone() {
        Fixture().use { f ->
            CompanionService.state.value = CompanionService.state.value.copy(recording = true)
            f.cards.accept(notice(ttl = 100)); f.snapshot()
            f.elapse(150)
            verify(f.participant, never()).unpublishTrack(f.track, stopOnUnpublish = false)
            assertEquals(Microphone.On, microphone(CompanionService.state.value))
        }
    }

    @Test fun voiceCaptureRequiresAFiniteLocalDeadline() {
        val cards = HudCards("glasses")
        val packet = notice().apply { getJSONObject("notice").remove("expires_in_ms") }
        cards.accept(packet, 0)
        assertEquals(Microphone.Off, microphone(HudState(payment = cards.payment(0)), 0))
    }

    @Test fun lateResultStillDisplaysWithoutReopeningRetiredCapture() {
        val cards = HudCards("glasses")
        cards.accept(notice(state = "outcome_unknown"), 0)
        cards.accept(notice(state = "paid"), 10)
        assertEquals("paid", cards.payment(10)!!.state)
        cards.accept(notice(state = "paid"), 1000)
        assertNull(cards.payment(3010))
        cards.accept(notice(), 1001)
        assertEquals("paid", cards.payment(1001)!!.state)
        cards.accept(notice("pay-B"), 1002)
        cards.accept(notice(state = "paid"), 1003)
        assertEquals("pay-B", cards.payment(1003)!!.paymentId)
    }

    @Test fun deadlineCancelsAPendingPublicationAndRemovesCaptureWithoutCancellingItsCaller() {
        Fixture().use { f ->
            val entered = CompletableDeferred<Unit>()
            var cancelled = false
            val publish: suspend () -> Boolean = {
                entered.complete(Unit)
                try { awaitCancellation() } finally { cancelled = true }
            }
            `when`(f.participant.getTrackPublication(Track.Source.MICROPHONE)).thenReturn(null)
            runBlocking {
                doAnswer { call ->
                    @Suppress("UNCHECKED_CAST")
                    val continuation = call.rawArguments.last() as Continuation<Boolean>
                    publish.startCoroutineUninterceptedOrReturn(continuation)
                }.`when`(f.participant).publishAudioTrack(f.track, AudioTrackPublishOptions(null, f.audioDefaults), null)
            }
            f.cards.accept(notice(ttl = 1000)); f.snapshot()
            val applying = f.scope.launch { f.applyMicrophone() }
            shadowOf(Looper.getMainLooper()).idle()
            assertTrue(entered.isCompleted)
            f.elapse(1050)
            assertTrue(cancelled)
            verify(f.participant).unpublishTrack(f.track, stopOnUnpublish = false)
            verify(f.track).dispose()
            assertTrue(applying.isCompleted); assertFalse(applying.isCancelled)
            verify(f.room, never()).disconnect()
        }
    }

    @Test fun paymentExpiryContainsSyncMicrophoneFailureWithoutCrashingMainThread() {
        Fixture().use { f ->
            doThrow(IllegalStateException("unpublish failed")).`when`(f.participant).unpublishTrack(f.track, stopOnUnpublish = false)
            f.cards.accept(notice(ttl = 100)); f.snapshot()
            f.elapse(150)
            assertNull(CompanionService.state.value.payment)
            assertEquals("unpublish failed", CompanionService.state.value.ambientError)
            verify(f.room).disconnect()
            verify(f.track).stopPrewarm(); verify(f.track).stop(); verify(f.track).dispose()
            assertNull(ReflectionHelpers.getField<LocalAudioTrack?>(f.live, "localMicrophone"))
            assertTrue(f.scope.isActive)
        }
        // Direct retire() teardown also disconnects the room and disposes the track when unpublishTrack() throws.
        Fixture().use { f ->
            doThrow(IllegalStateException("retire unpublish failed")).`when`(f.participant).unpublishTrack(f.track, stopOnUnpublish = false)
            f.live.detach()
            verify(f.room).disconnect()
            verify(f.track).stopPrewarm(); verify(f.track).stop(); verify(f.track).dispose()
            assertNull(ReflectionHelpers.getField<LocalAudioTrack?>(f.live, "localMicrophone"))
        }
    }

    @Test fun foregroundServiceTypesFollowGrantedPermissionsAndLocalWakeContainsSecurityError() {
        assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC, foregroundServiceTypes(false, false))
        assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE, foregroundServiceTypes(true, false))
        assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA, foregroundServiceTypes(false, true))
        assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA,
            foregroundServiceTypes(true, true))
        Fixture().use { f ->
            val live = mock(LiveSession::class.java)
            doThrow(SecurityException("no record audio")).`when`(live).localWake(true)
            ReflectionHelpers.setField(f.service, "session", live)
            val job = f.scope.launch {
                val request = CompanionService::class.java.getDeclaredMethod("request", JSONObject::class.java, kotlin.jvm.functions.Function1::class.java, Continuation::class.java)
                val syncWake = CompanionService::class.java.getDeclaredMethod("syncLocalWake", Boolean::class.javaPrimitiveType, Continuation::class.java)
                request.isAccessible = true; syncWake.isAccessible = true
                suspendCoroutineUninterceptedOrReturn<Unit> { cont ->
                    val work: suspend () -> Unit = {
                        suspendCoroutineUninterceptedOrReturn<Unit> { inner -> syncWake.invoke(f.service, true, inner) }
                    }
                    request.invoke(f.service, null, work, cont)
                }
            }
            shadowOf(Looper.getMainLooper()).idle()
            assertTrue(job.isCompleted); assertFalse(job.isCancelled)
            assertEquals("麦克风权限未开启", CompanionService.state.value.ambientError)
            assertTrue(f.scope.isActive)
            f.service.onTimeout(1, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            assertTrue(shadowOf(f.service).isForegroundStopped)
            assertTrue(shadowOf(f.service).isStoppedBySelf)
        }
    }

    @Test fun disconnectContainsCloseErrorStopsWithLatestStartIdAndReconnectsWhenReenabledMidTeardown() {
        fun setupService(enrollment: Enrollment): Triple<CompanionService, CoroutineScope, CompletableDeferred<Unit>> {
            val service = Robolectric.buildService(CompanionService::class.java).get()
            val scope: CoroutineScope = ReflectionHelpers.getField(service, "scope")
            val capture = mock(FirstPersonCapture::class.java)
            val gateway = mock(GatewayClient::class.java)
            val driverGate = CompletableDeferred<Unit>()
            val driver = scope.launch { try { awaitCancellation() } finally { withContext(NonCancellable) { driverGate.await() } } }
            val live = mock(LiveSession::class.java)
            doThrow(IllegalStateException("close failed")).`when`(live).close()
            ReflectionHelpers.setField(service, "enrollment", enrollment)
            ReflectionHelpers.setField(service, "capture", capture)
            ReflectionHelpers.setField(service, "gateway", gateway)
            ReflectionHelpers.setField(service, "session", live)
            ReflectionHelpers.setField(service, "driver", driver)
            ReflectionHelpers.setField(service, "lastStartId", 1)
            CompanionService.state.value = HudState(paired = true, listening = true)
            return Triple(service, scope, driverGate)
        }
        val disconnectMethod = CompanionService::class.java.getDeclaredMethod("disconnect", Continuation::class.java).apply { isAccessible = true }
        val startCompanionMethod = CompanionService::class.java.getDeclaredMethod("startCompanion", Boolean::class.javaPrimitiveType).apply { isAccessible = true }

        // Case 1: close() throws and another intent increments lastStartId mid-teardown -> still stops cleanly.
        val disk1 = PreferenceDisk()
        val enrollment1 = Enrollment(disk1.preferences, PlainTestCipher).apply { seed(pair()) }
        val (service1, scope1, gate1) = setupService(enrollment1)
        try {
            val job = scope1.launch {
                suspendCoroutineUninterceptedOrReturn<Unit> { cont -> disconnectMethod.invoke(service1, cont) }
            }
            ReflectionHelpers.setField(service1, "stopping", job)
            assertTrue(job.isActive)
            ReflectionHelpers.setField(service1, "lastStartId", 2)
            gate1.complete(Unit)
            shadowOf(Looper.getMainLooper()).idle()
            assertTrue(job.isCompleted); assertFalse(job.isCancelled)
            assertTrue(shadowOf(service1).isForegroundStopped)
            assertTrue(shadowOf(service1).isStoppedBySelf)
            assertEquals("已停止", CompanionService.state.value.status)
        } finally { scope1.cancel(); CompanionService.state.value = HudState() }

        // Case 2: CONNECT arrives mid-teardown -> re-enables and starts a fresh reconnect after disconnect finishes.
        val disk2 = PreferenceDisk()
        val enrollment2 = Enrollment(disk2.preferences, PlainTestCipher).apply { seed(pair()) }
        val (service2, scope2, gate2) = setupService(enrollment2)
        try {
            val job = scope2.launch {
                suspendCoroutineUninterceptedOrReturn<Unit> { cont -> disconnectMethod.invoke(service2, cont) }
            }
            ReflectionHelpers.setField(service2, "stopping", job)
            assertTrue(job.isActive)
            startCompanionMethod.invoke(service2, true)
            assertTrue(enrollment2.companionEnabled)
            gate2.complete(Unit)
            shadowOf(Looper.getMainLooper()).idle()
            assertTrue(job.isCompleted); assertFalse(job.isCancelled)
            assertFalse(shadowOf(service2).isStoppedBySelf)
            assertNotNull(ReflectionHelpers.getField<LiveSession?>(service2, "session"))
            assertNotEquals("已停止", CompanionService.state.value.status)
        } finally { scope2.cancel(); CompanionService.state.value = HudState() }
    }

    @Test fun deniedAudioFocusDoesNotFalselyRetireFinalCompanionReply() {
        val now = 10_000L
        val cards = HudCards("glasses", monotonic = { now }, wireNow = { now })
        val text = "改法在你电脑上。"
        cards.accept(JSONObject().put("operation", "ambient_reply").put("processed_event_id", "p1").put("heard", "").put("text", text), now, companionMode = true)
        cards.accept(JSONObject().put("operation", "result_header").put("processed_event_id", "p1")
            .put("event_id", "e1").put("run_id", "r1").put("consumed_revision", 1).put("result_revision", 1)
            .put("reply_id", "rep1").put("reply_epoch", 1).put("reply_phase", "sealed").put("reply_mode", "voice")
            .put("run_status", "completed").put("reply_status", "complete").put("result_status", "completed")
            .put("delivery_status", "pending").put("output_plan", JSONArray().put(JSONObject().put("target_device_id", "glasses")
                .put("device_type", "glasses").put("output_modes", JSONArray().put("text").put("voice")).put("route_version", "rv1")))
            .put("text_replay", "sealed").put("text_chunk_count", 1).put("rendered_text_through_seq", 0).put("pending_text_chunk_count", 1)
            .put("pending_voice_chunk_count", 1).put("voice_transport", "livekit_byte_stream").put("voice_status", "pending")
            .put("receipt_status", "pending").put("voice_error", JSONObject.NULL).put("receipt_error", JSONObject.NULL)
            .put("receipt_sources", JSONArray()).put("receipt_refs", JSONArray()), now)
        cards.accept(JSONObject().put("operation", "display_card").put("card_id", "c1").put("title", "依米")
            .put("lines", JSONArray().put(text)).put("priority", "normal").put("lifetime_ms", 120000)
            .put("delivery", JSONObject().put("processed_event_id", "p1").put("output_id", "out1").put("reply_id", "rep1")
                .put("target_device_id", "glasses").put("route_version", "rv1").put("reply_epoch", 1).put("seq", 1).put("final", true)), now)
        cards.companionReply.rendered(cards.snapshot(now).single().ack!!, now)
        val audioBytes = byteArrayOf(1, 2, 3, 4)
        val sha = MessageDigest.getInstance("SHA-256").digest(audioBytes).joinToString("") { "%02x".format(it) }
        val voiceChunk = JSONObject().put("operation", "voice_chunk").put("processed_event_id", "p1")
            .put("chunk", JSONObject().put("reply_id", "rep1").put("reply_epoch", 1).put("target_device_id", "glasses")
                .put("route_version", "rv1").put("seq", 1).put("final", true)
                .put("audio", JSONObject().put("bytes", audioBytes.size).put("sha256", sha)))
        val audioManager = mock(AudioManager::class.java)
        `when`(audioManager.requestAudioFocus(any(AudioFocusRequest::class.java))).thenReturn(AudioManager.AUDIOFOCUS_REQUEST_FAILED)
        val context = mock(Context::class.java)
        `when`(context.cacheDir).thenReturn(RuntimeEnvironment.getApplication().cacheDir)
        `when`(context.getSystemService(AudioManager::class.java)).thenReturn(audioManager)
        val reader = mock(ByteStreamReceiver::class.java)
        `when`(reader.flow).thenReturn(flowOf(audioBytes))
        val sent = mutableListOf<JSONObject>()
        val events = mutableListOf<Pair<Boolean, Boolean>>()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        try {
            val playback = VoicePlayback(context, scope, { cards.replies }, sent::add, {}) { packet, playing, completed ->
                events += playing to completed
                val chunk = packet.getJSONObject("chunk")
                cards.companionReply.playback(packet.getString("processed_event_id"), chunk.getLong("reply_epoch"),
                    playing, completed && chunk.getBoolean("final"), now)
            }
            runBlocking { playback.receive(reader, voiceChunk) }
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals(listOf(false to false), events)
            assertTrue(sent.isEmpty())
            assertNotNull(cards.companionReply.snapshot(now + 4000))
        } finally { scope.cancel() }
    }

    @Test fun companionServiceDumpEmitsSchemaCompliantCaptureEvidenceLine() {
        Fixture().use { f ->
            val out = java.io.StringWriter()
            val dump = CompanionService::class.java.getDeclaredMethod("dump",
                java.io.FileDescriptor::class.java, java.io.PrintWriter::class.java, Array<String>::class.java)
            dump.isAccessible = true
            dump.invoke(f.service, java.io.FileDescriptor.out, java.io.PrintWriter(out), null)
            val lines = out.toString().trim().lines()
            assertEquals(1, lines.size)
            assertTrue(lines.single().startsWith("PAIOS_CAPTURE_EVIDENCE "))
            val data = JSONObject(lines.single().removePrefix("PAIOS_CAPTURE_EVIDENCE "))
            assertEquals("paios.ambient-capture-evidence.v1", data.getString("schema"))
            val numeric = listOf("session_started_ns", "sequence", "samples", "last_callback_ns", "tracks", "stop_generation",
                "stop_sequence", "stopped_at_ns", "observed_at_ns", "camera_session_started_ns",
                "camera_sequence", "camera_exposures", "camera_stop_generation", "camera_stop_sequence",
                "camera_stop_exposures", "camera_stopped_at_ns", "camera_interval_ms")
            val flags = listOf("released", "ambient", "listening", "exclusive", "camera_paused", "camera_closing",
                "camera_released", "camera_ambient", "camera_allowed", "camera_permission",
                "camera_policy_current", "camera_enabled", "camera_private_paused", "camera_interval_enabled")
            numeric.forEach { key -> assertTrue("$key must be >= 0", data.getLong(key) >= 0L) }
            flags.forEach { key -> assertTrue("$key must be boolean", data.get(key) is Boolean) }
            assertTrue(data.getString("microphone_applied") in setOf("On", "Off", "Muted", "unknown"))
            assertFalse(f.service.playbackBlocked(HudState()))
            assertTrue(f.service.playbackBlocked(HudState(phoneAudio = true)))
            assertTrue(f.service.playbackBlocked(HudState(callId = "call-1")))
        }
    }
}
