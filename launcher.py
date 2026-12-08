"""Version-pinned Windows launcher; original install/profile are never modified."""
from __future__ import annotations

import argparse
import asyncio
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import uuid

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
STATE = HERE / 'state'
PROFILE = HERE / 'profile'


class LaunchError(RuntimeError):
    pass


def digest(path):
    with Path(path).open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def write_json(path, data):
    temporary = path.with_suffix('.tmp')
    temporary.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')
    os.replace(temporary, path)


class Journal:
    """Allowlisted structured fields only; never persist remote exception messages."""
    FIELDS = {'version', 'phase', 'result', 'reason', 'pid', 'eligible', 'skipped',
              'attached', 'mode', 'panel', 'models', 'cards', 'error_type'}

    def __init__(self):
        STATE.mkdir(exist_ok=True)
        logs = STATE / 'logs'
        logs.mkdir(exist_ok=True)
        # Bound retained log files; never remove anything outside this log directory.
        for old in sorted(logs.glob('launcher-*.jsonl'))[:-9]:
            old.unlink()
        self.path = logs / (datetime.now().strftime('launcher-%Y%m%d-%H%M%S-') + str(os.getpid()) + '.jsonl')
        self.state = {'schema': 1}

    def event(self, event, **fields):
        record = {'time': datetime.now(timezone.utc).isoformat(), 'event': event}
        record.update({k: v for k, v in fields.items() if k in self.FIELDS})
        with self.path.open('a', encoding='utf-8') as stream:
            stream.write(json.dumps(record, ensure_ascii=False) + '\n')
        self.state.update(record)
        write_json(STATE / 'status.json', self.state)
        print('[Gemini launcher]', event, ' '.join(f'{k}={v}' for k, v in fields.items() if k in self.FIELDS), flush=True)


def no_links(folder):
    """Reject junctions/symlinks instead of copying a path outside the installation."""
    for base, dirs, files in os.walk(folder, followlinks=False):
        for path in [Path(base), *(Path(base) / n for n in dirs + files)]:
            if path.is_symlink() or getattr(path, 'is_junction', lambda: False)():
                raise LaunchError('linked_installation_path')


def identify(source):
    if source.parent != ROOT or not source.name.startswith('app-'):
        raise LaunchError('source_must_be_workspace_app_directory')
    no_links(source)
    info = dict(line.split('=', 1) for line in (source / 'GEMINI_BUILD_INFO.txt').read_text().splitlines() if '=' in line)
    manifest = json.loads((HERE / 'adapters.json').read_text(encoding='utf-8'))
    version = info.get('version')
    adapter = manifest['adapters'].get(version)
    if not adapter or source.name != 'app-' + version or info.get('arch') != adapter['arch']:
        raise LaunchError('unsupported_build')
    for name, expected in adapter['source'].items():
        if digest(source / name) != expected:
            raise LaunchError('source_hash_mismatch')
    return version, adapter


def find_source(requested):
    if requested:
        return (ROOT / requested).absolute()
    choices = []
    for path in ROOT.glob('app-*'):
        match = re.fullmatch(r'app-(\d+)\.(\d+)\.(\d+)', path.name)
        if match and path.is_dir():
            choices.append((tuple(map(int, match.groups())), path))
    if not choices:
        raise LaunchError('application_not_found')
    # Never silently patch an older installation when a newer unknown build exists.
    return max(choices, key=lambda item: item[0])[1]


def validate_copy(source, destination, adapter):
    no_links(destination)
    original_files = {p.relative_to(source) for p in source.rglob('*') if p.is_file()}
    copied_files = {p.relative_to(destination) for p in destination.rglob('*') if p.is_file()}
    if original_files != copied_files:
        raise LaunchError('copy_file_set_mismatch')
    for name in original_files:
        key = name.as_posix()
        expected = adapter['patched'].get(key)
        if digest(destination / name) != (expected or digest(source / name)):
            raise LaunchError('copy_hash_mismatch')


