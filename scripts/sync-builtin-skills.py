#!/usr/bin/env python3
"""Sync the existing built-in skill roster or verify it before release."""

import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import re
import subprocess
from time import time_ns
from urllib.request import Request, urlopen
from zipfile import BadZipFile, ZipFile


UPSTREAM = 'https://github.com/xGoose-dev/xgoose-skills.git'
UPSTREAM_REF = 'refs/heads/main'
CATALOG = 'https://api.xgoose.org/skills/catalog'
SEMVER = re.compile(
    r'(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)'
    r'(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?'
    r'(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?'
)


def version_key(version):
    match = SEMVER.fullmatch(version)
    if not match:
        raise ValueError(f'Expected a SemVer skill version, got {version!r}')
    major, minor, patch, prerelease = match.groups()
    parts = prerelease.split('.') if prerelease else []
    if any(part.isdigit() and len(part) > 1 and part.startswith('0') for part in parts):
        raise ValueError(f'Invalid numeric prerelease identifier in {version!r}')
    order = tuple((0, int(part)) if part.isdigit() else (1, part) for part in parts)
    return int(major), int(minor), int(patch), prerelease is None, order


def metadata(source):
    text = source.decode('utf-8')
    header = text.split('// ==XGooseSkill==', 1)[1].split('// ==/XGooseSkill==', 1)[0]
    fields = dict(re.findall(r'^//\s+@(name|namespace|version)\s+(\S+)[ \t]*$', header, re.M))
    version_key(fields['version'])
    return fields


def local_skills(root):
    hosts = [root / 'apps' / host for host in ('chrome', 'firefox') if (root / 'apps' / host / 'skills').is_dir()]
    if len(hosts) != 1:
        raise ValueError('Expected one Chromium or Firefox built-in skill directory')
    host = hosts[0]
    skills = {}
    for path in sorted((host / 'skills').glob('*.xgs.js')):
        source = path.read_bytes()
        fields = metadata(source)
        name = fields['name']
        if path.name != f'{name}.xgs.js' or name in skills:
            raise ValueError(f'Invalid built-in skill name in {path}')
        skills[name] = (path, source, fields)
    if not skills:
        raise ValueError('No built-in skills were found')
    identities = json.loads((host / 'src/shared/builtinCatalog.json').read_text())
    if differences := skills.keys() ^ identities.keys():
        raise ValueError(f'Built-in sources and pinned official identities disagree for: {", ".join(sorted(differences))}')
    return host / 'skills', skills, identities


def sync_upstream(upstream, skill_dir, skills, *, check_only=False):
    def git(*args):
        return subprocess.check_output(['git', '-C', str(upstream), *args])

    commit = git('ls-remote', '--exit-code', UPSTREAM, UPSTREAM_REF).decode().split()[0]
    git('fetch', '--no-tags', UPSTREAM, commit)
    updates = []
    for name, (path, current, fields) in skills.items():
        source = git('show', f'{commit}:{name}.xgs.js')
        if source == current:
            continue
        latest = metadata(source)
        if latest['name'] != name or latest['namespace'] != fields['namespace']:
            raise ValueError(f'Official skill identity changed for {name}')
        if version_key(latest['version']) <= version_key(fields['version']):
            raise ValueError(
                f'{name}: different official source must have a newer version '
                f'({fields["version"]} → {latest["version"]})'
            )
        updates.append((path, source, fields['version'], latest['version']))

    if check_only and updates:
        versions = '\n'.join(f'{path.name}: {previous} → {current}' for path, _, previous, current in updates)
        raise ValueError(f'Bundled skills are behind official main. Run the upstream sync and rebuild:\n{versions}')
    for path, source, previous, current in updates:
        path.write_bytes(source)
        print(f'{path.name}: {previous} → {current}')
    pin = skill_dir / 'upstream-revision.txt'
    if not check_only and (not pin.exists() or pin.read_text().strip() != commit):
        pin.write_text(commit + '\n')
    print(f'Checked {len(skills)} official built-ins against {commit}. Updated {len(updates)}.')


