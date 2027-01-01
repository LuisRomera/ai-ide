//! A terminal: alacritty's emulator understands what the program prints, and here it is drawn.

use aide_client::{
    term::{Input, Output},
    Project,
};
use alacritty_terminal::{
    event::{Event, EventListener},
    grid::{Dimensions, Scroll},
    index::{Column, Line, Point as Cell, Side},
    selection::{Selection, SelectionType},
    term::{cell::Flags, color::Colors, Config, TermMode},
    vte::ansi::{Color, CursorShape, NamedColor, Processor},
    Term,
};
use gpui_kit::{component::ActiveTheme as _, prelude::*, *};
use std::{cell::RefCell, ops::Range, rc::Rc};

const SIZE: (u16, u16) = (80, 24);
const HISTORY: usize = 10_000;

/// What the emulator wants to tell the program or the window.
#[derive(Clone, Default)]
struct Asks(Rc<RefCell<Vec<Event>>>);
impl EventListener for Asks {
    fn send_event(&self, event: Event) {
        self.0.borrow_mut().push(event);
    }
}

struct Size {
    columns: usize,
    lines: usize,
}
impl Dimensions for Size {
    fn total_lines(&self) -> usize {
        self.lines
    }
    fn screen_lines(&self) -> usize {
        self.lines
    }
    fn columns(&self) -> usize {
        self.columns
    }
}

pub struct Terminal {
    pub id: u64,
    pub title: String,
    pub running: bool,
    term: Term<Asks>,
    parser: Processor,
    asks: Asks,
    input: Option<Input>,
    focus: FocusHandle,
    size: (u16, u16),
    /// Where it was drawn, and how big each character is.
    bounds: Bounds<Pixels>,
    cell: gpui_kit::Size<Pixels>,
    /// Lines left to scroll, when the wheel moves less than one.
    scrolled: f32,
    /// What an accent or an input method has not finished writing.
    composing: String,
    _reading: Task<()>,
}

impl Terminal {
    pub fn new(project: &Project, info: aide_client::term::Info, cx: &mut Context<Self>) -> Self {
        let asks = Asks::default();
        let config = Config { scrolling_history: HISTORY, ..Config::default() };
        let term = Term::new(config, &Size { columns: SIZE.0.into(), lines: SIZE.1.into() }, asks.clone());
        let (project, id) = (project.clone(), info.id);
        let reading = cx.spawn(async move |this, cx| {
            // The program goes on if the network fails: it is connected again and everything is printed from the start.
            loop {
                let Ok((input, mut output)) = project.terminal(id).await else {
                    let there = project.terminals().await.map(|all| all.iter().any(|t| t.id == id));
                    if let Ok(false) = there {
                        let _ = this.update(cx, |t, cx| t.ended(None, cx));
                        return;
                    }
                    cx.background_executor().timer(std::time::Duration::from_secs(2)).await;
                    continue;
                };
                let ready = this.update(cx, |t, _| {
                    t.term.grid_mut().clear_history();
                    t.parser.advance(&mut t.term, b"\x1bc");
                    input.resize(t.size.0, t.size.1);
                    t.input = Some(input.clone());
                });
                if ready.is_err() {
                    return;
                }
                let mut drawn = 0;
                while let Some(got) = output.recv().await {
                    let mut all = vec![got];
                    // Whatever has arrived meanwhile is drawn at once.
                    while let Ok(more) = output.try_recv() {
                        all.push(more);
                    }
                    let mut lost = false;
                    for got in all {
                        let alive = this.update(cx, |t, cx| match got {
                            Output::Bytes(b) => {
                                drawn += b.len() as u64;
                                t.print(&b, cx);
                            }
                            Output::Exit(code) => t.ended(Some(code), cx),
                            Output::Lost => lost = true,
                        });
                        if alive.is_err() {
                            return;
                        }
                    }
                    input.drawn(drawn);
                    if lost {
                        break;
                    }
                }
                if this.read_with(cx, |t, _| !t.running).unwrap_or(true) {
                    return;
                }
                cx.background_executor().timer(std::time::Duration::from_secs(1)).await;
            }
        });
        Self {
            id,
            title: info.title,
            running: info.exit.is_none(),
            term,
            parser: Processor::new(),
            asks,
            input: None,
            focus: cx.focus_handle(),
            size: SIZE,
            bounds: Bounds::default(),
            cell: size(px(8.), px(17.)),
            scrolled: 0.,
            composing: String::new(),
            _reading: reading,
        }
    }

