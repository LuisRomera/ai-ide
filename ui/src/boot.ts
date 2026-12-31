// The window has the projects on top, and each one lives in a frame of its own. A file in its own
// window needs no frame.
if (parent !== window || new URLSearchParams(location.search).has('file')) {
  // Monaco reads its translation while it loads, so this has to run first.
  void import('monaco-editor/nls/lang/es').then(() => import('./main'));
} else void import('./shell');
