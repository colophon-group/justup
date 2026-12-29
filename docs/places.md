---
summary: The table of places, how a place name is understood, and how the table is renewed.
read_when: Changing how places are looked up or named, or adding a metro area, a city district or a name.
---

# Places

`server/data/places.tsv` holds the places that Jobseek's postings can name: 250 countries, 3,862 regions, 33,403 cities and 9
groups of countries such as EMEA and DACH, and 54 areas of our own: continents and other parts of the world, parts of countries
such as Romandie, and the larger metro areas, such as `area:bay-area`. Countries,
regions and cities have their GeoNames ID, groups the IDs 1 to 9 that Jobseek gives them. `server/places.mjs` reads the
table.

| Column | Holds |
| --- | --- |
| `id`, `parent` | A city's parent is its region or its country, a region's its country. |
| `type`, `population` | `country`, `region`, `city`, `group` or `area`. A region counts the people of its cities, without the listed districts of a city. |
| `en`, `de`, `fr`, `it`, `es` | The name to show. One that equals the English name is empty. |
| `other` | More names in these languages, and for most of Europe in the country's own ("Praha"), separated by <code>&#124;</code>. |
| `code` | Postal abbreviations: US states, Canadian provinces, Swiss cantons, and the Italian provinces of a region. |
| `members` | The countries and groups of a group, the places of an area, the districts of a city, and the region of a city that is a state, such as Berlin. |

## Look-ups

`places()` is the one table of a process, opened at the first call. `openPlaces()` reads the file as one block of bytes and keeps numbers beside it: where each row starts, its ID, parent, type
and population. Names are read from the bytes when asked for. The index of names holds one number per name and is built by the
first look-up by name, so a process that needs only parents and codes does not pay for it.

| Function | Gives |
| --- | --- |
| `place(id)` | ID, type, population and names, or null. |
| `has(id)` | Whether the table has the place. |
| `parents(id)`, `countryCode(id)` | The region and the country; the ISO 3166-1 code of the country. |
| `label(id, locale)` | "Zurich, Switzerland". The region stands between them only if the country has another city of that name. A region that shares its name with its country or a city there is "New York (region), United States". `find` understands a label in each language. |
| `find(text)` | `{ids, total}`: the places a name can mean, at most six of `total`. |
| `mentioned(text)` | The runs of one to five words in a text that name a place, at most 24, as `{name, places: [{id, label, type}]}`. |
| `names(text, name)` | How surely a text names a place by this name: 2 for whole words, 0 when it does not. It is 1, and the reader is asked, when the word is also a language, only begins with the name ("Berliner", "europaweit"), or is a small-written code ("remote us"). After "in" such a code is certain, and so is a country that is also a language ("in Italien"). |
| `states(text, value, id)` | How surely a text names the place that a value such as "London, Canada" means: 2, 1 or 0. The parts may stand apart ("London in Canada"), and a country may be an adjective ("Canadian jobs"). It is 1, and the reader is asked, when the adjective is also a language or an ordinary word ("German jobs"), or when the name alone means another place and nothing joins it to the country ("London or in Canada"). `server/data/country-adjectives.json` holds how the adjectives of the larger countries begin. |
| `expand(ids)` | The IDs a search for these places covers: members and their members are added, an area is replaced by its members, and a `sent:` name brings the places it can mean. |

The import calls only `has` and `parents`. A posting's place is searched by its ID, or by `sent:` and the folded name the source sent
when the table does not have it (`placeValue`). A search for such a name also covers what `find` gives for it, so a saved search
goes on finding the place once the table has it. In turn a search for a known place covers the `sent:` names for which `find` gives it.

Names are compared without case, accents and punctuation, and "Koeln" equals "Köln". `find` applies these rules in order:

1. The whole text is a name, or a region's name with the word for a region before it, after it or in brackets, in the five languages:
   "Province of Quebec", "Lagos State", "Zurich (canton)". Punctuation between the two ends the name.
2. Otherwise each part after a comma or in brackets has to name the region or the country around the first part: "London,
   Ontario", "London (Canada)", "New York (region), United States", "Portland, OR". Codes count only here.
3. A group or an area leaves out every region and city of its name: APAC is not the town in Uganda. "America" is both the
   Americas and the United States.
4. Of places inside each other, a country wins over its parts and a city over its region and its districts. "Zurich" is the
   city, "Canton of Zurich" the region. A region at least five times the size of its city stays: "Quebec" is both. A city also wins over a smaller region of its name in its country: Kyiv.
5. A region or city is left out if another place is at least five times its size. Two limits:
   - The main name is the English one. A place is never left out of its main name because of a place that has it only as another
     name: "León" is also the city in Spain, "Valence" also the one in France.
   - A region leaves out no city: "Washington" is the state and the capital.
