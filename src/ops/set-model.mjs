import { z } from 'zod';
import { parseAs, utf16String } from '../mcp/schema.mjs';
import {
  hasModelSettings,
  modelPreferenceFields,
  modelIdentity,
  thinkingLevelSchema,
  sameModel,
} from './models.mjs';

export const modelSettingsSchema = z
  .strictObject({ ...modelPreferenceFields, requireExact: z.boolean().optional() })
  .refine(
    ({ model, thinking_level, requireExact }) =>
      thinking_level !== undefined || (!requireExact && model !== undefined),
  );

export const sessionNameSchema = utf16String(200)
  .overwrite((name) => name.replace(/[\r\n]+/g, ' ').trim())
  .min(1)
  .optional();

export const sessionSettingsSchema = z
  .strictObject({
    ...modelPreferenceFields,
    name: sessionNameSchema,
  })
  .refine((args) => hasModelSettings(args) || args.name !== undefined, {
    message: 'Model, thinking_level, or name required',
  });

const selection = z.object({ model: modelIdentity, thinking_level: thinkingLevelSchema });
export const modelSettings = (value) => parseAs(selection, value, 'INVALID_MODEL_SELECTION');

// Both owner paths keep the current effort when switching model and report
// Pi's actual selection. The caller supplies its native admission and ACKs.
export async function applyModelSettings(
  selected,
  target,
  level,
  { setModel, setThinkingLevel, refresh, getSupportedThinkingLevels },
) {
  if (!target && !selected.model) throw new Error('MODEL_UNAVAILABLE');
  // Explicit prompt effort must be supported before either setter runs.
  // Standalone changes and inherited effort use Pi's native clamping.
  if (getSupportedThinkingLevels) {
    target ??= selected.model;
    if (typeof target.reasoning !== 'boolean') throw new Error('THINKING_SUPPORT_UNKNOWN');
    if (!getSupportedThinkingLevels(target).includes(level))
      throw new Error('THINKING_LEVEL_UNSUPPORTED');
  }
  if (target && !sameModel(selected.model, target)) {
    level ??= selected.thinkingLevel;
    selected = await setModel(target, level);
  } else if (refresh) selected = await refresh();
  if (target && !sameModel(selected.model, target)) throw new Error('MODEL_SELECTION_CHANGED');
  if (level !== undefined && selected.thinkingLevel !== level) {
    selected = await setThinkingLevel(level);
    if (
      (target && !sameModel(selected.model, target)) ||
      (getSupportedThinkingLevels && selected.thinkingLevel !== level)
    )
      throw new Error('MODEL_SELECTION_CHANGED');
  }
  return modelSettings({ model: selected.model, thinking_level: selected.thinkingLevel });
}

// Keep a truly unfinished setter fenced even if its IPC caller has disconnected.
export function createModelSetter({
  state,
  models,
  setModel,
  setThinkingLevel,
  getSupportedThinkingLevels,
}) {
  let pending = false;
  const select = async (request) => {
    const { model, thinking_level, requireExact } = request;
    if (requireExact && !getSupportedThinkingLevels) throw new Error('THINKING_SUPPORT_UNKNOWN');
    if (pending) throw new Error('MODEL_SELECTION_PENDING');
    pending = true;
    let dispatched = false;
    try {
      const checked = async () => {
        const value = await state();
        if (value.sessionFile !== request.sessionFile || value.sessionId !== request.sessionId)
          throw new Error('RUNTIME_SESSION_CHANGED');
        return value;
      };
      let selected = await checked(),
        target;
      if (model) {
        target = (await models()).find((candidate) => sameModel(candidate, model));
        if (!target) throw new Error('MODEL_UNAVAILABLE');
        selected = await checked();
      }
      const before = async () => {
        await request.beforeDispatch?.();
        dispatched = true;
      };
      return await applyModelSettings(selected, target, thinking_level, {
        getSupportedThinkingLevels: requireExact ? getSupportedThinkingLevels : undefined,
        async setModel(target, level) {
          if (!thinkingLevelSchema.safeParse(level).success)
            throw new Error('INVALID_MODEL_SELECTION');
          await before();
          if ((await setModel(target)) === false) throw new Error('MODEL_UNAVAILABLE');
          return checked();
        },
        async setThinkingLevel(level) {
          await before();
          await setThinkingLevel(level);
          return checked();
        },
      });
    } catch (error) {
      if (!/^[A-Z_]{3,64}$/.test(error.message)) error = new Error('MODEL_SELECTION_FAILED');
      if (dispatched) error.uncertain = true;
      throw error;
    } finally {
      pending = false;
    }
  };
  Object.defineProperty(select, 'pending', { get: () => pending });
  return select;
}
