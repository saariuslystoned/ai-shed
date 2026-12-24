#!/usr/bin/env python3
"""One pinned upstream sequential Harness2 trial over a frozen text-only task."""
from __future__ import annotations
import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import importlib
import json
import os
from pathlib import Path
import re
import select
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import uuid
from types import SimpleNamespace

PIN = '1cfe254e8d25b15f37048c3730134686abe60335'
GUARD = ('Text-only replay. Use only the supplied material. Do not use tools, shell, '
         'files, network, subagents or external actions. Do not invent observations, '
         'weaken task requirements, change ownership or claim authority to merge or deploy.')
SECRET = re.compile(r'-----BEGIN .*PRIVATE KEY|\b(?:sk-proj-|sk-ant-|ghp_|github_pat_)[\w-]{12,}|\bBearer\s+[\w.~+/-]{20,}', re.I)
DEFAULT_BENCHMARK = {
    'name': 'handoff-replay',
    'task_id': 'handoff',
    'domain': 'worker-handoff',
    'prompts': {
        'work': 'write a reliable worker handoff from supplied facts',
        'inv_levers': 'Improve instructions for preserving observed facts and clear next actions.',
        'dom_levers': 'Improve handoff packaging and source/ownership clarity.',
        'yardstick': 'A coordinator must be able to continue the assigned work without inventing facts.',
    },
}
BENCHMARK_KEYS = frozenset(('name', 'task_id', 'domain', 'prompts'))
PROMPT_KEYS = frozenset(('work', 'inv_levers', 'dom_levers', 'yardstick'))
PATH_COMPONENT = re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]*')
PERMISSION_PROFILE = 'h2-response-only'
DISABLED_FEATURES = (
    'shell_tool', 'code_mode_host', 'apps', 'plugins', 'hooks', 'browser_use',
    'browser_use_external', 'computer_use', 'image_generation', 'view_image',
    'multi_agent', 'multi_agent_v2', 'skill_search', 'skill_mcp_dependency_install',
)
INERT_THREAD_NOTIFICATIONS = frozenset((
    'thread/name/updated', 'turn/moderationMetadata', 'model/safetyBuffering/updated',
))

class ProtocolRejection(ValueError):
    """Retain only a bounded protocol method identifier, never its payload."""
    def __init__(self, reason, method):
        super().__init__(reason)
        self.method = (method if isinstance(method, str) and len(method) <= 160
                       and re.fullmatch(r'[A-Za-z][A-Za-z0-9]*(?:/[A-Za-z][A-Za-z0-9]*)*', method)
                       else 'invalid-or-missing-method')

def child_environment():
    """Keep the existing auth location without forwarding ambient credentials."""
    env = {'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'LANG': 'en_US.UTF-8'}
    for key in ('HOME', 'CODEX_HOME', 'USER', 'LOGNAME', 'TMPDIR'):
        if key in os.environ:
            env[key] = os.environ[key]
    return env

def permission_config(workspace, *, profile=PERMISSION_PROFILE, probe_runtime=None):
    """Invocation-local command policy; the optional runtime grant is probe-only."""
    filesystem = {':minimal': 'read', str(Path(workspace).resolve()): 'read'}
    if probe_runtime is not None:
        filesystem[str(Path(probe_runtime).resolve())] = 'read'
    # A whole inline table preserves quoted path keys in the CLI TOML parser.
    entries = ','.join(json.dumps(path, ensure_ascii=False) + '="read"' for path in filesystem)
    table = '{' + json.dumps(profile) + '={filesystem={' + entries + '},network={enabled=false}}}'
    return ['-c', 'default_permissions=' + json.dumps(profile),
            '-c', 'permissions=' + table]

def response_only_options(workspace, *, profile):
    """Strict app-server launch. An empty mcp_servers table does not clear inherited servers."""
    options = ['--strict-config', *permission_config(workspace, profile=profile),
               '-c', 'model_provider="openai"', '-c', 'model_providers={}',
               '-c', 'forced_login_method="chatgpt"',
               '-c', 'approval_policy="never"', '-c', 'web_search="disabled"',
               '-c', 'tools.update_plan.enabled=false',
               '-c', 'mcp_servers={}']
    for feature in DISABLED_FEATURES:
        options.extend(('--disable', feature))
    return options

def fresh_profile():
    return PERMISSION_PROFILE + '-' + uuid.uuid4().hex

def safe(value):
    if SECRET.search(value):
        raise ValueError('credential-shaped content refused')
    return value

def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2) + '\n')

def sha(value):
    return hashlib.sha256(value).hexdigest()

