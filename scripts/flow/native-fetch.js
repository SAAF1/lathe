// Loaded first in <head>, before app scripts. Inspector requests keep the
// browser's own fetch even after an app swaps window.fetch for a mock-only shim.
if (!window.__inspectorNativeFetch) window.__inspectorNativeFetch = window.fetch.bind(window)
