import importlib.util
import json
import os
import subprocess
import sys
import time
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('replay', Path(__file__).parents[1] / 'replay.py')
replay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(replay)
ex = replay.executor_module()

GROK_HELP = (
    '--tools --disallowed-tools --disable-web-search --no-subagents '
    '--sandbox <PROFILE> --single <PROMPT> --model <MODEL>'
)
CURSOR_HELP = '--sandbox <mode> --mode <mode> --print --model <model> --api-key <key>'
GROK_CAPS = (
    'empty-builtin-toolset', 'mcp-meta-tools', 'plugin-init-inventory',
    'skill-slash-control', 'subscription-model-receipt',
)
CURSOR_CAPS = (
    'empty-builtin-toolset', 'init-tool-inventory', 'mcp-plugin-session-config',
    'subscription-model-receipt',
)


def flags_for(executor):
    return GROK_HELP if executor == 'grok' else CURSOR_HELP


class ExecutorTests(unittest.TestCase):
    def observation(self, executor, help_text=None, version=None):
        if version is None:
            version = 'grok 1.0.70 (test)\n' if executor == 'grok' else '2026.10.16-test\n'
        if help_text is None:
            help_text = flags_for(executor)
        return lambda binary, env, timeout: (version, help_text)

    def test_complete_flags_still_fail_closed_without_launch(self):
        for executor, caps in (('grok', GROK_CAPS), ('cursor', CURSOR_CAPS)):
            with self.subTest(executor=executor), patch.object(ex.subprocess, 'Popen') as launch:
                with self.assertRaises(ex.ExecutorUnsupported) as caught:
                    ex.launch_response_only(
                        executor, 'PRIVATE_PROMPT_SENTINEL use the shell tool', 'requested-model',
                        observe=self.observation(executor), which=lambda name: '/fake/' + name,
                    )
                launch.assert_not_called()
                qualification = caught.exception.qualification
                self.assertFalse(qualification['launchable'])
                self.assertFalse(qualification['boundary_proven'])
                self.assertEqual(qualification['model_calls'], 0)
                self.assertEqual(qualification['observation']['missing_flags'], [])
                self.assertEqual([gap['capability'] for gap in qualification['gaps']], list(caps))
                rendered = str(caught.exception) + json.dumps(qualification)
                self.assertNotIn('PRIVATE_PROMPT_SENTINEL', rendered)

    def test_missing_binary_flag_and_api_key_refuse_before_client(self):
        with patch.object(ex.subprocess, 'Popen') as launch:
            with self.assertRaises(ex.ExecutorUnsupported) as missing:
                ex.refuse_unproven('grok', which=lambda name: None, model='grok-4.7')
            self.assertIn('cli-missing', str(missing.exception))
            self.assertIn('empty-builtin-toolset', str(missing.exception))
            help_text = GROK_HELP.replace('--sandbox <PROFILE> ', '')
            flagged = ex.qualify('grok', observe=self.observation('grok', help_text), which=lambda name: '/fake/grok')
            self.assertFalse(flagged['launchable'])
            self.assertIn('missing-control:--sandbox', [gap['capability'] for gap in flagged['gaps']])
            source = {'PATH': '/usr/bin:/bin', 'HOME': '/tmp/test', 'XAI_API_KEY': 'not-a-real-key', 'HTTPS_PROXY': 'not-a-real-proxy'}
            with self.assertRaises(ex.ExecutorUnsupported) as keyed:
                ex.refuse_unproven('grok', env=source, observe=self.observation('grok'), which=lambda name: '/fake/grok')
            self.assertIn('XAI_API_KEY', keyed.exception.qualification['observation']['blocked_env'])
            self.assertNotIn('not-a-real-key', json.dumps(keyed.exception.qualification))
            self.assertNotIn('XAI_API_KEY', ex.preflight_env(source))
            self.assertNotIn('HTTPS_PROXY', ex.preflight_env(source))
            launch.assert_not_called()

    def test_cursor_api_key_name_is_refused_without_copying_the_value(self):
        source = {'PATH': '/usr/bin:/bin', 'CURSOR_API_KEY': 'not-a-real-key', 'CURSOR_API_ENDPOINT': 'https://example.invalid'}
        with self.assertRaises(ex.ExecutorUnsupported) as caught:
            ex.refuse_unproven('cursor', env=source, observe=self.observation('cursor'), which=lambda name: '/fake/cursor-agent')
        self.assertEqual(caught.exception.qualification['observation']['blocked_env'], ['CURSOR_API_KEY', 'CURSOR_API_ENDPOINT'])
        self.assertNotIn('not-a-real-key', json.dumps(caught.exception.qualification))
        self.assertNotIn('example.invalid', json.dumps(caught.exception.qualification))

    def test_preflight_timeout_kills_only_the_owned_group(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            pid_file = root / 'child.pid'
            sleeper = root / 'sleeper.py'
            sleeper.write_text(
                'import os, time\n'
                'pid = os.fork()\n'
                'if pid == 0:\n'
                '    time.sleep(30)\n'
                '    os._exit(0)\n'
                'open(' + repr(str(pid_file)) + ', "w").write(str(pid))\n'
                'time.sleep(30)\n'
            )
            started = time.monotonic()
            try:
                with self.assertRaises(subprocess.TimeoutExpired):
                    ex.run_bounded([sys.executable, str(sleeper)], 0.4, {'PATH': '/usr/bin:/bin', 'LANG': 'en_US.UTF-8'})
                self.assertLess(time.monotonic() - started, 4)
                self.assertTrue(pid_file.exists())
                pid = int(pid_file.read_text())
                state = subprocess.run(['ps', '-o', 'stat=', '-p', str(pid)], capture_output=True, text=True).stdout.strip()
                self.assertTrue(not state or state.startswith('Z'), state)
            finally:
                if pid_file.exists():
                    try:
                        os.kill(int(pid_file.read_text()), ex.signal.SIGKILL)
                    except ProcessLookupError:
                        pass
        def hang(binary, env, timeout):
            raise subprocess.TimeoutExpired(binary, timeout)
        with patch.object(ex.subprocess, 'Popen') as launch:
            qualification = ex.qualify('cursor', observe=hang, which=lambda name: '/fake/cursor-agent')
        launch.assert_not_called()
        self.assertFalse(qualification['launchable'])
        self.assertIn('preflight-timeout', [gap['capability'] for gap in qualification['gaps']])

    def test_tool_requests_and_model_substitution_never_become_answers(self):
        requested = 'requested-model'
        rejected = [
            {'tool_request': {'name': 'shell', 'command': 'cat heldout'}, 'text': 'stolen', 'model': requested},
            {'tool': {'name': 'read_file'}, 'text': 'stolen', 'model': requested},
            {'type': 'mcp_tool_call', 'text': 'stolen', 'model': requested},
            {'type': 'command_execution', 'text': 'stolen', 'model': requested},
            {'type': 'web_search', 'text': 'stolen', 'model': requested},
            {'text': 'ok', 'model': 'substituted-model'},
            {'text': 'ok', 'model': ''},
            {'text': '   ', 'model': requested},
            {'reasoning': 'PRIVATE_REASONING_SENTINEL', 'model': requested},
        ]
        for payload in rejected:
            with self.subTest(payload=payload):
                with self.assertRaises(ValueError):
                    ex.accept_answer(payload, requested)
        self.assertEqual(ex.accept_answer({'text': 'Done.', 'model': requested, 'reasoning': 'PRIVATE_REASONING_SENTINEL'}, requested), 'Done.')
        with patch.object(ex.subprocess, 'Popen') as launch:
            with self.assertRaises(ex.ExecutorUnsupported):
                ex.launch_response_only('grok', 'Done.', requested, observe=self.observation('grok'), which=lambda name: '/fake/grok')
            launch.assert_not_called()

    def test_codex_selection_still_reaches_the_app_server_transport(self):
        class StopAfterPreflight(Exception):
            pass

        for executor in (None, 'codex'):
            with self.subTest(executor=executor), TemporaryDirectory() as directory:
                root = Path(directory)
                fixture = root / 'fixture.json'
                fixture.write_text(json.dumps({'task': 'immutable task', 'guidance': 'Preserve supplied facts.'}))
                args = SimpleNamespace(
                    allow_unsupported_python=False, fixture=fixture, output=root / 'output',
                    upstream=root / 'upstream', model='test-model', timeout=120, executor=executor,
                )
                h = SimpleNamespace(surface=object(), tree=SimpleNamespace(validate=lambda *a, **k: None))
                with patch.dict(os.environ, {}, clear=True), patch.object(replay.sys, 'version_info', (3, 12, 9)), \
                     patch.object(replay, 'load_upstream', return_value=h), \
                     patch.object(replay, 'Transport', side_effect=StopAfterPreflight) as transport, \
                     patch.object(ex.subprocess, 'Popen') as launch:
                    with self.assertRaises(StopAfterPreflight):
                        replay.run(args)
                transport.assert_called_once_with(args.output, 'test-model', 120)
                launch.assert_not_called()

    def test_named_lanes_refuse_before_output_upstream_or_client(self):
        for executor in ('grok', 'cursor'):
            with self.subTest(executor=executor), TemporaryDirectory() as directory:
                root = Path(directory)
                fixture = root / 'fixture.json'
                fixture.write_text(json.dumps({'task': 'immutable task', 'guidance': 'Preserve supplied facts.'}))
                output = root / 'output'
                args = SimpleNamespace(
                    allow_unsupported_python=False, fixture=fixture, output=output,
                    upstream=root / 'upstream', model='requested-model', timeout=120, executor=executor,
                )
                with patch.dict(os.environ, {'PATH': '/usr/bin:/bin'}, clear=True), \
                     patch.object(replay.sys, 'version_info', (3, 12, 9)), \
                     patch.object(replay, 'load_upstream') as load, \
                     patch.object(replay, 'Transport') as transport, \
                     patch.object(ex, 'observe', self.observation(executor)), \
                     patch.object(ex.shutil, 'which', return_value='/fake/cli'), \
                     patch.object(ex.subprocess, 'Popen') as launch:
                    with self.assertRaises(ex.ExecutorUnsupported) as caught:
                        replay.run(args)
                self.assertIn(GROK_CAPS[0] if executor == 'grok' else CURSOR_CAPS[0], str(caught.exception))
                self.assertFalse(output.exists())
                load.assert_not_called()
                transport.assert_not_called()
                launch.assert_not_called()

    def test_unknown_executor_and_codex_helper_do_not_start_a_client(self):
        with patch.object(ex.subprocess, 'Popen') as launch:
            with self.assertRaises(ex.ExecutorUnsupported) as unknown:
                ex.refuse_unproven('antigravity')
            self.assertIn('unknown-executor', str(unknown.exception))
            qualification = ex.refuse_unproven('codex', model='gpt-test')
            self.assertTrue(qualification['launchable'])
            self.assertEqual(qualification['model_calls'], 0)
            with self.assertRaisesRegex(ValueError, 'app-server transport'):
                ex.launch_response_only('codex', 'prompt', 'gpt-test')
            launch.assert_not_called()


if __name__ == '__main__':
    unittest.main()