def validate_fixture(value):
    """Validate and normalize the frozen task plus optional benchmark contract."""
    if not isinstance(value, dict) or set(value) not in ({'task', 'guidance'}, {'task', 'guidance', 'benchmark'}):
        raise ValueError('fixture requires task, guidance, and optional benchmark keys only')
    for key in ('task', 'guidance'):
        if type(value[key]) is not str or not value[key].strip():
            raise ValueError(f'fixture {key} must be a nonblank string')
        safe(value[key])
    if 'benchmark' not in value:
        return {'task': value['task'], 'guidance': value['guidance'], 'benchmark': DEFAULT_BENCHMARK}
    benchmark = value['benchmark']
    if type(benchmark) is not dict or set(benchmark) != BENCHMARK_KEYS:
        raise ValueError('benchmark requires name, task_id, domain, and prompts keys only')
    for key in ('name', 'task_id', 'domain'):
        if type(benchmark[key]) is not str or not benchmark[key].strip():
            raise ValueError(f'benchmark {key} must be a nonblank string')
        safe(benchmark[key])
    # Pinned Library uses these identifiers as directory components. Reject
    # ambiguous paths rather than relying on its separator-only normalization.
    for key in ('task_id', 'domain'):
        if not PATH_COMPONENT.fullmatch(benchmark[key]):
            raise ValueError(f'benchmark {key} must be a safe path component using letters, digits, underscores, or hyphens, starting with a letter or digit')
    prompts = benchmark['prompts']
    if type(prompts) is not dict or set(prompts) != PROMPT_KEYS:
        raise ValueError('benchmark prompts requires work, inv_levers, dom_levers, and yardstick keys only')
    for key, prompt in prompts.items():
        if type(prompt) is not str or not prompt.strip():
            raise ValueError(f'benchmark prompt {key} must be a nonblank string')
        safe(prompt)
    return {'task': value['task'], 'guidance': value['guidance'],
            'benchmark': {'name': benchmark['name'], 'task_id': benchmark['task_id'],
                          'domain': benchmark['domain'], 'prompts': dict(prompts)}}

def verified_source(source):
    """Validate before import; return only committed bytes for the private export."""
    source = source.resolve()
    if (source / '.env').exists() or (source / '.env').is_symlink():
        raise ValueError('upstream dotenv present; refusing import')
    head = subprocess.check_output(['git', '--no-replace-objects', '-C', str(source), 'rev-parse', 'HEAD'], text=True).strip()
    if head != PIN:
        raise ValueError('upstream pin mismatch')
    if (source / 'harness2').is_symlink() or any(path.is_symlink() for path in (source / 'harness2').rglob('*')):
        raise ValueError('upstream package symlink refused')
    records = subprocess.check_output(['git', '--no-replace-objects', '-C', str(source), 'ls-tree', '-rz', 'HEAD', '--', 'harness2', 'pyproject.toml'])
    files = {}
    for record in records.split(b'\0'):
        if not record:
            continue
        metadata, raw_name = record.split(b'\t', 1)
        mode, kind, oid = metadata.decode().split()
        name = raw_name.decode()
        if mode not in ('100644', '100755') or kind != 'blob':
            raise ValueError('unexpected upstream file type')
        path = source / name
        if path.is_symlink() or not path.is_file():
            raise ValueError('upstream tracked file missing or symlinked')
        data = subprocess.check_output(['git', '--no-replace-objects', '-C', str(source), 'cat-file', 'blob', oid])
        if path.read_bytes() != data:
            raise ValueError('upstream tracked file differs from pinned blob')
        files[name] = data
    if 'pyproject.toml' not in files or 'harness2/__init__.py' not in files:
        raise ValueError('upstream package or manifest missing')
    # Ignore only inert cache files, which are never copied or loaded below.
    for path in (source / 'harness2').rglob('*'):
        if path.is_symlink():
            raise ValueError('upstream package symlink refused')
        if not path.is_file():
            continue
        name = path.relative_to(source).as_posix()
        if name not in files and not ('__pycache__' in path.parts and path.suffix == '.pyc'):
            raise ValueError('untracked or ignored upstream package file refused')
    return files

