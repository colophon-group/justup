---
summary: Source, licence, size and loading of the posting-language catalogue.
read_when: Updating the language catalogue or reviewing its licence, size or the dialog's language order.
---

# Posting-language catalogue

`language-catalogue.ts` lists 7,928 languages, one per row of SIL International's
[ISO 639-3 code table](https://iso639-3.sil.org/code_tables/download_tables)
(`iso-639-3.tab`). SIL is the ISO 639-3 registration authority; its
[terms of use](https://iso639-3.sil.org/code_tables/download_tables#termsofuse) allow the code tables to be
used and redistributed with SIL named as the source. Each row holds the ISO 639-1 code where one exists,
otherwise the ISO 639-3 code, the English reference name from the table, and for 264 languages the
language's name in itself, taken from ICU locale data. The ISO 639-2 and ISO 639-3 alias columns of the
table are not kept. The module is 169,791 bytes (66 KB gzipped); its SHA-256 is
`d093b9817ee59a7c6d3b47b73f8153ff064d724cb38b7eac8e938f0256ac8c49`.

The browser loads it as its own same-origin chunk only when the reader asks for more languages or searches
in the posting-languages dialog, so it is not part of the main bundle. Until then the dialog lists the
languages the server has seen in postings, with names from the server and the browser's `Intl` data.

`postingLanguageList.ts` builds the dialog's rows: languages seen in postings and saved codes first, then the
browser's interface language, then English, German, French, Spanish, Portuguese, Italian, Dutch, Polish,
Ukrainian, Arabic, Chinese, Japanese, Korean, Hindi, Turkish, Russian and Swedish, then the rest
alphabetically by their name in the interface language. Search matches that name, the English name, the
native name and the code, ignoring case and accents, and puts exact matches first.
