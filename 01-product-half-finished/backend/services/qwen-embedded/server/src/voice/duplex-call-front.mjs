import { createCallSessionBase } from './call-session-base.mjs'
import { createCallReadout } from './embedded-realtime-session.mjs'

const outputEvents = new Set(['response.created', 'response.audio.delta', 'response.output_audio.delta',
  'response.audio_transcript.delta', 'response.output_audio_transcript.delta', 'response.audio_transcript.done', 'response.output_audio_transcript.done', 'response.done'])
const noteError = code => Object.assign(new Error(code), { code })

/**
 * @param {Parameters<typeof createCallSessionBase>[0] & {
 *   reader_instructions?: string, onInputTranscript?: (input: import('../../../../personal-aios-integration/src/voice/contracts.ts').FrontTranscript) => void
 * }} options
 * @returns {Omit<import('../../../../personal-aios-integration/src/voice/contracts.ts').CallFront, 'vision'|'soundVoice'|'instructionsMutable'>}
 */
export function createDuplexCallFront({ reader_instructions, onEvent, onInputTranscript, onError, onClose, onDiagnostic, ...options }) {
  const notes = new Map(), held = new Set()
  let ownerSpeaking = false, playing
  const canSpeak = () => !ownerSpeaking && !playing
  const rejectHeld = () => {
    for (const entry of held) entry.reject(noteError('FRONT_NOT_READY'))
    held.clear()
  }
  const submit = async batch => {
    try {
      const text = batch.map(entry => entry.text).join('\n')
      await session.createConversationItem(session.protocol.userTextItem(text))
    } catch {
      for (const entry of batch) if (held.delete(entry)) entry.reject(noteError('FRONT_NOTE_REJECTED'))
      return false
    }
    for (const entry of batch) if (held.delete(entry)) entry.resolve()
    return true
  }
  const flush = () => {
    if (!session.ready || !held.size) return
    for (const entry of held) if (entry.kind === 'progress')
      void session.enqueueAction(() => held.has(entry) ? submit([entry]) : undefined).catch(onError)
    if (!canSpeak() || ![...held].some(entry => entry.kind === 'result')) return
    void session.enqueueResponse('agent', {}, async pending => {
      if (!canSpeak()) return false
      const batch = [...held].filter(entry => entry.kind === 'result')
      if (!batch.length || !await submit(batch)) return false
      pending.isCurrent = canSpeak
      return session.sendResponse({ tool_choice: 'none' })
    }).catch(onError)
  }
  /** @param {'progress'|'result'} kind @param {string} text @param {string} [id] */
  const hold = (kind, text, id) => {
    if (!session.ready) return Promise.reject(noteError('FRONT_NOT_READY'))
    if (id !== undefined && notes.has(id)) return notes.get(id)
    const entry = { kind, text, ...Promise.withResolvers() }
    if (id !== undefined) notes.set(id, entry.promise)
    held.add(entry)
    flush()
    return entry.promise
  }
  const base = createCallSessionBase({ ...options, turns: 'continuous', onError, onDiagnostic,
    onClose: () => { rejectHeld(); onClose?.() },
    onInput: ({ event, start, end }) => {
      if (event.type === 'conversation.item.input_audio_transcription.completed' && start !== undefined && end !== undefined && event.transcript?.trim())
        onInputTranscript?.({ text: event.transcript.trim(), start_ms: start / 16, end_ms: end / 16 })
    },
    onEvent: event => readout.onEvent(event),
  }), { session } = base, readout = createCallReadout(base, { continuous: true, reader_instructions, onDiagnostic,
    onEvent: event => {
      const { type, response_id, response, __voiceContext } = event
      if (type === 'input_audio_buffer.speech_started') {
        ownerSpeaking = true
        onEvent({ type: 'voice.input_activity' })
      }
      if (!outputEvents.has(type)) { if (type === 'error' || type.startsWith('thinking.readout_')) onEvent(event); return }
      const id = response_id ?? response?.id
      if (type === 'response.done') ownerSpeaking = false
      if (!__voiceContext?.suppressed) {
        if (type === 'response.audio.delta' || type === 'response.output_audio.delta') playing = id
        onEvent({ ...event, __voiceContext: { ...__voiceContext, output_id: id } })
      }
      if (type === 'response.done') flush()
    },
  })
  return {
    continuous: true,
    replaceOnModeChange: false,
    connect: base.connect,
    ready: () => session.ready === true,
    appendAudio: base.appendAudio,
    appendImage: image => session.appendImage(image),
    audioSent: () => session.audioSent(),
    setOutputPaused: paused => session.setOutputPaused(paused),
    context: base.context,
    hear: base.hear,
    respond: readout.respond,
    greet: base.greet,
    setInstructions: base.setInstructions,
    cancel: async () => { playing = undefined; await base.cancel(); flush() },
    discardReply: id => {
      base.discardReply(id)
      if (playing === id) { playing = undefined; flush() }
    },
    outputDrained: (_turn, played, id) => {
      if (played && playing === id) { playing = undefined; flush() }
    },
    note: ({ id, kind, text }) => hold(kind, text, id),
    heard({ prefix, rest }) {
      const text = prefix
        ? `刚才那段话被主人打断了。他听到的是：“${prefix}”。${rest ? `还没说出来的是：“${rest}”。` : ''}`
        : '刚才那段话被主人打断了，实际听到多少不确定。'
      return hold('progress', text)
    },
    close: () => { rejectHeld(); session.close() },
  }
}