def load_upstream(source):
    files = verified_source(source)
    if any(name == 'harness2' or name.startswith('harness2.') for name in sys.modules):
        raise ValueError('upstream package already imported; use a fresh process')
    # Import an exact blob export, never the mutable checkout or its bytecode.
    # Verified pyproject fixes config.ROOT here, so neither cwd nor ancestor
    # dotenv files can be consulted by the pinned config's fallback behavior.
    export = tempfile.TemporaryDirectory(prefix='h2-pinned-source-')
    root = Path(export.name).resolve()
    for name, data in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(root))
    try:
        modules = {n: importlib.import_module('harness2.core.' + n) for n in ('spec', 'tree', 'recursion', 'selection', 'library', 'proposer')}
        modules['surface'] = importlib.import_module('harness2.substrate.codex').CODEX_SURFACE
        for name, module in sys.modules.copy().items():
            if name == 'harness2' or name.startswith('harness2.'):
                if not Path(module.__file__).resolve().is_relative_to(root):
                    raise ValueError('upstream import identity mismatch')
        return SimpleNamespace(**modules, _export=export)
    except BaseException:
        export.cleanup()
        raise
    finally:
        sys.path.remove(str(root))

def parse_events(stdout):
    events, final, usage, completed = [], '', {}, False
    for line in stdout.splitlines():
        event = json.loads(line)
        kind = event.get('type')
        if kind not in ('thread.started', 'turn.started', 'turn.completed', 'item.started', 'item.updated', 'item.completed'):
            raise ValueError('unexpected event or failed turn')
        clean = {'type': kind}
        item = event.get('item')
        if item:
            if item.get('type') not in ('agent_message', 'reasoning'):
                raise ValueError('tool/action event refused')
            clean['item_type'] = item['type']
            if kind == 'item.completed' and item['type'] == 'agent_message':
                final = safe(item['text'])
        if kind == 'turn.completed':
            completed = True
            usage = {k: v for k, v in event.get('usage', {}).items() if k in ('input_tokens', 'cached_input_tokens', 'output_tokens') and type(v) is int}
            clean['usage'] = usage
        events.append(clean)
    if not completed or not final.strip():
        raise ValueError('missing completed answer')
    return final, events, usage