    fn print(&mut self, bytes: &[u8], cx: &mut Context<Self>) {
        self.parser.advance(&mut self.term, bytes);
        for event in self.asks.0.take() {
            match event {
                Event::PtyWrite(text) => self.write(&text),
                Event::ClipboardStore(_, text) => cx.write_to_clipboard(ClipboardItem::new_string(text)),
                Event::Title(title) if !title.is_empty() => self.title = title,
                _ => {}
            }
        }
        cx.notify();
    }

    fn ended(&mut self, code: Option<i64>, cx: &mut Context<Self>) {
        self.running = false;
        let (color, text) = match code {
            Some(0) => (90, "Proceso terminado con código 0".into()),
            Some(c) => (31, format!("Proceso terminado con código {c}")),
            None => (31, "La sesión se perdió al reiniciarse el servidor".into()),
        };
        self.print(format!("\r\n\x1b[{color}m{text}\x1b[0m\r\n\x1b[?25l").as_bytes(), cx);
    }

    fn write(&self, text: &str) {
        if let (true, Some(input)) = (self.running, &self.input) {
            input.write(text);
        }
    }

    /// What the user writes: it shows the end, and what was selected no longer is.
    fn typed(&mut self, text: &str, cx: &mut Context<Self>) {
        self.term.scroll_display(Scroll::Bottom);
        self.term.selection = None;
        self.write(text);
        cx.notify();
    }

    fn paste(&mut self, cx: &mut Context<Self>) {
        let Some(text) = cx.read_from_clipboard().and_then(|c| c.text()) else { return };
        let text = text.replace("\r\n", "\r").replace('\n', "\r");
        if self.term.mode().contains(TermMode::BRACKETED_PASTE) {
            // Without the mark that ends it, what is pasted cannot pass for something typed.
            self.typed(&format!("\x1b[200~{}\x1b[201~", text.replace('\x1b', "")), cx);
        } else {
            self.typed(&text, cx);
        }
    }

    fn key(&mut self, event: &KeyDownEvent, _: &mut Window, cx: &mut Context<Self>) {
        let k = &event.keystroke;
        let m = k.modifiers;
        // On a Mac, Cmd is free; elsewhere Ctrl+C has to reach the program.
        let own = if cfg!(target_os = "macos") { m.platform && !m.control } else { m.control && m.shift };
        match k.key.as_str() {
            "c" if own => {
                if let Some(text) = self.term.selection_to_string() {
                    cx.write_to_clipboard(ClipboardItem::new_string(text));
                }
            }
            "v" if own => self.paste(cx),
            _ => match bytes(k, *self.term.mode()) {
                Some(text) => self.typed(&text, cx),
                None => return,
            },
        }
        cx.stop_propagation();
    }

    /// The character under a place of the window.
    fn cell_at(&self, at: Point<Pixels>) -> (Cell, Side) {
        let x = ((at.x - self.bounds.origin.x) / self.cell.width).max(0.);
        let y = ((at.y - self.bounds.origin.y) / self.cell.height).max(0.);
        let line = (y as usize).min(self.term.screen_lines() - 1) as i32 - self.term.grid().display_offset() as i32;
        let side = if x.fract() < 0.5 { Side::Left } else { Side::Right };
        (Cell::new(Line(line), Column((x as usize).min(self.term.columns() - 1))), side)
    }

    fn pressed(&mut self, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        window.focus(&self.focus, cx);
        let (cell, side) = self.cell_at(event.position);
        let kind = match event.click_count {
            1 => SelectionType::Simple,
            2 => SelectionType::Semantic,
            _ => SelectionType::Lines,
        };
        self.term.selection = Some(Selection::new(kind, cell, side));
        cx.notify();
    }