def check_catalog(skills, identities):
    request = Request(f'{CATALOG}?release_check={time_ns()}', headers={
        'Origin': 'https://xgoose.org',
        'User-Agent': 'xgoose-release-check',
        'Cache-Control': 'no-cache',
    })
    with urlopen(request, timeout=20) as response:
        catalog = json.load(response)
    if catalog['version'] != 1:
        raise ValueError('Unsupported official skill catalogue version')
    by_identity = {(item['authorId'], item['id']): item for item in catalog['items']}
    stale = []
    for name, (_, _, fields) in skills.items():
        identity = identities[name]
        item = by_identity.get((identity['authorId'], identity['skillId']))
        if not item or item['name'] != name or item['namespace'] != fields['namespace']:
            raise ValueError(f'Pinned official skill is unavailable or changed identity: {name}')
        current, published = fields['version'], item['version']
        if version_key(current) < version_key(published):
            stale.append(f'{name} {current} → {published}')
    if stale:
        raise ValueError('Bundled skills are behind the official catalogue. Run the upstream sync and rebuild:\n' + '\n'.join(stale))
    print(f'Checked {len(skills)} skills against the latest published official catalogue.')


def check_archive(path, skills):
    with ZipFile(path) as archive:
        names = Counter(archive.namelist())
        safari = path.suffix.lower() == '.ipa'
        registry_pattern = r'Payload/[^/]+\.app/PlugIns/[^/]+\.appex/skills/registry\.json' if safari else r'skills/registry\.json'
        registries = [name for name, count in names.items() if count == 1 and re.fullmatch(registry_pattern, name)]
        if len(registries) != 1:
            raise ValueError(f'Expected exactly one extension skill registry in {path}')
        registry_path = registries[0]
        prefix = registry_path.removesuffix('skills/registry.json')
        entries = json.loads(archive.read(registry_path))
        expected = skills.keys() - {'xgoose-guide'} if safari else skills.keys()
        by_name = {entry['name']: entry for entry in entries}
        if len(entries) != len(by_name) or by_name.keys() != expected:
            raise ValueError(f'Packaged skill roster differs from the release source in {path}')
        for name, entry in by_name.items():
            _, source, fields = skills[name]
            package_source = f'{prefix}skills/{name}.source.xgs.js'
            package_bundle = f'{prefix}skills/{name}.xgs.js'
            if (
                entry['version'] != fields['version'] or entry['namespace'] != fields['namespace']
                or entry['sourcePath'] != f'skills/{name}.source.xgs.js'
                or entry['filePath'] != f'skills/{name}.xgs.js'
                or entry['sourceSha'] != hashlib.sha256(source).hexdigest()
                or names[package_source] != 1 or archive.read(package_source) != source
                or names[package_bundle] != 1
                or entry['sha'] != hashlib.sha256(archive.read(package_bundle)).hexdigest()
            ):
                raise ValueError(f'Stale or inconsistent built-in skill in {path}: {name}')
    print(f'Checked {len(by_name)} built-in source files and bundles in {path.name}.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--upstream', type=Path, help='Local xgoose-skills checkout used to fetch official main')
    mode.add_argument('--check-upstream', type=Path, help='Verify the current private main without writing sources')
    mode.add_argument('--check-catalog', action='store_true', help='Check the latest published official versions')
    parser.add_argument('--archive', type=Path, help='Verify a built browser ZIP or Safari IPA against the release source')
    parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[1], help='Release source checkout')
    args = parser.parse_args()
    if not (args.upstream or args.check_upstream or args.check_catalog or args.archive) or (args.upstream and args.archive):
        parser.error('Specify --upstream, --check-upstream, --check-catalog, or --archive.')

    try:
        skill_dir, skills, identities = local_skills(args.root)
        if args.upstream:
            sync_upstream(args.upstream, skill_dir, skills)
        if args.check_upstream:
            sync_upstream(args.check_upstream, skill_dir, skills, check_only=True)
        if args.archive:
            check_archive(args.archive, skills)
        if args.check_catalog:
            check_catalog(skills, identities)
    except (BadZipFile, IndexError, KeyError, OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f'Skill release check failed: {error}\n')


if __name__ == '__main__':
    main()
