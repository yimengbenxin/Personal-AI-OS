package com.personalaios.glasses

import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

class PairingAuthenticationLost(message: String) : IOException(message)
// Client startup bound reused from the existing LiveSession ready wait and CompanionService send limit.
// CallLifecycle starts this budget at local open; reconnects and opening/connecting packets do not extend it.
// This is not the server's live-call rejoin lease or its PCM-source admission timeout.
internal const val GATEWAY_READY_TIMEOUT_MS = 15_000L
class GatewayReadinessTimeout : IOException("连接超时，请重试")

/** One reconnect authority for the companion session and the device socket probe. */
class ConnectionLoop(private val wait: suspend (Long) -> Unit = { delay(it) }) {
    private var ready = CompletableDeferred<Unit>()
    private val wakeup = Channel<Unit>(Channel.CONFLATED)
    fun connected() { ready.complete(Unit) }
    fun disconnected() { if (ready.isCompleted) ready = CompletableDeferred() }
    fun failed(error: Throwable) { disconnected(); ready.completeExceptionally(error) }
    fun wake() { wakeup.trySend(Unit) }
    suspend fun awaitConnected() = ready.await()
    suspend fun awaitConnected(timeoutMillis: Long) {
        if (withTimeoutOrNull(timeoutMillis) { ready.await(); true } == null) throw GatewayReadinessTimeout()
    }
    suspend fun run(open: suspend (connected: () -> Unit) -> Unit, onRetry: (Exception, Long) -> Unit) {
        var backoff = 1000L
        while (true) {
            while (wakeup.tryReceive().isSuccess) {}
            try { open { connected(); backoff = 1000L } }
            catch (error: Exception) {
                disconnected()
                if (error is CancellationException && error !is TimeoutCancellationException) { ready.cancel(error); throw error }
                if (error is PairingAuthenticationLost) { ready.completeExceptionally(error); throw error }
                onRetry(error, backoff)
                var woke = false
                var waitCancellation: CancellationException? = null
                coroutineScope {
                    val waiter = launch(start = CoroutineStart.UNDISPATCHED) {
                        try { wait(backoff) }
                        catch (cancelled: CancellationException) {
                            waitCancellation = cancelled
                            throw cancelled
                        }
                    }
                    val watcher = launch(start = CoroutineStart.UNDISPATCHED) {
                        wakeup.receive()
                        woke = true
                        waiter.cancel()
                    }
                    waiter.join()
                    watcher.cancel()
                }
                currentCoroutineContext().ensureActive()
                if (!woke) waitCancellation?.let { throw it }
                backoff = if (woke) 1000L else (backoff * 2).coerceAtMost(60000)
            }
        }
    }
}