def prepare(source, version, adapter, journal):
    destination = HERE / ('app-' + version)
    if destination.exists():
        validate_copy(source, destination, adapter)
        journal.event('copy_verified', version=version, phase='prepared', result='reused')
        return destination
    stage = HERE / ('.staging-' + uuid.uuid4().hex)
    journal.event('copy_building', version=version, phase='preparing')
    try:
        spec = importlib.util.spec_from_file_location('debug_builder', ROOT / 'oxygen_protocol/scripts/prepare_windows_debug.py')
        builder = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(builder)
        builder.SOURCE, builder.DEST = source, stage
        builder.main()
        validate_copy(source, stage, adapter)
        # No overwrite: a failed or concurrent build must never replace another copy.
        stage.rename(destination)
    except Exception:
        if stage.exists():
            shutil.rmtree(stage)
        raise
    journal.event('copy_created', version=version, phase='prepared', result='verified')
    return destination


def powershell(script):
    command = shutil.which('pwsh') or shutil.which('powershell')
    if not command:
        raise LaunchError('powershell_missing')
    result = subprocess.run([command, '-NoProfile', '-NonInteractive', '-Command', script],
                            capture_output=True, text=True, encoding='utf-8', timeout=15,
                            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    if result.returncode:
        raise LaunchError('listener_inspection_failed')
    try:
        return json.loads(result.stdout.strip())
    except ValueError:
        raise LaunchError('listener_inspection_invalid') from None


def listener_owner(destination):
    profile_literal = str(PROFILE).replace("'", "''")
    rows = powershell("$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new(); "
        "$profile='" + profile_literal + "'; "
        "$profilePattern='--user-data-dir=(?:\"'+[regex]::Escape($profile)+'\"|'+[regex]::Escape($profile)+'(?:\\s|$))'; "
        "$rows=@(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object LocalPort -eq 9222 | ForEach-Object { "
        "$p=Get-Process -Id $_.OwningProcess -ErrorAction Stop; "
        "$c=Get-CimInstance Win32_Process -Filter ('ProcessId='+$p.Id) -ErrorAction Stop; "
        "[pscustomobject]@{address=$_.LocalAddress;pid=$_.OwningProcess;exe=$p.Path;profileOk=($c.CommandLine -match $profilePattern)}}); "
        "ConvertTo-Json -InputObject $rows -Compress")
    if not rows:
        return None
    expected = os.path.normcase(str(destination / 'Gemini.exe'))
    if any(row['address'] != '127.0.0.1' or os.path.normcase(row.get('exe') or '') != expected
           or row.get('profileOk') is not True for row in rows):
        raise LaunchError('port_9222_not_owned_by_isolated_copy')
    owners = {row['pid'] for row in rows}
    if len(owners) != 1:
        raise LaunchError('ambiguous_cdp_owner')
    return next(iter(owners))


async def ensure_app(destination, journal):
    owner = await asyncio.to_thread(listener_owner, destination)
    if owner:
        journal.event('app_reused', pid=owner, phase='cdp_ready')
        return owner
    if PROFILE.is_symlink() or getattr(PROFILE, 'is_junction', lambda: False)():
        raise LaunchError('linked_profile_path')
    PROFILE.mkdir(exist_ok=True)
    # Never inherit a shell; do not disable sandbox, web security or approval checks.
    subprocess.Popen([str(destination / 'Gemini.exe'),
                      '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=9222',
                      '--user-data-dir=' + str(PROFILE)], cwd=destination,
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(20):
        await asyncio.sleep(1)
        owner = await asyncio.to_thread(listener_owner, destination)
        if owner:
            journal.event('app_started', pid=owner, phase='cdp_ready')
            return owner
    raise LaunchError('cdp_start_timeout')


async def supervise(destination, journal, seconds):
    import run_auto_allow as loader

    class SafeLog(loader.RunnerLog):
        def status(self, event, **fields):
            if event not in {'sweep', 'discovered'}:
                journal.event('loader_' + event, **fields)

        def error(self, event, exc=None, **fields):
            journal.event('loader_error', reason=event, error_type=type(exc).__name__ if exc else 'none')

    class CheckedRunner(loader.Runner):
        async def _sweep(self):
            if await asyncio.to_thread(listener_owner, destination) != owner:
                raise LaunchError('cdp_owner_changed')
            await super()._sweep()
            states = []
            for session in self.sessions.values():
                if not getattr(session, '_launcher_initialized', False):
                    # A helper orphaned by a previous forced termination must not
                    # silently retain auto mode when this launcher starts.
                    await session.call('Runtime.evaluate', {
                        'expression': 'window.__geminiAutoAllowV1?.dispose?.();\n' + self.script,
                        'silent': True})
                    session._launcher_initialized = True
                result = await session.call('Runtime.evaluate', {
                    'expression': "(()=>({mode:window.__geminiAutoAllowV1?.mode||'missing',panel:!!document.getElementById('gemini-auto-allow-control-v1'),models:document.querySelectorAll('[data-test-id=\"bard-mode-menu-button\"]').length,cards:document.querySelectorAll('remy-confirmation-card-v2').length}))()",
                    'returnByValue': True, 'silent': True})
                value = result.get('result', {}).get('value', {})
                safe = {'mode': value.get('mode') if value.get('mode') in {'auto', 'manual', 'missing'} else 'unknown',
                        'panel': value.get('panel') is True,
                        'models': min(value.get('models', 0), 100), 'cards': min(value.get('cards', 0), 10000)}
                states.append(safe)
            signature = json.dumps(states, sort_keys=True)
            if signature != getattr(self, '_last_state', None):
                self._last_state = signature
                journal.event('adaptation', phase='running' if states else 'waiting_for_page', attached=len(states),
                              result='ready' if any(s['panel'] for s in states) else 'waiting_for_model')
                for state in states:
                    journal.event('page_state', **state)

    guard = loader.acquire_guard()
    if guard is None:
        raise LaunchError('loader_already_running_close_old_loader_first')
    runner = None
    try:
        owner = await ensure_app(destination, journal)
        runner = CheckedRunner(loader.load_script(), SafeLog(), once=False)
        print('Keep this window open. Ctrl+C stops the helper; the isolated Gemini stays open.', flush=True)
        if seconds:
            asyncio.get_running_loop().call_later(seconds, runner._request_stop)
        await runner.run()
    finally:
        if runner and runner.sessions:
            await runner.shutdown()
        guard.close()
        journal.event('helper_stopped', phase='stopped', result='manual_or_removed',
                      mode='manual', panel=False, attached=0)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', help='workspace-relative application directory; default newest app-*')
    parser.add_argument('--check', action='store_true', help='validate existing files only; no app launch')
    parser.add_argument('--prepare', action='store_true', help='prepare/verify isolated copy without launching')
    parser.add_argument('--verify-seconds', type=int, default=0, help='bounded launch verification then unload helper')
    args = parser.parse_args(argv)
    journal = None
    lock = None
    try:
        if sys.platform != 'win32':
            raise LaunchError('windows_required')
        if args.verify_seconds < 0 or (args.check and args.prepare):
            raise LaunchError('invalid_arguments')
        # Inter-process lock covers patching, status updates and runtime.
        import msvcrt
        STATE.mkdir(exist_ok=True)
        lock = (STATE / 'launcher.lock').open('a+b')
        if lock.tell() == 0:
            lock.write(b'0'); lock.flush()
        lock.seek(0)
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            raise LaunchError('launcher_already_running') from None
        journal = Journal()
        source = find_source(args.source)
        version, adapter = identify(source)
        journal.event('source_verified', version=version, phase='verified')
        destination = HERE / ('app-' + version)
        if args.check:
            if destination.exists():
                validate_copy(source, destination, adapter)
            journal.event('check_complete', result='copy_verified' if destination.exists() else 'copy_not_created')
            return 0
        destination = prepare(source, version, adapter, journal)
        if args.prepare:
            return 0
        asyncio.run(supervise(destination, journal, args.verify_seconds))
        return 0
    except KeyboardInterrupt:
        if journal:
            journal.event('interrupted', phase='stopped')
        return 0
    except Exception as exc:
        reason = str(exc) if isinstance(exc, LaunchError) else 'unexpected_failure'
        if journal:
            journal.event('failed', phase='failed', reason=reason, error_type=type(exc).__name__)
        else:
            print('[Gemini launcher] failed reason=' + reason, flush=True)
        print('See windows_debug/state/status.json. Original application was not modified.', flush=True)
        return 1
    finally:
        if lock:
            lock.close()


if __name__ == '__main__':
    raise SystemExit(main())
