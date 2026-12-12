// Independent capability ports shared by optional modules. No plugin names here.
import { validateReadAdapters } from '../read/read-adapters.mjs';
import { SessionReaders } from './session-readers.mjs';

export class CompatibilityServices {
  constructor() {
    const inputs = new Map();
    this.sessionReaders = new SessionReaders();
    this.readInputs = Object.freeze({
      register(id, inputCustomTypes) {
        const descriptor = structuredClone({ id, inputCustomTypes });
        validateReadAdapters([...inputs.values(), descriptor]);
        inputs.set(id, descriptor);
        return () => {
          if (inputs.get(id) === descriptor) inputs.delete(id);
        };
      },
      snapshot() {
        return structuredClone([...inputs.values()]);
      },
    });
    Object.freeze(this);
  }
}
