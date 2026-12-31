import { closeMenu, h, menu, MenuItem } from './dom';

export type Menu = [name: string, items: () => (MenuItem | null)[]];

/** The classic row of menus. With one open, the pointer or the arrows move to the next. */
export function menuBar(menus: Menu[]): HTMLElement {
  let open = -1;
  const show = (i: number) => {
    const at = (i + menus.length) % menus.length;
    closeMenu();
    open = at;
    const r = buttons[at].getBoundingClientRect();
    buttons.forEach((b, n) => b.setAttribute('aria-expanded', String(n === at)));
    menu(r.left, r.bottom + 2, menus[at][1](), (step) => show(at + step));
  };
  const buttons = menus.map(([name], i) => h('button', {
    role: 'menuitem', 'aria-haspopup': 'menu', 'aria-expanded': 'false',
    // Keeps the focus in the editor, so that commands act on it.
    onpointerdown: (e: Event) => { e.preventDefault(); if (open === i) closeMenu(); else show(i); },
    onkeydown: (e: KeyboardEvent) => { if (['Enter', ' ', 'ArrowDown'].includes(e.key)) { e.preventDefault(); show(i); } },
    onpointerenter: () => { if (open >= 0 && open !== i) show(i); },
  }, name));
  document.addEventListener('menu-closed', () => { open = -1; buttons.forEach((b) => b.setAttribute('aria-expanded', 'false')); });
  return h('nav', { class: 'menubar', role: 'menubar', 'aria-label': 'Menú principal' }, ...buttons);
}
