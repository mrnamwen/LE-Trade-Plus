"""Build, stage, and verify a standalone LE.trade Plus release archive."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parent
LE_TRADE = ROOT / "le-trade"
MOD_DIR = LE_TRADE / "mod" / "le-trade-plus"
CLIENT_DIR = LE_TRADE / "mod" / "le-trade-client"
INDEX_ENTRY = ROOT / "mods" / "le-trade-plus"
EXCLUDED_EXTS = {".map", ".pdb", ".exe", ".so", ".dylib", ".sys"}


def run(command, cwd=None):
    print("+", " ".join(str(part) for part in command))
    subprocess.run(command, cwd=cwd, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", type=Path, required=True, help="LocalExile checkout or packaged folder")
    parser.add_argument("--archives", type=Path, required=True, help="LocalExile/Archives checkout")
    parser.add_argument("--lece-sdk", type=Path, help="path to LocalExile.Client.Sdk.dll")
    parser.add_argument("--client-sdk-feed", type=Path, help="folder holding LocalExile.Client.Sdk .nupkg")
    parser.add_argument("--tag", help="verify release tag matches <id>-v<version>")
    parser.add_argument("--skip-npm", action="store_true", help="skip npm build/bundle (reuse le-trade/server/dist)")
    parser.add_argument("--out", type=Path, default=ROOT / "release", help="output directory for ZIP and sha256")
    args = parser.parse_args()

    if not args.lece_sdk and not args.client_sdk_feed:
        parser.error("pass either --lece-sdk <dll> or --client-sdk-feed <nupkg dir>")

    checker = args.archives.resolve() / "catalogue" / "discover.py"
    if not checker.is_file():
        parser.error(f"LocalExile/Archives checker not found at {checker}")

    manifest_path = MOD_DIR / "mod.json"
    settings_path = MOD_DIR / "settings.json"
    data = json.loads(manifest_path.read_text(encoding="utf-8-sig"))
    mod_id, version = data["id"], data["version"]
    if args.tag is not None and args.tag != f"{mod_id}-v{version}":
        parser.error(f"expected tag {mod_id}-v{version}, got {args.tag}")

    # Sync mod.json and settings.json into mods/<id>/ and verify mods.json matches.
    INDEX_ENTRY.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(manifest_path, INDEX_ENTRY / "mod.json")
    shutil.copyfile(settings_path, INDEX_ENTRY / "settings.json")
    index = json.loads((ROOT / "mods.json").read_text(encoding="utf-8-sig"))
    entry = next((m for m in index.get("mods", []) if m.get("id") == mod_id), None)
    if not entry:
        parser.error(f"mods.json has no entry for {mod_id}")
    if entry.get("version") != version:
        parser.error(f"mods.json version {entry.get('version')} != mod.json version {version}")
    if entry.get("compatibleClientVersions") != data.get("compatibleClientVersions"):
        parser.error("mods.json compatibleClientVersions differs from mod.json")

    if not args.skip_npm:
        run(["npm", "run", "build"], cwd=LE_TRADE)
        run(["npm", "run", "bundle", "-w", "server"], cwd=LE_TRADE)

    server_bundle = LE_TRADE / "server" / "dist"
    if not (server_bundle / "le-trade-server.mjs").is_file():
        parser.error(f"server bundle missing at {server_bundle}/le-trade-server.mjs")

    check_cmd = [sys.executable, str(checker), "check", "--local", str(INDEX_ENTRY)]
    run(check_cmd)

    with TemporaryDirectory(dir=ROOT, prefix=".build-") as temp_str:
        temp = Path(temp_str)
        build_out = temp / "out"
        build_out.mkdir()
        common_props = [
            "-c", "Release",
            "-nologo",
            "-v:minimal",
            f"-p:LocalExileRoot={args.server.resolve()}",
            f"-p:ModOutput={build_out}/",
        ]
        if args.client_sdk_feed:
            common_props.append(f"-p:ClientSdkFeed={args.client_sdk_feed.resolve()}")
        else:
            common_props.append(f"-p:LeceSdk={args.lece_sdk.resolve()}")

        run(["dotnet", "build", str(MOD_DIR / f"{mod_id}.csproj"), *common_props])
        server_dll = build_out / f"{mod_id}.dll"
        if not server_dll.is_file():
            parser.error(f"expected server assembly {server_dll} was not produced")

        client_assembly = (data.get("nativeClient") or {}).get("assembly")
        client_dll = None
        if client_assembly:
            client_dll = build_out / client_assembly
            if not client_dll.is_file():
                run(["dotnet", "build", str(CLIENT_DIR / "le-trade-client.csproj"), *common_props])
            if not client_dll.is_file():
                parser.error(f"expected client assembly {client_dll} was not produced")

        stage = temp / "stage"
        stage.mkdir()
        shutil.copyfile(manifest_path, stage / "mod.json")
        shutil.copyfile(settings_path, stage / "settings.json")
        shutil.copyfile(server_dll, stage / server_dll.name)
        if client_dll is not None:
            # Both DLLs MUST sit at the ZIP root for LocalExile/Archives validation.
            shutil.copyfile(client_dll, stage / client_dll.name)
        font_license = CLIENT_DIR / "localization" / "OFL-NotoSansSC.txt"
        if font_license.is_file():
            shutil.copyfile(font_license, stage / font_license.name)

        stage_server = stage / "server"
        for src in sorted(server_bundle.rglob("*")):
            if not src.is_file() or src.suffix.lower() in EXCLUDED_EXTS:
                continue
            rel = src.relative_to(server_bundle)
            dst = stage_server / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)

        out_dir = args.out.resolve()
        out_dir.mkdir(parents=True, exist_ok=True)
        zip_path = out_dir / f"{mod_id}-{version}.zip"
        if zip_path.exists():
            zip_path.unlink()

        with ZipFile(zip_path, "w", compression=ZIP_DEFLATED, allowZip64=False) as zf:
            for src in sorted(stage.rglob("*")):
                if src.is_file():
                    zf.write(src, src.relative_to(stage).as_posix())

        run([*check_cmd, "--zip", str(zip_path)])

        digest = sha256(zip_path.read_bytes()).hexdigest()
        sha_path = out_dir / f"{mod_id}-{version}.zip.sha256"
        sha_path.write_text(f"{digest}  {zip_path.name}\n", encoding="ascii")

        notes_path = out_dir / f"{mod_id}-{version}.md"
        notes_path.write_text(
            f"{data['name']} {version}\n\n"
            f"Install via **Waypoint -> Mods -> Browse** (search **LE.trade Plus** or add `github.com/mrnamwen/LE-Trade-Plus`), "
            f"or extract `{zip_path.name}` into `Mods/Binaries/{mod_id}/`.\n\n"
            f"- Compatible LocalExile versions: {', '.join(data.get('compatibleClientVersions', []))}\n"
            f"- Incompatible with: {', '.join(data.get('incompatibleWith', [])) or 'none'}\n"
            f"- SHA-256 (`{zip_path.name}`): `{digest}`\n",
            encoding="utf-8",
        )
        print(f"Verified {zip_path} ({zip_path.stat().st_size:,} bytes, SHA-256 {digest})")


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as err:
        sys.exit(err.returncode)
