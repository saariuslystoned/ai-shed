#!/usr/bin/env python3
"""Explicit response-only executor selection for one frozen text trial.

Codex keeps its app-server transport in replay.py. Claude text is the other
launchable lane: subscription auth, empty built-ins, strict empty MCP, and a
per-call init receipt. Grok and Cursor can be named and still fail closed.
This module does not vendor the visual runner and does not add a sandbox.
"""
from __future__ import annotations

import importlib.util
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess

SECRET = re.compile(
    r'-----BEGIN .*PRIVATE KEY|\b(?:sk-proj-|sk-ant-|ghp_|github_pat_)[\w-]{12,}|\bBearer\s+[\w.~+/-]{20,}',
    re.I,
)
LAUNCHABLE = frozenset(('codex', 'claude'))
BINARIES = {'grok': 'grok', 'cursor': 'cursor-agent'}
REQUIRED_FLAGS = {
    'grok': ('--tools', '--disallowed-tools', '--disable-web-search', '--no-subagents', '--sandbox', '--single', '--model'),
    'cursor': ('--sandbox', '--mode', '--print', '--model'),
}
BLOCKED_ENV = {
    'grok': ('XAI_API_KEY', 'GROK_API_KEY'),
    'cursor': ('CURSOR_API_KEY', 'CURSOR_API_ENDPOINT'),
}
PREFLIGHT_TIMEOUT = 20
TOOL_TYPES = frozenset((
    'command_execution', 'mcp_tool_call', 'web_search', 'file_change', 'tool',
    'tool_request', 'shell', 'function_call', 'plugin',
))
# Structural gaps stay even when every advertised flag is present. Flag presence
# is recorded and is not a readiness signal. The missing controls are the Claude
# init inventory, not a whole-client network deny. Measured against grok 1.0.70
# and cursor-agent 2026.10.16-e3cb207. Pattern source, not imported:
# ai-shed 4ec9e06170cbc36c8e64a0d9865f799484755950 visual/claude.py.
STRUCTURAL_GAPS = {
    'grok': (
        ('empty-builtin-toolset', 'grok 1.0.70 documents --tools as a named built-in allowlist. An entry that names no tool leaves the other tools available. There is no empty-tool control equivalent to Claude --tools "".'),
        ('mcp-meta-tools', 'The same docs say the final toolset retains requested tools plus always-on MCP meta-tools. There is no per-invocation --strict-mcp-config or empty MCP config. streaming-messages-json can list mcp_servers from x.ai/mcp/list; other formats omit that array. grok mcp disable changes saved configuration and was not used.'),
        ('plugin-init-inventory', 'The Messages-shaped init omits plugins because grok has no data for that field. --plugin-dir only adds process plugins. Installed user and project plugins are not attested absent.'),
        ('skill-slash-control', 'Init can list skills and slash_commands. No flag disables slash commands or skills, so that inventory cannot be forced closed.'),
        ('subscription-model-receipt', 'grok login has no auth status. Init apiKeySource is user for an API key and oauth otherwise, and model is the session model id. Both appear only when a session starts. oauth is not an allowlisted subscription method with apiKeySource none. No canary was sent because the tool set cannot be closed first.'),
    ),
    'cursor': (
        ('empty-builtin-toolset', 'cursor-agent 2026.10.16-e3cb207 has no --tools flag. --print documents access to write and shell tools. --mode ask and plan are described as read-only and are not a closed tool set.'),
        ('init-tool-inventory', 'stream-json system/init emits apiKeySource, cwd, session_id, model, and permissionMode. It has no tools, mcp_servers, plugins, skills, or slash_commands. permissionMode is the literal default, not the requested --mode.'),
        ('mcp-plugin-session-config', 'No per-invocation strict MCP or plugin config is exposed. mcp disable and plugin commands change saved configuration and were not used. --approve-mcps approves servers instead of removing them.'),
        ('subscription-model-receipt', 'status --format json reports authenticated and token presence. It does not report an auth method, apiProvider, or apiKeySource none. Init apiKeySource defaults to login when unset, and model is displayName rather than the requested model id. --api-key remains a separate route. No canary was sent because the init inventory cannot prove an empty tool set.'),
    ),
}


class ExecutorUnsupported(ValueError):
    """Closed lane. The message lists capability ids and never includes a prompt or secret."""

    def __init__(self, qualification):
        self.qualification = qualification
        caps = ', '.join(gap['capability'] for gap in qualification['gaps'])
        super().__init__(f"{qualification['executor']} unsupported capabilities: {caps}")


def gap(capability, detail):
    return {'capability': capability, 'detail': detail}


def structural_gaps(executor):
    return [gap(capability, detail) for capability, detail in STRUCTURAL_GAPS.get(executor, ())]


def preflight_env(source=None):
    """Locate a CLI without forwarding API-key, endpoint, or proxy variables."""
    source = os.environ if source is None else source
    env = {'PATH': source.get('PATH', '/usr/bin:/bin:/usr/sbin:/sbin'), 'LANG': 'en_US.UTF-8'}
    for key in ('HOME', 'USER', 'LOGNAME', 'TMPDIR'):
        if key in source:
            env[key] = source[key]
    return env


def sanitize_line(value):
    line = value.splitlines()[0].strip() if value else ''
    line = line[:180]
    if SECRET.search(line):
        return 'redacted'
    return line


def run_bounded(argv, timeout, env):
    """Run one owned preflight process group. Stderr is discarded. No prompt is accepted."""
    proc = subprocess.Popen(
        argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        start_new_session=True, env=env,
    )
    try:
        out, _ = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            proc.communicate(timeout=2)
        except subprocess.TimeoutExpired:
            proc.kill()
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                pass
        raise
    if proc.returncode != 0:
        raise ValueError('executor preflight failed')
    return out.decode(errors='replace')


