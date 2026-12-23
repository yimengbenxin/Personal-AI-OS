import OpenAI from 'openai'
import { LiveWS } from 'openai/resources/live/ws'
import { randomUUID } from 'node:crypto'
import { validateModelDestination, modelDestinationLookup } from '../model-settings-destination-entry.ts'
import { readBody } from '../http-body.ts'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { brainNoteMarker } from './brain-note.mjs'

// Provider burst limit of 5 s, minus the 500 ms startup primer and 1 s of margin.
const INPUT_AUDIO_BURST_MS = 3500, WS_FRAME_HEADER_BYTES = 14, RATE_NOTICE = 'input_audio_rate_limit_exceeded'
const audioAppend = audio => ({ type: 'session.input_audio.append', audio })
const AUDIO_QUEUE_BYTES = INPUT_AUDIO_BURST_MS * 64 + JSON.stringify(audioAppend('')).length + WS_FRAME_HEADER_BYTES

function commentaryChunks(text) {
  const chunks = ['']
  for (const { segment } of new Intl.Segmenter('zh', { granularity: 'sentence' }).segment(text)) {
    if (Buffer.byteLength(segment) > 360 && chunks.at(-1)) chunks.push('')
    for (const part of Buffer.byteLength(segment) <= 360 ? [segment] : [...segment])
      if (Buffer.byteLength(chunks.at(-1) + part) > 360) chunks.push(part)
      else chunks[chunks.length - 1] += part
  }
  return chunks
}

