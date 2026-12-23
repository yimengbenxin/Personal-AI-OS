import { createEmbeddedRealtimeSession, createFrontRealtimeSession, createDuplexCallFront, frontSees } from '../../../qwen-embedded/server/src/voice/embedded-realtime-session.mjs'
import { WebSocket as NodeWebSocket } from '../../../qwen-embedded/server/src/voice/node-websocket-entry.mjs'
import { DASHSCOPE_DIALECTS } from '../../../qwen-embedded/shared/realtime-model-catalog.mjs'
import { createGptLiveSession } from './gpt-live-session.mjs'
import { brainNoteMarker } from './brain-note.mjs'
export { DASHSCOPE_DIALECTS, frontSees }

const callVoice = configuration => ({ ...configuration, ...(configuration.call ? {
  model: configuration.call.model, voice: configuration.call.voice, dialect: configuration.call.dialect ?? configuration.dialect,
  transcription_model: DASHSCOPE_DIALECTS[configuration.call.dialect ?? configuration.dialect].internalTranscription ? undefined : configuration.call.transcription_model ?? configuration.transcription_model, expressive: configuration.call.expressive } : {}) })

// Dedicated text synthesis shares the existing Node WebSocket implementation, not a realtime chat session.
export function createQwenTtsTransport(configuration, synthesisEndpoint) {
  const endpoint = new URL(synthesisEndpoint ?? configuration.endpoint)
  if (!synthesisEndpoint) endpoint.pathname = '/api-ws/v1/inference'
  if (!synthesisEndpoint) endpoint.search = ''
  const WebSocket = configuration.WebSocket ?? NodeWebSocket
  return () => new WebSocket(endpoint.href, { headers: { Authorization: `Bearer ${configuration.apiKey}` } })
}

// Translate provider failures at the shared call boundary; provider event codes stay intact.
function callFront(create, callbacks, apiKey) {
  const failure = error => {
    const native = error.code ?? error.message, code = ({
      GPT_LIVE_NOT_READY: 'FRONT_NOT_READY', GPT_LIVE_ACK_TIMEOUT: 'FRONT_ACK_TIMEOUT',
      GPT_LIVE_CLOSED: 'FRONT_CONNECTION_CLOSED', GPT_LIVE_CONNECTION_CLOSED: 'FRONT_CONNECTION_CLOSED',
      GPT_LIVE_SESSION_CLOSED: 'FRONT_CONNECTION_CLOSED', GPT_LIVE_AUDIO_INVALID: 'FRONT_AUDIO_INVALID',
      GPT_LIVE_OUTPUT_TIMEOUT: 'FRONT_OUTPUT_TIMEOUT', INPUT_AUDIO_EMPTY: 'FRONT_AUDIO_INVALID',
      'Realtime 会话已重置': 'FRONT_CONNECTION_CLOSED', 'DashScope Realtime 连接已关闭': 'FRONT_CONNECTION_CLOSED',
      '连接 Qwen Audio Realtime 超时': 'FRONT_ACK_TIMEOUT',
    })[native] ?? error.code
    const message = apiKey ? String(error.message ?? error).replaceAll(apiKey, '[redacted]') : String(error.message ?? error)
    return Object.assign(Error(message), { code, status: error.status })
  }
  const front = create({ ...callbacks, onError: error => callbacks.onError?.(failure(error)),
    onEvent: event => callbacks.onEvent(event.type === 'error' ? { ...event, error: { ...event.error, message: failure(event.error).message } } : event) })
  return new Proxy(front, { get: (target, key) => typeof target[key] !== 'function' ? target[key] : (...args) => {
    try {
      const result = target[key](...args)
      return key !== 'note' && result instanceof Promise ? result.catch(error => { throw failure(error) }) : result
    } catch (error) { throw failure(error) }
  } })
}

export function createQwenCallFront(configuration, callbacks) {
  return callFront(callbacks => {
    const vision = frontSees(configuration.dialect), duplex = configuration.manualTurns !== true
    const options = { WebSocket: NodeWebSocket, ...configuration, ...callbacks,
      instructions: callbacks.instructionsFor?.(vision, duplex) ?? callbacks.instructions }
    const front = duplex ? createDuplexCallFront(options) : createFrontRealtimeSession(options)
    return { ...front, instructionsMutable: true, replaceOnModeChange: false,
      vision, soundVoice: { model: configuration.model, voice: configuration.voice },
      ...(duplex ? { note: note => front.note({ ...note, text: brainNoteMarker(note) + note.text }) } : {}) }
  }, callbacks, configuration.apiKey)
}