    fn moved(&mut self, event: &MouseMoveEvent, _: &mut Window, cx: &mut Context<Self>) {
        if event.pressed_button != Some(MouseButton::Left) {
            return;
        }
        let (cell, side) = self.cell_at(event.position);
        if let Some(s) = &mut self.term.selection {
            s.update(cell, side);
            cx.notify();
        }
    }

    fn wheel(&mut self, event: &ScrollEvent, _: &mut Window, cx: &mut Context<Self>) {
        self.scrolled += event.delta.pixel_delta(self.cell.height).y / self.cell.height;
        let lines = self.scrolled.trunc() as i32;
        self.scrolled -= lines as f32;
        if lines == 0 {
            return;
        }
        let mode = *self.term.mode();
        if mode.contains(TermMode::ALT_SCREEN | TermMode::ALTERNATE_SCROLL) {
            let key = if lines > 0 { "\x1b[A" } else { "\x1b[B" };
            self.write(&key.repeat(lines.unsigned_abs() as usize));
        } else {
            self.term.scroll_display(Scroll::Delta(lines));
        }
        cx.notify();
    }

    fn fit(&mut self, bounds: Bounds<Pixels>, cell: gpui_kit::Size<Pixels>) {
        (self.bounds, self.cell) = (bounds, cell);
        let columns = ((bounds.size.width / cell.width) as u16).max(2);
        let lines = ((bounds.size.height / cell.height) as u16).max(1);
        if self.size != (columns, lines) {
            self.size = (columns, lines);
            self.term.resize(Size { columns: columns.into(), lines: lines.into() });
            if let Some(input) = &self.input {
                input.resize(columns, lines);
            }
        }
    }

    /// The text and its colours, by line.
    fn lines(&self, cx: &App) -> Vec<Drawn> {
        let content = self.term.renderable_content();
        let (fore, back) = (cx.theme().foreground, cx.theme().background);
        let dark = cx.theme().is_dark();
        let mut out: Vec<Drawn> = Vec::new();
        for indexed in content.display_iter {
            let row = (indexed.point.line.0 + content.display_offset as i32) as usize;
            if out.len() <= row {
                out.resize_with(row + 1, Drawn::default);
            }
            let cell = indexed.cell;
            if cell.flags.contains(Flags::WIDE_CHAR_SPACER) {
                continue;
            }
            let mut ink = color(cell.fg, content.colors, dark).unwrap_or(fore);
            let mut paper = color(cell.bg, content.colors, dark);
            if cell.flags.contains(Flags::INVERSE) {
                (ink, paper) = (paper.unwrap_or(back), Some(ink));
            }
            if cell.flags.contains(Flags::DIM) {
                ink = ink.opacity(0.6);
            }
            if content.selection.is_some_and(|s| s.contains(indexed.point)) {
                paper = Some(cx.theme().selection);
            }
            let column = indexed.point.column.0;
            let wide = if cell.flags.contains(Flags::WIDE_CHAR) { 2 } else { 1 };
            let line = &mut out[row];
            if let Some(paper) = paper {
                match line.papers.last_mut() {
                    Some((range, c)) if *c == paper && range.end == column => range.end += wide,
                    _ => line.papers.push((column..column + wide, paper)),
                }
            }
            let c = if cell.flags.contains(Flags::HIDDEN) || cell.c == '\t' { ' ' } else { cell.c };
            let look = Look { ink, bold: cell.flags.contains(Flags::BOLD), italic: cell.flags.contains(Flags::ITALIC), underline: cell.flags.intersects(Flags::ALL_UNDERLINES), strike: cell.flags.contains(Flags::STRIKEOUT) };
            match line.texts.last_mut() {
                // Each character keeps its column, also those that are wide or that the font does not have.
                Some(t) if t.look == look && wide == 1 && t.narrow && t.column + t.text.chars().count() == column && (c.is_ascii() == t.text.is_ascii()) && c.is_ascii() => t.text.push(c),
                _ if c == ' ' && !look.underline && !look.strike => {}
                _ => line.texts.push(Text { column, text: c.into(), look, narrow: wide == 1 }),
            }
            if let (Some(extra), Some(t)) = (cell.zerowidth(), line.texts.last_mut()) {
                t.text.extend(extra);
                t.narrow = false;
            }
        }
        out
    }
}

