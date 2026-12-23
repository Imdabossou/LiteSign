Fonts stamped into signed PDFs for text that Helvetica can't show. Only the characters used are embedded.

| Files | Licence |
| --- | --- |
| `NotoSans*.ttf`, `NotoEmoji-Regular.ttf` (regular weight of the variable font, glyph data padded) | [SIL Open Font License 1.1](OFL.txt) |
| `Unifont.ttf`, `UnifontUpper.ttf` ([GNU Unifont](https://unifoundry.com/unifont/) 18.0.02 converted to TrueType, the default for anything the others don't have; © 1998-2026 Roman Czyborra, Paul Hardy, Qianqian Fang, Andrew Miller, Johnnie Weaver, David Corbett, Ælla Chiana Moskopp, Rebecca Bettencourt, Ho-Seok Ee, et al.) | [SIL Open Font License 1.1](OFL.txt) |
| `DroidSansFallbackFull.ttf` (Chinese, Japanese, Korean) | [Apache License 2.0](Apache-2.0.txt) |

Glyph data must be padded to even lengths, or fontkit silently loses glyphs when it embeds the font (`npm test` checks this). With fontTools: `font['glyf'].padding = 4` before saving.
