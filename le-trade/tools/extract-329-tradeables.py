#!/usr/bin/env python3
"""Extracts real 3.29 / LocalExile 0.10.0-beta tradeable data from LocalExile's client.db & world.db:
  - le-trade/server/data/items/valdo.json      (valdo_box_outcomes + valdo_map_mods)
  - le-trade/server/data/items/mercenary.json  (MercenaryClasses, MercenaryBuilds, MercenarySkills, flavours)
  - le-trade/server/data/items/idols.json      (6 AtlasRelic* bases + Domain 37 MapRelic* mods)
"""
from __future__ import annotations

import json
import os
import re
import sqlite3
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT_DIR = ROOT / "server" / "src" / "data" / "items"
LOCALEXILE = Path(os.environ.get("LOCALEXILE_DIR", "/home/nam/Git/LocalExile"))
CLIENT_DB = LOCALEXILE / "data" / "client.db"
WORLD_DB = LOCALEXILE / "data" / "world.db"

MECHANIC_KEYWORDS = [
    ("Abyss", ["abyss"]),
    ("Harvest", ["harvest", "lifeforce", "sacredgrove"]),
    ("Strongbox", ["strongbox", "ambush"]),
    ("Breach", ["breach"]),
    ("Legion", ["legion", "timeless"]),
    ("Expedition", ["expedition", "logbook", "runic"]),
    ("Delirium", ["delirium", "simulacrum", "affliction"]),
    ("Essence", ["essence", "imprisoned"]),
    ("Ritual", ["ritual", "favour"]),
    ("Blight", ["blight", "mycelial", "oil"]),
    ("Delve", ["sulphite", "niko"]),
    ("Incursion", ["incursion", "alva"]),
    ("Heist", ["heist", "smuggler"]),
    ("Betrayal", ["jun", "syndicate", "betrayal", "immortal"]),
    ("Beyond", ["beyond"]),
    ("Harbinger", ["harbinger"]),
    ("Torment", ["torment", "spirit"]),
    ("Shrine", ["shrine"]),
    ("Scarab", ["scarab"]),
    ("Map Effect", ["explicit", "mapmod", "effect"]),
    ("Pack Size", ["packsize", "monsterpack"]),
    ("Quantity", ["quantity", "rarity"]),
]


def detect_mechanic(mod_id: str, stats: list[str]) -> str:
    hay = (mod_id + " " + " ".join(stats)).lower()
    for label, kws in MECHANIC_KEYWORDS:
        if any(k in hay for k in kws):
            return label
    return "General"


def pretty_stat(stat_id: str) -> str:
    s = stat_id.replace("map_", "").replace("atlas_relic_", "").replace("supporter_", "")
    s = re.sub(r"([a-z])([A-Z])", r"\1 \2", s).replace("_", " ").strip()
    return s.capitalize() if s else stat_id


def parse_json_list(val) -> list:
    if not val:
        return []
    if isinstance(val, list):
        return val
    try:
        parsed = json.loads(val)
        return parsed if isinstance(parsed, list) else []
    except Exception:
        return []


def read_mod_stats(row: sqlite3.Row, stat_ids: dict[int, str]) -> list[dict]:
    out = []
    for i in range(1, 9):
        sk = row[f"StatsKey{i}"]
        if sk is None:
            continue
        sid = stat_ids.get(sk)
        if not sid:
            continue
        lo = int(row[f"Stat{i}Min"] or 0)
        hi = int(row[f"Stat{i}Max"] or 0)
        out.append({"id": sid, "min": lo, "max": hi})
    return out


def format_valdo_text(mid: str, stats: list[dict], is_void: bool) -> str:
    if is_void:
        return "Players who Die in area are sent to the Void"
    parts = []
    for s in stats:
        sid = s["id"]
        lo, hi = s["min"], s["max"]
        if sid in ("map_item_drop_quantity_+%", "map_item_drop_rarity_+%", "map_pack_size_+%"):
            continue
        val_str = f"{lo}" if lo == hi else f"{lo}–{hi}"
        label = sid.replace("map_supporter_", "").replace("map_reliquary_", "").replace("map_", "")
        label = label.replace("_+%", "%").replace("_%", "%").replace("_", " ").strip()
        if not label:
            continue
        if sid.endswith("permyriad"):
            parts.append(f"{label} ({val_str})")
        elif lo == 1 and hi == 1 and ("daemon" in sid or "must_complete" in sid or "must_open" in sid or "sent_to_void" in sid or "dangerous_area" in sid or "union_of_souls" in sid or "chosen_for_you" in sid or "instead_of" in sid):
            parts.append(label.capitalize())
        else:
            parts.append(f"{label.capitalize()}: {val_str}")
    if parts:
        return "; ".join(parts[:3])
    clean = re.sub(r"([a-z])([A-Z])", r"\1 \2", re.sub(r"^MapSupporter", "", mid)).strip()
    return clean


