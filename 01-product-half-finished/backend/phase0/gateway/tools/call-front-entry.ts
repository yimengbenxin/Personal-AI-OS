/* AI_NATIVE_SPEC
 * role: infra
 * responsibility: Launch the call front measurement probe.
 * invariants: Module evaluation loads call-front-probe.ts for its side effects.
 * forbidden: Do not duplicate probe logic or import this launcher as a library.
 * entry_usage: Run call-front-entry.ts with --config, --model, --voice, --out, --utterances and --instructions.
 */
export {} from './call-front-probe.ts';
