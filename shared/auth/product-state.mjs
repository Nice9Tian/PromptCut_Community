/* global __PROMPTCUT_PRODUCT__ */
const NOTHING = Object.freeze({ collab: Object.freeze({ targets: Object.freeze([]) }), hosted: null, accountCloudOrigin: null });

export function getProduct() {
  if (typeof __PROMPTCUT_PRODUCT__ !== 'undefined') return Object.freeze({ ...NOTHING, ...__PROMPTCUT_PRODUCT__ });
  return globalThis[Symbol.for('promptcut.product')] ?? NOTHING;
}
