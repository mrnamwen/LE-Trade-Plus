# PR #34 and Discord Thread Audit (2026-12-26)

## Merged Upstream PR
- `Woofeddd/LE-Trade#34` (`maoniufei/LE-Trade` `feat/i18n-zh-overlay`, head `dcafb3f28f56157b5bb760da5230497452e557b0`)
  - Brings web UI Chinese i18n, Unicode profile names, server readiness supervision, background unique listing fill, market-data cache, Faustus `EnsureFaustus` on `ClientReady`, and cluster jewel `toGiveSpec` +1 fix.
  - Hardcoded Chinese in C# bridge & LECE client was refactored behind `language` (`auto`/`en`/`zh`).
  - Fixed two Chinese overlay column mistranslations (`min` -> `最小`, `mod` -> `词缀`).

## Open GitHub Issues & Discord Bugs Fixed
1. **#41 / Discord [1086–1088, 1096–1101]**: Faustus missing in `LE.trade Market` hideout on LocalExile `0.10.0-beta`. Fixed via `EnsureFaustus` + fallback placement + `CanSeeFaustusInHideout` transient quest flag in `AreaQuestFlags`.
2. **#40 / Discord [1043]**: Cluster jewel theme row 0-based vs 1-based mismatch. Fixed in both `toGiveSpec` (+1) and `fromGameItem` (-1) plus `standard-mirrors.json` / `import-standard-mirrors.ts`.
3. **Discord [1038, 1092]**: Unique cluster jewels (`Voices`, `Megalomaniac`, etc.) had normal cluster enchantments auto-injected by `ItemCrafter.Build`. Fixed in `SpecItems.cs`.
4. **Discord [1075–1078]**: Timeless/Legion jewel conqueror+seed filters missing from `item.stats` and general `tradeByTemplate` fallback missing in `renderMod`.
5. **Discord [1038]**: Foulborn uniques missing (`IsAlternateArt` overwritten in `import-items.ts`, unmapped `MutatedUnique*` IDs, and `listUniques`/`listUniquesAsync` never rolling Foulborn).
6. **Discord [1085, 1007, 1037, 1084]**: `fromGameItem` missing `variant` (Forbidden Flame/Flesh autopriced ~11c instead of 30 div) and gem handling; multi-base unique icons & `VisualIdentity`; Expedition Logbook Day-1 / low-ilvl pricing; missing `SanctumSpecialRelic2/3`.
