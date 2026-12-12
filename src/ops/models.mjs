import { z } from 'zod';
import { utf16String } from '../mcp/schema.mjs';

const identifier = utf16String(256).min(1);
// Owner state carries complete native models. Project only the public identity.
export const modelIdentity = z.object({ provider: identifier, id: identifier });
export const thinkingLevelSchema = z.enum([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);
export const modelPreferenceFields = {
  model: modelIdentity.strict().optional(),
  thinking_level: thinkingLevelSchema.optional(),
};
export const hasModelSettings = ({ model, thinking_level }) =>
  model !== undefined || thinking_level !== undefined;
export const modelsSchema = z.strictObject({
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
// Native state is reduced before owner IPC as well as before public list output.
export function modelState(state) {
  const model = modelIdentity.safeParse(state?.model);
  const level = thinkingLevelSchema.safeParse(state?.thinkingLevel);
  return {
    model: model.success ? model.data : null,
    thinkingLevel: level.success ? level.data : null,
  };
}

export const sameModel = (a, b) => !!a && !!b && a.provider === b.provider && a.id === b.id;
export function assertModelSelection(input, state) {
  if (
    (input.model && !sameModel(input.model, state.model)) ||
    (input.thinking_level !== undefined && state.thinkingLevel !== input.thinking_level)
  )
    throw new Error('MODEL_SELECTION_CHANGED');
}

const numberOrNull = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null);
const textOrNull = (value) => (typeof value === 'string' && value.length <= 256 ? value : null);

// Allowlist only. Full native Model objects can carry endpoint headers and
// arbitrary provider configuration; never pass them to MCP or owner IPC.
export function modelInfo(model, getSupportedThinkingLevels) {
  if (!modelIdentity.safeParse(model).success) throw new Error('INVALID_MODEL_METADATA');
  const input =
    Array.isArray(model.input) && model.input.every((x) => ['text', 'image'].includes(x))
      ? [...new Set(model.input)]
      : null;
  const reasoning = typeof model.reasoning === 'boolean' ? model.reasoning : null;
  return {
    provider: model.provider,
    id: model.id,
    name: textOrNull(model.name),
    input,
    context_window: numberOrNull(model.contextWindow),
    // This is the same native helper used by AgentSession, not a Bridge guess.
    thinking_levels: reasoning === null ? null : getSupportedThinkingLevels(model),
  };
}
export function catalogPage(models, args = {}, getSupportedThinkingLevels) {
  if (!Array.isArray(models)) throw new Error('INVALID_MODEL_METADATA');
  const ordered = models
    .map((model) => modelInfo(model, getSupportedThinkingLevels))
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));
  const offset = args.offset ?? 0,
    limit = args.limit ?? 30;
  return {
    models: ordered.slice(offset, offset + limit),
    next_offset: offset + limit < ordered.length ? offset + limit : null,
  };
}