#[derive(Default)]
struct Drawn {
    papers: Vec<(Range<usize>, Hsla)>,
    texts: Vec<Text>,
}
struct Text {
    column: usize,
    text: String,
    look: Look,
    narrow: bool,
}
#[derive(Clone, Copy, PartialEq)]
struct Look {
    ink: Hsla,
    bold: bool,
    italic: bool,
    underline: bool,
    strike: bool,
}

/// The sixteen colours, for dark and light backgrounds.
const DARK: [u32; 16] = [0x3b4048, 0xf2777a, 0x8fce82, 0xe5c07b, 0x6cb2f7, 0xc98fe8, 0x5cc8cf, 0xc8ccd4, 0x6b7280, 0xff8f92, 0xa7e39a, 0xf5d491, 0x8cc5ff, 0xdba9f5, 0x7cdfe6, 0xffffff];
const LIGHT: [u32; 16] = [0x24292f, 0xc4232b, 0x1a7f37, 0x8a6100, 0x0a62c9, 0x8a3fc0, 0x0e7782, 0x6e7781, 0x57606a, 0xa40e26, 0x2da44e, 0x9a6700, 0x218bff, 0xa475f9, 0x3192aa, 0x8c959f];

/// Nothing is the colour of the theme.
fn color(c: Color, changed: &Colors, dark: bool) -> Option<Hsla> {
    let index = match c {
        Color::Spec(c) => return Some(rgb(u32::from_be_bytes([0, c.r, c.g, c.b])).into()),
        Color::Indexed(i) => i as usize,
        Color::Named(n) => match n {
            NamedColor::Foreground | NamedColor::BrightForeground | NamedColor::DimForeground | NamedColor::Background | NamedColor::Cursor => return None,
            n if (n as usize) < 16 => n as usize,
            n => n as usize - NamedColor::DimBlack as usize,
        },
    };
    if let Some(c) = changed[index] {
        return Some(rgb(u32::from_be_bytes([0, c.r, c.g, c.b])).into());
    }
    let value = match index {
        0..16 => (if dark { DARK } else { LIGHT })[index],
        16..232 => {
            let i = index as u32 - 16;
            let level = |n: u32| if n == 0 { 0 } else { 55 + n * 40 };
            level(i / 36) << 16 | level(i / 6 % 6) << 8 | level(i % 6)
        }
        _ => (8 + (index as u32 - 232) * 10) * 0x010101,
    };
    Some(rgb(value).into())
}