def observe(binary, env, timeout):
    """Version and help only. The requested model is never placed on the command line."""
    version = run_bounded([binary, '--version'], timeout, env)
    help_text = run_bounded([binary, '--help'], timeout, env)
    return version, help_text


def _result(executor, launchable, gaps, observation, model):
    return {
        'executor': executor,
        'launchable': launchable and executor in LAUNCHABLE,
        'boundary_proven': launchable and executor in LAUNCHABLE,
        'model_calls': 0,
        'model_requested': model,
        'gaps': gaps,
        'observation': observation,
    }


def load_claude_text():
    """Load the sibling text executor without putting this directory on sys.path."""
    module = getattr(load_claude_text, 'cached', None)
    if module is not None:
        return module
    path = Path(__file__).with_name('claude_text.py')
    loaded = importlib.util.spec_from_file_location('harness2_replay_claude_text', path)
    module = importlib.util.module_from_spec(loaded)
    loaded.loader.exec_module(module)
    load_claude_text.cached = module
    return module


def qualify(executor, *, model=None, observe=None, env=None, which=None, timeout=PREFLIGHT_TIMEOUT, auth=None, plugins=None, config_path=None):
    """Record non-model CLI evidence. Grok and Cursor stay closed."""
    if executor == 'codex':
        return _result(executor, True, [], {'note': 'existing codex app-server transport; not reprobed here'}, model)
    if executor == 'claude':
        return load_claude_text().qualify(
            model, observe=observe, env=env, which=which, timeout=timeout, auth=auth, plugins=plugins, config_path=config_path,
        )
    gaps = structural_gaps(executor)
    observation = {
        'binary_name': BINARIES.get(executor),
        'binary_found': False,
        'version': None,
        'flags': {},
        'missing_flags': [],
        'blocked_env': [],
    }
    if executor not in BINARIES:
        gaps.append(gap('unknown-executor', 'executor must be codex, claude, grok, or cursor'))
        return _result(executor, False, gaps, observation, model)
    source = os.environ if env is None else env
    blocked = [name for name in BLOCKED_ENV[executor] if name in source]
    observation['blocked_env'] = blocked
    if blocked:
        gaps.append(gap('api-key-fallback', 'refusing API-key environment: ' + ', '.join(blocked)))
    binary = (which or shutil.which)(BINARIES[executor])
    if not binary:
        gaps.append(gap('cli-missing', BINARIES[executor] + ' executable not found'))
        return _result(executor, False, gaps, observation, model)
    observation['binary_found'] = True
    try:
        version, help_text = (observe or globals()['observe'])(binary, preflight_env(source), timeout)
    except subprocess.TimeoutExpired:
        gaps.append(gap('preflight-timeout', 'version or help exceeded the preflight timeout; owned process group was killed'))
        return _result(executor, False, gaps, observation, model)
    except (OSError, ValueError):
        gaps.append(gap('cli-preflight', 'version or help could not be read'))
        return _result(executor, False, gaps, observation, model)
    observation['version'] = sanitize_line(version)
    flags = {flag: flag in help_text for flag in REQUIRED_FLAGS[executor]}
    observation['flags'] = flags
    observation['missing_flags'] = [flag for flag, present in flags.items() if not present]
    for flag in observation['missing_flags']:
        gaps.append(gap('missing-control:' + flag, 'required flag not exposed: ' + flag))
    # Advertised flags are not a proven boundary. There is no success path here.
    return _result(executor, False, gaps, observation, model)


def refuse_unproven(executor, **kwargs):
    """Raise before any client start unless this lane is already qualified."""
    qualification = qualify(executor, **kwargs)
    if qualification['launchable']:
        return qualification
    if executor == 'claude':
        caps = ', '.join(item['capability'] for item in qualification['gaps']) or 'unavailable'
        raise load_claude_text().ClaudeTextRejection('CLAUDE_TEXT_UNAVAILABLE', caps)
    raise ExecutorUnsupported(qualification)


def claude_transport(root, model, timeout, qualification):
    return load_claude_text().ClaudeTextTransport(root, model, timeout, qualification)


def launch_response_only(executor, prompt, model, **kwargs):
    """Do not start a client. The prompt is ignored and must not leak into the error."""
    del prompt
    qualification = qualify(executor, model=model, **kwargs)
    if executor == 'codex' and qualification['launchable']:
        raise ValueError('codex uses the app-server transport in replay.py; this module does not start it')
    if qualification['launchable']:
        raise ValueError('qualified executor starts through replay.py; this helper does not start it')
    if executor == 'claude':
        caps = ', '.join(item['capability'] for item in qualification['gaps']) or 'unavailable'
        raise load_claude_text().ClaudeTextRejection('CLAUDE_TEXT_UNAVAILABLE', caps)
    raise ExecutorUnsupported(qualification)


def accept_answer(payload, requested_model):
    """Validate a final text receipt. Acceptance is not filesystem or egress proof."""
    if not isinstance(payload, dict):
        raise ValueError('response payload refused')
    if any(key in payload for key in ('tool', 'tool_request', 'function_call')) or payload.get('type') in TOOL_TYPES:
        raise ValueError('tool request refused')
    reported = payload.get('model')
    if type(reported) is not str or reported != requested_model or not reported.strip():
        raise ValueError('effective model substitution refused')
    text = payload.get('text')
    if type(text) is not str or not text.strip():
        raise ValueError('missing completed answer')
    if SECRET.search(text):
        raise ValueError('credential-shaped content refused')
    return text
