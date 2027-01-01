import { language, loadLanguage } from './i18n';
import { paintSaved } from './themes';

paintSaved();
// Monaco reads its translation while it loads, so this has to run first. It speaks English by itself.
const editor: Record<string, () => Promise<unknown>> = {
  es: () => import('monaco-editor/nls/lang/es'), fr: () => import('monaco-editor/nls/lang/fr'),
  de: () => import('monaco-editor/nls/lang/de'), pt: () => import('monaco-editor/nls/lang/pt-br'),
};
// The window has the projects on top, and each one lives in a frame of its own. A file in its own
// window needs no frame.
if (parent !== window || new URLSearchParams(location.search).has('file')) void Promise.all([loadLanguage(), editor[language]?.()]).then(() => import('./main'));
else void loadLanguage().then(() => import('./shell'));
