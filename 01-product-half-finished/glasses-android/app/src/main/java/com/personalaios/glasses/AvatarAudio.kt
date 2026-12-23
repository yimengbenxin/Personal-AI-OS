package com.personalaios.glasses

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import com.alivc.rtc.AliRtcEngine.*

internal const val AVATAR_AUDIO_BUFFER_BYTES = 96_000

internal fun avatarAudioWriteOk(written: Int, expectedBytes: Int): Boolean =
    written in 0..expectedBytes

internal fun avatarAudioHasSpeech(bytes: ByteArray, byteCount: Int): Boolean {
    var i = 0
    while (i + 1 < byteCount) {
        val sample = (bytes[i + 1].toInt() shl 8) or (bytes[i].toInt() and 0xFF)
        if (kotlin.math.abs(sample) > 32) return true
        i += 2
    }
    return false
}

/** ARTC's synchronized 48 kHz mono PCM. Bounded native buffer; callback never waits for playback. */
internal class AvatarAudio(private val failed: () -> Unit, private val onPlayback: (Boolean) -> Unit = {}) : AliRtcAudioFrameObserver {
    private var output: AudioTrack? = AudioTrack(
        AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build(),
        AudioFormat.Builder().setSampleRate(48_000).setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT).build(),
        maxOf(AVATAR_AUDIO_BUFFER_BYTES, AudioTrack.getMinBufferSize(48_000, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)),
        AudioTrack.MODE_STREAM, AudioManager.AUDIO_SESSION_ID_GENERATE)
    init {
        val player = checkNotNull(output)
        if (player.state != AudioTrack.STATE_INITIALIZED) { player.release(); error("Avatar audio unavailable") }
        player.play()
    }
    @Synchronized override fun onPlaybackAudioFrame(frame: AliRtcAudioFrame): Boolean {
        val player = output ?: return false
        val bytes = frame.data
        val expectedBytes = frame.numSamples * 2
        if (frame.samplesPerSec != 48_000 || frame.numChannels != 1 || frame.bytesPerSample != 2 ||
            frame.numSamples !in 1..4800 || bytes == null || bytes.size < expectedBytes) {
            failed(); return false
        }
        val written = player.write(bytes, 0, expectedBytes, AudioTrack.WRITE_NON_BLOCKING)
        if (!avatarAudioWriteOk(written, expectedBytes)) { failed(); return false }
        if (written > 0 && avatarAudioHasSpeech(bytes, written)) onPlayback(true)
        return true
    }
    @Synchronized fun flush() { output?.let { it.pause(); it.flush(); it.play() }; onPlayback(false) }
    @Synchronized fun close() { output?.let { output = null; it.pause(); it.flush(); it.release() }; onPlayback(false) }
    override fun onCapturedAudioFrame(frame: AliRtcAudioFrame) = false
    override fun onProcessCapturedAudioFrame(frame: AliRtcAudioFrame) = false
    override fun onPublishAudioFrame(frame: AliRtcAudioFrame) = false
    override fun onMixedAllAudioFrame(frame: AliRtcAudioFrame) = false
    override fun onRemoteUserAudioFrame(uid: String, frame: AliRtcAudioFrame) = false
}