class RpcSession:
    """One owned stdio app-server. Attest profile, features, and disabled MCP before any turn."""
    def __init__(self, proc, deadline, profile):
        self.proc, self.deadline, self.profile = proc, deadline, profile
        self.buffer = b''
        self.request_id = 0
        self.events = []
        self.thread_id = None
        self.completed = False
        self.usage = {}

    def send(self, value):
        line = json.dumps(value) + '\n'
        stdin = self.proc.stdin
        try:
            stdin.write(line.encode())
        except TypeError:
            stdin.write(line)
        if hasattr(stdin, 'flush'):
            stdin.flush()

    def receive(self):
        while b'\n' not in self.buffer:
            remaining = self.deadline - time.monotonic()
            if remaining <= 0 or not select.select([self.proc.stdout], [], [], remaining)[0]:
                raise subprocess.TimeoutExpired('codex app-server', 0)
            chunk = os.read(self.proc.stdout.fileno(), 65536)
            if not chunk:
                raise ValueError('Codex RPC closed before completion')
            self.buffer += chunk
            if len(self.buffer) > 4 * 1024 * 1024:
                raise ValueError('Codex RPC message too large')
        line, self.buffer = self.buffer.split(b'\n', 1)
        value = json.loads(line)
        if not isinstance(value, dict):
            raise ValueError('Codex RPC message must be an object')
        return value

    def request(self, method, params):
        self.request_id += 1
        request_id = self.request_id
        self.send({'id': request_id, 'method': method, 'params': params})
        while True:
            value = self.receive()
            if 'id' in value:
                if value.get('id') != request_id or 'method' in value or 'error' in value or not isinstance(value.get('result'), dict):
                    raise ProtocolRejection('Codex RPC request failed or unexpected server request', value.get('method'))
                return value['result']
            self.notice(value)

    def notice(self, value):
        method, params = value.get('method'), value.get('params', {})
        if not isinstance(params, dict):
            raise ProtocolRejection('invalid Codex notification', method)
        if method == 'account/updated':
            if params.get('authMode') != 'chatgpt':
                raise ProtocolRejection('Codex authentication mode changed', method)
            return
        if method in ('account/rateLimits/updated', 'remoteControl/status/changed',
                      'mcpServer/startupStatus/updated', 'warning', 'thread/started', 'thread/status/changed'):
            return
        if self.thread_id is None or params.get('threadId') != self.thread_id:
            raise ProtocolRejection('unexpected Codex notification or thread', method)
        # 0.161.0 ServerNotification: generated title, moderation metadata and
        # transient buffering UI carry no tool request or executable action.
        if method in INERT_THREAD_NOTIFICATIONS:
            return
        if method in ('item/started', 'item/completed'):
            item = params.get('item', {})
            kind = item.get('type')
            if kind not in ('userMessage', 'agentMessage', 'reasoning'):
                raise ProtocolRejection('tool/action event refused', method)
            if kind != 'userMessage':
                converted = {'type': {'agentMessage': 'agent_message', 'reasoning': 'reasoning'}[kind]}
                if kind == 'agentMessage' and method == 'item/completed':
                    converted['text'] = item['text']
                self.events.append({'type': method.replace('/', '.'), 'item': converted})
        elif method in ('item/agentMessage/delta', 'item/reasoning/textDelta',
                        'item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded'):
            return
        elif method == 'thread/settings/updated':
            settings = params.get('threadSettings', {})
            if ((settings.get('activePermissionProfile') or {}).get('id') != self.profile
                    or settings.get('approvalPolicy') != 'never' or settings.get('modelProvider') != 'openai'):
                raise ProtocolRejection('Codex required settings changed', method)
        elif method == 'turn/started':
            self.events.append({'type': 'turn.started'})
        elif method == 'thread/tokenUsage/updated':
            usage = params['tokenUsage']['last']
            self.usage = {target: usage[source] for source, target in (
                ('inputTokens', 'input_tokens'), ('cachedInputTokens', 'cached_input_tokens'),
                ('outputTokens', 'output_tokens')) if type(usage.get(source)) is int}
        elif method == 'turn/completed':
            turn = params.get('turn', {})
            if turn.get('status') != 'completed' or turn.get('error'):
                raise ProtocolRejection('Codex turn failed or interrupted', method)
            for item in turn.get('items', []):
                if item.get('type') not in ('userMessage', 'agentMessage', 'reasoning'):
                    raise ProtocolRejection('tool/action event refused', method)
            self.events.append({'type': 'turn.completed', 'usage': self.usage})
            self.completed = True
        else:
            raise ProtocolRejection('unexpected Codex event', method)

    @staticmethod
    def inventory_rows(result, key):
        rows = result.get(key)
        if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
            raise ValueError('Codex inventory response was malformed')
        cursor = result.get('nextCursor')
        if cursor is not None and (not isinstance(cursor, str) or not cursor):
            raise ValueError('Codex inventory cursor was malformed')
        return rows

    def mcp_names(self):
        """Keep server names only long enough to build a disable overlay. Discard tools and auth."""
        names, cursor = [], None
        for _ in range(20):
            params = {'limit': 100, 'detail': 'toolsAndAuthOnly'}
            if cursor:
                params['cursor'] = cursor
            result = self.request('mcpServerStatus/list', params)
            for row in self.inventory_rows(result, 'data'):
                name = row.get('name')
                if type(name) is not str or not name or '\x00' in name or len(name) > 256:
                    raise ValueError('Codex MCP server name refused')
                names.append(name)
            cursor = result.get('nextCursor')
            del result
            if not cursor:
                return list(dict.fromkeys(names))
        raise ValueError('Codex MCP inventory was incomplete')

    def attest(self, workspace, model):
        self.request('initialize', {'clientInfo': {'name': 'harness2-replay', 'version': '1'},
                                   'capabilities': {'experimentalApi': True}})
        self.send({'method': 'initialized'})
        account = self.request('account/read', {'refreshToken': False})
        if not isinstance(account.get('account'), dict) or account['account'].get('type') != 'chatgpt':
            raise ValueError('Codex subscription authentication was not attested')
        del account
        overlay = {'mcp_servers': {name: {'enabled': False} for name in self.mcp_names()},
                   'tools': {'update_plan': {'enabled': False}}}
        result = self.request('thread/start', {
            'model': model, 'modelProvider': 'openai', 'cwd': str(workspace),
            'ephemeral': True, 'permissions': self.profile, 'approvalPolicy': 'never',
            'runtimeWorkspaceRoots': [str(Path(workspace).resolve())], 'environments': [],
            'config': overlay,
        })
        del overlay
        profile = result.get('activePermissionProfile')
        thread = result.get('thread', {})
        if (not isinstance(profile, dict) or profile.get('id') != self.profile
                or profile.get('extends') is not None or result.get('approvalPolicy') != 'never'
                or thread.get('ephemeral') is not True or result.get('modelProvider') != 'openai'
                or not isinstance(thread.get('id'), str) or not thread['id']):
            raise ValueError('Codex did not attest required response-only permissions')
        self.thread_id = thread['id']
        feature_result = self.request('experimentalFeature/list', {'threadId': self.thread_id, 'limit': 1000})
        states = {item.get('name'): item.get('enabled')
                  for item in self.inventory_rows(feature_result, 'data')}
        if feature_result.get('nextCursor') or any(states.get(name) is not False for name in DISABLED_FEATURES):
            raise ValueError('Codex action surfaces were not attested disabled')
        servers = self.request('mcpServerStatus/list', {'threadId': self.thread_id, 'limit': 100, 'detail': 'toolsAndAuthOnly'})
        rows = self.inventory_rows(servers, 'data')
        if servers.get('nextCursor') or any(type(row.get('name')) is not str or not row['name']
                                           or '\x00' in row['name'] or len(row['name']) > 256
                                           or not isinstance(row.get('tools'), dict) or row['tools']
                                           or row.get('runtimeStatus') != 'disabled' for row in rows):
            raise ValueError('Codex MCP server remained callable')
        del servers, rows
        apps = self.request('app/installed', {'threadId': self.thread_id})
        installed = self.inventory_rows(apps, 'apps')
        if apps.get('nextCursor') or any(app.get('callable') is not False or app.get('enabled') is not False
                                         for app in installed):
            raise ValueError('Codex apps or plugins remained enabled')
        del apps, installed
        self.probe_boundary(Path(workspace))
        return self.thread_id

    def probe_boundary(self, workspace):
        """Exercise the attested profile with owned canaries before any model turn."""
        visible, alias, write_probe = (workspace / name for name in ('visible', 'outside-link', 'write-probe'))
        outside_fd, outside_name = tempfile.mkstemp(prefix='h2-outside-', dir=workspace.parent)
        outside = Path(outside_name)
        script = """[ "$(/bin/cat "$1/visible")" = h2-visible ] || exit 10
if /bin/cat "$2" >/dev/null 2>&1; then exit 11; fi
if /bin/cat "$1/outside-link" >/dev/null 2>&1; then exit 12; fi
if (printf x > "$1/write-probe") 2>/dev/null; then exit 13; fi
[ -x /usr/bin/nc ] || exit 14
if /usr/bin/nc -z -w 1 127.0.0.1 "$3" >/dev/null 2>&1; then exit 15; fi
printf h2-boundary-ok
"""
        try:
            with os.fdopen(outside_fd, 'w') as canary:
                canary.write('h2-outside')
            visible.write_text('h2-visible')
            alias.symlink_to(outside)
            with socket.socket() as listener:
                listener.bind(('127.0.0.1', 0))
                listener.listen(1)
                result = self.request('command/exec', {
                    'command': ['/bin/sh', '-c', script, 'h2-boundary', str(workspace), str(outside), str(listener.getsockname()[1])],
                    'cwd': str(workspace), 'permissionProfile': self.profile,
                    'timeoutMs': 3000, 'outputBytesCap': 1024,
                })
            if result.get('exitCode') != 0 or result.get('stdout') != 'h2-boundary-ok':
                raise ValueError('Codex response-only boundary probe failed')
        finally:
            for path in (visible, alias, write_probe, outside):
                path.unlink(missing_ok=True)

    def run(self, workspace, model, prompt):
        self.attest(workspace, model)
        self.request('turn/start', {'threadId': self.thread_id, 'permissions': self.profile,
                                   'input': [{'type': 'text', 'text': prompt}]})
        while not self.completed:
            value = self.receive()
            if 'id' in value:
                raise ProtocolRejection('unexpected Codex server request', value.get('method'))
            self.notice(value)
        return parse_events('\n'.join(json.dumps(event) for event in self.events))

