export const MAPPING_STATUS = Object.freeze({
  NATIVE: 'native',
  EMULATED: 'emulated',
  LOCAL_ONLY: 'local-only',
  UNSUPPORTED: 'unsupported',
  UNKNOWN_NEEDS_CAPTURE: 'unknown-needs-capture',
  DROPPED_BY_POLICY: 'dropped_by_policy',
  UNKNOWN: 'unknown',
});

export function mapping(path, status, target, note = '', source = 'anthropic') {
  if (!Object.values(MAPPING_STATUS).includes(status)) {
    throw new Error(`invalid mapping status: ${status}`);
  }
  return { path, status, source, target, ...(note ? { note } : {}) };
}
