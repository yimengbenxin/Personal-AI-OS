import OpenAI from 'openai'
import { LiveWS } from 'openai/resources/live/ws'
import { randomUUID } from 'node:crypto'
import { validateModelDestination, modelDestinationLookup } from '../model-settings-destination.ts'
import { readBody } from '../http-body.ts'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { sendBoundedWebSocket } from '../../../qwen-embedded/server/src/core/websocket-send.mjs'

// openai 7.45.1 src/resources/live/live.ts is the protocol authority. This is NOT Realtime.
export function createGptLiveSession({ baseURL, model, voice, apiKey, egress_proxy, destination, lookup, agent: suppliedAgent, instructions, delegationEnabled = false,
  onEvent = () => {}, onError = () => {}, onClose = () => {}, timeoutMs = 10000 }) {
  const connection = lookup ? { lookup, autoSelectFamily: true } : {}
  let agent
  let ws, connected = false, closed = false, playback, keepalive, idle, response, uploadError, writing = Promise.resolve()
  const pending = new Map(), seen = new Set(), delegations = new Map(), inputs = new Map()
  const safeError = error => Object.assign(Error(String(error.message ?? error).replaceAll(apiKey, '[redacted]').replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]')), {
    code: error.error?.error?.code ?? error.code ?? error.cause?.code, status: error.status,
  })
  const failure = error => {
    uploadError ??= error
    clearInterval(keepalive); clearTimeout(idle)
    for (const waiter of pending.values()) waiter.reject(error)
    if (connected && !closed) onError(error)
  }
  const command = (body, expected) => new Promise((resolve, reject) => {
    const event_id = randomUUID()
    const timer = setTimeout(() => pending.get(event_id).reject(Object.assign(Error('GPT_LIVE_ACK_TIMEOUT'), { code: 'GPT_LIVE_ACK_TIMEOUT' })), timeoutMs)
    pending.set(event_id, { expected, resolve: value => { pending.delete(event_id); clearTimeout(timer); resolve(value) }, reject: error => { pending.delete(event_id); clearTimeout(timer); reject(error) } })
    try { ws.send({ ...body, event_id }) } catch (error) { pending.get(event_id)?.reject(error) }
  })
  const append = (kind, content, context = {}) => {
    if (!connected || closed) return Promise.reject(Error('GPT_LIVE_NOT_READY'))
    const delegation_id = context.delegation_id ?? delegations.get(context.source_turn) ?? null
    return command({ type: `session.${kind}.append`, delegation_id, content }, `session.${kind}.appended`)
  }
  const close = () => {
    if (closed) return
    closed = true; connected = false
    failure(Error('GPT_LIVE_CLOSED')); inputs.clear()
    playback?.resolve({ cancelled: true })
    try { if (ws?.socket.readyState === 1) ws.send({ type: 'session.close' }) }
    finally { ws?.close(); agent?.destroy() }
  }
  const speak = async (text, context) => {
    if (playback) throw Error('GPT_LIVE_OUTPUT_BUSY')
    const done = Promise.withResolvers(), waiter = { ...done, turn: context?.source_turn, id: randomUUID() }
    let timer
    waiter.activity = () => { clearTimeout(timer); timer = setTimeout(() => done.reject(Error('GPT_LIVE_OUTPUT_TIMEOUT')), 30000) }
    waiter.activity()
    waiter.idle = () => clearTimeout(timer)
    playback = Object.assign(waiter, { context: { ...context, output_id: waiter.id } })
    try { await append('commentary', text, context); return await done.promise }
    finally { clearTimeout(timer); if (playback === waiter) playback = undefined }
  }
  return {
    continuous: true, vision: false, instructionsMutable: false,
    async connect() {
      if (closed) throw Error('GPT_LIVE_CLOSED')
      if (destination) Object.assign(connection, { lookup: modelDestinationLookup(await validateModelDestination(destination)), autoSelectFamily: true })
      agent = suppliedAgent ?? (egress_proxy ? new HttpsProxyAgent(egress_proxy, connection) : undefined)
      ws = new LiveWS(new OpenAI({ apiKey, baseURL, maxRetries: 0 }), {
        ...connection, agent: agent ?? false, handshakeTimeout: timeoutMs, maxPayload: 1024 * 1024, maxQueueSize: 512 * 1024,
      })
      ws.on('error', error => {
        const id = error.error?.error?.client_event_id, waiter = pending.get(id), safe = safeError(error)
        if (!waiter) return failure(safe)
        waiter.reject(safe); if (connected && !closed) onError(safe)
      })
      ws.socket.platformSocket.on('unexpected-response', async (_request, response) => {
        try {
          const raw = await readBody(response, 8192)
          let body
          try { body = JSON.parse(raw.toString('utf8')) } catch { body = {} }
          failure(safeError({ message: body.error?.message ?? `OpenAI HTTP ${response.statusCode}`, code: body.error?.code, status: response.statusCode }))
        } catch (error) { failure(safeError(error)) }
        finally { ws.socket.terminate() }
      })
      ws.on('close', () => { failure(Error('GPT_LIVE_CONNECTION_CLOSED')); if (connected && !closed) onClose(); connected = false })
      ws.on('event', event => {
        if (closed) return
        const waiter = event.type === 'session.started' ? [...pending.values()].find(item => item.expected === event.type) : pending.get(event.client_event_id)
        if (waiter?.expected === event.type) waiter.resolve(event)
        if (event.type === 'session.delegation.created') {
          if (!delegationEnabled || event.delegation.target !== 'client') return failure(Error('GPT_LIVE_DELEGATION_OWNER_INVALID'))
          if (seen.has(event.delegation.id)) return
          seen.add(event.delegation.id)
          return onEvent({ type: 'voice.delegation', delegation_id: event.delegation.id, offset_ms: event.offset_ms, client_event_id: event.client_event_id, source_turn: inputs.get(event.client_event_id) })
        }
        if (event.type === 'session.output_audio.delta' || event.type === 'session.output_transcript.delta') {
          if (event.type === 'session.output_audio.delta' && !Buffer.from(event.delta, 'base64').some(Boolean)) return
          playback?.activity()
          const context = playback?.context ?? (inputs.has(event.client_event_id) ? { source_turn: inputs.get(event.client_event_id) } : undefined)
          if (!response) { response = randomUUID(); onEvent({ type: 'response.created', response: { id: response }, __voiceContext: context, __voiceOrigin: 'model' }) }
          onEvent({ ...event, type: event.type === 'session.output_audio.delta' ? 'response.audio.delta' : 'response.audio_transcript.delta', response_id: response, __voiceContext: context })
          clearTimeout(idle)
          idle = setTimeout(() => { const id = response; response = undefined; playback?.idle(); onEvent({ type: 'voice.output_idle', response_id: id, __voiceContext: context }) }, 500).unref()
        } else onEvent(event.type === 'error' ? { ...event, error: { ...event.error, message: safeError(event.error).message } } : event)
      })
      try {
        await command({ type: 'session.start', session: { model, instructions: `${instructions ?? ''}${delegationEnabled ? '\n需要主脑、私人记录、操作或联网核实时，委派给 client；由应用执行。不能把口头答应说成已执行。' : '\n本会话不在主人授权作用域。仅回答当前公共聊天；不得发起任何委派，不得查询私人记录或执行操作。'}`, store: false,
          audio: { format: { type: 'audio/pcm', rate: 24000 }, output: { voice } }, ...(delegationEnabled ? { delegation: { type: 'client' } } : {}) } }, 'session.started')
        ws.send({ type: 'session.input_audio.append', audio: Buffer.alloc(24000).toString('base64') })
        connected = true
        keepalive = setInterval(() => ws.socket.platformSocket.ping(), 30000).unref()
      } catch (error) { close(); throw error }
    },
    cancel: () => playback?.resolve({ cancelled: true }),
    ready: () => connected && !closed && !uploadError,
    audioSent: () => writing,
    bindDelegation: (id, turn) => { delegations.set(turn, id); for (const [key, value] of inputs) if (value === turn) inputs.delete(key) },
    outputDrained: (turn, played, outputId) => {
      if (playback?.id === outputId && playback && (playback.turn === undefined || playback.turn === turn)) {
        playback.resolve({ completed: played, completion_origin: 'local_playout_drain' })
      }
    },
    appendAudio(audio, context) {
      if (!connected || closed) throw Error('GPT_LIVE_NOT_READY')
      if (uploadError) throw uploadError
      // The call authority supplies 16 kHz PCM; Live's one negotiated format is 24 kHz both ways.
      const input = Buffer.from(audio, 'base64')
      if (input.length % 2 || input.length > 32000 * 60) throw Error('GPT_LIVE_AUDIO_INVALID')
      const output = Buffer.alloc(Math.floor(input.length / 2 * 1.5) * 2)
      for (let i = 0; i < output.length / 2; i++) {
        const position = i / 1.5, left = Math.floor(position), right = Math.min(left + 1, input.length / 2 - 1)
        output.writeInt16LE(Math.round(input.readInt16LE(left * 2) * (1 - position + left) + input.readInt16LE(right * 2) * (position - left)), i * 2)
      }
      writing = writing.then(async () => {
        for (let offset = 0; offset < output.length; offset += 4800) {
          if (closed || uploadError) throw uploadError ?? Error('GPT_LIVE_CLOSED')
          const event_id = randomUUID()
          if (context) inputs.set(event_id, context.source_turn)
          await new Promise((resolve, reject) => {
            if (!sendBoundedWebSocket(ws.socket.platformSocket, JSON.stringify({ type: 'session.input_audio.append', event_id, audio: output.subarray(offset, offset + 4800).toString('base64') }), {
              audio: true, onWritten: () => setTimeout(resolve, Math.min(4800, output.length - offset) / 48), onFailure: () => reject(Error('GPT_LIVE_AUDIO_SEND_FAILED')),
            })) reject(Error('GPT_LIVE_AUDIO_SEND_FAILED'))
          })
        }
      })
      void writing.catch(error => { if (!uploadError) failure(error) })
    },
    respond: (text, current = () => true, context) => current() ? speak(text, context) : Promise.resolve({ cancelled: true }),
    commentary: (text, context) => append('commentary', text, context),
    context: (text, context) => append('thinking', text, context),
    hear: text => append('thinking', text),
    greet: (_event, delivery) => speak(delivery),
    close,
  }
}
