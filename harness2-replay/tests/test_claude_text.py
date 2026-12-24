import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import unittest
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('replay', Path(__file__).parents[1] / 'replay.py')
replay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(replay)
ex = replay.executor_module()
ct = ex.load_claude_text()

MODEL = 'claude-fable-5-1'
HELP = ' '.join(ct.load_config()['required_flags'])
CLEAN = {'PATH': '/usr/bin:/bin', 'HOME': '/tmp/test', 'USER': 'tester'}


def closed_event(**overrides):
    """2.1.283-shaped init: six mandatory inventories, no hooks or error arrays."""
    event = {
        'type': 'system', 'subtype': 'init', 'tools': [], 'mcp_servers': [], 'plugins': [],
        'skills': [], 'agents': [], 'slash_commands': [], 'model': MODEL,
        'apiKeySource': 'none', 'permissionMode': 'dontAsk',
    }
    event.update(overrides)
    return event


def attested(binary, config, env, timeout):
    return {
        'loggedIn': True, 'authMethod': 'claude.ai', 'apiProvider': 'firstParty',
        'subscriptionType': 'max', 'subscription_attested': True,
    }


def no_plugins(binary, env, timeout):
    return []


class ClaudeTextTests(unittest.TestCase):
    def observation(self, help_text=None, version='2.1.test (Claude Code)\n'):
        if help_text is None:
            help_text = HELP
        return lambda binary, env, timeout: (version, help_text)

    def test_closed_arguments_disable_tools_mcp_hooks_and_named_plugins(self):
        config = ct.load_config()
        argv = ct.arguments('/fake/claude', MODEL, ['demo@demo'], config)
        self.assertEqual(argv[argv.index('--tools') + 1], '')
        self.assertEqual(argv[argv.index('--mcp-config') + 1], '{"mcpServers":{}}')
        self.assertEqual(argv[argv.index('--setting-sources') + 1], '')
        self.assertIn('--strict-mcp-config', argv)
        self.assertIn('--disable-slash-commands', argv)
        self.assertNotIn('--allowedTools', argv)
        self.assertNotIn('--bare', argv)
        self.assertNotIn('--fallback-model', argv)
        self.assertNotIn('PRIVATE_PROMPT_SENTINEL', argv)
        settings = json.loads(argv[argv.index('--settings') + 1])
        self.assertTrue(settings['disableAllHooks'] and settings['disableClaudeAiConnectors'])
        builtins = {plugin_id: False for plugin_id in config['disabled_builtin_plugins']}
        self.assertEqual(settings['enabledPlugins'], {**builtins, 'demo@demo': False})
        self.assertEqual(ct.settings_document(config, [])['enabledPlugins'], builtins)
        self.assertIn('agents-md@builtin', builtins)
        self.assertIn('telemetry@builtin', builtins)
        self.assertIn('plugin-authoring@builtin', builtins)

    def test_config_that_opens_tools_or_an_api_method_is_rejected(self):
        config = ct.load_config()
        with TemporaryDirectory() as directory:
            path = Path(directory) / 'claude-text.json'
            opened = json.loads(json.dumps(config))
            opened['launch']['tools'] = 'Bash'
            path.write_text(json.dumps(opened))
            with self.assertRaises(ct.ClaudeTextRejection) as caught:
                ct.load_config(path)
            self.assertEqual(caught.exception.code, 'CLAUDE_TEXT_CONFIG')
            opened['launch']['tools'] = ''
            opened['subscription_auth_methods'] = ['api_key']
            path.write_text(json.dumps(opened))
            with self.assertRaises(ct.ClaudeTextRejection):
                ct.load_config(path)
            opened['subscription_auth_methods'] = ['claude.ai']
            opened['disabled_builtin_plugins'] = ['agents-md@market']
            path.write_text(json.dumps(opened))
            with self.assertRaises(ct.ClaudeTextRejection) as caught:
                ct.load_config(path)
            self.assertEqual(caught.exception.detail, 'builtin-plugins')

    def test_auth_and_api_key_rejection_keep_metadata_only(self):
        config = ct.load_config()
        secret = 'sk-ant-secret-value-not-real'
        status = {
            'loggedIn': True, 'authMethod': 'api_key', 'apiProvider': 'firstParty',
            'apiKeySource': 'user', 'email': 'hidden@example.com', 'orgId': secret,
        }
        runner = lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout=json.dumps(status))
        safe = ct.auth_status('/fake/claude', config, {}, 5, run=runner)
        rendered = json.dumps(safe)
        self.assertFalse(safe['subscription_attested'])
        self.assertEqual(safe.get('apiKeySource'), 'rejected')
        self.assertNotIn(secret, rendered)
        self.assertNotIn('hidden@example.com', rendered)
        native = {
            'loggedIn': True, 'authMethod': 'claude.ai', 'apiProvider': 'firstParty',
            'apiKeySource': 'none', 'subscriptionType': 'max', 'email': 'hidden@example.com',
        }
        runner = lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout=json.dumps(native))
        attested_status = ct.auth_status('/fake/claude', config, {}, 5, run=runner)
        self.assertTrue(attested_status['subscription_attested'])
        self.assertEqual(attested_status['authMethod'], 'claude.ai')
        self.assertNotIn('email', attested_status)
        source = {'PATH': '/usr/bin:/bin', 'HOME': '/tmp/test', 'ANTHROPIC_API_KEY': secret, 'SENTINEL': 'keep-out'}
        with patch.object(ct.subprocess, 'Popen') as launch:
            qualification = ct.qualify(MODEL, env=source, which=lambda name: '/fake/claude', observe=self.observation())
            with self.assertRaises(ct.ClaudeTextRejection) as caught:
                ex.refuse_unproven('claude', model=MODEL, env=source, which=lambda name: '/fake/claude', observe=self.observation())
        launch.assert_not_called()
        self.assertFalse(qualification['launchable'])
        self.assertEqual(qualification['model_calls'], 0)
        self.assertIn('ANTHROPIC_API_KEY', qualification['observation']['blocked_env'])
        self.assertNotIn(secret, json.dumps(qualification))
        self.assertNotIn(secret, str(caught.exception))
        self.assertNotIn('ANTHROPIC_API_KEY', ct.child_environment(source))
        self.assertNotIn('SENTINEL', ct.child_environment(source))
        self.assertFalse(issubclass(ct.ClaudeTextRejection, Exception))

    def test_missing_flag_does_not_ask_for_auth(self):
        def explode(*args, **kwargs):
            raise AssertionError('auth must not run')
        help_text = HELP.replace('--strict-mcp-config', '')
        qualification = ct.qualify(
            MODEL, env=CLEAN, observe=self.observation(help_text), which=lambda name: '/fake/claude', auth=explode,
        )
        self.assertFalse(qualification['launchable'])
        self.assertIn('missing-control:--strict-mcp-config', [item['capability'] for item in qualification['gaps']])

    def test_inventory_and_model_mismatches_are_fatal(self):
        config = ct.load_config()
        base = closed_event()
        ct.TextStream(MODEL, config).consume(base)
        cases = (
            ('INIT_TOOL_ALLOWLIST_MISMATCH', {**base, 'tools': ['Bash']}),
            ('MCP_NOT_EMPTY', {**base, 'mcp_servers': [{'name': 'remote', 'status': 'connected'}]}),
            ('UNEXPECTED_PLUGINS', {**base, 'plugins': [{'name': 'extra@market', 'path': '/secret/plugin'}]}),
            ('RESOLVED_MODEL_MISMATCH', {**base, 'model': 'other-model'}),
            ('API_KEY_FALLBACK_REFUSED', {**base, 'apiKeySource': 'user'}),
            ('PERMISSION_MODE_MISMATCH', {**base, 'permissionMode': 'default'}),
            ('UNEXPECTED_SKILLS', {**base, 'skills': ['helper']}),
            ('UNEXPECTED_AGENTS', {**base, 'agents': ['Explore', 'Plan']}),
        )
        for code, event in cases:
            with self.subTest(code=code):
                with self.assertRaises(ct.ClaudeTextRejection) as caught:
                    ct.TextStream(MODEL, config).consume(event)
                self.assertEqual(caught.exception.code, code)
                self.assertNotIn('/secret/plugin', str(caught.exception))
        stream = ct.TextStream(MODEL, config)
        stream.consume(base)
        with self.assertRaises(ct.ClaudeTextRejection) as tool:
            stream.consume({'type': 'assistant', 'message': {'content': [{'type': 'tool_use', 'name': 'Bash', 'id': 't'}]}})
        self.assertEqual(tool.exception.code, 'TOOL_REQUEST_REFUSED')

    def test_omitted_mandatory_inventories_are_not_closed(self):
        config = ct.load_config()
        base = closed_event()
        accepted = ct.TextStream(MODEL, config)
        accepted.consume(base)
        self.assertTrue(accepted.initialized)
        self.assertNotIn('hooks', base)
        for field, code in ct.MANDATORY_EMPTY_INIT:
            omitted = dict(base)
            del omitted[field]
            stream = ct.TextStream(MODEL, config)
            with self.subTest(field=field, shape='omitted'):
                with self.assertRaises(ct.ClaudeTextRejection) as caught:
                    stream.consume(omitted)
                self.assertEqual(caught.exception.code, code)
                self.assertEqual(caught.exception.detail, 'missing')
                self.assertFalse(stream.initialized)
            nulled = dict(base)
            nulled[field] = None
            with self.subTest(field=field, shape='null'):
                with self.assertRaises(ct.ClaudeTextRejection) as caught:
                    ct.TextStream(MODEL, config).consume(nulled)
                self.assertEqual(caught.exception.code, code)
                self.assertNotEqual(caught.exception.detail, 'missing')
        for field, code in ct.OPTIONAL_EMPTY_IF_PRESENT:
            with self.subTest(field=field, shape='optional-empty'):
                ct.TextStream(MODEL, config).consume({**base, field: []})
            populated = {**base, field: ['PreToolUse'] if field == 'hooks' else [{'name': 'extra', 'path': '/secret/plugin'}]}
            with self.subTest(field=field, shape='populated'):
                with self.assertRaises(ct.ClaudeTextRejection) as caught:
                    ct.TextStream(MODEL, config).consume(populated)
                self.assertEqual(caught.exception.code, code)
                self.assertNotIn('/secret/plugin', str(caught.exception))
        for field, populated in (
            ('subagents', ['Explore']),
            ('plugin_warnings', [{'plugin': 'extra@market', 'path': '/secret/plugin'}]),
            ('terminal_slash_commands', ['exit']),
        ):
            with self.subTest(field=field, shape='unknown-populated'):
                with self.assertRaises(ct.ClaudeTextRejection) as unknown:
                    ct.TextStream(MODEL, config).consume({**base, field: populated})
                self.assertEqual(unknown.exception.code, 'UNEXPECTED_INIT_INVENTORY')
                self.assertEqual(unknown.exception.detail, field)
                self.assertNotIn('/secret/plugin', str(unknown.exception))
        ct.TextStream(MODEL, config).consume({**base, 'betas': ['context-1m'], 'capabilities': ['interrupt_receipt_v1']})
        ct.TextStream(MODEL, config).consume({**base, 'future_inventory': []})

    def test_fake_cli_call_records_closed_argv_and_sanitized_answer(self):
        config = ct.load_config()
        with TemporaryDirectory() as directory:
            root = Path(directory)
            fake = root / 'fake-claude'
            fake.write_text(
                '#!' + sys.executable + '\n'
                'import json, os, sys\n'
                'from pathlib import Path\n'
                'argv = sys.argv[1:]\n'
                'if "--version" in argv:\n'
                '    print("2.1.test (Claude Code)")\n'
                '    raise SystemExit(0)\n'
                'if "--help" in argv:\n'
                '    print(' + repr(HELP) + ')\n'
                '    raise SystemExit(0)\n'
                'if "auth" in argv:\n'
                '    print(json.dumps({"loggedIn": True, "authMethod": "claude.ai", "apiProvider": "firstParty", "apiKeySource": "none", "subscriptionType": "max", "email": "hidden@example.com"}))\n'
                '    raise SystemExit(0)\n'
                'if "plugin" in argv:\n'
                '    print(json.dumps([{"id": "demo@demo", "enabled": True, "installPath": "/secret/plugin"}]))\n'
                '    raise SystemExit(0)\n'
                'keep = ("ENABLE_TOOL_SEARCH", "ENABLE_CLAUDEAI_MCP_SERVERS", "MCP_DISCOVERY_CACHE", "CLAUDE_CODE_DISABLE_CLAUDE_MDS", "CLAUDE_CODE_DISABLE_AUTO_MEMORY", "CLAUDE_CODE_DISABLE_BUNDLED_SKILLS", "CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS")\n'
                'Path(sys.argv[0]).with_name("trace.json").write_text(json.dumps({"argv": argv, "keys": sorted(os.environ), "env": {k: os.environ.get(k) for k in keep}}))\n'
                'sys.stdin.read()\n'
                'print(json.dumps(' + repr(closed_event()) + '))\n'
                'print(json.dumps({"type": "result", "subtype": "success", "is_error": False, "result": "pong", "usage": {"input_tokens": 4, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 2, "output_tokens": 1}}))\n'
            )
            fake.chmod(0o700)
            source = {'PATH': '/usr/bin:/bin', 'HOME': '/tmp/test', 'USER': 'tester', 'SENTINEL': 'keep-out'}
            qualification = ct.qualify(MODEL, env=source, which=lambda name: str(fake))
            self.assertTrue(qualification['launchable'])
            self.assertEqual(qualification['model_calls'], 0)
            self.assertEqual(qualification['observation']['disabled_plugins'], ['demo@demo'])
            self.assertNotIn('hidden@example.com', json.dumps(qualification['observation']))
            output = root / 'call'
            output.mkdir()
            receipt = ct.call_text(str(fake), 'PRIVATE_PROMPT_SENTINEL', MODEL, output, timeout=5, config=config, env=source)
            trace = json.loads((root / 'trace.json').read_text())
            self.assertEqual(receipt['text'], 'pong')
            self.assertEqual(receipt['model_reported'], MODEL)
            self.assertEqual(receipt['usage']['cache_read_input_tokens'], 2)
            self.assertNotIn('PRIVATE_PROMPT_SENTINEL', trace['argv'])
            self.assertEqual(trace['argv'][trace['argv'].index('--tools') + 1], '')
            self.assertNotIn('SENTINEL', trace['keys'])
            self.assertNotIn('ANTHROPIC_API_KEY', trace['keys'])
            self.assertEqual(trace['env']['ENABLE_TOOL_SEARCH'], 'false')
            self.assertEqual(trace['env']['ENABLE_CLAUDEAI_MCP_SERVERS'], 'false')
            self.assertEqual(trace['env']['MCP_DISCOVERY_CACHE'], '0')
            self.assertEqual(trace['env']['CLAUDE_CODE_DISABLE_BUNDLED_SKILLS'], '1')
            self.assertEqual(trace['env']['CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS'], '1')
            child_note = json.loads((output / 'events.safe.json').read_text())
            self.assertNotIn('PRIVATE_PROMPT_SENTINEL', json.dumps(child_note))
            self.assertNotIn('/secret/plugin', json.dumps(trace) + json.dumps(child_note))

    def test_call_io_is_deadline_bounded_cumulative_capped_and_bidirectional(self):
        config = ct.load_config()

        def script(body):
            path = Path(directory) / 'cli.py'
            path.write_text('#!' + sys.executable + '\n' + body)
            path.chmod(0o700)
            return str(path)

        with TemporaryDirectory() as directory:
            pid_file = Path(directory) / 'blocked.pid'
            blocked = script(
                'import os, time\n'
                'from pathlib import Path\n'
                'Path(' + repr(str(pid_file)) + ').write_text(str(os.getpid()))\n'
                'time.sleep(30)\n'
            )
            started = time.monotonic()
            with self.assertRaises(subprocess.TimeoutExpired):
                ct.call_text(
                    blocked, 'x' * (2 * 1024 * 1024), MODEL, Path(directory),
                    timeout=0.4, config=config, env=CLEAN,
                    auth=attested, plugins=no_plugins,
                )
            self.assertLess(time.monotonic() - started, 4)
            self.assertTrue(pid_file.exists())
            state = subprocess.run(
                ['ps', '-o', 'stat=', '-p', pid_file.read_text()],
                capture_output=True, text=True,
            ).stdout.strip()
            self.assertTrue(not state or state.startswith('Z'), state)

            capped_config = json.loads(json.dumps(config))
            capped_config['bounds']['stream_byte_cap'] = 200
            capped = script(
                'import json, sys\n'
                'frame = json.dumps({"type": "rate_limit_event"})\n'
                'for _ in range(40):\n'
                '    print(frame, flush=True)\n'
            )
            with self.assertRaises(ct.ClaudeTextRejection) as caught:
                ct.call_text(
                    capped, 'prompt', MODEL, Path(directory), timeout=5,
                    config=capped_config, env=CLEAN,
                    auth=attested, plugins=no_plugins,
                )
            self.assertEqual(caught.exception.code, 'STREAM_BYTE_CAP')

            healthy = script(
                'import json, sys\n'
                'sent_init = False\n'
                'while True:\n'
                '    chunk = sys.stdin.buffer.read(65536)\n'
                '    if not chunk:\n'
                '        break\n'
                '    if not sent_init:\n'
                '        print(json.dumps(' + repr(closed_event()) + '), flush=True)\n'
                '        sent_init = True\n'
                'print(json.dumps({"type": "result", "subtype": "success", "is_error": False, "result": "large-ok", "usage": {"input_tokens": 1, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0, "output_tokens": 1}}), flush=True)\n'
            )
            receipt = ct.call_text(
                healthy, 'y' * (2 * 1024 * 1024), MODEL, Path(directory),
                timeout=5, config=config, env=CLEAN,
                auth=attested, plugins=no_plugins,
            )
            self.assertEqual(receipt['text'], 'large-ok')

    def test_node_shim_uses_resolved_runtime_for_preflight_and_call(self):
        config = ct.load_config()
        with TemporaryDirectory() as directory:
            root = Path(directory)
            runtime = root / 'node'
            shim = root / 'claude'
            runtime.write_text(
                '#!' + sys.executable + '\n'
                'import json, os, sys\n'
                'from pathlib import Path\n'
                'args = sys.argv[2:]\n'
                'if "--version" in args: print("2.1.shim"); raise SystemExit(0)\n'
                'if "--help" in args: print(' + repr(HELP) + '); raise SystemExit(0)\n'
                'if args[:3] == ["auth", "status", "--json"]:\n'
                '    print(json.dumps({"loggedIn": True, "authMethod": "claude.ai", "apiProvider": "firstParty", "apiKeySource": "none", "subscriptionType": "max"})); raise SystemExit(0)\n'
                'if args[:3] == ["plugin", "list", "--json"]:\n'
                '    print("[]"); raise SystemExit(0)\n'
                'Path(' + repr(str(root / 'trace.json')) + ').write_text(json.dumps({"argv": sys.argv[1:], "path": os.environ["PATH"]}))\n'
                'sys.stdin.read()\n'
                'print(json.dumps(' + repr(closed_event()) + '))\n'
                'print(json.dumps({"type": "result", "subtype": "success", "is_error": False, "result": "shim-ok", "usage": {"input_tokens": 1, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0, "output_tokens": 1}}))\n'
            )
            shim.write_text('#!/usr/bin/env node\n')
            for path in (runtime, shim):
                path.chmod(0o700)
            source = {'PATH': str(root), 'HOME': str(root)}
            qualification = ct.qualify(MODEL, env=source, which=lambda name: str(shim))
            self.assertTrue(qualification['launchable'])
            self.assertEqual(qualification['launcher'], [str(runtime), str(shim)])
            output = root / 'call'
            output.mkdir()
            receipt = ct.call_text(
                str(shim), 'prompt', MODEL, output, timeout=5, config=config, env=source,
                launcher=qualification['launcher'],
            )
            self.assertEqual(receipt['text'], 'shim-ok')
            trace = json.loads((root / 'trace.json').read_text())
            self.assertEqual(trace['argv'][0], str(shim))
            self.assertEqual(trace['path'], ct.child_environment(source)['PATH'])

    def test_unknown_or_missing_shim_runtime_fails_cleanly(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            missing = root / 'missing-shim'
            missing.write_text('#!/usr/bin/env node\n')
            missing.chmod(0o700)
            result = ct.qualify(
                MODEL, env={'PATH': str(root)}, which=lambda name: str(missing),
                observe=lambda *args: self.observation()(*args),
            )
            self.assertFalse(result['launchable'])
            self.assertEqual(result['gaps'][0]['capability'], 'cli-launcher')
            unknown = root / 'unknown-shim'
            unknown.write_text('#!/no/such/interpreter\n')
            unknown.chmod(0o700)
            result = ct.qualify(
                MODEL, env={'PATH': str(root)}, which=lambda name: str(unknown),
                observe=lambda *args: self.observation()(*args),
            )
            self.assertFalse(result['launchable'])
            self.assertEqual(result['gaps'][0]['capability'], 'cli-launcher')

    def test_process_mismatches_timeouts_and_descendant_cleanup(self):
        config = ct.load_config()
        def script(body):
            path = Path(self.directory) / 'cli.py'
            path.write_text('#!' + sys.executable + '\n' + body)
            path.chmod(0o700)
            return str(path)

        with TemporaryDirectory() as directory:
            self.directory = directory
            output = Path(directory) / 'out'
            output.mkdir()
            mismatch = script(
                'import json, sys\n'
                'sys.stdin.read()\n'
                'print(json.dumps(' + repr(closed_event(tools=['Bash'])) + '))\n'
            )
            with self.assertRaises(ct.ClaudeTextRejection) as caught:
                ct.call_text(
                    mismatch, 'prompt', MODEL, output, timeout=5, config=config, env=CLEAN,
                    auth=attested, plugins=no_plugins,
                )
            self.assertEqual(caught.exception.code, 'INIT_TOOL_ALLOWLIST_MISMATCH')
            self.assertIn('Bash', str(caught.exception))
            self.assertFalse((output / 'answer.txt').exists())

            secret = script(
                'import json, sys\n'
                'sys.stdin.read()\n'
                'print(json.dumps(' + repr(closed_event()) + '))\n'
                'print(json.dumps({"type": "result", "subtype": "success", "is_error": False, "result": "sk-ant-not-a-real-key-value", "usage": {"input_tokens": 1, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0, "output_tokens": 1}}))\n'
            )
            with self.assertRaises(ct.ClaudeTextRejection) as caught:
                ct.call_text(secret, 'prompt', MODEL, output, timeout=5, config=config, env=CLEAN, auth=attested, plugins=no_plugins)
            self.assertEqual(caught.exception.code, 'CREDENTIAL_SHAPED_ANSWER')
            self.assertNotIn('sk-ant-', str(caught.exception))

            capped = script(
                'import json, sys\n'
                'sys.stdin.read()\n'
                'print(json.dumps(' + repr(closed_event()) + '))\n'
                'print(json.dumps({"type": "result", "subtype": "success", "is_error": False, "result": "too many", "usage": {"input_tokens": 50, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0, "output_tokens": 5}}))\n'
            )
            with self.assertRaisesRegex(ValueError, 'TOKEN_STOP'):
                ct.call_text(
                    capped, 'prompt', MODEL, output, timeout=5, config=config, env=CLEAN,
                    auth=attested, plugins=no_plugins, token_allowance=10,
                )

            pid_file = Path(directory) / 'child.pid'
            holder = script(
                'import os, time\n'
                'from pathlib import Path\n'
                'pid = os.fork()\n'
                'if pid == 0:\n'
                '    time.sleep(30)\n'
                '    os._exit(0)\n'
                'Path(' + repr(str(pid_file)) + ').write_text(str(pid))\n'
                'time.sleep(0.05)\n'
                'os._exit(0)\n'
            )
            started = time.monotonic()
            try:
                with self.assertRaises(subprocess.TimeoutExpired):
                    ct.call_text(
                        holder, 'prompt', MODEL, output, timeout=0.4, config=config, env=CLEAN,
                        auth=attested, plugins=no_plugins,
                    )
                self.assertLess(time.monotonic() - started, 4)
                self.assertTrue(pid_file.exists())
                pid = int(pid_file.read_text())
                state = subprocess.run(['ps', '-o', 'stat=', '-p', str(pid)], capture_output=True, text=True).stdout.strip()
                self.assertTrue(not state or state.startswith('Z'), state)
            finally:
                if pid_file.exists():
                    try:
                        os.kill(int(pid_file.read_text()), ct.signal.SIGKILL)
                    except ProcessLookupError:
                        pass

            reaped = Path(directory) / 'reaped.pid'
            leader = Path(directory) / 'leader.py'
            leader.write_text(
                '#!' + sys.executable + '\n'
                'import os, time\n'
                'pid = os.fork()\n'
                'if pid == 0:\n'
                '    time.sleep(30)\n'
                '    os._exit(0)\n'
                'open(' + repr(str(reaped)) + ', "w").write(str(pid))\n'
                'os._exit(0)\n'
            )
            leader.chmod(0o700)
            proc = subprocess.Popen(
                [str(leader)], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
            pgid = os.getpgid(proc.pid)
            proc.wait(timeout=2)
            try:
                self.assertTrue(reaped.exists())
                child = int(reaped.read_text())
                ct.terminate_owned(proc, pgid)
                state = subprocess.run(['ps', '-o', 'stat=', '-p', str(child)], capture_output=True, text=True).stdout.strip()
                self.assertTrue(not state or state.startswith('Z'), state)
            finally:
                if reaped.exists():
                    try:
                        os.kill(int(reaped.read_text()), ct.signal.SIGKILL)
                    except ProcessLookupError:
                        pass

            transport = ct.ClaudeTextTransport(
                Path(directory), MODEL, 1,
                {'binary': '/fake/claude', 'config': config, 'observation': {'version': '2.1.test'}},
            )
            transport.calls = 9
            with patch.object(ct.subprocess, 'Popen') as launch, self.assertRaisesRegex(ValueError, 'bounded call cap'):
                transport.call('prompt', 'tenth')
            launch.assert_not_called()

    def test_proposer_propagates_isolation_and_keeps_the_codex_channel(self):
        value = {'tree': {'AGENTS.md': 'Preserve task facts.'}, 'notes': 'Bounded change.'}
        with TemporaryDirectory() as directory:
            root = Path(directory)
            h = SimpleNamespace(
                surface=object(),
                tree=SimpleNamespace(validate=lambda *args, **kwargs: None, write_tree=lambda *args, **kwargs: None),
                proposer=SimpleNamespace(Reply=SimpleNamespace, ProposerError=RuntimeError),
            )
            claude = SimpleNamespace(root=root, channel=ct.ClaudeTextTransport.channel, call=lambda *args: json.dumps(value))
            reply = replay.Proposer(h, claude, object.__new__(replay.Adapter)).call('mission', root, 'proposal', harvest='context/harness')
            self.assertEqual(reply.channel, 'claude-cli-subscription-response-only')
            codex = SimpleNamespace(root=root, call=lambda *args: json.dumps(value))
            reply = replay.Proposer(h, codex, object.__new__(replay.Adapter)).call('mission', root, 'proposal', harvest='context/harness')
            self.assertEqual(reply.channel, 'codex-app-server-response-only')

            def explode(*args, **kwargs):
                raise ct.ClaudeTextRejection('RESOLVED_MODEL_MISMATCH', 'other-model')

            fatal = SimpleNamespace(root=root, call=explode)
            with self.assertRaises(ct.ClaudeTextRejection) as caught:
                replay.Proposer(h, fatal, object.__new__(replay.Adapter)).call('mission', root, 'proposal')
            self.assertEqual(caught.exception.code, 'RESOLVED_MODEL_MISMATCH')
            self.assertNotIn('mission', str(caught.exception))

    def test_replay_refuses_claude_before_output_and_routes_a_ready_lane(self):
        class StopAtTransport(Exception):
            pass

        with TemporaryDirectory() as directory:
            root = Path(directory)
            fixture = root / 'fixture.json'
            fixture.write_text(json.dumps({'task': 'immutable task', 'guidance': 'Preserve supplied facts.'}))
            refused = {
                'executor': 'claude', 'launchable': False, 'boundary_proven': False, 'model_calls': 0,
                'model_requested': MODEL, 'gaps': [{'capability': 'subscription-not-attested', 'detail': 'native subscription auth was not attested'}],
                'observation': {},
            }
            args = SimpleNamespace(
                allow_unsupported_python=False, fixture=fixture, output=root / 'output',
                upstream=root / 'upstream', model=MODEL, timeout=120, executor='claude',
            )
            with patch.dict(os.environ, {}, clear=True), patch.object(replay.sys, 'version_info', (3, 12, 9)), \
                 patch.object(ex, 'qualify', return_value=refused), \
                 patch.object(replay, 'load_upstream') as load, patch.object(replay, 'Transport') as transport, \
                 patch.object(ct.subprocess, 'Popen') as launch:
                with self.assertRaises(ct.ClaudeTextRejection) as caught:
                    replay.run(args)
            self.assertIn('subscription-not-attested', str(caught.exception))
            self.assertFalse(args.output.exists())
            load.assert_not_called()
            transport.assert_not_called()
            launch.assert_not_called()

            ready = {
                'executor': 'claude', 'launchable': True, 'binary': '/fake/claude', 'config': ct.load_config(),
                'observation': {'version': '2.1.test'}, 'gaps': [], 'model_calls': 0, 'model_requested': MODEL,
            }
            h = SimpleNamespace(surface=object(), tree=SimpleNamespace(validate=lambda *a, **k: None))
            args.output = root / 'ready-output'
            with patch.dict(os.environ, {}, clear=True), patch.object(replay.sys, 'version_info', (3, 12, 9)), \
                 patch.object(ex, 'refuse_unproven', return_value=ready), \
                 patch.object(replay, 'load_upstream', return_value=h), \
                 patch.object(replay, 'Transport') as transport, \
                 patch.object(ex, 'claude_transport', side_effect=StopAtTransport):
                with self.assertRaises(StopAtTransport):
                    replay.run(args)
            transport.assert_not_called()


if __name__ == '__main__':
    unittest.main()
