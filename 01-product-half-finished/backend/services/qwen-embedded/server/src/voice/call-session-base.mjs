import { RealtimeFrontend } from './realtime-frontend-core.mjs'
import { createDashscopeProvider } from './providers/dashscope-core.mjs'
import { DASHSCOPE_DIALECTS } from '../../../shared/realtime-model-catalog.mjs'

export const validateRegion = region => { if (!['cn-beijing', 'ap-southeast-1'].includes(region)) throw new TypeError('Explicit region is required') }
export function realtimeUrl(base, selectedModel) {
  const target = new URL(base)
  if (target.protocol !== 'wss:') throw new TypeError('A workspace wss endpoint is required')
  target.searchParams.set('model', selectedModel)
  return target.toString()
}

/**
 * @typedef {{item_id: string, event: Record<string, any>, start?: number, end?: number, acknowledgedStart?: number}} QwenCallInput
 * @param {{provider?: string, model: string, dialect: string, transcription_model?: string, region: string,
 *   endpoint: string, voice: string, apiKey: string, WebSocket: Function, instructions: string,
 *   expressive?: boolean, silence_duration_ms?: number, session_options?: object, turns?: 'provider'|'manual'|'continuous', speechOnly?: boolean,
 *   conversation_mode?: 'chat'|'thinking', tools?: object[], onTool?: Function,
 *   resultInstructions?: string, speakInstructions?: (text: string) => string, permissionInstructions?: string,
 *   onEvent: (event: Record<string, any>) => void, onInput?: (input: QwenCallInput) => void,
 *   onError?: (error: Error) => void, onClose?: () => void, onDiagnostic?: Function,
 *   responseStartTimeoutMs?: number, responseInactivityTimeoutMs?: number, responseCompletionTimeoutMs?: number,
 *   responseCancelGraceMs?: number}} options
 * @returns {Pick<import('../../../../personal-aios-integration/src/voice/contracts.ts').CallFront,
 *   'connect'|'appendAudio'|'appendImage'|'context'|'hear'|'greet'|'setInstructions'|'cancel'|'ready'|'close'> & {
 *   session: RealtimeFrontend, send: (event: Record<string, any>) => boolean, join: () => Promise<void>,
 *   discardReply: (responseId: string) => void, current: () => {instructions: string, tools: object[], conversation_mode: 'chat'|'thinking'},
 *   commitInput: () => unknown, clearInput: () => void, requestReply: (isCurrent?: () => boolean) => Promise<unknown>}}
 */
