# Regressions Log

All resolved regressions are tracked with regression tests:
- `item-spec.test.ts`: Cluster jewel theme round-trip (0-based internal ↔ 1-based LocalExile wire format) and `standard-mirrors.json` validation.
- `timeless.test.ts`: Timeless jewel conqueror + displayed seed (`times_twenty` included) stat indexing and query filtering.
- Foulborn unique catalog + stock rolling test.
- Autoprice (`fromGameItem` -> `autoPriceNotes`) for Forbidden Flame/Flesh variants and gems, multi-base unique icons in `itemJson`, Expedition Logbook pricing.
- `le-trade-client-test`: Price check overlay verified in both English and Chinese modes.
- `merchant.test.ts` & `le-trade-plus-fixes.test.ts`: All 9 Demigod uniques (including the 7 unique-only `/Demigod/` bases missing from `bases.json`) and duplicate-name bases/uniques (`Ring13`/`Ring14`, `BootsAtlas2`/`3`, `QuiverNew*`, etc.) resolve cleanly in `fromGameItem`, `toGiveSpec`, `autoPriceNotes`, and clipboard `findBase`.