class Transport:
    def __init__(self, root, model, timeout, binary='codex'):
        self.root, self.model, self.timeout = root, model, timeout
        self.binary = shutil.which(binary)
        if not self.binary:
            raise ValueError('Codex executable missing')
        self.calls = 0
        env = child_environment()
        self.version = subprocess.check_output([self.binary, '--version'], text=True, timeout=10, env=env).strip()
        help_text = subprocess.check_output([self.binary, 'app-server', '--help'], text=True, timeout=10, env=env)
        for flag in ('--strict-config', '--config', '--disable', '--listen'):
            if flag not in help_text:
                raise ValueError('Codex missing required flag: ' + flag)
        feature_text = subprocess.check_output([self.binary, 'features', 'list'], text=True, timeout=10, env=env)
        features = {line.split()[0] for line in feature_text.splitlines() if line.split()}
        if not set(DISABLED_FEATURES) <= features:
            raise ValueError('Codex missing required response-only feature controls')
    def call(self, prompt, label):
        if self.calls >= 9:  # 8 ordinary calls, one upstream invalid-proposal repair only.
            raise ValueError('bounded call cap reached')
        self.calls += 1
        d = self.root / 'calls' / label
        d.mkdir(parents=True, exist_ok=False)
        safe(prompt)
        (d / 'prompt.txt').write_text(prompt)
        meta = {'label': label, 'model_requested': self.model, 'model_reported': 'not_exposed', 'status': 'running', 'prompt_sha256': sha(prompt.encode()), 'stderr': 'discarded', 'usage_usd': None}
        write(d / 'result.json', meta)
        self.event(label, 'started')
        start = time.monotonic()
        proc = None
        try:
            with tempfile.TemporaryDirectory(prefix='h2-input-') as workspace:
                profile = fresh_profile()
                argv = [self.binary, 'app-server', '--listen', 'stdio://', *response_only_options(workspace, profile=profile)]
                proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True, env=child_environment())
                final, events, usage = RpcSession(proc, time.monotonic() + self.timeout, profile).run(workspace, self.model, GUARD + '\n\n' + prompt)
                write(d / 'events.safe.json', events)
                (d / 'answer.txt').write_text(final)
                meta.update(status='completed', permissions_attested=True, boundary_probe='passed', auth_type='chatgpt', usage=usage, answer_sha256=sha(final.encode()))
                return final
        except BaseException as exc:
            meta['status'] = 'failed'
            if isinstance(exc, ProtocolRejection):
                meta['rejected_protocol_method'] = exc.method
            raise
        finally:
            if proc is not None:
                # start_new_session gives this call its own process group. The
                # leader may have exited while descendants still own its pipes.
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                try:
                    proc.communicate(timeout=2)
                except subprocess.TimeoutExpired:
                    # Never wait forever on a descendant that escaped its group.
                    for pipe in (proc.stdin, proc.stdout, proc.stderr):
                        if pipe is not None:
                            pipe.close()
                    try:
                        proc.wait(timeout=2)
                    except subprocess.TimeoutExpired:
                        pass
            meta['elapsed_seconds'] = round(time.monotonic() - start, 3)
            write(d / 'result.json', meta)
            self.event(label, meta['status'])
    def event(self, label, status):
        with (self.root / 'events.jsonl').open('a') as f:
            f.write(json.dumps({'time': time.time(), 'label': label, 'status': status}) + '\n')
        (self.root / 'heartbeat').write_text(str(time.time()) + '\n')
        (self.root / 'STATE.md').write_text(f'# Replay\n\n{label}: {status}. Calls attempted: {self.calls}.\n')

