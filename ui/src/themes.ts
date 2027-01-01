// The themes. Each one is a list of colours with a name, which become the CSS variables of the page, the
// colours of the editor and those of the terminal. Nothing here needs the editor, so that the window can be
// painted before anything else loads.

export interface Theme {
  id: string;
  name: string;
  dark: boolean;
  colors: Record<string, string>;
  /** Kinds of code in bold, italics or both: `bold italic`. */
  styles: Record<string, string>;
  /** The one a theme of the user started from, to go back to its colours. */
  from?: string;
}
/** What is kept of the choice of the user. */
export interface Choice { theme: string; themeDark: string; themeLight: string; themes: Theme[] }

/** Every colour that there is, as the editor of themes shows them. */
/** A function, because the texts are read before knowing the language. */
export const fields = (): [string, [string, string][]][] => [
  ['Interfaz', [['bg', 'Fondo'], ['panel', 'Paneles y barras'], ['menu', 'Menús'], ['text', 'Texto'], ['muted', 'Texto secundario'], ['border', 'Líneas de separación'], ['hover', 'Bajo el ratón'], ['selected', 'Elemento elegido'],
    ['accent', 'Color principal'], ['accent-text', 'Texto sobre el principal'], ['input', 'Cuadros para escribir'], ['input-border', 'Borde de los cuadros'], ['mark', 'Texto encontrado'], ['error', 'Errores'], ['warning', 'Avisos'], ['ok', 'Correcto']]],
  ['Editor', [['edit-bg', 'Fondo del editor'], ['edit-line', 'Línea del cursor'], ['edit-selection', 'Selección'], ['edit-cursor', 'Cursor'], ['edit-number', 'Números de línea'], ['edit-number-active', 'Número de la línea del cursor'], ['edit-guide', 'Guías de sangría'],
    ['edit-added', 'Añadido, al comparar'], ['edit-removed', 'Quitado, al comparar'], ['edit-paused', 'Línea donde está parado'], ['edit-breakpoint', 'Puntos de interrupción']]],
  ['Código', [['code-text', 'Texto y variables'], ['code-keyword', 'Palabras clave'], ['code-string', 'Textos entre comillas'], ['code-number', 'Números'], ['code-comment', 'Comentarios'], ['code-function', 'Funciones'], ['code-class', 'Clases'], ['code-type', 'Tipos y claves'],
    ['code-tag', 'Etiquetas HTML'], ['code-attribute', 'Atributos'], ['code-annotation', 'Anotaciones y decoradores'], ['code-regexp', 'Expresiones regulares y escapes'], ['code-operator', 'Signos y operadores']]],
  ['Git', [['git-added', 'Nuevo'], ['git-modified', 'Modificado'], ['git-untracked', 'Sin seguimiento'], ['git-deleted', 'Borrado'], ['git-conflict', 'En conflicto']]],
  ['Terminal', [['term-black', 'Negro'], ['term-red', 'Rojo'], ['term-green', 'Verde'], ['term-yellow', 'Amarillo'], ['term-blue', 'Azul'], ['term-magenta', 'Magenta'], ['term-cyan', 'Cian'], ['term-white', 'Blanco'],
    ['term-bright-black', 'Negro claro'], ['term-bright-red', 'Rojo claro'], ['term-bright-green', 'Verde claro'], ['term-bright-yellow', 'Amarillo claro'], ['term-bright-blue', 'Azul claro'], ['term-bright-magenta', 'Magenta claro'], ['term-bright-cyan', 'Cian claro'], ['term-bright-white', 'Blanco claro']]],
];
/** The few colours from which a whole theme can be made. */
export const SEEDS = ['bg', 'panel', 'text', 'muted', 'accent', 'red', 'green', 'yellow', 'blue', 'purple', 'cyan', 'orange'] as const;
type Seeds = Record<typeof SEEDS[number], string>;

