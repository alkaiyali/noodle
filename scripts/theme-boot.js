'use strict';

// Resolve the saved/system theme before first paint. This file is loaded as a
// synchronous script in <head>, ahead of the stylesheet, so the document is
// never rendered with the light theme while booting into dark mode.
//
// Keep the storage key and mode handling in sync with getSavedTheme() and
// applyTheme() in app-core.js.
(function () {
    var mode = 'auto';
    try {
        mode = window.localStorage.getItem('noodle-theme') || 'auto';
    } catch (e) {}

    var prefersDark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    var dark = mode === 'dark' || (mode === 'auto' && prefersDark);
    var root = document.documentElement;

    root.classList.toggle('theme-dark', dark);
    root.style.colorScheme = dark ? 'dark' : 'light';
})();
