import OpenAI from 'openai'
import { LiveWS } from 'openai/resources/live/ws'
import { randomUUID } from 'node:crypto'
import { validateModelDestination, modelDestinationLookup } from '../model-settings-destination-entry.ts'
import { readBody } from '../http-body.ts'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { sendBoundedWebSocket, WEBSOCKET_AUDIO_BUFFER_LIMIT } from '../../../qwen-embedded/server/src/core/websocket-send.mjs'

function commentaryChunks(text) {
  const chunks = ['']
  for (const { segment } of new Intl.Segmenter('zh', { granularity: 'sentence' }).segment(text)) {
    if (Buffer.byteLength(segment) > 360 && chunks.at(-1)) chunks.push('')
    const parts = Buffer.byteLength(segment) <= 360 ? [segment] : [...segment]
    for (const part of parts) {
      if (Buffer.byteLength(chunks.at(-1) + part) > 360) chunks.push('')
      chunks[chunks.length - 1] += part
    }
  }
  return chunks
}

// openai 7.45.1 src/resources/live/live.ts is the protocol authority. This is NOT Realtime.
export function createGptLiveSession({ baseURL, model, voice, apiKey, egress_proxy, destination, lookup, agent: suppliedAgent, instructions, reader_instructions, conversation_mode = 'chat', delegationEnabled = false,
  onHandoff = () => {}, onInputTranscript = () => {}, onEvent = () => {}, onError = () => {}, onClose = () => {}, timeoutMs = 10000 }) {
  const connection = lookup ? { lookup, autoSelectFamily: true } : {}
  let agent
  let ws, connected = false, closed = false, cancelling, suppressOutput = false, outputEpoch = 0, playback, keepalive, idle, response, uploadError, writeEnd, writing = Promise.resolve()
  const pending = new Map(), seen = new Set()
  const handoffTimers = new Set()
  let transcript = [], completedInput, inputSamples = 8000, answerStart, queuedAudio = 0
  const takeTranscript = before => {
    const parts = transcript.filter(part => part.end_ms <= before)
    transcript = transcript.filter(part => part.end_ms > before)
    const text = parts.map(part => part.delta).join('').trim()
    if (text) return { text, start_ms: Math.min(...parts.map(part => part.start_ms)), end_ms: Math.max(...parts.map(part => part.end_ms)) }
  }
  const safeError = error => Object.assign(Error(String(error.message ?? error).replaceAll(apiKey, '[redacted]').replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]')), {
    code: error.error?.error?.code ?? error.code ?? error.cause?.code, status: error.status,
  })
  const failure = error => {
    const active = connected && !closed && !uploadError
    uploadError ??= error
    clearInterval(keepalive); clearTimeout(idle); writeEnd?.(error)
    for (const timer of handoffTimers) clearTimeout(timer)
    handoffTimers.clear(); transcript = []; completedInput = undefined
    for (const waiter of pending.values()) waiter.reject(error)
    if (active) { connected = false; onError(error); ws.socket.terminate(); if (!closed) onClose() }
  }
  const command = (body, expected) => new Promise((resolve, reject) => {
    const event_id = randomUUID()
    const timer = setTimeout(() => pending.get(event_id).reject(Object.assign(Error('GPT_LIVE_ACK_TIMEOUT'), { code: 'GPT_LIVE_ACK_TIMEOUT' })), timeoutMs)
    pending.set(event_id, { expected, resolve: value => { pending.delete(event_id); clearTimeout(timer); resolve(value) }, reject: error => { pending.delete(event_id); clearTimeout(timer); reject(error) } })
    try { ws.send({ ...body, event_id }) } catch (error) { pending.get(event_id)?.reject(error) }
  })
  const append = async (kind, content, { delegation_id = null } = {}) => {
    if (!connected || closed) throw Error('GPT_LIVE_NOT_READY')
    await command({ type: `session.${kind}.append`, delegation_id, content }, `session.${kind}.appended`)
  }
  const close = () => {
    if (closed) return
    closed = true; connected = false
    failure(Error('GPT_LIVE_CLOSED'))
    playback?.resolve({ cancelled: true })
    try { if (ws?.socket.readyState === 1) ws.send({ type: 'session.close' }) }
    finally { ws?.close(); agent?.destroy() }
  }
  const speak = async (text, context, current = () => true) => {
    await cancelling
    if (!current()) return { cancelled: true }
    if (playback) throw Error('GPT_LIVE_OUTPUT_BUSY')
    suppressOutput = false
    const done = Promise.withResolvers(), waiter = { ...done, turn: context?.source_turn, id: randomUUID() }
    let timer
    waiter.activity = () => { clearTimeout(timer); timer = setTimeout(() => done.reject(Error('GPT_LIVE_OUTPUT_TIMEOUT')), 30000) }
    waiter.activity()
    waiter.idle = () => clearTimeout(timer)
    playback = Object.assign(waiter, { context: { ...context, output_id: waiter.id } })
    try { return await Promise.race([append('commentary', reader_instructions && context ? `【原文开始】\n${text}\n【原文结束】` : text, context).then(() => done.promise), done.promise]) }
    finally { clearTimeout(timer); if (playback === waiter) playback = undefined }
  }
  return {
    continuous: true, vision: false, instructionsMutable: false, soundVoice: { model, voice },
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
      ws.on('close', () => {
        const active = connected && !closed, reported = !!uploadError, error = Error('GPT_LIVE_CONNECTION_CLOSED')
        connected = false; failure(error)
        if (active) { if (!reported) onError(error); onClose() }
      })
      ws.on('event', event => {
        if (closed) return
        const waiter = event.type === 'session.started' ? [...pending.values()].find(item => item.expected === event.type) : pending.get(event.client_event_id)
        if (waiter?.expected === event.type) waiter.resolve(event)
        if (event.type === 'session.closed') return failure(Object.assign(Error('GPT_LIVE_SESSION_CLOSED'), { reason: event.reason }))
        if (event.type === 'session.input_transcript.delta') {
          if (event.end_ms > event.start_ms) {
            transcript = transcript.filter(part => part.end_ms > event.end_ms - 60000)
            transcript.push(event)
            if (event.delta.trim()) onEvent({ type: 'voice.input_activity' })
          }
          return
        }
        if (event.type === 'session.delegation.created') {
          if (!delegationEnabled || event.delegation.target !== 'client') return failure(Error('GPT_LIVE_DELEGATION_OWNER_INVALID'))
          if (seen.has(event.delegation.id)) return
          seen.add(event.delegation.id)
          // Input transcript deltas can trail the delegation on the primary socket.
          const timer = setTimeout(() => {
            handoffTimers.delete(timer)
            const at = event.offset_ms, prior = completedInput
            const input = takeTranscript(at) ?? (prior?.transcript.end_ms <= at && at <= prior.answerStart ? prior.transcript : undefined)
            if (input) {
              completedInput = undefined
              onHandoff({ delegation_id: event.delegation.id, pending_transcript: input })
            } else onError(Error('GPT_LIVE_DELEGATION_TRANSCRIPT_UNAVAILABLE'))
          }, 500).unref()
          handoffTimers.add(timer)
          return
        }
        if (event.type === 'session.output_audio.delta' || event.type === 'session.output_transcript.delta') {
          if (suppressOutput) return
          if (event.type === 'session.output_audio.delta' && !Buffer.from(event.delta, 'base64').some(Boolean)) return
          playback?.activity()
          const context = playback?.context
          if (!response) { response = randomUUID(); answerStart = undefined; onEvent({ type: 'response.created', response: { id: response }, __voiceContext: context, __voiceOrigin: 'model' }) }
          if (event.type === 'session.output_transcript.delta' && !playback) answerStart ??= event.start_ms
          onEvent({ type: event.type === 'session.output_audio.delta' ? 'response.audio.delta' : 'response.audio_transcript.delta', delta: event.delta, response_id: response, __voiceContext: context })
          clearTimeout(idle)
          idle = setTimeout(() => {
            const id = response; response = undefined; playback?.idle()
            if (answerStart !== undefined && !handoffTimers.size) {
              const input = takeTranscript(answerStart)
              if (input) { completedInput = { transcript: input, answerStart }; onInputTranscript(input) }
            }
            onEvent({ type: 'voice.output_idle', response_id: id, __voiceContext: context })
          }, 500).unref()
        } else if (event.type === 'error') onEvent({ ...event, error: { ...event.error, message: safeError(event.error).message } })
      })
      try {
        const nativeInstructions = delegationEnabled
          ? '\n前文的 handoff_to_brain 指 Live 的 client 委派，observe_call_turn 指保持安静。收到结果后，等对方说完再播报，并保留结果中的数字和事实。' : ''
        const started = await command({ type: 'session.start', session: { model, instructions: `${instructions ?? ''}${reader_instructions ? `\n仅在朗读客户端交付的【原文开始】与【原文结束】正文时遵守：${reader_instructions}。其他时候按正常对话规则回答。` : ''}${conversation_mode === 'thinking' ? '\n当前为思考模式，主人请求由主脑回答。' : ''}${delegationEnabled ? '\n需要主脑、私人记录、操作或联网核实时，委派给 client；由应用执行。不能把口头答应说成已执行。' : '\n本会话不在主人授权作用域。仅回答当前公共聊天；不得发起任何委派，不得查询私人记录或执行操作。'}${nativeInstructions}`, store: false,
          audio: { format: { type: 'audio/pcm', rate: 24000 }, output: { voice } }, ...(delegationEnabled ? { delegation: { type: 'client' } } : {}) } }, 'session.started')
        ws.send({ type: 'session.input_audio.append', audio: Buffer.alloc(24000).toString('base64') })
        connected = true
        keepalive = setInterval(() => ws.socket.platformSocket.ping(), 30000).unref()
        return { model: started.session?.model }
      } catch (error) { close(); throw error }
    },
    cancel: () => {
      playback?.resolve({ cancelled: true }); clearTimeout(idle); response = undefined; suppressOutput = true; outputEpoch++
      cancelling ??= command({ type: 'session.output_audio.fixture.play', audio: Buffer.alloc(480).toString('base64') }, 'session.output_audio.fixture.played').finally(() => { cancelling = undefined })
      return cancelling
    },
    setInstructions: async (_instructions, { conversation_mode: next } = {}) => {
      if (next) await command({ type: 'session.instructions.append', delegation_id: null, content: next === 'thinking'
        ? '现在切换为思考模式，主人请求由主脑回答。' : '现在恢复聊天模式，按原有权限正常回答。' }, 'session.instructions.appended')
    },
    ready: () => connected && !closed && !uploadError,
    audioSent: () => writing,
    outputDrained: (turn, played, outputId) => {
      if (playback?.id === outputId && playback && (playback.turn === undefined || playback.turn === turn)) {
        playback.resolve({ completed: played, completion_origin: 'local_playout_drain' })
      }
    },
    appendAudio(audio) {
      if (!connected || closed) throw Error('GPT_LIVE_NOT_READY')
      if (uploadError) throw uploadError
      // The call authority supplies 16 kHz PCM; Live's one negotiated format is 24 kHz both ways.
      const epoch = outputEpoch, input = Buffer.from(audio, 'base64')
      if (input.length % 2 || input.length > 32000 * 60) throw Error('GPT_LIVE_AUDIO_INVALID')
      const output = Buffer.alloc(Math.floor(input.length / 2 * 1.5) * 2)
      for (let i = 0; i < output.length / 2; i++) {
        const position = i / 1.5, left = Math.floor(position), right = Math.min(left + 1, input.length / 2 - 1)
        output.writeInt16LE(Math.round(input.readInt16LE(left * 2) * (1 - position + left) + input.readInt16LE(right * 2) * (position - left)), i * 2)
      }
      if (!queuedAudio && output.length <= 4800) {
        if (!sendBoundedWebSocket(ws.socket.platformSocket, JSON.stringify({ type: 'session.input_audio.append', audio: output.toString('base64') }), { audio: true }))
          throw Error('GPT_LIVE_AUDIO_SEND_FAILED')
        if (!cancelling) suppressOutput = false
        return inputSamples += input.length / 2
      }
      if (queuedAudio + output.length > WEBSOCKET_AUDIO_BUFFER_LIMIT) {
        const error = Error('GPT_LIVE_AUDIO_SEND_FAILED'); failure(error); throw error
      }
      // Reuse the paced writer for buffered startup and reconnect audio.
      queuedAudio += output.length
      writing = writing.then(async () => {
        for (let offset = 0; offset < output.length; offset += 4800) {
          if (epoch === outputEpoch && !cancelling) suppressOutput = false
          if (closed || uploadError) throw uploadError ?? Error('GPT_LIVE_CLOSED')
          await new Promise((resolve, reject) => {
            let pace
            const finish = error => { if (writeEnd !== finish) return; writeEnd = undefined; clearTimeout(deadline); clearTimeout(pace); error ? reject(error) : resolve() }
            const deadline = setTimeout(() => finish(Error('GPT_LIVE_AUDIO_SEND_TIMEOUT')), timeoutMs)
            writeEnd = finish
            if (!sendBoundedWebSocket(ws.socket.platformSocket, JSON.stringify({ type: 'session.input_audio.append', audio: output.subarray(offset, offset + 4800).toString('base64') }), {
              audio: true, onWritten: () => { if (writeEnd === finish) { clearTimeout(deadline); pace = setTimeout(finish, Math.min(4800, output.length - offset) / (48 * 1.1)) } },
              onFailure: () => finish(Error('GPT_LIVE_AUDIO_SEND_FAILED')),
            })) finish(Error('GPT_LIVE_AUDIO_SEND_FAILED'))
          })
        }
      }).finally(() => { queuedAudio -= output.length })
      void writing.catch(error => { if (!uploadError) failure(error) })
      return inputSamples += input.length / 2
    },
    respond: async (text, current = () => true, context) => {
      const chunks = commentaryChunks(text), epoch = outputEpoch
      let outcome
      for (const [index, chunk] of chunks.entries()) {
        if (!current() || epoch !== outputEpoch) return { cancelled: true }
        outcome = await speak(chunk, chunks.length === 1 ? context : { ...context, readout_text: chunk, sentence_index: index, readout_last: index === chunks.length - 1 }, () => current() && epoch === outputEpoch)
        if (!outcome.completed) return outcome
      }
      return outcome
    },
    commentary: async (text, context) => {
      if (context?.delegation_id && Buffer.byteLength(text) > 360) await Promise.all(commentaryChunks(text).map(chunk => append('commentary', chunk, context)))
      else await append('commentary', text, context)
    },
    context: (text, context) => append('thinking', text, context),
    hear: text => append('thinking', text),
    greet: (_event, delivery) => speak(delivery),
    close,
  }
}
