//! Which language a file is in: its name for the language servers, and that of the grammar that colours it.

/// Ends of names, the language and its grammar, when it is called something else.
const KNOWN: &[(&str, &str, &str)] = &[
    (".rs", "rust", ""),
    (".py .pyi .pyw", "python", ""),
    (".ts .mts .cts", "typescript", ""),
    (".tsx", "typescript", "tsx"),
    (".js .mjs .cjs .jsx", "javascript", ""),
    (".java", "java", ""),
    (".kt .kts", "kotlin", ""),
    (".go", "go", ""),
    (".c .h", "c", ""),
    (".cpp .cc .cxx .hpp .hh .hxx", "cpp", ""),
    (".cs", "csharp", ""),
    (".rb Gemfile Rakefile", "ruby", ""),
    (".php", "php", ""),
    (".scala .sbt", "scala", ""),
    (".swift", "swift", ""),
    (".lua", "lua", ""),
    (".ex .exs", "elixir", ""),
    (".zig .zon", "zig", ""),
    (".sh .bash .zsh", "shell", "bash"),
    (".sql .ddl .dml .pgsql", "sql", ""),
    (".json .jsonc .webmanifest", "json", ""),
    (".yaml .yml", "yaml", ""),
    (".toml Cargo.lock poetry.lock uv.lock", "toml", ""),
    (".html .htm", "html", ""),
    (".vue .svelte", "html", "svelte"),
    (".css", "css", ""),
    (".scss .less", "scss", "css"),
    (".md .markdown", "markdown", ""),
    (".graphql .gql", "graphql", ""),
    (".proto", "proto", ""),
    (".mk Makefile makefile GNUmakefile", "makefile", "make"),
    (".cmake CMakeLists.txt", "cmake", ""),
    (".diff .patch", "diff", ""),
    (".astro", "astro", ""),
];

/// The language of a file and its grammar.
pub fn of(path: &str) -> (&'static str, &'static str) {
    let name = path.rsplit('/').next().unwrap_or(path);
    let lower = name.to_lowercase();
    let found = KNOWN.iter().find(|(ends, ..)| ends.split(' ').any(|e| if e.starts_with('.') { lower.ends_with(e) } else { name == e }));
    found.map_or(("plaintext", "text"), |(_, language, grammar)| (language, if grammar.is_empty() { language } else { grammar }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui_kit::component::highlighter::LanguageRegistry;

    #[test]
    fn by_name() {
        assert_eq!(of("a/b/Main.RS"), ("rust", "rust"));
        assert_eq!(of("src/App.tsx"), ("typescript", "tsx"));
        assert_eq!(of("x/Makefile"), ("makefile", "make"));
        assert_eq!(of("notes.txt"), ("plaintext", "text"));
    }

    #[test]
    fn every_grammar_exists() {
        let there = LanguageRegistry::singleton().languages();
        for (_, language, grammar) in KNOWN {
            let grammar = if grammar.is_empty() { language } else { grammar };
            assert!(there.iter().any(|l| l == grammar), "{grammar}");
        }
    }
}
