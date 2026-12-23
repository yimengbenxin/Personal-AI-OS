/* AI_NATIVE_SPEC
 * role: core
 * responsibility: Build embedded DashScope sessions, call readout and realtime front sessions.
 * invariants: Embedded mode requires voice, instructions and a candidate callback and leaves speech output to the host.
 * forbidden: Do not emit host speech from the embedded candidate session.
 * entry_usage: Call createEmbeddedRealtimeSession(options) for candidates or createFrontRealtimeSession(options) for calls.
 */
// New host-only H facade over QwenAudio/qwen-audio-agent f6dd0e3703d58e4941159c1be89447f3fcb5063a; modified upstream core.
import { RealtimeFrontend } from './realtime-frontend-core.mjs'
import { createDashscopeProvider } from './providers/dashscope-core.mjs'
import { DASHSCOPE_DIALECTS } from '../../../shared/realtime-model-catalog.mjs'
import { callInputEvent, createCallSessionBase, realtimeUrl, validateRegion } from './call-session-base.mjs'
export { createDuplexCallFront } from './duplex-call-front.mjs'

export const frontSees = dialect => DASHSCOPE_DIALECTS[dialect].imageBufferInput === true


// This is an H-only candidate producer. The host owns evidence, admission and OUT.
export function createEmbeddedRealtimeSession({ provider: providerName, model, dialect, transcription_model, region,
  endpoint, voice, apiKey, WebSocket, instructions, tools = [], onCandidate,
  onEvent, onError, onClose, onDiagnostic, agentContext = {}, ...timeouts } = {}) {
  if (providerName !== 'dashscope') throw new TypeError('Only dashscope is supported')
  validateRegion(region)
  if (!voice || !instructions || typeof onCandidate !== 'function') throw new TypeError('voice, instructions and onCandidate are required')
  realtimeUrl(endpoint, model)
  const provider = createDashscopeProvider({
    config: { audioModel: model, audioDialect: dialect, audioVoice: voice, audioRealtimeBaseUrl: endpoint, dashscopeApiKey: apiKey },
    realtimeUrl,
    buildFrontendInstructions: () => String(instructions),
    frontendTools: () => tools,
    resultResponseInstructions: '只提取候选。不要执行任务。不要声称用户已授权。',
    speakResponseInstructions: () => { throw new Error('H output belongs to the host OUT') },
    permissionResponseInstructions: '只提取候选。批准由原权限 owner 决定。',
  })
  const buildSession = provider.buildSession
  provider.buildSession = options => {
    const session = buildSession(options)
    session.modalities = ['text']
    session.turn_detection = null
    session.input_audio_transcription = DASHSCOPE_DIALECTS[dialect].internalTranscription ? { language: 'zh' } : { model: transcription_model }
    // Remote automatic-answer behavior is unknown. Drop cloud audio locally.
    return session
  }
  const session = new RealtimeFrontend({ ...timeouts, WebSocket, provider, agentContext,
    onError, onClose, onDiagnostic,
    onEvent: event => {
      if (event.__voiceContext?.suppressed) return
      if (['response.audio.delta', 'response.output_audio.delta', 'response.audio.done', 'response.output_audio.done'].includes(event.type)) return
      if (['conversation.item.input_audio_transcription.completed', 'conversation.item.input_audio_transcription.delta', 'response.function_call_arguments.done'].includes(event.type)) {
        const partial = event.type.endsWith('.delta')
        onCandidate({ kind: event.type.endsWith('arguments.done') ? 'tool' : partial ? 'partial' : 'transcript',
          event, provider: providerName, model, region: partial ? 'unknown' : region, connectionId: session.connectionId,
          connectionEpoch: session.connectionEpoch,
          ...(partial ? {} : { authorization: 'unknown', sourceEvidence: 'host-required' }) })
      }
      onEvent?.(event)
    },
  })
  return Object.freeze({
    capabilities: Object.freeze({ strictH: true, remoteContextOnly: 'unknown',
      remoteCancelAck: 'unknown', audioOutput: 'unsupported', regionVerified: false }),
    connect: () => session.connect(),
    identity: () => ({ connectionId: session.connectionId, connectionEpoch: session.connectionEpoch }),
    appendAudio: audio => {
      if (!session.ready) throw new Error('Session is not ready')
      return session.appendAudio(audio)
    },
    commitInput: () => session.commitInput(),
    contextOnly: text => session.createConversationItem(session.protocol.userTextItem(text), { contextOnly: true }),
    deliver: (text, context = {}) => session.injectDelivery(text, 'host', context, { route: 'context' }),
    cancel: () => { session.cancel(); return { localCancelled: true, remoteAcknowledged: 'unknown' } },
    close: () => session.close(),
    join: () => session.join(),
  })
}