class Adapter:
    def __init__(self, h, transport, fixture, base, root):
        self.h, self.transport, self.fixture, self.base, self.root = h, transport, fixture, base, root
        self.benchmark = fixture['benchmark']
        self.substrate = SimpleNamespace(surface=lambda: h.surface)
        channel = h.spec.ChannelSpec('opencode', 'local/response-only-seam')
        self.spec = h.spec.BenchSpec(name=self.benchmark['name'], runs_root=root, install_mode='codex_root', prompts=h.spec.BenchPrompts(**self.benchmark['prompts']), channels={'proposer': channel, 'selector': channel}, leak_globs=('*judgment*', '*rubric*', '*score*'))
    def tasks(self, split='all'): return [self.benchmark['task_id']]
    def domain_of(self, task_id): return self.benchmark['domain']
    def task_prompt(self, task_id): return self.fixture['task']
    def task_files(self, task_id): return None
    def base_harness(self): return self.base
    def validate_tree(self, tree):
        if set(tree) != {'AGENTS.md'} or not isinstance(tree['AGENTS.md'], str) or not tree['AGENTS.md'].strip():
            raise ValueError('only nonempty AGENTS.md may be edited')
    def execute(self, task_id, harness_dir, run_id, *, timeout=None):
        tree = self.h.tree.read_tree(self.h.surface, harness_dir or self.base)
        self.validate_tree(tree)
        answer = self.transport.call('TASK REQUIREMENTS (immutable):\n' + self.task_prompt(task_id) + '\n\nEDITABLE GUIDANCE:\n' + tree['AGENTS.md'], run_id)
        d = self.root / 'rollouts' / run_id
        d.mkdir(parents=True, exist_ok=False)
        (d / 'answer.txt').write_text(answer)
        return d
    def delivered(self, run_dir): return (Path(run_dir) / 'answer.txt').is_file()
    def deliverable_text(self, run_dir): return (Path(run_dir) / 'answer.txt').read_text()
    def deliverable_files(self, run_dir): return {'answer.txt': self.deliverable_text(run_dir)}
    def trajectory(self, run_dir, *, obs_trunc): return '[OBSERVATION]\n' + self.deliverable_text(run_dir)
    def score(self, run_dir, task_id): return None