export function createCallSessionBase({ provider: providerName = 'dashscope', model, dialect, transcription_model, region, endpoint, voice, apiKey, WebSocket,
  instructions, tools = [], conversation_mode = 'chat', expressive = true, silence_duration_ms, session_options,
  turns = 'provider', speechOnly = false, resultInstructions, speakInstructions, permissionInstructions, onTool,
  onEvent, onInput, onError, onClose, onDiagnostic, ...timeouts } = {}) {
  if (providerName !== 'dashscope') throw new TypeError('Only dashscope is supported')
  validateRegion(region)
  if (!voice || !instructions || typeof onEvent !== 'function') throw new TypeError('voice, instructions and onEvent are required')
  if (!Array.isArray(tools) || (tools.length && typeof onTool !== 'function')) throw new TypeError('tools require an onTool callback')
  if (!['chat', 'thinking'].includes(conversation_mode)) throw new TypeError('Invalid conversation_mode')
  let active = { instructions, tools: [...tools], conversation_mode }
  let pendingConfig
  const configured = () => pendingConfig || active
  realtimeUrl(endpoint, model)
  const speechEmotion = DASHSCOPE_DIALECTS[dialect].speechEmotion
  const provider = createDashscopeProvider({
    config: { audioModel: model, audioDialect: dialect, audioVoice: voice, audioRealtimeBaseUrl: endpoint, dashscopeApiKey: apiKey },
    realtimeUrl,
    buildFrontendInstructions: () => String(configured().instructions) + (configured().conversation_mode === 'thinking' ? '\n当前为思考模式，主人请求由主脑回答。' : ''),
    frontendTools: () => configured().tools,
    resultResponseInstructions: resultInstructions,
    speakResponseInstructions: speakInstructions,
    permissionResponseInstructions: permissionInstructions,
  })
  const buildSession = provider.buildSession
  provider.buildSession = options => {
    const session = buildSession(options)
    session.input_audio_transcription = { model: transcription_model, ...(speechEmotion ? { language: 'zh' } : {}) }
    if (speechEmotion) session.enable_speech_emotion = expressive !== false
    if (!speechEmotion && !options.configured && silence_duration_ms !== undefined) session.turn_detection = { ...session.turn_detection, silence_duration_ms }
    if (!speechEmotion && session_options) Object.assign(session, session_options)
    // DashScope's built-in search agent and native function tools are mutually exclusive.
    if (configured().tools.length || configured().conversation_mode === 'thinking') session.enable_search = false
    if (speechEmotion && options.configured) delete session.turn_detection
    if (turns === 'manual' || speechOnly || turns !== 'continuous' && configured().conversation_mode === 'thinking') session.turn_detection = null
    return session
  }
  const replyItems = new Map(), discardedReplies = new Set(), inputEnds = new Map()
  const manualSpans = []
  let inputStart = 0
  const removeItem = itemId => {
    if (!session.send({ type: 'conversation.item.delete', item_id: itemId })) throw new Error('VOICE_CALL_REPLY_DELETE_NOT_SENT')
  }
  const session = new RealtimeFrontend({ ...timeouts, WebSocket, provider, agentContext: {}, onError, onClose, onDiagnostic,
    onEvent: event => {
      if (event.type === 'input_audio_buffer.speech_started') inputEnds.set(event.item_id, { start: event.audio_start_ms * 16 })
      if (event.type === 'input_audio_buffer.speech_stopped') inputEnds.get(event.item_id).end = event.audio_end_ms * 16
      const span = inputEnds.get(event.item_id)
      if (event.type === 'input_audio_buffer.committed' && span) span.committed = true
      const isAsr = ['conversation.item.input_audio_transcription.completed', 'conversation.item.input_audio_transcription.failed'].includes(event.type)
      // Omni can fail ASR before VAD stops. Deliver its result only after the matching commit and boundary.
      if (isAsr && span && !span.committed) { span.transcription = event; return }
      const transcription = isAsr ? event : event.type === 'input_audio_buffer.committed' ? span?.transcription : undefined
      let input
      if (transcription) {
        inputEnds.delete(event.item_id)
        input = { item_id: event.item_id, event: transcription }
        if (span?.end !== undefined) {
          // A later ASR may finish first. Never acknowledge an earlier outstanding utterance's samples.
          input.acknowledgedStart = Math.max(0, ...[...inputEnds.values()].filter(other => other.start < span.start).map(other => other.end ?? span.start))
          input.start = span.start
          input.end = span.end
        }
      }
      const rid = event.response_id || event.response?.id
      if (rid) {
        const reply = replyItems.get(rid) || { ids: [], generation: session.responseQueueGeneration, epoch: session.connectionEpoch }
        replyItems.set(rid, reply)
        for (const item of [event.item, ...(event.response?.output || [])]) if (item?.id && !reply.ids.includes(item.id)) {
          reply.ids.push(item.id)
          if (DASHSCOPE_DIALECTS[dialect].conversationItemDelete && discardedReplies.has(rid)) removeItem(item.id)
        }
        while (replyItems.size > 128) {
          const old = replyItems.keys().next().value
          replyItems.delete(old); discardedReplies.delete(old)
        }
      }
      if (event.type === 'input_audio_buffer.committed' && (turns === 'manual' || active.conversation_mode === 'thinking')) {
        const span = manualSpans.shift()
        if (span) { event.__voiceInputStart = span.start; event.__voiceInputEnd = span.end }
      }
      if (transcription !== event) onEvent(event)
      if (input) onInput?.(input)
      if (active.tools.length && event.type === 'response.function_call_arguments.done' && !event.__voiceContext?.suppressed) {
        const reply = replyItems.get(rid)
        const current = () => session.ready && reply?.generation === session.responseQueueGeneration
          && reply.epoch === session.connectionEpoch && !discardedReplies.has(rid)
        if (!current()) return
        let output
        try { output = onTool(event.name, JSON.parse(event.arguments)) }
        catch (error) { onError?.(error); output = { sent: false } }
        const continueReply = result => {
          if (!current()) return
          if (result?.terminal === true) {
            session.cancel()
            onEvent({ type: 'response.done', response: { id: rid, status: 'cancelled', output: [] } })
            return
          }
          return session.sendFunctionOutput(event.call_id, result, {}, { shouldRespond: current })
        }
        const delivery = output instanceof Promise ? output.then(continueReply, error => { onError?.(error); return continueReply({ sent: false }) }) : continueReply(output)
        Promise.resolve(delivery).catch(error => onError?.(error))
      }
    } })
  let updates = Promise.resolve()
  return Object.freeze({
    session,
    connect: async () => { await session.connect(); return { model } },
    send: event => session.send(event),
    appendAudio: audio => {
      const bytes = Buffer.byteLength(audio, 'base64'), code = !session.ready ? 'FRONT_NOT_READY' : !bytes || bytes % 2 ? 'FRONT_AUDIO_INVALID' : undefined
      if (code) throw Object.assign(Error(code), { code })
      return session.appendAudio(audio)
    },
    appendImage: image => session.appendImage(image),
    ready: () => session.ready === true,
    close: () => session.close(),
    join: () => session.join(),
    current: () => active,
    commitInput: () => {
      manualSpans.push({ start: inputStart, end: session.inputAudioSamples })
      inputStart = session.inputAudioSamples
      return session.commitInput()
    },
    clearInput: () => {
      if (!session.send({ type: 'input_audio_buffer.clear' })) throw new Error('INPUT_AUDIO_CLEAR_NOT_SENT')
      session.pendingAudioBytes = 0
      inputStart = session.inputAudioSamples
    },
    requestReply: isCurrent => session.enqueueResponse('model', {}, pending => {
      pending.isCurrent = isCurrent
      return isCurrent?.() === false ? false : session.sendResponse()
    }),
    greet: (event, delivery) => session.injectDelivery(event, 'greeting', {}, { route: 'respond', instructions: `${active.instructions}\n${delivery}`, allowTools: false }),
    context: text => session.injectDelivery(text, 'main_agent', {}, { route: 'context' }),
    hear: value => typeof value === 'string' ? session.appendUserContext(value) : session.enqueueAction(() => session.createConversationItem({
      type: 'message', role: 'user', content: [
        { type: 'input_text', text: '以下音频是在依米说话期间收到的未识别声音，仅作上下文，不是新请求，也不是身份确认。' },
        { type: 'input_audio', audio: value.audio },
      ],
    })),
    // Omni does not document item deletion; keep its conversation unchanged.
    discardReply: responseId => {
      discardedReplies.add(responseId)
      if (DASHSCOPE_DIALECTS[dialect].conversationItemDelete) for (const id of replyItems.get(responseId)?.ids || []) removeItem(id)
    },
    setInstructions: (next, { tools: nextTools, conversation_mode: nextMode } = {}) => {
      if (nextTools !== undefined && (!Array.isArray(nextTools) || (nextTools.length && typeof onTool !== 'function'))) return Promise.reject(new TypeError('tools require an onTool callback'))
      if (nextMode !== undefined && !['chat', 'thinking'].includes(nextMode)) return Promise.reject(new TypeError('Invalid conversation_mode'))
      const nextInstructions = String(next), selectedTools = nextTools === undefined ? undefined : [...nextTools]
      const update = updates.then(async () => {
        const selected = { instructions: nextInstructions, tools: selectedTools ?? active.tools, conversation_mode: nextMode ?? active.conversation_mode }
        try {
          await session.refreshSession(() => { pendingConfig = selected })
          active = selected
        } finally { pendingConfig = undefined }
      })
      updates = update.catch(() => {}) // Each caller receives its failure; subsequent updates remain runnable.
      return update
    },
    cancel: async () => {
      session.cancel()
      await session.whenIdle()
      if (!session.ready) await session.join()
    },
  })
}

/** @param {QwenCallInput} input */
export const callInputEvent = ({ event, acknowledgedStart, end }) =>
  end === undefined ? event : Object.assign(event, { __voiceInputStart: acknowledgedStart, __voiceInputEnd: end })