6. If one place remains, that is it. If several do, the smaller cities with that main name are offered as well: "Córdoba" is also the
   city in Spain, "Alexandria" also the one in Virginia.
7. All of them, largest first: Georgia, Valencia, Springfield. If the text has letters beyond plain ASCII, the places written
   the same come first: "Münster" gives the German city before the Irish region Munster.

A text that is a label means the place with that label, before rules 3 to 7, the English label first. If those rules leave both a region and
a city, the text means both, because readers write a label too: "Chiba, Japan" is the city and the prefecture, "Chiba (region), Japan" only the prefecture.

A town whose name rule 5 gives to one much larger place is found only with its region or country: "Portland, Maine", "London, Ontario".

`mentioned` puts the strongest names first: groups and areas, then by size. A word of `server/data/ordinary-words.json`, such as
"can", "time" or "nice", counts only if it has a capital letter inside a sentence or follows "in", "near", "nach", "bei", "à"
or "en", and comes after all other names. A name of one or two letters needs capitals, except "uk" and "eu". A mention is
only a hint, never a filter by itself. The name of a language, such as "German" (also a region on the Isle of Man) or "Russe" (also a city), counts
only after such a preposition. The shown name of a country also counts with a capital inside a sentence: "Jobs Italien".

Worldwide has no members. A search for jobs anywhere or worldwide has no filter on places, and "anywhere in Switzerland" is a search for Switzerland; beside another place, Worldwide adds only the postings that say so.

## What areas and districts cover

An area holds exactly the places in its list; nothing is computed from a distance. A place the table does not have, mostly towns
below 15,000 people, is in no metro area.

- Europe is the EU, DACH and the Nordics, and these countries and territories by name: all members of the EU, Albania, Andorra,
  Belarus, Bosnia and Herzegovina, the Faroe Islands, Gibraltar, Guernsey, Iceland, the Isle of Man, Jersey, Kosovo,
  Liechtenstein, Moldova, Monaco, Montenegro, North Macedonia, Norway, Russia, San Marino, Serbia, Svalbard and Jan Mayen,
  Switzerland, Ukraine, the United Kingdom, Vatican City and Åland. Türkiye and the Caucasus are in Asia.
- "Greater London" is the city with its districts; "London area" is the wide circle around it. The Ruhr area ends before Düsseldorf,
  Wuppertal and Krefeld, and Washington before the suburbs of Baltimore. The Rhineland does not reach Koblenz and Trier.
- "Copenhagen area" is the Danish side of the Øresund region. The Lake Geneva region is the cantons of Geneva, Vaud and Valais.
- Romandie and the German-speaking, eastern and central parts of Switzerland are whole cantons, so bilingual ones are not divided.
- Only the 20 cities in `districts` have their districts listed. In any other city a posting that names only a district is not found by
  a search for the city.

## The list kept by hand

`server/data/place-additions.json` is read by the script only:

- `names`: more names for a place ("NRW"). `dropped`: names the source gives a place and we do not use. `spanish`: the Spanish
  name to show where the source has several, because it does not mark one. `codes`: abbreviations, several separated by a space.
- `languages`: for a country, the languages besides the five whose names are taken. `removed`: states that no longer exist.
- `groups`: groups inside a group. `cityStates`: a city and the region that is the same place.
- `districts`: cities whose districts the source lists as cities. All cities within `radiusKm` in the same region are districts,
  except those in `without`, which are towns of their own.
- `areas`: `members` as an ID and, for the reader, the name. A name that a country, a group or another area has is refused.

## Renewal

The search tables hold the region and the country of each place. A changed parent has no effect on a list of places that is already
stored, not even for new postings, until the search tables are rebuilt by raising `SEARCH_RULES` in `server/job-search.mjs`
([job data](job-data.md#search-tables)).

Between a release and its first import, a place that is new in the table shows its label and is found by its name, but not under its region or country. After a
rollback to a smaller table, a newer place shows no name until the next import.

```sh
node scripts/places.mjs --from <directory> --exported <YYYY-MM-DD>
```

The directory holds `location.csv`, `location_name.csv` and `location_macro_member.csv`, exported with a header from Jobseek's
tables of the same names on that date. The export is not in the repository. The script also needs it when only the hand-kept list changes.
The same input gives the same bytes, and the first lines name the SHA-256 of each input. IDs in the present table stay, even if
the source no longer has them, because saved searches hold them; only those in `removed` leave. The script refuses duplicate IDs, unknown parents, loops, and
regions and cities without a country.

## Licence

The table contains data from [GeoNames](https://www.geonames.org/) and is available under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), unlike the code. The notice stands at the head of the file, in
`LICENSE` and in `web/licenses/bundled-data.txt`, which the site publishes as `/licenses.txt`.
