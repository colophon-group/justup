---
summary: The table of places, how a place name is understood, and how the table is renewed.
read_when: Changing how places are looked up or named, or adding a metro area, a city district or a name.
---

# Places

`server/data/places.tsv` holds the places that Jobseek's postings can name: 252 countries, 3,862 regions, 33,403 cities and 9
groups of countries such as EMEA and DACH, and 31 areas of our own: Europe and the larger metro areas, such as `area:bay-area`. Countries,
regions and cities have their GeoNames ID, groups the IDs 1 to 9 that Jobseek gives them. `server/places.mjs` reads the
table.

| Column | Holds |
| --- | --- |
| `id`, `parent` | A city's parent is its region or its country, a region's its country. |
| `type`, `population` | `country`, `region`, `city`, `group` or `area`. Regions have no population. |
| `en`, `de`, `fr`, `it`, `es` | The name to show. One that equals the English name is empty. |
| `other` | More names in these languages, separated by <code>&#124;</code>. |
| `code` | The postal abbreviation of a US state or a Canadian province. |
| `members` | The countries of a group, the places of an area, the districts of a city. |

## Look-ups

`openPlaces()` reads the file as one block of bytes and keeps numbers beside it: where each row starts, its ID, parent, type
and population. Names are read from the bytes when asked for. The index of names holds one number per name and is built by the
first look-up by name, so a process that needs only parents and codes does not pay for it.

| Function | Gives |
| --- | --- |
| `place(id)` | ID, type, population and names, or null. |
| `parents(id)`, `countryCode(id)` | The region and the country; the ISO 3166-1 code of the country. |
| `label(id, locale)` | "Zurich, Switzerland". The region stands between them only if the country has another city of that name. |
| `find(text)` | `{ids, total}`: the places a name can mean, at most six of `total`. |
| `mentioned(text)` | The runs of one to five words in a text that name a place, at most 24, as `{name, label, type}`. |
| `expand(ids)` | The IDs a search for these places covers: members are added, and an area is replaced by its members. |

Names are compared without case, accents and punctuation, and "Koeln" equals "Köln". `find` applies these rules in order:

1. The whole text is a name.
2. Otherwise each part after a comma or in brackets has to name the region or the country around the first part: "London,
   Ontario", "London (Canada)", "Portland, OR". Codes count only here.
3. A group wins over any place of the same name: APAC is not the town in Uganda.
4. Of places inside each other, a country wins over its parts and a city over its region and its districts. "Zurich" is the
   city, "Canton of Zurich" the region.
5. A country or city with at least five times the population of the next one wins, unless a region has the same name.
6. Otherwise all of them, countries first, then regions, then cities by population: Georgia, Valencia, Springfield.

A mention is only a hint: "Reading" and "Nice" are words as well as cities. Worldwide has no members, so a search for it covers
only postings that say so.

## The list kept by hand

`server/data/place-additions.json` is read by the script only:

- `names`: more names for a place ("NRW"). `dropped`: names the source gives a place and we do not use. `spanish`: the Spanish
  name to show where the source has several, because it does not mark one. `codes`: codes of states and provinces.
- `districts`: cities whose districts the source lists as cities. All cities within `radiusKm` in the same region are districts,
  except those in `without`, which are towns of their own.
- `areas`: `center` and `radiusKm`, or `members`. A name that a place already has is refused.

## Renewal

```sh
node scripts/places.mjs --from <directory>
```

The directory holds `location.csv`, `location_name.csv` and `location_macro_member.csv`, exported with a header from Jobseek's
tables of the same names. The export is not in the repository. The script also needs it when only the hand-kept list changes.
The same input gives the same bytes, and the first lines name the SHA-256 of each input. IDs in the present table stay, even if
the source no longer has them, because saved searches hold them. The script refuses duplicate IDs, unknown parents, loops, and
regions and cities without a country.

## Licence

The table contains data from [GeoNames](https://www.geonames.org/) and is available under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), unlike the code. The notice stands at the head of the file, in
`LICENSE` and in `web/licenses/bundled-data.txt`, which the site publishes as `/licenses.txt`.