/// What a key sends. Nothing for those that write text, which arrive on their own once the accents are done.
fn bytes(k: &Keystroke, mode: TermMode) -> Option<String> {
    let m = k.modifiers;
    if m.platform {
        return None;
    }
    let with = 1 + u8::from(m.shift) + 2 * u8::from(m.alt) + 4 * u8::from(m.control);
    let arrow = |letter: char| match (with, mode.contains(TermMode::APP_CURSOR)) {
        (1, true) => format!("\x1bO{letter}"),
        (1, false) => format!("\x1b[{letter}"),
        _ => format!("\x1b[1;{with}{letter}"),
    };
    let tilde = |n: u8| if with == 1 { format!("\x1b[{n}~") } else { format!("\x1b[{n};{with}~") };
    let function = |letter: char| if with == 1 { format!("\x1bO{letter}") } else { format!("\x1b[1;{with}{letter}") };
    Some(match k.key.as_str() {
        "enter" if m.alt => "\x1b\r".into(),
        "enter" => "\r".into(),
        "escape" => "\x1b".into(),
        "tab" if m.shift => "\x1b[Z".into(),
        "tab" => "\t".into(),
        "backspace" if m.alt => "\x1b\x7f".into(),
        "backspace" if m.control => "\x08".into(),
        "backspace" => "\x7f".into(),
        "up" => arrow('A'),
        "down" => arrow('B'),
        "right" => arrow('C'),
        "left" => arrow('D'),
        "home" => arrow('H'),
        "end" => arrow('F'),
        "insert" => tilde(2),
        "delete" => tilde(3),
        "pageup" => tilde(5),
        "pagedown" => tilde(6),
        "f1" => function('P'),
        "f2" => function('Q'),
        "f3" => function('R'),
        "f4" => function('S'),
        "f5" => tilde(15),
        "f6" => tilde(17),
        "f7" => tilde(18),
        "f8" => tilde(19),
        "f9" => tilde(20),
        "f10" => tilde(21),
        "f11" => tilde(23),
        "f12" => tilde(24),
        "space" if m.control => "\0".into(),
        // AltGr is Ctrl and Alt on Windows, and it writes a character.
        key if m.control && !(m.alt && k.key_char.is_some()) => {
            let c = key.chars().next().filter(|_| key.len() == 1)?.to_ascii_uppercase();
            let code = match c {
                '@'..='_' => c as u8 - b'@',
                '?' => 0x7f,
                _ => return None,
            };
            format!("{}{}", if m.alt { "\x1b" } else { "" }, code as char)
        }
        // On a Mac, Alt writes other characters, such as @ and #.
        key if m.alt && !m.control && !cfg!(target_os = "macos") && key.chars().count() == 1 => format!("\x1b{}", if m.shift { key.to_uppercase() } else { key.into() }),
        _ => return None,
    })
}