// openai 7.45.1 src/resources/live/live.ts is the protocol authority. This is NOT Realtime.
export function createGptLiveSession({ baseURL, model, voice, apiKey, egress_proxy, destination, lookup, agent: suppliedAgent, instructions, reader_instructions, conversation_mode = 'chat', delegationEnabled = false,
  onHandoff = () => {}, onEvent = () => {}, onError = () => {}, onClose = () => {}, timeoutMs = 10000 }) {
  const connection = lookup ? { lookup, autoSelectFamily: true } : {}
  let ws, agent, connected = false, closed = false, cutOutput = false, outputIdle = true, outputEpoch = 0, playback, keepalive, idle, response, uploadError, writing = Promise.resolve(), inputSamples = 8000, droppedMs = 0
  const pending = new Map(), seen = new Set(), notes = new Map()
  const endDrop = () => {
    if (droppedMs) onEvent({ type: 'voice.input_audio_drop', phase: 'end', dropped_ms: droppedMs })
    droppedMs = 0
  }
  const safeError = error => Object.assign(Error(String(error.message ?? error).replaceAll(apiKey, '[redacted]').replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]')), {
    code: error.error?.error?.code ?? error.code ?? error.cause?.code, status: error.status,
  })
  const failure = error => {
    const active = connected && !closed && !uploadError
    uploadError ??= error
    clearInterval(keepalive); clearTimeout(idle); endDrop()
    for (const waiter of pending.values()) waiter.reject(error)
    if (active) { connected = false; onError(error); ws.socket.terminate(); if (!closed) onClose() }
  }
  const command = (body, expected) => new Promise((resolve, reject) => {
    const event_id = randomUUID()
    const timer = setTimeout(() => pending.get(event_id).reject(Object.assign(Error('GPT_LIVE_ACK_TIMEOUT'), { code: 'GPT_LIVE_ACK_TIMEOUT' })), timeoutMs)
    pending.set(event_id, { expected, resolve: value => { pending.delete(event_id); clearTimeout(timer); resolve(value) }, reject: error => { pending.delete(event_id); clearTimeout(timer); reject(error) } })
    try { ws.send({ ...body, event_id }) } catch (error) { pending.get(event_id)?.reject(error) }
  })
  const append = (kind, content, { delegation_id = null } = {}) => connected && !closed
    ? command({ type: `session.${kind}.append`, delegation_id, content }, `session.${kind}.appended`).then(() => {})
    : Promise.reject(Error('GPT_LIVE_NOT_READY'))
  const close = () => {
    if (closed) return
    closed = true; connected = false
    failure(Error('GPT_LIVE_CLOSED'))
    playback?.resolve({ cancelled: true })
    try { if (ws?.socket.readyState === 1) ws.send({ type: 'session.close' }) }
    finally { ws?.close(); agent?.destroy() }
  }
  const speak = async (text, context, current = () => true) => {
    if (!current()) return { cancelled: true }
    if (playback) throw Error('GPT_LIVE_OUTPUT_BUSY')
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
    continuous: true, vision: false, instructionsMutable: false, soundVoice: { model, voice }, inputAudioBurstMs: INPUT_AUDIO_BURST_MS,
    async connect() {
      if (closed) throw Error('GPT_LIVE_CLOSED')
      if (destination) Object.assign(connection, { lookup: modelDestinationLookup(await validateModelDestination(destination)), autoSelectFamily: true })
      agent = suppliedAgent ?? (egress_proxy ? new HttpsProxyAgent(egress_proxy, connection) : undefined)
      ws = new LiveWS(new OpenAI({ apiKey, baseURL, maxRetries: 0 }), {
        ...connection, agent: agent ?? false, handshakeTimeout: timeoutMs, maxPayload: 1024 * 1024, maxQueueSize: 512 * 1024,
      })
      ws.on('error', error => {
        const id = error.error?.error?.client_event_id, waiter = pending.get(id), safe = safeError(error)
        if (safe.code === RATE_NOTICE) return onEvent({ type: 'voice.input_audio_rate_limit', code: RATE_NOTICE })
        if (!waiter) return failure(safe)
        waiter.reject(safe); if (connected && !closed) onError(safe)
      })
      ws.socket.platformSocket.on('unexpected-response', (_request, response) => readBody(response, 8192).then(raw => {
        let body = {}
        try { body = JSON.parse(raw.toString('utf8')) } catch {}
        failure(safeError({ message: body.error?.message ?? `OpenAI HTTP ${response.statusCode}`, code: body.error?.code, status: response.statusCode }))
      }, error => failure(safeError(error))).finally(() => ws.socket.terminate()))
      ws.on('close', () => failure(Error('GPT_LIVE_CONNECTION_CLOSED')))
      ws.on('event', event => {
        if (closed) return
        const waiter = event.type === 'session.started' ? [...pending.values()].find(item => item.expected === event.type) : pending.get(event.client_event_id)
        if (waiter?.expected === event.type) waiter.resolve(event)
        if (event.type === 'session.closed') return failure(Object.assign(Error('GPT_LIVE_SESSION_CLOSED'), { reason: event.reason }))
        if (event.type === 'session.input_transcript.delta' && event.end_ms > event.start_ms) {
          onEvent({ type: 'voice.input_transcript.delta', delta: event.delta, start_ms: event.start_ms, end_ms: event.end_ms })
          if (event.delta.trim()) onEvent({ type: 'voice.input_activity' })
        } else if (event.type === 'session.delegation.created') {
          if (event.delegation.target !== 'client' || seen.has(event.delegation.id)) return
          seen.add(event.delegation.id)
          onHandoff({ delegation_id: event.delegation.id, offset_ms: event.offset_ms })
        } else if (event.type === 'session.output_audio.delta' || event.type === 'session.output_transcript.delta') {
          if (event.type === 'session.output_audio.delta' && !Buffer.from(event.delta, 'base64').some(Boolean)) return
          const context = playback?.context
          clearTimeout(idle)
          outputIdle = false
          idle = setTimeout(() => {
            outputIdle = true; cutOutput = false
            if (!response) return
            const id = response; response = undefined; playback?.idle()
            onEvent({ type: 'voice.output_idle', response_id: id, __voiceContext: context })
          }, 500).unref()
          if (cutOutput) return
          playback?.activity()
          if (!response) { response = randomUUID(); onEvent({ type: 'response.created', response: { id: response }, __voiceContext: context, __voiceOrigin: 'model' }) }
          onEvent({ type: event.type === 'session.output_audio.delta' ? 'response.audio.delta' : 'response.audio_transcript.delta', delta: event.delta, response_id: response, __voiceContext: context, ...(event.type === 'session.output_transcript.delta' && event.start_ms !== undefined ? { start_ms: event.start_ms } : {}) })
        } else if (event.type === 'error' && event.error.code !== RATE_NOTICE) onEvent({ ...event, error: { ...event.error, message: safeError(event.error).message } })
      })
      try {
        const started = await command({ type: 'session.start', session: { model, instructions: `${instructions ?? ''}${reader_instructions ? `\n仅在朗读客户端交付的【原文开始】与【原文结束】正文时遵守：${reader_instructions}。其他时候按正常对话规则回答。` : ''}${conversation_mode === 'thinking' ? '\n当前为思考模式，主人请求由主脑回答。' : ''}${delegationEnabled ? '\n需要主脑、私人记录、操作或联网核实时，委派给 client；由应用执行。不能把口头答应说成已执行。前文的 handoff_to_brain 指 Live 的 client 委派，observe_call_turn 指保持安静。' : ''}`, store: false,
          audio: { format: { type: 'audio/pcm', rate: 24000 }, output: { voice } }, ...(delegationEnabled ? { delegation: { type: 'client' } } : {}) } }, 'session.started')
        ws.send(audioAppend(Buffer.alloc(24000).toString('base64')))
        connected = true
        keepalive = setInterval(() => ws.socket.platformSocket.ping(), 30000).unref()
        return { model: started.session?.model }
      } catch (error) { close(); throw error }
    },
    cancel: () => {
      playback?.resolve({ cancelled: true }); response = undefined; outputEpoch++
      cutOutput = !outputIdle
    },
    heard({ prefix }) {
      return append('instructions', '主人打断了你。立刻停下，不要把刚才没说完的内容接着说下去。'
        + (prefix ? `你刚才说的话他只听到这里：“${prefix}”，这之后的他都没听到。` : '')
        + '他打断时如果已经提了新的要求，现在就按新的要求回答；如果他只是叫你停下或等一下，就安静等他开口。之后他说继续，就从他没听到的地方接着说，不要重复他已经听到的。')
    },
    setInstructions: async (_instructions, { conversation_mode: next } = {}) => {
      if (next) await append('instructions', next === 'thinking' ? '现在切换为思考模式，主人请求由主脑回答。' : '现在恢复聊天模式，按原有权限正常回答。')
    },
    ready: () => connected && !closed && !uploadError,
    audioSent: () => writing,
    outputDrained(turn, played, outputId) {
      if (playback && playback.id === outputId && (playback.turn === undefined || playback.turn === turn))
        playback.resolve({ completed: played, completion_origin: 'local_playout_drain' })
    },
    appendAudio(audio) {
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
      const socket = ws.socket.platformSocket, message = JSON.stringify(audioAppend(output.toString('base64')))
      if (socket.bufferedAmount > AUDIO_QUEUE_BYTES) {
        const start = !droppedMs
        droppedMs += input.length / 32
        if (start) onEvent({ type: 'voice.input_audio_drop', phase: 'start', dropped_ms: droppedMs })
        return
      }
      endDrop()
      writing = new Promise((resolve, reject) => socket.send(message, error => error ? reject(error) : resolve()))
      void writing.catch(error => { if (!uploadError) failure(safeError(error)) })
      return inputSamples += input.length / 2
    },
    respond: async (text, current = () => true, context) => {
      const chunks = commentaryChunks(text), epoch = outputEpoch
      for (const [index, chunk] of chunks.entries()) {
        const outcome = await speak(chunk, chunks.length === 1 ? context : { ...context, readout_text: chunk, sentence_index: index, readout_last: index === chunks.length - 1 }, () => current() && epoch === outputEpoch)
        if (!outcome.completed || index === chunks.length - 1) return outcome
      }
    },
    note({ id, kind, text, task, behind }) {
      if (!connected || closed) return Promise.reject(Object.assign(Error('FRONT_NOT_READY'), { code: 'FRONT_NOT_READY' }))
      if (!notes.has(id)) notes.set(id, (async () => {
        for (const [index, chunk] of commentaryChunks(text).entries())
          await append(kind === 'progress' ? 'thinking' : 'commentary', brainNoteMarker({ kind, behind }, index > 0) + chunk, { delegation_id: task })
      })().catch(error => { throw Object.assign(Error('FRONT_NOTE_REJECTED', { cause: safeError(error) }), { code: 'FRONT_NOTE_REJECTED' }) }))
      return notes.get(id)
    },
    context: (text, context) => append('thinking', text, context),
    hear: text => append('thinking', text),
    greet: (_event, delivery) => speak(delivery),
    close,
  }
}