// The optional Qwen factory is already bound to the same settings revision as Live.
export function createCallFront(selected, callbacks, qwen) {
  if (!selected) return qwen()
  return callFront(callbacks => {
    const live = createGptLiveSession({ ...selected, ...callbacks,
      instructions: callbacks.instructionsFor?.(false, true) ?? callbacks.instructions })
    let active = live
    const connect = async () => {
      try { return await live.connect() }
      catch (error) {
        const code = error.code ?? error.cause?.code
        if (!qwen || !['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code) && !(selected.egress_proxy && error.status === 502 && !code)) throw error
        callbacks.onEvent?.({ type: 'voice.provider_fallback', provider: 'dashscope', reason: 'unreachable' })
        active = qwen()
        return active.connect()
      }
    }
    return new Proxy(live, { get: (_target, key) => key === 'connect' ? connect : key === 'replaceOnModeChange' ? active !== live : active[key] })
  }, callbacks, selected.apiKey)
}

// The host supplies configuration and permission authorities. Construction opens no connection.
// `configuration.call` ({model, voice, expressive?}) selects the live call front's model and voice, and whether it speaks
// with fitting emotion (default on); without it the call runs on the push-to-talk front's model and voice.
export function createQwenVoiceResources({ configuration, authorizeWindow, authorizeFinal, recordConfirmation, hasConfirmation, recoverConfirmation, callTurns, classifyCall, callModel, onError }) {
  configuration = configuration ? {...configuration, dialect: configuration.dialect ?? 'nested-audio',
    transcription_model: DASHSCOPE_DIALECTS[configuration.dialect ?? 'nested-audio'].internalTranscription ? undefined : configuration.transcription_model ?? 'qwen3-asr-flash-realtime'} : undefined
  // A call on a different model than the front must name its own protocol dialect; it is never guessed from the front's.
  if (configuration?.call && !configuration.call.dialect && configuration.call.model !== configuration.model) throw new TypeError('call.dialect is required when call.model differs from model')
  const { call, ...front } = configuration ?? {}
  const callConfiguration = { ...callVoice(configuration ?? {}), expressive: call?.expressive !== false,
    manualTurns: call?.turn_manager?.enabled === true,
    ...(call?.silence_duration_ms !== undefined ? {silence_duration_ms: call.silence_duration_ms} : {}),
    ...(call?.session_options !== undefined ? {session_options: call.session_options} : {}) }
  const greeting = call?.greeting
  const createFront = callbacks => {
    const qwen = () => createQwenCallFront(callConfiguration, {...callbacks, onError: callbacks.onError ?? onError})
    let selected
    try { selected = callModel?.() } catch { callbacks.onEvent?.({ type: 'voice.provider_fallback', provider: 'dashscope', reason: 'configuration_unavailable' }); return qwen() }
    return createCallFront(selected, {...callbacks, reader_instructions: call?.thinking_mode?.reader_instructions, onError: callbacks.onError ?? onError}, qwen)
  }
  return {
    configured: configuration?.usable === true,
    authorizeWindow,
    authorizeFinal,
    ...(recordConfirmation ? { recordConfirmation } : {}),
    ...(hasConfirmation ? { hasConfirmation } : {}),
    ...(recoverConfirmation ? { recoverConfirmation } : {}),
    onError,
    ...(callTurns ? {frontTurns:callTurns} : {}),
    ...(classifyCall ? {classifyCall} : {}),
    create: callbacks => createEmbeddedRealtimeSession({
      WebSocket: NodeWebSocket,
      ...front,
      ...callbacks,
      onError,
    }),
    // One live call = one limited-F front connection (instructions come from the call owner).
    createFront,
    /** Whether the live call front sees the call camera (its model takes image input). */
    get frontVision() { return configuration?.usable === true && frontSees(callConfiguration.dialect) },
    /** Whether 依米 speaks with fitting tone and emotion (config `call.expressive`, default on). */
    frontExpressive: callConfiguration.expressive,
    ...(call?.thinking_mode ? {thinkingMode: call.thinking_mode} : {}),
    ambientSilenceMs: call?.ambient_silence_ms ?? 25000,
    /** The pickup greeting ({enabled?, text?} from config `call.greeting`; absent = default on). */
    ...(greeting ? { frontGreeting: greeting } : {}),
  }
}