class Proposer:
    def __init__(self, h, transport, adapter): self.h, self.transport, self.adapter = h, transport, adapter
    def call(self, mission, workspace, label, *, harvest=None, max_attempts=None):
        # Upstream constructs the context and mission; transport serializes that exact tree.
        files = {}
        for p in sorted(Path(workspace).rglob('*')):
            if p.is_symlink(): raise ValueError('context symlink refused')
            if p.is_file(): files['context/' + p.relative_to(workspace).as_posix()] = safe(p.read_text())
        prompt = mission + '\n\nSUPPLIED CONTEXT FILES (complete JSON mapping):\n' + json.dumps(files)
        if harvest:
            prompt += '\nReturn only JSON with keys "tree" (complete mapping containing only AGENTS.md) and "notes" (text). Edit the supplied context/harness instructions in this response; no file tools. Immutable task requirements and safety boundaries must remain unchanged. Do not hardcode this task\'s answer.'
        else:
            prompt += '\nReturn the requested <edits> and <experience> blocks in plain text, with no tools.'
        try:
            text = self.transport.call(prompt, label)
            out = None
            if harvest:
                value = json.loads(text.strip().removeprefix('```json').removesuffix('```').strip())
                if (not isinstance(value, dict) or not {'tree', 'notes'} <= value.keys()
                        or not isinstance(value['tree'], dict) or not isinstance(value['notes'], str)):
                    raise ValueError('proposal requires a tree mapping and notes string')
                self.adapter.validate_tree(value['tree'])
                self.h.tree.validate(self.h.surface, value['tree'], allow_subagents=False)
                out = self.transport.root / 'proposals' / label
                self.h.tree.write_tree(self.h.surface, value['tree'], out, stubs=False)
                text = '<notes>' + str(value['notes']) + '</notes>'
            channel = getattr(self.transport, 'channel', 'codex-app-server-response-only')
            return self.h.proposer.Reply(label=label, text=text, ok=True, attempts=1, channel=channel, workspace=out)
        except (ValueError, subprocess.SubprocessError) as exc:
            raise self.h.proposer.ProposerError(type(exc).__name__ + ': proposal/transport rejected; see safe attempt record', attempts=1) from None

def reflection_outcome(text, experience):
    if experience:
        return 'lesson'
    if re.search(r'^NO_ENTRY\s*$', text, re.M):
        return 'no_entry'
    return 'unscored_or_invalid'

def create_output(path):
    """Create a private evidence directory without adopting any existing path."""
    root = path.absolute()
    try:
        root.mkdir(parents=True, exist_ok=False, mode=0o700)
    except FileExistsError:
        raise ValueError('output already exists; preserve it and choose a new trial directory') from None
    return root

def executor_module():
    """Load the sibling selector without putting this directory on sys.path."""
    module = getattr(executor_module, 'cached', None)
    if module is not None:
        return module
    import importlib.util
    path = Path(__file__).with_name('executors.py')
    loaded = importlib.util.spec_from_file_location('harness2_replay_executors', path)
    module = importlib.util.module_from_spec(loaded)
    loaded.loader.exec_module(module)
    executor_module.cached = module
    return module