def extract_valdo(cdb: sqlite3.Connection, wdb: sqlite3.Connection) -> dict:
    stat_ids = {r[0]: r[1] for r in cdb.execute("SELECT _row, Id FROM Stats")}
    areas = {
        r[0]: {"hash16": int(r[1] or 0), "name": r[2] or r[0]}
        for r in cdb.execute("SELECT Id, HASH16, Name FROM WorldAreas WHERE Id IS NOT NULL")
    }
    outcomes = []
    for r in wdb.execute("SELECT map_name, area_id, reward, foil, weight FROM valdo_box_outcomes ORDER BY id"):
        area_id = r["area_id"] or ""
        info = areas.get(area_id)
        outcomes.append({
            "mapName": r["map_name"],
            "areaId": area_id or None,
            "areaName": info["name"] if info else r["map_name"],
            "areaHash": info["hash16"] if info else 0,
            "reward": r["reward"],
            "foil": int(r["foil"]),
            "weight": float(r["weight"]),
        })

    mod_rows = {
        r["Id"]: r
        for r in cdb.execute("SELECT * FROM Mods WHERE Id LIKE 'MapSupporter%' OR Id LIKE 'MapReliquary%'")
    }
    mods = []
    for r in wdb.execute("SELECT mod_id, weight FROM valdo_map_mods WHERE weight > 0 ORDER BY mod_id"):
        mid = r["mod_id"]
        mr = mod_rows.get(mid)
        if not mr:
            continue
        stats = read_mod_stats(mr, stat_ids)
        is_void = mid == "MapSupporterVoidOnDeath"
        low = mid.lower()
        difficulty = 1
        if is_void:
            difficulty = 5
        elif any(k in low for k in ("feared", "ghost", "uber", "delirium", "lessdamage", "cannotbe", "disabled", "petrif", "shaper", "elder", "maven", "sirus", "exarch", "eater")):
            difficulty = 3
        elif any(k in low for k in ("additional", "damage", "speed", "life", "monster")):
            difficulty = 2
        mods.append({
            "id": mid,
            "weight": int(r["weight"]),
            "families": parse_json_list(mr["Families"]),
            "stats": stats,
            "isVoid": is_void,
            "difficulty": difficulty,
            "text": format_valdo_text(mid, stats, is_void),
        })
    if "MapSupporterVoidOnDeath" in mod_rows and not any(m["id"] == "MapSupporterVoidOnDeath" for m in mods):
        mr = mod_rows["MapSupporterVoidOnDeath"]
        vstats = read_mod_stats(mr, stat_ids)
        mods.append({
            "id": "MapSupporterVoidOnDeath",
            "weight": 0,
            "families": parse_json_list(mr["Families"]),
            "stats": vstats,
            "isVoid": True,
            "difficulty": 5,
            "text": format_valdo_text("MapSupporterVoidOnDeath", vstats, True),
        })
    return {"outcomes": outcomes, "mods": mods}


def extract_mercenary(cdb: sqlite3.Connection) -> dict:
    classes = [
        {"row": int(r["_row"]), "id": r["Id"] or "", "house": r["HouseName"] or "", "attr": int(r["Attribute"] or 0)}
        for r in cdb.execute("SELECT _row, Id, HouseName, Attribute FROM MercenaryClasses ORDER BY _row")
    ]
    desirable_keywords = {
        "determination": 35, "grace": 35, "haste": 30, "zealotry": 30, "pride": 30,
        "wrath": 28, "malevolence": 28, "hatred": 32, "anger": 22, "discipline": 25,
        "vitality": 15, "purity": 20, "precision": 18, "clarity": 12,
        "sniper": 28, "assassin": 22, "enfeeble": 18, "temporal": 22, "vulnerability": 18,
        "conductivity": 18, "flammability": 18, "frostbite": 18, "despair": 20,
    }
    skills = {}
    for r in cdb.execute("SELECT _row, Name, RequiredLevel, HASH16 FROM MercenarySkills ORDER BY _row"):
        name = (r["Name"] or "").strip()
        if not name or name == "Do Nothing":
            continue
        low = name.lower()
        value = 0
        for kw, pts in desirable_keywords.items():
            if kw in low:
                value = max(value, pts)
        skills[str(r["_row"])] = {
            "row": int(r["_row"]),
            "name": name,
            "reqLevel": int(r["RequiredLevel"] or 1),
            "hash16": int(r["HASH16"] or 0),
            "value": value,
        }
    builds = []
    for r in cdb.execute("SELECT _row, Id, Class, HASH16, Name, IsInfamous, Skills1, Skills2, Skills3 FROM MercenaryBuilds ORDER BY _row"):
        if not r["HASH16"] or not r["Name"]:
            continue
        pool = sorted({str(x) for x in (parse_json_list(r["Skills1"]) + parse_json_list(r["Skills2"]) + parse_json_list(r["Skills3"])) if str(x) in skills})
        if not pool:
            continue
        builds.append({
            "row": int(r["_row"]),
            "id": r["Id"] or "",
            "classRow": int(r["Class"] or 0),
            "hash16": int(r["HASH16"]),
            "name": r["Name"],
            "infamous": bool(r["IsInfamous"]),
            "skills": pool[:20],
        })
    flavours = [
        int(r["HASH16"])
        for r in cdb.execute("SELECT HASH16 FROM MercenaryFlavourText WHERE HASH16 IS NOT NULL ORDER BY _row")
    ]
    return {"classes": classes, "builds": builds, "skills": skills, "flavours": flavours}


