---
summary: Sources, licences, size and loading of the posting-language catalogue, and the dialog's order and search.
read_when: Regenerating the language catalogue, reviewing its licences or size, or changing the dialog's language order.
---

# Posting-language catalogue

`language-catalogue.ts` lists 7,861 languages. Each row holds a canonical BCP 47 language tag (a primary
subtag, or for four renamed subtags a tag with a script or region), its English description, for 233
languages a native name, and search-only aliases. `scripts/language-catalogue.mjs`
writes it from the two files below; run it with their paths to regenerate. The module is 172,604 bytes (about
67 KB gzipped), SHA-256 `2c5095825fd94c096f95da6bf042585cd0a1aa3d6f03c6f5af8ac239e991de2e`.

## Sources

| Source | Version | Terms | Used for |
| --- | --- | --- | --- |
| [IANA Language Subtag Registry](https://www.iana.org/assignments/language-subtag-registry/language-subtag-registry) | `File-Date: 2026-11-30` | IANA and IETF dedicate their rights under CC0 1.0 ([licensing terms](https://www.iana.org/help/licensing-terms)); no warranty against third-party claims. | Codes and English names. |
| [Library of Congress ISO 639-2 code list](https://www.loc.gov/standards/iso639-2/ISO-639-2_utf-8.txt) | downloaded 2026-12-10 | The Library of Congress, as ISO 639-2 Registration Authority, publishes the list for download and states no licence; only the bare codes, which are identifiers, are used, as search aliases. | Search aliases. |
| ICU 78.1 with CLDR 48 locale data, as built into Node.js | the generating Node's ICU | Unicode License v3, notice below. | Native names. |

## What is derived

- **Codes.** Every registry record of `Type: language` that is not `Deprecated`, has no `Preferred-Value`,
  is not `Scope: special`, `Scope: private-use` or `Scope: collection` (ISO 639-5 families such as
  "Indo-European languages"), and is not the `qaa..qtz` range. Every code equals its own
  `Intl.getCanonicalLocales` form and has no extension or private-use part; a test checks this.
- **Renamed subtags.** BCP 47 canonicalisation renames 69 registry subtags. 65 become another language
  (`cmn` → `zh`, `arb` → `ar`, `tl` → `fil`, `bih` → `bho`, `him` → `srx`, `xsj` → `suj`): their code and
  English name are search aliases of that language's row, so "Tagalog" finds Filipino. Four become a tag
  with a script or region and keep their own row under it: `sh` → `sr-Latn` (Serbo-Croatian), `cnr` →
  `sr-ME` (Montenegrin), `prs` → `fa-AF` (Dari) and `swc` → `sw-CD` (Congo Swahili), with the old subtag as
  an alias.
- **Names.** The English name is the registry's first `Description`. The native name is the language's name
  in itself from CLDR, kept only where CLDR has one and it differs from the English name.
- **ISO 639-2 aliases.** For a language with a two-letter code, its ISO 639-2 bibliographic and terminology
  codes (`nld`/`dut`, `zho`/`chi`, `ell`/`gre`, `ron`/`rum`, `fas`/`per`, `tgl` on `fil`). Aliases are searched and matched exactly,
  but they are never selected or sent to the server.

## Loading and order

The browser loads the catalogue as its own same-origin chunk, and only when the reader asks for more languages
or searches in the posting-languages dialog. It is in neither the main bundle nor the Worker. Until then the
dialog lists the languages the server has seen in postings, with names from the server and the browser's `Intl`
data.

`postingLanguageList.ts` builds the dialog's rows. Languages seen in postings and saved codes come first, then
the browser's interface language, then English, German, French, Spanish, Portuguese, Italian, Dutch, Polish,
Ukrainian, Arabic, Chinese, Japanese, Korean, Hindi, Turkish, Russian and Swedish, then the rest alphabetically
by their name in the interface language. Search matches that name, the English name, the native name, the
code and the aliases, ignoring case and accents, and puts exact matches first.

## Unicode License v3

The native names are CLDR data, used under this notice:

```text
UNICODE LICENSE V3

COPYRIGHT AND PERMISSION NOTICE

Copyright © 2016-2025 Unicode, Inc.

NOTICE TO USER: Carefully read the following legal agreement. BY
DOWNLOADING, INSTALLING, COPYING OR OTHERWISE USING DATA FILES, AND/OR
SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE
TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT
DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.

Permission is hereby granted, free of charge, to any person obtaining a
copy of data files and any associated documentation (the "Data Files") or
software and any associated documentation (the "Software") to deal in the
Data Files or Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, and/or sell
copies of the Data Files or Software, and to permit persons to whom the
Data Files or Software are furnished to do so, provided that either (a)
this copyright and permission notice appear with all copies of the Data
Files or Software, or (b) this copyright and permission notice appear in
associated Documentation.

THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF
THIRD PARTY RIGHTS.

IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE
BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES,
OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA
FILES OR SOFTWARE.

Except as contained in this notice, the name of a copyright holder shall
not be used in advertising or otherwise to promote the sale, use or other
dealings in these Data Files or Software without prior written
authorization of the copyright holder.

SPDX-License-Identifier: Unicode-3.0
```