impl Focusable for Terminal {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

/// The text that the system gives, with its accents and input methods.
impl EntityInputHandler for Terminal {
    fn text_for_range(&mut self, _: Range<usize>, _: &mut Option<Range<usize>>, _: &mut Window, _: &mut Context<Self>) -> Option<String> {
        None
    }
    fn selected_text_range(&mut self, _: bool, _: &mut Window, _: &mut Context<Self>) -> Option<UTF16Selection> {
        Some(UTF16Selection { range: 0..0, reversed: false })
    }
    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        (!self.composing.is_empty()).then(|| 0..self.composing.encode_utf16().count())
    }
    fn unmark_text(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        self.composing.clear();
        cx.notify();
    }
    fn replace_text_in_range(&mut self, _: Option<Range<usize>>, text: &str, _: &mut Window, cx: &mut Context<Self>) {
        self.composing.clear();
        self.typed(text, cx);
    }
    fn replace_and_mark_text_in_range(&mut self, _: Option<Range<usize>>, text: &str, _: Option<Range<usize>>, _: &mut Window, cx: &mut Context<Self>) {
        self.composing = text.into();
        cx.notify();
    }
    fn bounds_for_range(&mut self, _: Range<usize>, element: Bounds<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<Bounds<Pixels>> {
        let at = self.term.grid().cursor.point;
        let corner = element.origin + point(self.cell.width * at.column.0 as f32, self.cell.height * at.line.0 as f32);
        Some(Bounds::new(corner, self.cell))
    }
    fn character_index_for_point(&mut self, _: Point<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<usize> {
        None
    }
}

impl Render for Terminal {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let (this, focus) = (cx.entity(), self.focus.clone());
        let font_size = cx.theme().mono_font_size;
        let family = cx.theme().mono_font_family.clone();
        let caret = cx.theme().foreground;
        let drawing = canvas(
            {
                let (this, family) = (this.clone(), family.clone());
                move |bounds, window, cx| {
                    let m = window.text_system().shape_line("M".into(), font_size, &[run(1, &family, Look { ink: caret, bold: false, italic: false, underline: false, strike: false })], None);
                    let cell = size(m.width(), (font_size * 1.35).ceil());
                    this.update(cx, |t, _| t.fit(bounds, cell));
                    cell
                }
            },
            move |bounds, cell, window, cx| {
                window.handle_input(&focus, ElementInputHandler::new(bounds, this.clone()), cx);
                let (lines, cursor, composing) = {
                    let t = this.read(cx);
                    let c = t.term.renderable_content();
                    let at = c.cursor.point;
                    let row = at.line.0 + c.display_offset as i32;
                    let shown = c.cursor.shape != CursorShape::Hidden && (0..t.term.screen_lines() as i32).contains(&row);
                    (t.lines(cx), shown.then_some((row as usize, at.column.0, c.cursor.shape)), t.composing.clone())
                };
                let place = |row: usize, column: usize| bounds.origin + point(cell.width * column as f32, cell.height * row as f32);
                let focused = focus.is_focused(window);
                for (row, line) in lines.iter().enumerate() {
                    for (range, paper) in &line.papers {
                        window.paint_quad(fill(Bounds::new(place(row, range.start), size(cell.width * range.len() as f32, cell.height)), *paper));
                    }
                }
                if let Some((row, column, shape)) = cursor {
                    let all = Bounds::new(place(row, column), cell);
                    window.paint_quad(match shape {
                        _ if !focused => outline(all, caret, BorderStyle::Solid),
                        CursorShape::Beam => fill(Bounds::new(all.origin, size(px(2.), cell.height)), caret),
                        CursorShape::Underline => fill(Bounds::new(all.origin + point(px(0.), cell.height - px(2.)), size(cell.width, px(2.))), caret),
                        _ => fill(all, caret.opacity(0.55)),
                    });
                }
                for (row, line) in lines.into_iter().enumerate() {
                    for t in line.texts {
                        let runs = [run(t.text.len(), &family, t.look)];
                        let shaped = window.text_system().shape_line(t.text.into(), font_size, &runs, t.narrow.then_some(cell.width));
                        let _ = shaped.paint(place(row, t.column), cell.height, TextAlign::Left, None, window, cx);
                    }
                }
                if let (Some((row, column, _)), false) = (cursor, composing.is_empty()) {
                    let runs = [run(composing.len(), &family, Look { ink: caret, bold: false, italic: false, underline: true, strike: false })];
                    let shaped = window.text_system().shape_line(composing.into(), font_size, &runs, None);
                    let _ = shaped.paint(place(row, column), cell.height, TextAlign::Left, None, window, cx);
                }
            },
        )
        .size_full();
        div()
            .id(("terminal", self.id))
            .key_context("Terminal")
            .track_focus(&self.focus)
            .size_full()
            .p_1()
            .overflow_hidden()
            .bg(cx.theme().background)
            .cursor_text()
            .on_key_down(cx.listener(Self::key))
            .on_mouse_down(MouseButton::Left, cx.listener(Self::pressed))
            .on_mouse_move(cx.listener(Self::moved))
            .on_scroll(cx.listener(Self::wheel))
            .child(drawing)
    }
}

fn run(len: usize, family: &SharedString, look: Look) -> TextRun {
    let mut font = font(family.clone());
    if look.bold {
        font.weight = FontWeight::BOLD;
    }
    if look.italic {
        font.style = FontStyle::Italic;
    }
    TextRun {
        len,
        font,
        color: look.ink,
        background_color: None,
        underline: look.underline.then(|| UnderlineStyle { thickness: px(1.), color: Some(look.ink), wavy: false }),
        strikethrough: look.strike.then(|| StrikethroughStyle { thickness: px(1.), color: Some(look.ink) }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    // Not the one of the toolkit.
    use core::prelude::v1::test;

    fn sends(key: &'static str, mode: TermMode) -> Option<String> {
        bytes(&Keystroke::parse(key).unwrap(), mode)
    }

    #[test]
    fn keys() {
        let none = TermMode::NONE;
        assert_eq!(sends("ctrl-c", none).as_deref(), Some("\x03"));
        assert_eq!(sends("up", none).as_deref(), Some("\x1b[A"));
        assert_eq!(sends("up", TermMode::APP_CURSOR).as_deref(), Some("\x1bOA"));
        assert_eq!(sends("ctrl-right", none).as_deref(), Some("\x1b[1;5C"));
        assert_eq!(sends("shift-tab", none).as_deref(), Some("\x1b[Z"));
        assert_eq!(sends("f5", none).as_deref(), Some("\x1b[15~"));
        // Text arrives through the system, which knows about accents.
        assert_eq!(sends("a", none), None);
    }
}