// Realtime voice front: the realtime model talks directly — audio out, server
// semantic_vad with interrupt — while the host archives owner turns and starts the main agent on handoff. Results come back
// as `respond` (spoken now, in the model's own words) or `context` (silent; verified to start no response).
const READER_INSTRUCTIONS = '只朗读交接的正文，不添加解释、开头或结尾，也不念正文标记。准确保留数值、金额、人名和时间。'

/** @param {ReturnType<typeof createCallSessionBase>} base
 * @param {{continuous: boolean, reader_instructions?: string, onEvent: Function, onDiagnostic?: Function}} options
 * @returns {Pick<import('../../../../personal-aios-integration/src/voice/contracts.ts').CallFront, 'respond'> & {onEvent: Function}}
 */
export function createCallReadout(base, { continuous, reader_instructions, onEvent, onDiagnostic }) {
  const { session } = base, relayInstructions = reader_instructions ?? READER_INSTRUCTIONS
  const readouts = new Map()
  const handleEvent = event => {
    const rid = event.response_id || event.response?.id
    if (rid && event.__voiceContext?.readout_text !== undefined) {
      event.__voiceContext.response_id = rid
      const reply = readouts.get(rid) ?? {}
      readouts.set(rid, reply)
      if (readouts.size > 128) readouts.delete(readouts.keys().next().value)
      const transcriptDone = ['response.audio_transcript.done', 'response.output_audio_transcript.done'].includes(event.type)
      if (transcriptDone) reply.transcriptDone = true
      if (['response.audio.delta', 'response.output_audio.delta'].includes(event.type)) reply.audio = true
      const completed = event.type === 'response.done' && !['failed', 'cancelled', 'incomplete'].includes(event.response?.status)
      // A transcript that differs from, or omits, the spoken source is evidence only: the source text is already in chat.
      // A completed readout without any audio did not read the sentence, so the answer's readout stops as a failure.
      const kind = event.__voiceContext.suppressed ? undefined
        : completed && !reply.audio ? 'thinking.readout_audio_missing'
          : completed && !reply.transcriptDone ? 'thinking.readout_transcript_missing'
            : transcriptDone && event.transcript !== event.__voiceContext.readout_text ? 'thinking.readout_transcript_mismatch' : undefined
      if (kind) {
        const diagnostic = { type: kind, message_id: event.__voiceContext.message_id, sentence_index: event.__voiceContext.sentence_index,
          response_id: rid, readout_fidelity: { message_id: event.__voiceContext.message_id,
            sentence_index: event.__voiceContext.sentence_index, response_id: rid,
            source_text: event.__voiceContext.readout_text, transcript_text: event.transcript ?? '' } }
        if (kind === 'thinking.readout_audio_missing') { reply.audioMissing = true; session.cancel() }
        onDiagnostic?.({ ...diagnostic, event: kind })
        onEvent(diagnostic)
      }
    }
    onEvent(event)
  }
  const respond = (text, shouldRespond, context = {}) => {
    const { instructions, conversation_mode } = base.current()
    if (conversation_mode !== 'thinking') return session.injectDelivery(`<main_agent type="commentary">${text}</main_agent>`,
      'main_agent', context, { route: 'respond', allowTools: false, shouldRespond, instructions: `${instructions}\n${relayInstructions}` })
    const sentences = [...new Intl.Segmenter('zh', { granularity: 'sentence' }).segment(String(text))]
      .map(part => part.segment.trim()).filter(Boolean)
    const deliveries = sentences.map((sentence, sentenceOffset) => session.injectDelivery(`【原文开始】\n${sentence}\n【原文结束】`, 'main_agent',
      { ...context, sentence_index: sentenceOffset, readout_text: sentence, readout_last: sentenceOffset === sentences.length - 1 },
      { route: 'respond', bareResponse: !continuous, allowTools: false, shouldRespond, instructions: `${instructions}\n${relayInstructions}` }))
    return Promise.all(deliveries).then(outcomes => outcomes.find(value => !value?.completed) || (outcomes.some(value => readouts.get(value.responseId)?.audioMissing) ? { failed: true, audioMissing: true } : outcomes.at(-1)))
  }
  return { respond, onEvent: handleEvent }
}