def extract_idols(cdb: sqlite3.Connection) -> dict:
    tag_ids = {r[0]: r[1] for r in cdb.execute("SELECT _row, Id FROM Tags")}
    bases = []
    for r in cdb.execute(
        "SELECT _row, Id, Name, Width, Height, DropLevel, TagsKeys FROM BaseItemTypes "
        "WHERE Id LIKE 'Metadata/Items/Relics/AtlasRelic%' AND Id NOT LIKE '%Gamble%' ORDER BY _row"
    ):
        tags = [tag_ids.get(t, str(t)) for t in parse_json_list(r["TagsKeys"])]
        bases.append({
            "row": int(r["_row"]),
            "id": r["Id"],
            "name": r["Name"],
            "w": int(r["Width"] or 1),
            "h": int(r["Height"] or 1),
            "dropLevel": int(r["DropLevel"] or 68),
            "tags": tags,
        })

    stat_ids = {r[0]: r[1] for r in cdb.execute("SELECT _row, Id FROM Stats")}
    mods = []
    for r in cdb.execute("SELECT * FROM Mods WHERE Domain = 37 AND GenerationType IN (1, 2) ORDER BY _row"):
        stats = read_mod_stats(r, stat_ids)
        if not stats:
            continue
        sw_tags = [tag_ids.get(t, str(t)) for t in parse_json_list(r["SpawnWeight_TagsKeys"])]
        sw_vals = [int(v) for v in parse_json_list(r["SpawnWeight_Values"])]
        spawn = [[t, v] for t, v in zip(sw_tags, sw_vals) if v > 0]
        if not spawn:
            continue
        mods.append({
            "id": r["Id"],
            "name": r["Name"] or "",
            "kind": "prefix" if int(r["GenerationType"]) == 1 else "suffix",
            "level": int(r["Level"] or 68),
            "families": parse_json_list(r["Families"]),
            "stats": stats,
            "spawn": spawn,
            "mechanic": detect_mechanic(r["Id"], [s["id"] for s in stats]),
            "text": "; ".join(
                f"{pretty_stat(s['id'])} ({s['min']}–{s['max']})" if s["min"] != s["max"] else f"{pretty_stat(s['id'])} ({s['min']})"
                for s in stats
            ),
        })
    return {"bases": bases, "mods": mods}


# Curated 3.29 chaos values and relative listing weights for red beasts.
BEAST_PRICES: dict[str, tuple[int, float]] = {
    "Vivid Vulture": (220, 1.0),
    "Craicic Croaker": (180, 1.2),
    "Wild Bristle Matron": (140, 1.5),
    "Black Mórrigan": (120, 1.0),
    "Wild Hellion Alpha": (110, 1.2),
    "Vivid Watcher": (90, 1.4),
    "Wild Brambleback": (70, 1.6),
    "Farric Tiger Alpha": (65, 1.5),
    "Farrul, First of the Plains": (55, 1.2),
    "Primal Rhex Matriarch": (55, 1.5),
    "Primal Cystcaller": (50, 1.4),
    "Fenumal Plagued Arachnid": (45, 1.8),
    "Saqawal, First of the Sky": (40, 1.2),
    "Fenumus, First of the Night": (40, 1.2),
    "Craiceann, First of the Deep": (40, 1.2),
    "Primal Crushclaw": (35, 1.6),
    "Farric Wolf Alpha": (28, 2.0),
    "Farric Lynx Alpha": (25, 2.0),
    "Vivid Abberarach": (25, 1.6),
    "Fenumal Hybrid Arachnid": (22, 1.8),
    "Saqawine Rhex": (20, 1.8),
    "Craicic Spider Crab": (20, 1.8),
    "Farric Pit Hound": (18, 2.0),
    "Farric Magma Hound": (16, 2.0),
    "Farric Frost Hellion Alpha": (15, 2.0),
    "Craicic Maw": (12, 2.2),
    "Saqawine Vulture": (12, 2.2),
    "Saqawine Chimeral": (10, 2.4),
    "Farric Taurus": (10, 2.2),
}