const parts = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
/** The second colour over the first, as much as `much` says, from 0 to 1. */
export const mix = (a: string, b: string, much: number) => { const [x, y] = [parts(a), parts(b)]; return `#${x.map((v, i) => Math.round(v + (y[i] - v) * much).toString(16).padStart(2, '0')).join('')}`; };
const light = (c: string) => { const [r, g, b] = parts(c).map((v) => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
/** How well one is read over the other: 1 is not at all, 21 is black on white. */
/** The colours of the warnings in the code: always yellow, and orange for the serious ones, so that only errors are red. */
export function alarms(t: { dark: boolean; colors: Record<string, string> }): { mild: string; serious: string } {
  const own = t.colors.warning;
  const [r, g, b] = parts(own);
  const [max, min] = [Math.max(r, g, b), Math.min(r, g, b)];
  // The angle of a yellow goes from 40 to 66; lower is orange, and then red.
  const hue = max === r && g >= b && max > min ? (60 * (g - b)) / (max - min) : 0;
  const yellow = hue >= 40 && hue <= 66 && (max - min) / max > 0.25;
  return t.dark ? { mild: yellow ? own : '#f2c94c', serious: '#ffa01f' } : { mild: '#d1a000', serious: '#e07400' };
}
export const contrast = (a: string, b: string) => { const [x, y] = [light(a), light(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
export const isColor = (c: unknown): c is string => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c);

/** Makes all the colours from a few. */
export function derive(s: Seeds, dark: boolean): Record<string, string> {
  const over = (much: number) => mix(s.bg, s.text, much);
  const bright = (c: string) => mix(c, dark ? '#ffffff' : '#000000', 0.18);
  return {
    bg: s.bg, panel: s.panel, menu: s.panel, text: s.text, muted: s.muted, border: mix(s.panel, s.text, 0.13), hover: mix(s.panel, s.text, 0.09), selected: mix(s.panel, s.accent, dark ? 0.35 : 0.25),
    accent: s.accent, 'accent-text': contrast(s.accent, '#ffffff') > 3.5 || contrast(s.accent, '#ffffff') > contrast(s.accent, '#101010') ? '#ffffff' : '#101010', input: s.bg, 'input-border': mix(s.panel, s.text, 0.25), mark: mix(s.bg, s.yellow, 0.35), error: s.red, warning: s.yellow, ok: s.green,
    'edit-bg': s.bg, 'edit-line': over(0.06), 'edit-selection': mix(s.bg, s.accent, dark ? 0.35 : 0.25), 'edit-cursor': s.text, 'edit-number': over(0.35), 'edit-number-active': over(0.75), 'edit-guide': over(0.13),
    'edit-added': mix(s.bg, s.green, 0.22), 'edit-removed': mix(s.bg, s.red, 0.22), 'edit-paused': mix(s.bg, s.accent, 0.3), 'edit-breakpoint': s.red,
    'code-text': s.text, 'code-keyword': s.purple, 'code-string': s.green, 'code-number': s.orange, 'code-comment': s.muted, 'code-function': s.blue, 'code-class': s.yellow, 'code-type': s.cyan,
    'code-tag': s.red, 'code-attribute': s.orange, 'code-annotation': s.yellow, 'code-regexp': s.cyan, 'code-operator': s.text,
    'git-added': s.green, 'git-modified': s.blue, 'git-untracked': s.orange, 'git-deleted': s.muted, 'git-conflict': s.red,
    'term-black': dark ? over(0.25) : s.text, 'term-red': s.red, 'term-green': s.green, 'term-yellow': s.yellow, 'term-blue': s.blue, 'term-magenta': s.purple, 'term-cyan': s.cyan, 'term-white': dark ? mix(s.text, s.bg, 0.1) : s.muted,
    'term-bright-black': over(0.5), 'term-bright-red': bright(s.red), 'term-bright-green': bright(s.green), 'term-bright-yellow': bright(s.yellow), 'term-bright-blue': bright(s.blue), 'term-bright-magenta': bright(s.purple), 'term-bright-cyan': bright(s.cyan), 'term-bright-white': dark ? mix(s.text, '#ffffff', 0.4) : s.text,
  };
}
const made = (id: string, name: string, dark: boolean, seeds: string, more: Record<string, string> = {}, styles: Record<string, string> = { comment: 'italic' }): Theme => {
  const s = Object.fromEntries(seeds.split(' ').map((c, i) => [SEEDS[i], `#${c}`])) as Seeds;
  return { id, name, dark, styles, colors: { ...derive(s, dark), ...Object.fromEntries(Object.entries(more).map(([k, c]) => [k, `#${c}`])) } };
};

//                                          bg     panel  text   muted  accent red    green  yellow blue   purple cyan   orange
export const THEMES: Theme[] = [
  made('dark', 'Oscuro', true, '1e1f22 2b2d30 dfe1e5 9da0a8 3574f0 f75464 5fad65 f2c55c 70aeff c77dbb 42c3d4 e08a80', {
    border: '393b40', hover: '35373b', selected: '2e436e', 'input-border': '4e5157', mark: '5b4d1e', 'git-added': '73bd79', 'git-deleted': '8a8d94',
    'edit-line': '26282e', 'edit-selection': '214283', 'edit-cursor': 'ced0d6', 'edit-number': '4b5059', 'edit-number-active': 'a1a3ab', 'edit-guide': '313438', 'edit-paused': '223556', 'edit-breakpoint': 'db5c5c',
    'code-text': 'bcbec4', 'code-keyword': 'cf8e6d', 'code-string': '6aab73', 'code-number': '2aacb8', 'code-comment': '7a7e85', 'code-function': '56a8f5', 'code-class': 'bcbec4', 'code-type': 'c77dbb', 'code-tag': 'd5b778', 'code-attribute': 'bababa', 'code-annotation': 'b3ae60', 'code-regexp': '42c3d4', 'code-operator': 'bcbec4',
    'term-black': '3b3f46', 'term-red': 'f0524f', 'term-green': '5c962c', 'term-yellow': 'c9a227', 'term-blue': '3993d4', 'term-magenta': 'a771bf', 'term-cyan': '00a3a3', 'term-white': 'bcbec4',
    'term-bright-black': '6f737a', 'term-bright-red': 'ff6b68', 'term-bright-green': '7cbf4f', 'term-bright-yellow': 'e5bf00', 'term-bright-blue': '56a8f5', 'term-bright-magenta': 'c77dbb', 'term-bright-cyan': '42c3d4', 'term-bright-white': 'ffffff',
  }, {}),
  made('light', 'Claro', false, 'ffffff f7f8fa 1b1c1f 6c707e 3574f0 cc2f3e 208a3c a46704 0050a4 871094 007e8a a34a3f', {
    border: 'dfe1e5', hover: 'ebecf0', selected: 'd4e2ff', 'input-border': 'c9ccd6', menu: 'ffffff', mark: 'fbe59a', 'git-added': '067d17',
    'edit-line': 'f5f8fe', 'edit-selection': 'a6d2ff', 'edit-cursor': '080808', 'edit-number': 'aeb3c2', 'edit-number-active': '767a8a', 'edit-guide': 'ebecf0', 'edit-paused': 'cfe6ff', 'edit-breakpoint': 'db5c5c',
    'code-text': '080808', 'code-keyword': '0033b3', 'code-string': '067d17', 'code-number': '1750eb', 'code-comment': '8c8c8c', 'code-function': '00627a', 'code-class': '000000', 'code-type': '871094', 'code-tag': '0033b3', 'code-attribute': '174ad4', 'code-annotation': '9e880d', 'code-regexp': '264eff', 'code-operator': '080808',
    'term-black': '000000', 'term-red': 'c7222d', 'term-green': '067d17', 'term-yellow': '8a6500', 'term-blue': '0033b3', 'term-magenta': '871094', 'term-cyan': '00627a', 'term-white': '6c707e',
    'term-bright-black': '5a5d6b', 'term-bright-red': 'db3b4b', 'term-bright-green': '1f8a3b', 'term-bright-yellow': '946b00', 'term-bright-blue': '1750eb', 'term-bright-magenta': 'a43bb0', 'term-bright-cyan': '007e8a', 'term-bright-white': '080808',
  }, {}),
  made('dracula', 'Dracula', true, '282a36 21222c f8f8f2 a4abc8 bd93f9 ff5555 50fa7b f1fa8c 8be9fd ff79c6 8be9fd ffb86c', {
    selected: '44475a', 'edit-line': '343746', 'edit-selection': '44475a', 'edit-number': '6272a4', 'code-comment': '7c8bbf', 'code-number': 'bd93f9', 'code-function': '50fa7b', 'code-string': 'f1fa8c', 'code-class': '8be9fd', 'code-type': '8be9fd', 'code-tag': 'ff79c6', 'code-attribute': '50fa7b', 'code-annotation': '50fa7b', 'code-regexp': 'ff5555', 'code-operator': 'ff79c6',
    'term-black': '44475a', 'term-blue': 'bd93f9', 'term-magenta': 'ff79c6', 'term-bright-black': '6272a4', 'term-bright-red': 'ff6e6e', 'term-bright-green': '69ff94', 'term-bright-yellow': 'ffffa5', 'term-bright-blue': 'd6acff', 'term-bright-magenta': 'ff92df', 'term-bright-cyan': 'a4ffff', 'term-bright-white': 'ffffff',
  }, { comment: 'italic', type: 'italic' }),
  made('catppuccin-mocha', 'Catppuccin Mocha', true, '1e1e2e 181825 cdd6f4 a6adc8 cba6f7 f38ba8 a6e3a1 f9e2af 89b4fa cba6f7 94e2d5 fab387', {
    border: '313244', hover: '313244', selected: '45475a', 'input-border': '585b70', 'edit-line': '2a2b3c', 'edit-selection': '45475a', 'edit-cursor': 'f5e0dc', 'edit-number': '6c7086', 'edit-number-active': 'b4befe', 'edit-guide': '45475a',
    'code-comment': '9399b2', 'code-type': 'f9e2af', 'code-tag': '89b4fa', 'code-attribute': 'f9e2af', 'code-annotation': 'fab387', 'code-regexp': 'f5c2e7', 'code-operator': '89dceb', 'git-modified': '89b4fa',
    'term-black': '45475a', 'term-magenta': 'f5c2e7', 'term-white': 'bac2de', 'term-bright-black': '585b70', 'term-bright-white': 'a6adc8',
  }),
  made('tokyo-night', 'Tokyo Night', true, '1a1b26 16161e c0caf5 9aa5ce 7aa2f7 f7768e 9ece6a e0af68 7aa2f7 bb9af7 7dcfff ff9e64', {
    border: '292e42', hover: '23263a', selected: '2e3c64', 'edit-line': '1f2231', 'edit-selection': '33467c', 'edit-number': '545c7e', 'edit-number-active': '9aa5ce', 'edit-guide': '292e42',
    'code-comment': '6f7bb0', 'code-class': '7dcfff', 'code-type': '2ac3de', 'code-attribute': 'bb9af7', 'code-annotation': 'e0af68', 'code-regexp': 'b4f9f8', 'code-operator': '89ddff', 'term-black': '414868', 'term-white': 'a9b1d6', 'term-bright-black': '565f89',
  }, { comment: 'italic', keyword: 'italic' }),
  made('one-dark-pro', 'One Dark Pro', true, '282c34 21252b d7dae0 9da5b4 528bff e06c75 98c379 e5c07b 61afef c678dd 56b6c2 d19a66', {
    border: '3a3f4b', hover: '2c313a', selected: '3d4a66', 'edit-line': '2c313c', 'edit-selection': '3e4a63', 'edit-cursor': '528bff', 'edit-number': '5a6375', 'edit-number-active': 'abb2bf', 'edit-guide': '3b4048',
    'code-text': 'abb2bf', 'code-comment': '7f848e', 'code-class': 'e5c07b', 'code-type': 'e06c75', 'code-annotation': '61afef', 'code-operator': '56b6c2', 'term-black': '3f4451', 'term-white': 'd7dae0', 'term-bright-black': '5c6370',
  }),
  made('nord', 'Nord', true, '2e3440 292e39 e5e9f0 adb6c7 88c0d0 d5737e a3be8c ebcb8b 81a1c1 b48ead 8fbcbb d08770', {
    border: '3b4252', hover: '3b4252', selected: '434c5e', 'input-border': '4c566a', 'edit-line': '3b4252', 'edit-selection': '434c5e', 'edit-cursor': 'd8dee9', 'edit-number': '616e88', 'edit-number-active': 'd8dee9', 'edit-guide': '434c5e',
    'code-text': 'd8dee9', 'code-keyword': '81a1c1', 'code-comment': '8591ab', 'code-number': 'b48ead', 'code-function': '88c0d0', 'code-class': '8fbcbb', 'code-type': '8fbcbb', 'code-tag': '81a1c1', 'code-attribute': '8fbcbb', 'code-annotation': 'd08770', 'code-regexp': 'ebcb8b', 'code-operator': '81a1c1',
    'term-black': '434c5e', 'term-red': 'bf616a', 'term-cyan': '88c0d0', 'term-bright-black': '616e88', 'term-bright-cyan': '8fbcbb', 'term-bright-white': 'eceff4',
  }),
  made('gruvbox', 'Gruvbox', true, '282828 1d2021 ebdbb2 bdae93 fe8019 fb4934 b8bb26 fabd2f 83a598 d3869b 8ec07c fe8019', {
    border: '3c3836', hover: '32302f', selected: '504945', 'input-border': '665c54', 'edit-line': '32302f', 'edit-selection': '504945', 'edit-number': '7c6f64', 'edit-number-active': 'fabd2f', 'edit-guide': '3c3836',
    'code-keyword': 'fb4934', 'code-comment': '928374', 'code-number': 'd3869b', 'code-function': 'b8bb26', 'code-class': 'fabd2f', 'code-type': 'fabd2f', 'code-tag': '8ec07c', 'code-attribute': 'fabd2f', 'code-annotation': '8ec07c', 'code-regexp': 'fe8019', 'code-operator': '8ec07c',
    'term-black': '504945', 'term-red': 'cc241d', 'term-green': '98971a', 'term-yellow': 'd79921', 'term-blue': '458588', 'term-magenta': 'b16286', 'term-cyan': '689d6a', 'term-white': 'a89984',
    'term-bright-black': '928374', 'term-bright-red': 'fb4934', 'term-bright-green': 'b8bb26', 'term-bright-yellow': 'fabd2f', 'term-bright-blue': '83a598', 'term-bright-magenta': 'd3869b', 'term-bright-cyan': '8ec07c', 'term-bright-white': 'ebdbb2',
  }),
  made('rose-pine', 'Rosé Pine', true, '191724 1f1d2e e0def4 a19dbd c4a7e7 eb6f92 7fb79f f6c177 9ccfd8 c4a7e7 9ccfd8 ebbcba', {
    border: '2e2b40', hover: '26233a', selected: '403d52', 'input-border': '524f67', 'edit-line': '21202e', 'edit-selection': '403d52', 'edit-cursor': 'e0def4', 'edit-number': '6e6a86', 'edit-number-active': 'e0def4', 'edit-guide': '2e2b40',
    'code-keyword': '4a9ab8', 'code-string': 'f6c177', 'code-number': 'ebbcba', 'code-comment': '8883a3', 'code-function': 'ebbcba', 'code-class': '9ccfd8', 'code-type': '9ccfd8', 'code-tag': '9ccfd8', 'code-attribute': 'c4a7e7', 'code-annotation': 'c4a7e7', 'code-regexp': 'eb6f92', 'code-operator': '908caa',
    'git-added': '9ccfd8', 'git-modified': 'ebbcba', 'git-untracked': 'f6c177', 'term-black': '403d52', 'term-green': '4a9ab8', 'term-cyan': 'ebbcba', 'term-white': 'e0def4', 'term-bright-black': '6e6a86',
  }),
  made('blood', 'Rojo sangre', true, '180607 220a0c f6dcd9 c99a96 c1121f ff5a52 a3a86b e8a54b d98f8f ff6b6b c9a6a0 f08a5d', {
    border: '42151a', hover: '35110f', selected: '6b0f1a', 'input-border': '6b2329', 'edit-line': '260b0d', 'edit-selection': '6a1119', 'edit-cursor': 'ff2e2e', 'edit-number': '7d3a3d', 'edit-number-active': 'f2a6a0', 'edit-guide': '3d1418', 'edit-paused': '5c2a10', 'edit-breakpoint': 'ff2e2e',
    'code-text': 'f0cfcb', 'code-keyword': 'ff4d4d', 'code-string': 'eab07a', 'code-number': 'ff9e80', 'code-comment': 'a06a68', 'code-function': 'ffb3ab', 'code-class': 'ffd0a8', 'code-type': 'e58a8a', 'code-tag': 'ff5a52', 'code-attribute': 'f2b8a0', 'code-annotation': 'd9a441', 'code-regexp': 'ffc9c9', 'code-operator': 'd88c88',
    'term-black': '4a1a1e', 'term-magenta': 'd46a8a',
  }, { comment: 'italic', keyword: 'bold' }),
  made('embers', 'Brasas', true, '0a0809 120d0e eadfce b09d90 d00000 ff3b30 9aa05a ffb000 d9825b ff2a2a c9b48f ff6a00', {
    border: '35191a', hover: '261314', selected: '5a0a0a', 'input-border': '5a2a22', mark: '6a3a00', 'edit-line': '171011', 'edit-selection': '5e0d0d', 'edit-cursor': 'ff6a00', 'edit-number': '6b3a33', 'edit-number-active': 'ff6a00', 'edit-guide': '2c1617', 'edit-paused': '4d2600', 'edit-breakpoint': 'ff6a00',
    'code-text': 'e3d5c1', 'code-keyword': 'ff3030', 'code-string': 'ffb347', 'code-number': 'ff7a1a', 'code-comment': '8f6a62', 'code-function': 'ffd9a0', 'code-class': 'f25c54', 'code-type': 'e0784a', 'code-tag': 'ff3030', 'code-attribute': 'd9b382', 'code-annotation': 'c77dff', 'code-regexp': 'ff8fa3', 'code-operator': 'b88a78',
    'term-black': '3a2022', 'term-magenta': 'b55fd0',
  }, { comment: 'italic', keyword: 'bold' }),
  made('github-light', 'GitHub Light', false, 'ffffff f6f8fa 1f2328 59636e 0969da cf222e 1a7f37 9a6700 0969da 8250df 1b7c83 bc4c00', {
    border: 'd1d9e0', hover: 'eaeef2', selected: 'd5e9ff', menu: 'ffffff', 'edit-line': 'f6f8fa', 'edit-selection': 'b6d9ff', 'edit-number': '8c959f', 'edit-number-active': '1f2328', 'edit-guide': 'e4e8ec',
    'code-keyword': 'cf222e', 'code-string': '0a3069', 'code-number': '0550ae', 'code-comment': '6e7781', 'code-function': '8250df', 'code-class': '953800', 'code-type': '953800', 'code-tag': '116329', 'code-attribute': '0550ae', 'code-annotation': '8250df', 'code-regexp': '116329', 'code-operator': '1f2328',
  }, {}),
  made('solarized-light', 'Solarized Light', false, 'fdf6e3 eee8d5 40535a 4f6269 268bd2 dc322f 738000 8f6c00 2077b5 6c71c4 1f7f77 cb4b16', {
    border: 'd9d2bd', hover: 'e4ddc8', selected: 'c6dbe3', menu: 'fdf6e3', 'edit-line': 'eee8d5', 'edit-selection': 'd5dfd4', 'edit-cursor': '586e75', 'edit-number': '93a1a1', 'edit-number-active': '586e75', 'edit-guide': 'e0dac6',
    'code-text': '586e75', 'code-keyword': '738000', 'code-string': '1f857d', 'code-number': 'd33682', 'code-comment': '7f8f8f', 'code-function': '2077b5', 'code-class': '8f6c00', 'code-type': '8f6c00', 'code-tag': '2077b5', 'code-attribute': '657b83', 'code-annotation': 'cb4b16', 'code-regexp': 'dc322f', 'code-operator': '738000',
  }),
];

export const choice: Choice = { theme: 'dark', themeDark: 'dark', themeLight: 'light', themes: [] };
export const allThemes = (c: Choice) => [...THEMES, ...c.themes];
export const themeById = (c: Choice, id: string) => allThemes(c).find((t) => t.id === id);
const system = matchMedia('(prefers-color-scheme: dark)');
export const onSystem = (f: () => void) => system.addEventListener('change', f);
/** The one to use now. With `system` there is one for the day and one for the night. */
export const chosenTheme = (c: Choice): Theme => themeById(c, c.theme === 'system' ? (system.matches ? c.themeDark : c.themeLight) : c.theme) ?? THEMES[0];

export function paint(t: Theme, page: Document = document) {
  const root = page.documentElement;
  root.dataset.theme = t.dark ? 'dark' : 'light';
  root.style.colorScheme = root.dataset.theme;
  for (const [k, c] of Object.entries({ ...t.colors, ...alarms(t) })) root.style.setProperty(`--${k}`, c);
}
/** What is saved, with the old name of a theme changed to the one it has now. */
export const savedPrefs = () => JSON.parse((localStorage.getItem('ai-ide.prefs') ?? '{}').replaceAll('"satanic"', '"embers"'));
/** Before the preferences load, from what is saved. */
export function paintSaved() {
  try { paint(chosenTheme({ ...choice, ...savedPrefs() })); } catch { paint(THEMES[0]); }
}

/** Reads a theme saved from here, or one of VS Code. What it does not say is worked out from the rest. */
export function readTheme(file: string, name: string): Omit<Theme, 'id'> {
  // Those of VS Code have comments and commas at the end.
  const plain = file.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, s) => s ?? '').replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g, (_, s) => s ?? '');
  let data: Record<string, any>;
  try { data = JSON.parse(plain); } catch { throw new Error('El archivo no es un tema: no es JSON'); }
  const own = Object.fromEntries(Object.entries(data.colors ?? {}).flatMap(([k, c]) => { const x = solid(c); return x ? [[k, x]] : []; })) as Record<string, string>;
  if (!Object.keys(own).length) throw new Error('El archivo no es un tema: no tiene colores');
  const styles: Record<string, string> = {};
  if (own.bg && own.text) {
    const known = new Set(fields().flatMap(([, list]) => list.map(([k]) => k)));
    const dark = data.dark !== false;
    for (const [k, v] of Object.entries(data.styles ?? {})) if (known.has(`code-${k}`) && /^(bold|italic|bold italic|)$/.test(String(v))) styles[k] = String(v);
    return { name: String(data.name ?? name), dark, styles, colors: { ...THEMES[dark ? 0 : 1].colors, ...Object.fromEntries(Object.entries(own).filter(([k]) => known.has(k))) } };
  }
  const bg = own['editor.background'] ?? '#1e1f22';
  const dark = light(bg) < 0.3;
  const base = THEMES[dark ? 0 : 1].colors;
  const ansi = (n: string) => own[`terminal.ansi${n}`];
  const scope = (...names: string[]) => {
    for (const n of names) {
      const rule = (data.tokenColors as any[] ?? []).find((r) => [r.scope].flat().flatMap((s) => String(s ?? '').split(',')).some((s) => s.trim() === n || s.trim().startsWith(`${n}.`)) && solid(r.settings?.foreground));
      if (rule) return { color: solid(rule.settings.foreground)!, style: String(rule.settings.fontStyle ?? '') };
    }
    return undefined;
  };
  const code: Record<string, string> = {};
  for (const [k, names] of Object.entries({
    keyword: ['keyword.control', 'keyword', 'storage.type', 'storage'], string: ['string.quoted', 'string'], number: ['constant.numeric', 'constant'], comment: ['comment'], function: ['entity.name.function', 'support.function'], class: ['entity.name.type', 'entity.name.class', 'support.class'],
    type: ['support.type', 'storage.type', 'entity.name.type'], tag: ['entity.name.tag'], attribute: ['entity.other.attribute-name'], annotation: ['meta.decorator', 'punctuation.decorator', 'storage.type.annotation', 'entity.name.function'], regexp: ['string.regexp', 'constant.character.escape'], operator: ['keyword.operator', 'punctuation'],
  })) {
    const found = scope(...names);
    if (!found) continue;
    code[`code-${k}`] = found.color;
    const style = ['bold', 'italic'].filter((x) => found.style.includes(x)).join(' ');
    if (style) styles[k] = style;
  }
  const text = own['editor.foreground'] ?? own.foreground ?? base.text;
  const seeds: Seeds = {
    bg, text: own['sideBar.foreground'] && contrast(own['sideBar.foreground'], bg) > 7 ? own['sideBar.foreground'] : text, panel: own['sideBar.background'] ?? own['activityBar.background'] ?? bg, muted: own['descriptionForeground'] ?? mix(text, bg, 0.3),
    accent: own['button.background'] ?? own.focusBorder ?? own['activityBarBadge.background'] ?? base.accent, red: ansi('Red') ?? base['term-red'], green: ansi('Green') ?? base['term-green'], yellow: ansi('Yellow') ?? base['term-yellow'], blue: ansi('Blue') ?? base['term-blue'], purple: ansi('Magenta') ?? base['term-magenta'], cyan: ansi('Cyan') ?? base['term-cyan'], orange: code['code-number'] ?? base['git-untracked'],
  };
  const say = Object.fromEntries(Object.entries({
    border: 'panel.border', hover: 'list.hoverBackground', selected: 'list.activeSelectionBackground', input: 'input.background', 'input-border': 'input.border', menu: 'menu.background', 'accent-text': 'button.foreground',
    'edit-line': 'editor.lineHighlightBackground', 'edit-selection': 'editor.selectionBackground', 'edit-cursor': 'editorCursor.foreground', 'edit-number': 'editorLineNumber.foreground', 'edit-number-active': 'editorLineNumber.activeForeground', 'edit-guide': 'editorIndentGuide.background',
    'git-added': 'gitDecoration.addedResourceForeground', 'git-modified': 'gitDecoration.modifiedResourceForeground', 'git-untracked': 'gitDecoration.untrackedResourceForeground', 'git-deleted': 'gitDecoration.deletedResourceForeground', 'git-conflict': 'gitDecoration.conflictingResourceForeground',
    ...Object.fromEntries(['Black', 'Red', 'Green', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'White'].flatMap((n) => [[`term-${n.toLowerCase()}`, `terminal.ansi${n}`], [`term-bright-${n.toLowerCase()}`, `terminal.ansiBright${n}`]])),
  }).flatMap(([k, from]) => { const c = solid(data.colors?.[from], k.startsWith('edit') ? bg : seeds.panel); return c ? [[k, c]] : []; }));
  return { name: String(data.name ?? name), dark, styles, colors: { ...derive(seeds, dark), 'code-text': text, ...say, ...code } };
}
/** A colour without transparency: what there is under it is added. */
function solid(c: unknown, under?: string): string | undefined {
  if (typeof c !== 'string') return undefined;
  const long = /^#[0-9a-f]{3,4}$/i.test(c) ? `#${[...c.slice(1)].map((x) => x + x).join('')}` : c;
  if (/^#[0-9a-f]{6}$/i.test(long)) return long.toLowerCase();
  if (!/^#[0-9a-f]{8}$/i.test(long)) return undefined;
  const whole = long.slice(0, 7).toLowerCase();
  return under ? mix(under, whole, parseInt(long.slice(7), 16) / 255) : whole;
}