// `expressive` (default true): models with speech emotion (the qwen-audio family) voice it more markedly
// (enable_speech_emotion); off, they speak evenly.
export function createFrontRealtimeSession({ provider: providerName, model, dialect, transcription_model, region, endpoint, voice, apiKey,
  WebSocket, instructions, expressive = true, silence_duration_ms, session_options, speechOnly = false, manualTurns = false,
  conversation_mode = 'chat', reader_instructions, tools = [], onTool, onEvent, onError, onClose, onDiagnostic, ...timeouts } = {}) {
  const readerScope = text => reader_instructions ? `${text}\n仅在朗读【原文开始】与【原文结束】正文时遵守：${reader_instructions}。其他时候按正常对话规则回答。` : text
  const relayInstructions = reader_instructions ?? READER_INSTRUCTIONS
  const notes = new Map()
  const base = createCallSessionBase({ ...timeouts, provider: providerName, model, dialect, transcription_model, region, endpoint, voice, apiKey,
    WebSocket, instructions: readerScope(instructions), expressive, silence_duration_ms, session_options, speechOnly, turns: manualTurns ? 'manual' : 'provider',
    conversation_mode, tools, onTool, onError, onClose, onDiagnostic,
    resultInstructions: relayInstructions,
    speakInstructions: content => `把下面这段话自然地告诉对方：${content}`,
    permissionInstructions: '只报告已确认的结果，不能自行批准操作。',
    onEvent: typeof onEvent === 'function' ? event => readout.onEvent(event) : onEvent,
    onInput: input => readout.onEvent(callInputEvent(input)),
  }), { session } = base, readout = createCallReadout(base, { continuous: false, reader_instructions, onEvent, onDiagnostic })
  return Object.freeze({
    continuous: false,
    connect: base.connect,
    ready: () => session.ready === true,
    appendAudio: base.appendAudio,
    audioSent: () => session.audioSent(),
    commitInput: base.commitInput,
    clearInput: base.clearInput,
    requestReply: base.requestReply,
    appendImage: image => session.appendImage(image),
    setOutputPaused: paused => session.setOutputPaused(paused),
    respond: readout.respond,
    note: ({ id, kind, text }) => {
      if (!session.ready) return Promise.reject(Object.assign(Error('FRONT_NOT_READY'), { code: 'FRONT_NOT_READY' }))
      if (!notes.has(id)) notes.set(id, base.context(`<main_agent type="${kind === 'result' ? 'commentary' : 'thinking'}">${text}</main_agent>`)
        .catch(() => { throw Object.assign(Error('FRONT_NOTE_REJECTED'), { code: 'FRONT_NOTE_REJECTED' }) }))
      return notes.get(id)
    },
    heard: cut => base.context(JSON.stringify({ heard: cut })),
    // Pickup reuses an in-conversation user item; thinking mode reads only its supplied source text.
    greet: (event, delivery) => base.current().conversation_mode === 'thinking' ? readout.respond(delivery) : base.greet(event, delivery),
    context: text => base.context(`<main_agent type="thinking">${text}</main_agent>`),
    hear: base.hear,
    discardReply: base.discardReply,
    setInstructions: (next, options) => base.setInstructions(readerScope(next), options),
    cancel: base.cancel,
    close: () => session.close(),
    join: () => session.join(),
  })
}
