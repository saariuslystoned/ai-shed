#!/usr/bin/env python3
"""Subscription-only Claude text calls with an empty tool and MCP inventory.

Pattern adapted from the visual subscription transport. This module does not
import that tree and does not grant its action tools. Auth status keeps only
method metadata. Each call is one owned process group; cleanup signals that
group even after the leader has exited.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import select
import shlex
import shutil
import signal
import subprocess
import time

SECRET = re.compile(
    r'-----BEGIN .*PRIVATE KEY|\b(?:sk-proj-|sk-ant-|ghp_|github_pat_)[\w-]{12,}|\bBearer\s+[\w.~+/-]{20,}',
    re.I,
)
MODEL_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9._:-]{0,80}')
PLUGIN_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9._+-]{0,80}@[A-Za-z0-9][A-Za-z0-9._+-]{0,80}')
SHORT_TOKEN = re.compile(r'[A-Za-z0-9_-]{1,40}')
CONFIG_PATH = Path(__file__).with_name('claude-text.json')
INVARIANT_FLAGS = frozenset((
    '--print', '--restricted', '--setting-sources', '--disable-slash-commands', '--tools',
    '--strict-mcp-config', '--mcp-config', '--settings', '--permission-mode',
    '--no-session-persistence', '--model',
))
# Claude Code 2.1.283 stream-json system/init always assigns these arrays
# (installed binary constructor; see proof for the GIT_SHA). A missing key is
# not an empty inventory.
MANDATORY_EMPTY_INIT = (
    ('tools', 'INIT_TOOL_ALLOWLIST_MISMATCH'),
    ('mcp_servers', 'MCP_NOT_EMPTY'),
    ('plugins', 'UNEXPECTED_PLUGINS'),
    ('skills', 'UNEXPECTED_SKILLS'),
    ('agents', 'UNEXPECTED_AGENTS'),
    ('slash_commands', 'UNEXPECTED_SLASH_COMMANDS'),
)
# Present only when non-empty, or not an init field. Absence is not attestation.
# plugin_errors and mcp_server_errors are zod-optional and omitted when empty.
# permission_denials belongs to the result frame. hooks is not an init field;
# disableAllHooks at launch is the hook control, and --include-hook-events is
# a separate stream this lane does not enable.
OPTIONAL_EMPTY_IF_PRESENT = (
    ('plugin_errors', 'UNEXPECTED_PLUGIN_ERRORS'),
    ('mcp_server_errors', 'UNEXPECTED_MCP_SERVER_ERRORS'),
    ('permission_denials', 'UNEXPECTED_PERMISSION_DENIALS'),
    ('hooks', 'UNEXPECTED_HOOKS'),
)
# Non-inventory arrays this build may populate on a closed tool session.
NON_INVENTORY_INIT_LISTS = frozenset(('betas', 'capabilities'))
RAW_KEYS = ('input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens')
FRESH_KEYS = ('input_tokens', 'cache_creation_input_tokens', 'output_tokens')
SAFE_EVENTS = frozenset(('system', 'assistant', 'user', 'stream_event', 'result', 'rate_limit_event', 'auth_status'))
ISOLATION_ENV = {
    'CLAUDE_CODE_DISABLE_CLAUDE_MDS': '1',
    'CLAUDE_CODE_DISABLE_AUTO_MEMORY': '1',
    'CLAUDE_CODE_DISABLE_BUNDLED_SKILLS': '1',
    # Non-interactive --print sessions drop built-in agents when this is set.
    # plugin list does not advertise them, and init otherwise names them.
    'CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS': '1',
    'ENABLE_CLAUDEAI_MCP_SERVERS': 'false',
    'ENABLE_TOOL_SEARCH': 'false',
    'MCP_DISCOVERY_CACHE': '0',
}


class ClaudeTextRejection(BaseException):
    """Auth, model, inventory, or isolation failure.

    Upstream Harness2 catches Exception and ProposerError and turns them into
    a fallback rollout or a repaired proposal. This stays outside Exception so
    those handlers cannot continue the trial.
    """

    def __init__(self, code, detail=None):
        self.code = code
        self.detail = None if detail is None else str(detail)[:180]
        message = code if self.detail is None else f'{code}: {self.detail}'
        super().__init__(message[:300])


def gap(capability, detail):
    return {'capability': capability, 'detail': detail}


def load_config(path=None):
    """Reject a config that would open tools, MCP, hooks, or an API-key method."""
    path = CONFIG_PATH if path is None else Path(path)
    try:
        raw = json.loads(path.read_text())
    except (OSError, ValueError):
        raise ClaudeTextRejection('CLAUDE_TEXT_CONFIG', 'unreadable') from None
    if not isinstance(raw, dict):
        raise ClaudeTextRejection('CLAUDE_TEXT_CONFIG', 'shape')
    launch = raw.get('launch')
    bounds = raw.get('bounds')
    init = raw.get('init')
    methods = raw.get('subscription_auth_methods')
    flags = raw.get('required_flags')
    blocked = raw.get('blocked_env')
    builtins = raw.get('disabled_builtin_plugins')
    if (not isinstance(launch, dict) or not isinstance(bounds, dict) or not isinstance(init, dict)
            or not isinstance(methods, list) or not methods or not isinstance(flags, list)
            or not isinstance(blocked, list) or not blocked
            or not isinstance(builtins, list) or not builtins):
        raise ClaudeTextRejection('CLAUDE_TEXT_CONFIG', 'shape')
    if not set(INVARIANT_FLAGS) <= set(flags):
        raise ClaudeTextRejection('CLAUDE_TEXT_CONFIG', 'flags')
    if launch.get('tools') != '' or launch.get('setting_sources') != '' or launch.get('permission_mode') != 'dontAsk':
        raise ClaudeTextRejection('CLAUDE_TEXT_CONFIG', 'launch')
    if launch.get('mcp_config') != {'mcpServers': {}}:
        raise ClaudeTextRejection('CLAUDE_TEXT_CONFIG', 'mcp')
    settings = launch.get('settings')
    if not isinstance(settings, dict) or settings.get('disableAllHooks') is not True or settings.get('disableClaudeAiConnectors') is not True:
        raise ClaudeTextRejection('CLAUDE_TEXT_CONFIG', 'settings')
    if any(not isinstance(method, str) or not method or any(word in method.lower() for word in ('api', 'key', 'token')) for method in methods):
        raise ClaudeTextRejection('CLAUDE_TEXT_CONFIG', 'auth-method')
    if raw.get('api_provider') != 'firstParty':
        raise ClaudeTextRejection('CLAUDE_TEXT_CONFIG', 'provider')
    if init.get('tools') != [] or init.get('mcp_servers') != [] or init.get('permission_mode') != 'dontAsk':
        raise ClaudeTextRejection('CLAUDE_TEXT_CONFIG', 'init')
    for key in ('max_calls', 'preflight_timeout_seconds', 'token_allowance', 'stream_byte_cap', 'answer_char_cap'):
        if type(bounds.get(key)) is not int or bounds[key] < 1:
            raise ClaudeTextRejection('CLAUDE_TEXT_CONFIG', 'bounds')
    if bounds['max_calls'] != 9 or bounds['preflight_timeout_seconds'] > 60:
        raise ClaudeTextRejection('CLAUDE_TEXT_CONFIG', 'bounds')
    if any(type(name) is not str or not name for name in blocked):
        raise ClaudeTextRejection('CLAUDE_TEXT_CONFIG', 'blocked-env')
    # plugin list omits plugins built into the CLI. Init still names them unless
    # settings set each name@builtin id off. An unknown id fails closed at init.
    if any(type(plugin_id) is not str or not PLUGIN_ID.fullmatch(plugin_id) or not plugin_id.endswith('@builtin') for plugin_id in builtins):
        raise ClaudeTextRejection('CLAUDE_TEXT_CONFIG', 'builtin-plugins')
    if len(set(builtins)) != len(builtins):
        raise ClaudeTextRejection('CLAUDE_TEXT_CONFIG', 'builtin-plugins')
    return raw


def child_environment(source=None):
    """Fixed PATH and isolation switches. API keys and proxies are not copied."""
    source = os.environ if source is None else source
    env = {
        'PATH': '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',
        'LANG': 'en_US.UTF-8',
        **ISOLATION_ENV,
    }
    for key in ('HOME', 'USER', 'LOGNAME', 'TMPDIR'):
        if key in source:
            env[key] = source[key]
    return env


def launcher_for(binary, source=None):
    """Return an explicit interpreter prefix for env-based CLI shims.

    The child PATH is intentionally fixed and must not inherit the caller's
    package-manager or credential environment. Resolve a script's interpreter
    before that boundary instead of relying on /usr/bin/env inside the child.
    """
    source = os.environ if source is None else source
    try:
        with open(binary, 'rb') as handle:
            first = handle.readline(4096)
    except (OSError, UnicodeError):
        return [binary]
    if not first.startswith(b'#!'):
        return [binary]
    try:
        directive = first[2:].decode('utf-8').strip()
        parts = shlex.split(directive)
    except (UnicodeError, ValueError):
        raise ClaudeTextRejection('CLI_LAUNCHER_UNAVAILABLE', 'invalid shebang') from None
    if not parts:
        raise ClaudeTextRejection('CLI_LAUNCHER_UNAVAILABLE', 'empty shebang')
    if parts[0] == '/usr/bin/env':
        parts = [part for part in parts[1:] if not part.startswith('-')]
        if not parts:
            raise ClaudeTextRejection('CLI_LAUNCHER_UNAVAILABLE', 'missing interpreter')
        interpreter = shutil.which(parts[0], path=source.get('PATH', ''))
        if not interpreter:
            raise ClaudeTextRejection('CLI_LAUNCHER_UNAVAILABLE', 'missing interpreter runtime')
        return [interpreter, *parts[1:], binary]
    interpreter = parts[0]
    if not os.path.isfile(interpreter) or not os.access(interpreter, os.X_OK):
        raise ClaudeTextRejection('CLI_LAUNCHER_UNAVAILABLE', 'missing interpreter runtime')
    return [interpreter, *parts[1:], binary]


def command_for(launcher, *args):
    """Append CLI arguments after an optional explicit shim interpreter."""
    return [*launcher, *args]


def blocked_names(config, source):
    return [name for name in config['blocked_env'] if name in source]


def sanitize_line(value):
    line = value.splitlines()[0].strip() if value else ''
    line = line[:180]
    if SECRET.search(line):
        return 'redacted'
    return line


def safe_name(value, limit=80):
    return ''.join(c for c in str(value)[:limit] if c.isalnum() or c in '@._-')[:limit]


def names_of(value):
    if not isinstance(value, list):
        return 'unreadable'
    found = []
    for item in value[:12]:
        if isinstance(item, dict):
            item = item.get('name') or item.get('id') or '?'
        found.append(safe_name(item, 40) or '?')
    return ','.join(found)


def safe_pgid(proc):
    try:
        return os.getpgid(proc.pid)
    except ProcessLookupError:
        return proc.pid


def terminate_owned(proc, pgid):
    """Signal the saved process group, including after its leader has exited."""
    if proc is None:
        return
    if pgid is not None:
        try:
            os.killpg(pgid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except PermissionError:
            if proc.poll() is None:
                raise
    if proc.stdin is not None:
        try:
            if not proc.stdin.closed:
                proc.stdin.close()
        except (BrokenPipeError, OSError, ValueError):
            pass
        proc.stdin = None
    try:
        proc.communicate(timeout=2)
    except ValueError:
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            pass
    except subprocess.TimeoutExpired:
        for pipe in (proc.stdin, proc.stdout, proc.stderr):
            if pipe is not None and not pipe.closed:
                pipe.close()
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            pass


def run_captured(argv, timeout, env):
    proc = subprocess.Popen(
        argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        start_new_session=True, env=env,
    )
    pgid = safe_pgid(proc)
    try:
        out, _ = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        terminate_owned(proc, pgid)
        raise
    finally:
        if proc.poll() is None:
            terminate_owned(proc, pgid)
    if proc.returncode != 0:
        raise ValueError('executor preflight failed')
    return out.decode(errors='replace')


def auth_status(binary, config, env, timeout, run=None, launcher=None):
    """Metadata only. The raw status document is discarded after these fields."""
    runner = subprocess.run if run is None else run
    proc = runner(
        command_for(launcher or [binary], 'auth', 'status', '--json'),
        env=env, capture_output=True, text=True, timeout=timeout,
    )
    try:
        status = json.loads(proc.stdout)
    except (ValueError, TypeError):
        raise ClaudeTextRejection('AUTH_STATUS_UNAVAILABLE') from None
    if not isinstance(status, dict):
        raise ClaudeTextRejection('AUTH_STATUS_UNAVAILABLE')
    method = status.get('authMethod')
    provider = status.get('apiProvider')
    methods = config['subscription_auth_methods']
    accepted = (
        proc.returncode == 0 and status.get('loggedIn') is True and provider == config['api_provider']
        and isinstance(method, str) and method in methods
        and not any(word in method.lower() for word in ('api', 'key', 'token'))
        and status.get('apiKeySource') in (None, '', 'none')
    )
    safe = {
        'loggedIn': status.get('loggedIn') is True,
        'authMethod': method if isinstance(method, str) and SHORT_TOKEN.fullmatch(method.replace('.', '')) else None,
        'apiProvider': provider if provider == 'firstParty' else 'rejected',
        'subscription_attested': accepted,
    }
    subscription = status.get('subscriptionType')
    if isinstance(subscription, str) and SHORT_TOKEN.fullmatch(subscription):
        safe['subscriptionType'] = subscription
    if not accepted and status.get('apiKeySource') not in (None, '', 'none'):
        safe['apiKeySource'] = 'rejected'
    return safe


def installed_plugins(binary, env, timeout, run=None, launcher=None):
    """Plugin ids only. Paths from the list document are discarded."""
    runner = subprocess.run if run is None else run
    proc = runner(
        command_for(launcher or [binary], 'plugin', 'list', '--json'),
        env=env, capture_output=True, text=True, timeout=timeout,
    )
    try:
        listed = json.loads(proc.stdout)
    except (ValueError, TypeError):
        raise ClaudeTextRejection('PLUGIN_INVENTORY_UNAVAILABLE') from None
    if proc.returncode != 0 or not isinstance(listed, list):
        raise ClaudeTextRejection('PLUGIN_INVENTORY_UNAVAILABLE')
    names = []
    for item in listed:
        if not isinstance(item, dict):
            raise ClaudeTextRejection('PLUGIN_INVENTORY_UNAVAILABLE')
        ident = item.get('id')
        if type(ident) is not str or not PLUGIN_ID.fullmatch(ident):
            raise ClaudeTextRejection('PLUGIN_INVENTORY_UNAVAILABLE')
        names.append(ident)
    return names


def settings_document(config, plugin_ids):
    value = dict(config['launch']['settings'])
    # Installed ids come from plugin list. Built-in ids are a fixed closed set
    # because that list does not advertise them, and init includes every enabled one.
    enabled = {plugin_id: False for plugin_id in config['disabled_builtin_plugins']}
    enabled.update({plugin_id: False for plugin_id in plugin_ids})
    if enabled:
        value['enabledPlugins'] = enabled
    return value


def arguments(binary, model, plugin_ids, config):
    launch = config['launch']
    return [
        binary, '--print', '--verbose', '--output-format', launch['output_format'],
        '--include-partial-messages', '--restricted', '--setting-sources', launch['setting_sources'],
        '--disable-slash-commands', '--tools', launch['tools'], '--strict-mcp-config',
        '--mcp-config', json.dumps(launch['mcp_config'], separators=(',', ':')),
        '--settings', json.dumps(settings_document(config, plugin_ids), separators=(',', ':')),
        '--permission-mode', launch['permission_mode'], '--permission-prompts', launch['permission_prompts'],
        '--no-session-persistence', '--no-chrome', '--model', model, '--effort', launch['effort'],
    ]


def usage_count(usage, keys):
    if not isinstance(usage, dict) or any(type(usage.get(key, 0)) is not int or usage.get(key, 0) < 0 for key in RAW_KEYS):
        raise ClaudeTextRejection('USAGE_SHAPE')
    return sum(usage.get(key, 0) for key in keys)


class TextStream:
    def __init__(self, expected_model, config):
        self.expected_model = expected_model
        self.permission_mode = config['init']['permission_mode']
        self.initialized = False
        self.reported_model = None
        self.messages = {}
        self.result = None
        self.safe_events = []

    def consume(self, event):
        if not isinstance(event, dict):
            raise ClaudeTextRejection('STREAM_SHAPE')
        kind = event.get('type')
        if kind == 'system' and event.get('subtype') == 'init':
            self._init(event)
        elif kind == 'assistant':
            message = event.get('message') if isinstance(event.get('message'), dict) else {}
            for item in message.get('content') or []:
                if isinstance(item, dict) and item.get('type') == 'tool_use':
                    raise ClaudeTextRejection('TOOL_REQUEST_REFUSED', safe_name(item.get('name'), 40))
            if isinstance(message.get('usage'), dict):
                self.messages[str(message.get('id') or len(self.messages))] = message['usage']
        elif kind == 'stream_event':
            block = event.get('event') if isinstance(event.get('event'), dict) else {}
            if block.get('type') == 'content_block_start':
                item = block.get('content_block') if isinstance(block.get('content_block'), dict) else {}
                if item.get('type') == 'tool_use':
                    raise ClaudeTextRejection('TOOL_REQUEST_REFUSED', safe_name(item.get('name'), 40))
        elif kind == 'user':
            content = event.get('message', {}).get('content') if isinstance(event.get('message'), dict) else None
            for item in content if isinstance(content, list) else []:
                if isinstance(item, dict) and item.get('type') == 'tool_result':
                    raise ClaudeTextRejection('TOOL_REQUEST_REFUSED')
        elif kind == 'result':
            if not self.initialized:
                raise ClaudeTextRejection('MISSING_INIT_ATTESTATION')
            if event.get('is_error') or event.get('subtype') != 'success':
                raise ClaudeTextRejection('CLAUDE_CALL_FAILED')
            self.result = event
        elif kind in ('tool_progress', 'tool_use_summary'):
            raise ClaudeTextRejection('TOOL_REQUEST_REFUSED')
        elif kind not in SAFE_EVENTS:
            raise ClaudeTextRejection('UNKNOWN_STREAM_EVENT', safe_name(kind, 40))
        self.safe_events.append({
            'type': kind if isinstance(kind, str) else None,
            'subtype': safe_name(event.get('subtype'), 40) if isinstance(event.get('subtype'), str) else None,
            'tokens_observed': self.tokens,
        })

    def _init(self, event):
        for field, code in MANDATORY_EMPTY_INIT:
            if field not in event:
                raise ClaudeTextRejection(code, 'missing')
            if event[field] != []:
                raise ClaudeTextRejection(code, names_of(event[field]))
        for field, code in OPTIONAL_EMPTY_IF_PRESENT:
            if field in event and event[field] != []:
                raise ClaudeTextRejection(code, names_of(event[field]))
        known_lists = {field for field, _code in MANDATORY_EMPTY_INIT}
        known_lists.update(field for field, _code in OPTIONAL_EMPTY_IF_PRESENT)
        known_lists.update(NON_INVENTORY_INIT_LISTS)
        for key, value in event.items():
            if isinstance(value, list) and value and key not in known_lists:
                raise ClaudeTextRejection('UNEXPECTED_INIT_INVENTORY', safe_name(key, 40) or 'field')
        if event.get('apiKeySource') not in (None, '', 'none'):
            raise ClaudeTextRejection('API_KEY_FALLBACK_REFUSED')
        reported = event.get('model')
        self.reported_model = reported if isinstance(reported, str) else None
        if reported != self.expected_model:
            raise ClaudeTextRejection('RESOLVED_MODEL_MISMATCH', safe_name(reported, 80) or 'missing')
        mode = event.get('permissionMode')
        if mode is not None and mode != self.permission_mode:
            raise ClaudeTextRejection('PERMISSION_MODE_MISMATCH', safe_name(mode, 40))
        self.initialized = True

    def count(self, keys):
        observed = sum(usage_count(value, keys) for value in self.messages.values())
        final = usage_count(self.result.get('usage') or {}, keys) if self.result else 0
        return max(observed, final)

    @property
    def tokens(self):
        return self.count(FRESH_KEYS)

    @property
    def cache_read(self):
        return self.count(('cache_read_input_tokens',))


def _result(model, launchable, gaps, observation, *, binary=None, config=None):
    value = {
        'executor': 'claude',
        'launchable': launchable,
        'boundary_proven': launchable,
        'model_calls': 0,
        'model_requested': model,
        'gaps': gaps,
        'observation': observation,
    }
    if binary is not None:
        value['binary'] = binary
    if config is not None:
        value['config'] = config
    return value


def qualify(model=None, *, observe=None, env=None, which=None, timeout=None, auth=None, plugins=None, config_path=None):
    """Capability preflight. No prompt is sent and model_calls stays zero."""
    config = load_config(config_path)
    source = os.environ if env is None else env
    observation = {
        'binary_name': config['binary'],
        'binary_found': False,
        'version': None,
        'flags': {},
        'missing_flags': [],
        'blocked_env': [],
        'auth': None,
        'disabled_plugins': [],
        'init_checked': 'per_call',
    }
    gaps = []
    if type(model) is not str or not MODEL_NAME.fullmatch(model):
        gaps.append(gap('model-shape', 'model must be one explicit model id'))
        return _result(model, False, gaps, observation)
    blocked = blocked_names(config, source)
    observation['blocked_env'] = blocked
    if blocked:
        gaps.append(gap('api-key-fallback', 'refusing API-key environment: ' + ', '.join(blocked)))
        return _result(model, False, gaps, observation, config=config)
    binary = (which or shutil.which)(config['binary'])
    if not binary:
        gaps.append(gap('cli-missing', config['binary'] + ' executable not found'))
        return _result(model, False, gaps, observation, config=config)
    observation['binary_found'] = True
    try:
        launcher = launcher_for(binary, source)
    except ClaudeTextRejection as exc:
        gaps.append(gap('cli-launcher', exc.code))
        return _result(model, False, gaps, observation, binary=binary, config=config)
    child = child_environment(source)
    limit = config['bounds']['preflight_timeout_seconds'] if timeout is None else timeout
    try:
        if observe:
            version, help_text = observe(binary, child, limit)
        else:
            version, help_text = _observe(binary, child, limit, launcher=launcher)
    except subprocess.TimeoutExpired:
        gaps.append(gap('preflight-timeout', 'version or help exceeded the preflight timeout; owned process group was killed'))
        return _result(model, False, gaps, observation, binary=binary, config=config)
    except (OSError, ValueError):
        gaps.append(gap('cli-preflight', 'version or help could not be read'))
        return _result(model, False, gaps, observation, binary=binary, config=config)
    observation['version'] = sanitize_line(version)
    flags = {flag: flag in help_text for flag in config['required_flags']}
    observation['flags'] = flags
    observation['missing_flags'] = [flag for flag, present in flags.items() if not present]
    for flag in observation['missing_flags']:
        gaps.append(gap('missing-control:' + flag, 'required flag not exposed: ' + flag))
    if gaps:
        return _result(model, False, gaps, observation, binary=binary, config=config)
    try:
        status = auth(binary, config, child, limit) if auth else auth_status(binary, config, child, limit, launcher=launcher)
    except ClaudeTextRejection as exc:
        gaps.append(gap('auth-status-unavailable', exc.code))
        return _result(model, False, gaps, observation, binary=binary, config=config)
    except subprocess.TimeoutExpired:
        gaps.append(gap('preflight-timeout', 'auth status exceeded the preflight timeout'))
        return _result(model, False, gaps, observation, binary=binary, config=config)
    observation['auth'] = {key: status.get(key) for key in ('loggedIn', 'authMethod', 'apiProvider', 'subscriptionType', 'subscription_attested', 'apiKeySource') if key in status}
    if not status.get('subscription_attested'):
        gaps.append(gap('subscription-not-attested', 'native subscription auth was not attested'))
        return _result(model, False, gaps, observation, binary=binary, config=config)
    try:
        found = plugins(binary, child, limit) if plugins else installed_plugins(binary, child, limit, launcher=launcher)
    except ClaudeTextRejection as exc:
        gaps.append(gap('plugin-inventory', exc.code))
        return _result(model, False, gaps, observation, binary=binary, config=config)
    except subprocess.TimeoutExpired:
        gaps.append(gap('preflight-timeout', 'plugin inventory exceeded the preflight timeout'))
        return _result(model, False, gaps, observation, binary=binary, config=config)
    observation['disabled_plugins'] = list(found)
    result = _result(model, True, [], observation, binary=binary, config=config)
    result['launcher'] = launcher
    return result


def _observe(binary, env, timeout, *, launcher=None):
    version = run_captured(command_for(launcher or [binary], '--version'), timeout, env)
    help_text = run_captured(command_for(launcher or [binary], '--help'), timeout, env)
    return version, help_text


def call_text(binary, prompt, model, output, *, timeout, config, env=None, auth=None, plugins=None, token_allowance=None, launcher=None):
    """One print call. The prompt is stdin only and never becomes an argument."""
    source = os.environ if env is None else env
    blocked = blocked_names(config, source)
    if blocked:
        raise ClaudeTextRejection('API_KEY_FALLBACK_REFUSED', ', '.join(blocked))
    if type(prompt) is not str or SECRET.search(prompt):
        raise ClaudeTextRejection('CREDENTIAL_SHAPED_PROMPT')
    if type(model) is not str or not MODEL_NAME.fullmatch(model):
        raise ClaudeTextRejection('RESOLVED_MODEL_MISMATCH', 'request')
    child = child_environment(source)
    launcher = launcher or launcher_for(binary, source)
    limit = config['bounds']['preflight_timeout_seconds']
    status = auth(binary, config, child, limit) if auth else auth_status(binary, config, child, limit, launcher=launcher)
    if not status.get('subscription_attested'):
        raise ClaudeTextRejection('SUBSCRIPTION_NOT_ATTESTED')
    plugin_ids = plugins(binary, child, limit) if plugins else installed_plugins(binary, child, limit, launcher=launcher)
    allowance = config['bounds']['token_allowance'] if token_allowance is None else token_allowance
    output = Path(output)
    stream = TextStream(model, config)
    proc = None
    pgid = None
    deadline = time.monotonic() + timeout
    buffer = b''
    try:
        proc = subprocess.Popen(
            command_for(launcher, *arguments(binary, model, plugin_ids, config)[1:]),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, start_new_session=True, env=child, cwd=str(output),
        )
        pgid = safe_pgid(proc)
        try:
            stdin_fd = proc.stdin.fileno()
            stdout_fd = proc.stdout.fileno()
            os.set_blocking(stdin_fd, False)
            os.set_blocking(stdout_fd, False)
            prompt_bytes = memoryview(prompt.encode())
            written = 0
            stdin_open = True
            stdout_open = True
            received = 0
            if not prompt_bytes:
                proc.stdin.close()
                stdin_open = False
            while stdin_open or stdout_open:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise subprocess.TimeoutExpired(binary, timeout)
                readable = [stdout_fd] if stdout_open else []
                writable = [stdin_fd] if stdin_open else []
                ready_read, ready_write, _ = select.select(readable, writable, [], remaining)
                if not ready_read and not ready_write:
                    raise subprocess.TimeoutExpired(binary, timeout)
                if stdout_fd in ready_read:
                    chunk = os.read(stdout_fd, 65536)
                    if not chunk:
                        stdout_open = False
                        proc.stdout.close()
                    else:
                        received += len(chunk)
                        if received > config['bounds']['stream_byte_cap']:
                            raise ClaudeTextRejection('STREAM_BYTE_CAP')
                        buffer += chunk
                        while b'\n' in buffer:
                            line, buffer = buffer.split(b'\n', 1)
                            if not line.strip():
                                continue
                            try:
                                event = json.loads(line)
                            except ValueError:
                                raise ClaudeTextRejection('STREAM_SHAPE') from None
                            stream.consume(event)
                            if stream.tokens >= allowance:
                                raise ValueError('TOKEN_STOP')
                if stdin_fd in ready_write:
                    try:
                        count = os.write(stdin_fd, prompt_bytes[written:written + 65536])
                    except (BrokenPipeError, OSError):
                        raise ClaudeTextRejection('CLAUDE_CALL_FAILED') from None
                    if count <= 0:
                        raise ClaudeTextRejection('CLAUDE_CALL_FAILED')
                    written += count
                    if written == len(prompt_bytes):
                        proc.stdin.close()
                        stdin_open = False
        except (BrokenPipeError, OSError):
            raise ClaudeTextRejection('CLAUDE_CALL_FAILED') from None
        if buffer.strip():
            try:
                stream.consume(json.loads(buffer))
            except ValueError:
                raise ClaudeTextRejection('STREAM_SHAPE') from None
            if stream.tokens >= allowance:
                raise ValueError('TOKEN_STOP')
        try:
            code = proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            raise subprocess.TimeoutExpired(binary, timeout) from None
        if code != 0 or stream.result is None:
            raise ClaudeTextRejection('CLAUDE_CALL_FAILED')
        answer = stream.result.get('result')
        if type(answer) is not str or not answer.strip() or len(answer) > config['bounds']['answer_char_cap']:
            raise ClaudeTextRejection('CLAUDE_RESULT_SHAPE')
        if SECRET.search(answer):
            raise ClaudeTextRejection('CREDENTIAL_SHAPED_ANSWER')
        output_tokens = stream.count(('output_tokens',))
        return {
            'text': answer,
            'model_reported': stream.reported_model,
            'usage': {
                'input_tokens': stream.count(('input_tokens', 'cache_creation_input_tokens')),
                'output_tokens': output_tokens,
                'cache_read_input_tokens': stream.cache_read,
            },
            'tokens_observed': stream.tokens,
            'disabled_plugins': list(plugin_ids),
        }
    finally:
        try:
            if proc is not None:
                terminate_owned(proc, pgid)
        finally:
            output.joinpath('events.safe.json').write_text(json.dumps(stream.safe_events, indent=2) + '\n')


def _write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2) + '\n')


class ClaudeTextTransport:
    """Replay transport. The upstream loop stays in replay.py; this only answers text."""

    channel = 'claude-cli-subscription-response-only'

    def __init__(self, root, model, timeout, qualification):
        self.root = root
        self.model = model
        self.timeout = timeout
        self.qualification = qualification
        self.binary = qualification['binary']
        self.launcher = qualification.get('launcher', [self.binary])
        self.config = qualification['config']
        self.version = qualification['observation'].get('version')
        self.calls = 0

    def call(self, prompt, label):
        if self.calls >= self.config['bounds']['max_calls']:
            raise ValueError('bounded call cap reached')
        self.calls += 1
        destination = self.root / 'calls' / label
        destination.mkdir(parents=True, exist_ok=False)
        if SECRET.search(prompt):
            raise ValueError('credential-shaped content refused')
        (destination / 'prompt.txt').write_text(prompt)
        meta = {
            'label': label, 'model_requested': self.model, 'model_reported': None, 'status': 'running',
            'stderr': 'discarded', 'usage_usd': None, 'channel': self.channel,
        }
        _write(destination / 'result.json', meta)
        self.event(label, 'started')
        start = time.monotonic()
        try:
            receipt = call_text(
                self.binary, prompt, self.model, destination, timeout=self.timeout, config=self.config,
                launcher=self.launcher,
            )
            (destination / 'answer.txt').write_text(receipt['text'])
            meta.update(
                status='completed', model_reported=receipt['model_reported'], usage=receipt['usage'],
                tokens_observed=receipt['tokens_observed'], disabled_plugins=receipt['disabled_plugins'],
                auth_type='claude.ai', inventory='empty-tools-mcp-plugins',
            )
            return receipt['text']
        except BaseException as exc:
            meta['status'] = 'failed'
            if isinstance(exc, ClaudeTextRejection):
                meta['failure'] = exc.code
            elif isinstance(exc, ValueError) and str(exc) == 'TOKEN_STOP':
                meta['failure'] = 'TOKEN_STOP'
            elif isinstance(exc, subprocess.TimeoutExpired):
                meta['failure'] = 'timeout'
            raise
        finally:
            meta['elapsed_seconds'] = round(time.monotonic() - start, 3)
            _write(destination / 'result.json', meta)
            self.event(label, meta['status'])

    def event(self, label, status):
        with (self.root / 'events.jsonl').open('a') as handle:
            handle.write(json.dumps({'time': time.time(), 'label': label, 'status': status}) + '\n')
        (self.root / 'heartbeat').write_text(str(time.time()) + '\n')
        (self.root / 'STATE.md').write_text(f'# Replay\n\n{label}: {status}. Calls attempted: {self.calls}.\n')