def extract_beasts(cdb: sqlite3.Connection) -> dict:
    rec_by_cap: dict[int, tuple[str, int]] = {}
    for rec in cdb.execute(
        """
        SELECT r.Description, cat.Text as cat_text, c.BestiaryCapturableMonstersKey as cap_row, c.MinLevel
        FROM BestiaryRecipes r
        JOIN BestiaryRecipeCategories cat ON cat._row = r.Category
        JOIN BestiaryRecipeComponent c ON c._row IN (SELECT value FROM json_each(r.BestiaryRecipeComponentKeys))
        WHERE c.BestiaryCapturableMonstersKey IS NOT NULL AND (r.GameMode = 0 OR r.GameMode = 1)
        ORDER BY r._row
        """
    ):
        cap = int(rec["cap_row"])
        if cap not in rec_by_cap:
            rec_by_cap[cap] = (f"{rec['cat_text']}: {rec['Description']}", int(rec["MinLevel"] or 0))

    beasts = []
    for r in cdb.execute(
        """
        SELECT b._row as cap_row, b.MonsterVarietiesKey as var_row, b.__col3 as is_red,
               m.Id as mv_id, m.Name as mv_name, m.HASH16 as mv_hash,
               g.Name as grp, f.Name as fam, gen.Name as genus
        FROM BestiaryCapturableMonsters b
        JOIN MonsterVarieties m ON m._row = b.MonsterVarietiesKey
        LEFT JOIN BestiaryGenus gen ON gen._row = b.BestiaryGenusKey
        LEFT JOIN BestiaryGroups g ON g._row = COALESCE(b.BestiaryGroupsKey, gen.BestiaryGroupsKey)
        LEFT JOIN BestiaryFamilies f ON f._row = g.BestiaryFamiliesKey
        WHERE b.IsDisabled = 0 AND b.__col3 = 1
        ORDER BY b._row
        """
    ):
        cap_row = int(r["cap_row"])
        name = (r["mv_name"] or "").strip()
        if not name:
            continue
        recipe, min_lvl = rec_by_cap.get(cap_row, ("", 0))
        price, weight = BEAST_PRICES.get(name, (8, 2.5))
        beasts.append({
            "capturableRow": cap_row,
            "varietyRow": int(r["var_row"]),
            "varietyHash": int(r["mv_hash"] or 0),
            "name": name,
            "family": r["fam"] or "",
            "group": r["grp"] or "",
            "genus": r["genus"] or "",
            "red": True,
            "minLevel": max(68, min_lvl),
            "recipe": recipe,
            "priceChaos": price,
            "weight": weight,
        })
    return {
        "baseId": "Metadata/Items/Currency/CurrencyItemisedCapturedMonster",
        "baseName": "Imprinted Bestiary Orb",
        "icon": "",
        "beasts": beasts,
    }


def main() -> int:
    if not CLIENT_DB.exists() or not WORLD_DB.exists():
        print(f"Missing LocalExile DBs under {LOCALEXILE}/data", file=sys.stderr)
        return 1
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    cdb = sqlite3.connect(f"file:{CLIENT_DB}?mode=ro", uri=True)
    cdb.row_factory = sqlite3.Row
    wdb = sqlite3.connect(f"file:{WORLD_DB}?mode=ro", uri=True)
    wdb.row_factory = sqlite3.Row

    valdo = extract_valdo(cdb, wdb)
    merc = extract_mercenary(cdb)
    idols = extract_idols(cdb)
    beasts = extract_beasts(cdb)

    for name, payload in [("valdo.json", valdo), ("mercenary.json", merc), ("idols.json", idols), ("beasts.json", beasts)]:
        path = OUT_DIR / name
        data = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
        path.write_text(data, encoding="utf-8")
        print(f"wrote {path} ({len(data):,} bytes)")
    print(f"valdo: {len(valdo['outcomes'])} outcomes, {len(valdo['mods'])} mods")
    print(f"mercenary: {len(merc['classes'])} classes, {len(merc['builds'])} builds, {len(merc['skills'])} skills")
    print(f"idols: {len(idols['bases'])} bases, {len(idols['mods'])} mods")
    print(f"beasts: {len(beasts['beasts'])} red beasts")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