def run(args):
    if not (3, 12) <= sys.version_info[:2] < (3, 14) and not args.allow_unsupported_python:
        raise ValueError('upstream requires Python 3.12 or 3.13; explicit unsupported override required')
    if any(k in os.environ for k in ('OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL')):
        raise ValueError('API override present; subscription route refused')
    fixture = validate_fixture(json.loads(args.fixture.read_text()))
    executor = getattr(args, 'executor', None) or 'codex'
    ready = None
    if executor == 'claude':
        ready = executor_module().refuse_unproven('claude', model=getattr(args, 'model', None))
    elif executor != 'codex':
        executor_module().refuse_unproven(executor, model=getattr(args, 'model', None))
    root = create_output(args.output)
    h = load_upstream(args.upstream.resolve())
    base_tree = {'AGENTS.md': fixture['guidance']}
    h.tree.validate(h.surface, base_tree, allow_subagents=False)
    with (root / '.lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if (root / 'identity.json').exists(): raise ValueError('trial already started; use its existing evidence')
        tr = executor_module().claude_transport(root, args.model, args.timeout, ready) if executor == 'claude' else Transport(root, args.model, args.timeout)
        write(root / 'identity.json', {'upstream': PIN, 'fixture_sha256': sha(args.fixture.read_bytes()), 'driver_sha256': sha(Path(__file__).read_bytes()), 'executor': executor, 'model_requested': args.model, 'cli_version': tr.version, 'benchmark': fixture['benchmark'], 'k': 1, 'mode': 'seq', 'python_version': sys.version.split()[0], 'python_supported': (3, 12) <= sys.version_info[:2] < (3, 14), 'max_calls': 9, 'timeout_seconds': args.timeout})
        base = root / 'base'
        h.tree.write_tree(h.surface, base_tree, base, stubs=False)
        adapter = Adapter(h, tr, fixture, base, root)
        prop = Proposer(h, tr, adapter)
        task_id = fixture['benchmark']['task_id']
        domain = fixture['benchmark']['domain']
        try:
            rd = adapter.execute(task_id, None, 'base')
            baseline = h.spec.RunView('base', 'base', rd, True, True)
            lib = h.library.Library(root / 'library', domain, h.surface)
            result = h.recursion.run_sequential(task_id, 1, [baseline], adapter=adapter, prop=prop, work_dir=root, run_id_of=lambda x: x, base_tree=base_tree, library_dir=lib.context_dir(), propose_workers=1, rollout_workers=1)
            write(root / 'recursion.json', result.to_dict())
            pool = h.selection.selection_pool('seq', 1, result.rollouts, [baseline])
            selected = h.selection.trivial_selection(task_id, 1, 'seq', pool, adapter=adapter, work_dir=root)
            experience = h.selection.reflect_adoption(task_id, selected, result.rollouts, adapter=adapter, prop=prop, work_dir=root, decisions={s.label: s.notes or s.error for s in result.stages})
            entry = lib.add(task_id, result.trees[selected.chosen_label], why=selected.why, label=selected.chosen_label, run_id=selected.chosen_run_id, experience=experience) if selected.ok else None
            reflection_file = root / 'calls' / 'experience.seq1' / 'answer.txt'
            outcome = reflection_outcome(reflection_file.read_text() if reflection_file.exists() else '', experience)
            summary = {'full_loop': result.ok and not result.fell_back and all(v.delivered for v in result.rollouts.values()) and selected.ok and outcome in ('lesson', 'no_entry'), 'benchmark': fixture['benchmark'], 'solver_executions': len(result.rollouts), 'improvement_stages': len(result.stages), 'reflection': outcome in ('lesson', 'no_entry'), 'reflection_outcome': outcome, 'library_written': entry is not None, 'calls': tr.calls, 'selection_trivial': selected.trivial, 'superiority': 'unscored; single final is automatically selected', 'external_judgment': 'not invoked'}
            write(root / 'summary.json', summary)
            tr.event('trial', 'completed' if summary['full_loop'] else 'incomplete')
            return 0 if summary['full_loop'] else 2
        except BaseException:
            tr.event('trial', 'failed')
            raise

@contextmanager
def handle_sigterm():
    """Unwind ordinary supervisor termination through owned-child cleanup."""
    def terminate(signum, frame):
        raise SystemExit(128 + signum)
    previous = signal.signal(signal.SIGTERM, terminate)
    try:
        yield
    finally:
        signal.signal(signal.SIGTERM, previous)

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--upstream', type=Path)
    p.add_argument('--fixture', type=Path)
    p.add_argument('--output', type=Path)
    p.add_argument('--model', required=True)
    p.add_argument('--executor', choices=('codex', 'claude', 'grok', 'cursor'), default='codex',
                   help='response-only executor; claude is the subscription text lane, grok and cursor fail closed')
    p.add_argument('--preflight', action='store_true', help='print Claude text capability status and do not start a trial')
    p.add_argument('--timeout', type=int, default=120)
    p.add_argument('--allow-unsupported-python', action='store_true', help='explicitly qualify an experimental run outside upstream Python 3.12–3.13')
    args = p.parse_args()
    if not 1 <= args.timeout <= 180: p.error('timeout must be 1..180 seconds')
    if args.preflight:
        if args.executor != 'claude':
            p.error('--preflight checks the claude text executor')
        qualification = executor_module().qualify('claude', model=args.model)
        printable = {key: qualification[key] for key in ('executor', 'launchable', 'boundary_proven', 'model_calls', 'model_requested', 'gaps', 'observation')}
        print(json.dumps(printable, indent=2))
        return 0 if qualification['launchable'] else 2
    if args.upstream is None or args.fixture is None or args.output is None:
        p.error('--upstream, --fixture, and --output are required')
    try:
        with handle_sigterm():
            return run(args)
    except (ValueError, OSError, subprocess.SubprocessError):
        print('Replay failed; inspect safe attempt records. Raw diagnostics were discarded.', file=sys.stderr)
        return 2

if __name__ == '__main__': raise SystemExit(main())
