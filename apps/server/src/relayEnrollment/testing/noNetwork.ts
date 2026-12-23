/**
 * Import this first in every relay test. The code under test falls back to the global `fetch` when
 * a layer is missing, and its addresses are real, so a wiring mistake must not leave the machine.
 */
globalThis.fetch = (input) => {
  const { host } = new URL(input instanceof Request ? input.url : input);
  return Promise.reject(new Error(`A relay test tried to reach ${host}.`));
};
