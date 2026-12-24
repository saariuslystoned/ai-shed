import importlib.util
import io
import json
import os
import subprocess
import sys
import time
from pathlib import Path
import tempfile
import tomllib
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, patch

spec = importlib.util.spec_from_file_location('replay', Path(__file__).parents[1] / 'replay.py')
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)

class StubProposerError(RuntimeError):
    def __init__(self, message, **kwargs):
        super().__init__(message)
        self.attempts = kwargs.get("attempts", 0)

class SafetyTests(unittest.TestCase):
    def git_fixture(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name) / 'source'
        root.mkdir()
        files = {'pyproject.toml': '[project]\nname="fixture"\nversion="0"\n',
                 'harness2/__init__.py': '', 'harness2/core/__init__.py': '',
                 'harness2/substrate/__init__.py': '',
                 'harness2/substrate/codex.py': 'CODEX_SURFACE = {}\n',
                 'harness2/config.py': 'from pathlib import Path\nROOT = Path(__file__).parent.parent if (Path(__file__).parent.parent / "pyproject.toml").is_file() else Path.cwd()\n'}
        for name in ('spec', 'tree', 'recursion', 'selection', 'library', 'proposer'):
            files['harness2/core/' + name + '.py'] = 'from .. import config\nROOT = config.ROOT\n'
        for name, content in files.items():
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
        def git(*args):
            return subprocess.check_output(['git', '-C', str(root), *args], text=True).strip()
        git('init', '-q')
        git('add', '.')
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
        pin = git('rev-parse', 'HEAD')
        return root, pin

    def clear_fixture_imports(self):
        for name in list(sys.modules):
            if name == 'harness2' or name.startswith('harness2.'):
                del sys.modules[name]

    def test_accept_completed_answer_and_account_usage(self):
        raw = '\n'.join(json.dumps(e) for e in [
            {'type': 'item.completed', 'item': {'type': 'agent_message', 'text': 'Done.'}},
            {'type': 'turn.completed', 'usage': {'input_tokens': 12, 'output_tokens': 3, 'other': 'not retained'}}])
        answer, events, usage = r.parse_events(raw)
        self.assertEqual(answer, 'Done.')
        self.assertEqual(usage, {'input_tokens': 12, 'output_tokens': 3})
        self.assertNotIn('Done.', json.dumps(events))

    def test_action_or_incomplete_turn_never_qualifies(self):
        events = [{'type': 'turn.failed'}, {'type': 'unknown.event'}, {'type': 'turn.started'}]
        events += [{'type': 'item.completed', 'item': {'type': kind}} for kind in (
            'command_execution', 'mcp_tool_call', 'web_search', 'file_change',
            'image_generation', 'collab_tool_call', 'unknown_action')]
        for event in events:
            with self.subTest(event=event), self.assertRaises(ValueError):
                r.parse_events(json.dumps(event))

    def test_each_call_uses_restrictive_profile_and_minimal_environment(self):
        with tempfile.TemporaryDirectory() as d:
            tr = object.__new__(r.Transport)
            tr.calls, tr.root, tr.model, tr.timeout, tr.binary = 0, Path(d), 'test-model', 1, 'codex'
            proc = SimpleNamespace(pid=12345, communicate=lambda *a, **kw: (b'', b''))
            parent_env = {'HOME': '/home/test', 'CODEX_HOME': '/home/test/codex', 'USER': 'test',
                          'LOGNAME': 'test', 'TMPDIR': d, 'PATH': '/untrusted/bin', 'LANG': 'untrusted',
                          'H2_FAKE_CREDENTIAL_SENTINEL': 'not-a-real-credential',
                          'OPENAI_API_KEY': 'not-a-real-key', 'HTTPS_PROXY': 'not-a-real-proxy'}
            expected_env = {key: parent_env[key] for key in ('HOME', 'CODEX_HOME', 'USER', 'LOGNAME', 'TMPDIR')}
            expected_env.update(PATH='/usr/bin:/bin:/usr/sbin:/sbin', LANG='en_US.UTF-8')
            expected_disabled = ('shell_tool', 'code_mode_host', 'apps', 'plugins', 'hooks', 'browser_use',
                                 'browser_use_external', 'computer_use', 'image_generation', 'view_image',
                                 'multi_agent', 'multi_agent_v2', 'skill_search', 'skill_mcp_dependency_install')
            with patch.dict(os.environ, parent_env, clear=True), patch.object(r.subprocess, 'Popen', return_value=proc) as launch, patch.object(r.os, 'killpg'), patch.object(r, 'RpcSession') as rpc:
                rpc.return_value.run.return_value = ('Done.', [], {})
                for attempt in range(9):
                    self.assertEqual(tr.call('synthetic', str(attempt)), 'Done.')
            profiles = set()
            for call in launch.call_args_list:
                argv = call.args[0]
                self.assertEqual(argv[:4], ['codex', 'app-server', '--listen', 'stdio://'])
                config = tomllib.loads('\n'.join(argv[i + 1] for i, value in enumerate(argv) if value == '-c'))
                profile = config.pop('default_permissions')
                profiles.add(profile)
                self.assertTrue(profile.startswith('h2-response-only-'))
                permissions = config.pop('permissions')
                self.assertEqual(set(permissions), {profile})
                filesystem = permissions[profile]['filesystem']
                self.assertEqual(filesystem.pop(':minimal'), 'read')
                self.assertEqual(list(filesystem.values()), ['read'])
                self.assertEqual(Path(next(iter(filesystem))).name.startswith('h2-input-'), True)
                self.assertEqual(permissions[profile]['network'], {'enabled': False})
                self.assertEqual(config, {'model_provider': 'openai', 'model_providers': {}, 'forced_login_method': 'chatgpt',
                                          'approval_policy': 'never', 'web_search': 'disabled', 'mcp_servers': {},
                                          'tools': {'update_plan': {'enabled': False}}})
                self.assertIn('--strict-config', argv)
                self.assertNotIn('--sandbox', argv)
                self.assertNotIn('--ignore-user-config', argv)
                self.assertEqual([argv[i + 1] for i, value in enumerate(argv) if value == '--disable'], list(expected_disabled))
                self.assertEqual(call.kwargs['env'], expected_env)
                self.assertNotIn('OPENAI_API_KEY', call.kwargs['env'])
                self.assertNotIn('HTTPS_PROXY', call.kwargs['env'])
                self.assertNotIn('H2_FAKE_CREDENTIAL_SENTINEL', call.kwargs['env'])
                self.assertTrue(call.kwargs['start_new_session'])
                self.assertEqual(call.kwargs['stderr'], subprocess.DEVNULL)
            self.assertEqual(len(profiles), 9)
            self.assertEqual(tr.calls, 9)

    def test_cli_preflight_uses_minimal_environment_and_requires_controls(self):
        help_text = '--strict-config --config --disable --listen'
        features = '\n'.join(feature + ' stable true' for feature in r.DISABLED_FEATURES)
        with patch.dict(os.environ, {'H2_FAKE_CREDENTIAL_SENTINEL': 'not-a-real-credential'}, clear=True), patch.object(r.shutil, 'which', return_value='/bin/codex'), patch.object(r.subprocess, 'check_output', side_effect=['version', help_text, features]) as check:
            r.Transport(Path('/unused'), 'model', 1)
        self.assertEqual([call.args[0] for call in check.call_args_list], [
            ['/bin/codex', '--version'], ['/bin/codex', 'app-server', '--help'], ['/bin/codex', 'features', 'list']])
        for call in check.call_args_list:
            self.assertEqual(call.kwargs['env'], {'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'LANG': 'en_US.UTF-8'})
        for outputs, message in [(['version', help_text.replace('--strict-config', '')], 'missing required flag'),
                                 (['version', help_text, features.replace('shell_tool stable true', '')], 'missing required response-only')]:
            with self.subTest(message=message), patch.object(r.shutil, 'which', return_value='/bin/codex'), patch.object(r.subprocess, 'check_output', side_effect=outputs), patch.object(r.subprocess, 'Popen') as launch:
                with self.assertRaisesRegex(ValueError, message):
                    r.Transport(Path('/unused'), 'model', 1)
                launch.assert_not_called()

    def test_config_or_startup_error_fails_without_accepting_answer_or_retry(self):
        for failure in (None, OSError('synthetic startup failure')):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as d:
                tr = object.__new__(r.Transport)
                tr.calls, tr.root, tr.model, tr.timeout, tr.binary = 0, Path(d), 'test-model', 1, 'codex'
                raw = '\n'.join(json.dumps(e) for e in [
                    {'type': 'item.completed', 'item': {'type': 'agent_message', 'text': 'Rejected answer.'}},
                    {'type': 'turn.completed'}])
                proc = SimpleNamespace(pid=12345, returncode=2, communicate=lambda *a, **kw: (raw, 'private diagnostic'))
                with patch.object(r.subprocess, 'Popen', return_value=proc, side_effect=failure) as launch, patch.object(r.os, 'killpg'), patch.object(r, 'RpcSession', side_effect=ValueError('protocol startup refused')):
                    with self.assertRaises((ValueError, OSError)):
                        tr.call('synthetic', 'failed')
                launch.assert_called_once()
                record = Path(d) / 'calls' / 'failed'
                self.assertEqual(json.loads((record / 'result.json').read_text())['status'], 'failed')
                self.assertFalse((record / 'answer.txt').exists())
                self.assertFalse((record / 'events.safe.json').exists())
                self.assertNotIn('private diagnostic', ''.join(p.read_text() for p in record.iterdir()))

    def rpc_fixture(self, replies):
        proc = SimpleNamespace(stdin=io.StringIO(), pid=12345)
        session = r.RpcSession(proc, time.monotonic() + 5, 'h2-test-profile')
        session.receive = Mock(side_effect=replies)
        session.probe_boundary = Mock()
        return session, proc

    def attested_thread(self):
        return {'activePermissionProfile': {'id': 'h2-test-profile', 'extends': None},
                'approvalPolicy': 'never', 'modelProvider': 'openai',
                'thread': {'id': 't1', 'ephemeral': True}}

    def disabled_features(self):
        return {'id': 5, 'result': {'data': [{'name': name, 'enabled': False} for name in r.DISABLED_FEATURES]}}

    def quiet_mcp(self):
        return {'id': 6, 'result': {'data': [{'name': 'synthetic-server', 'runtimeStatus': 'disabled', 'tools': {}}]}}

    def quiet_apps(self):
        return {'id': 7, 'result': {'apps': [{'id': 'synthetic-app', 'callable': False, 'enabled': False}]}}

    def test_rpc_disables_named_mcp_and_attests_before_turn(self):
        session, proc = self.rpc_fixture([
            {'id': 1, 'result': {}},
            {'id': 2, 'result': {'account': {'type': 'chatgpt', 'email': 'discard@example.invalid'}}},
            {'id': 3, 'result': {'data': [{'name': 'synthetic-server', 'tools': {'secretTool': {'token': 'discard'}}, 'authStatus': 'bearerToken'}]}},
            {'id': 4, 'result': self.attested_thread()},
            self.disabled_features(),
            self.quiet_mcp(),
            self.quiet_apps(),
            {'id': 8, 'result': {'turn': {'id': 'turn1'}}},
            {'method': 'item/completed', 'params': {'threadId': 't1', 'item': {'type': 'reasoning', 'content': ['discard me']}}},
            {'method': 'item/completed', 'params': {'threadId': 't1', 'item': {'type': 'agentMessage', 'text': 'Done.'}}},
            {'method': 'thread/tokenUsage/updated', 'params': {'threadId': 't1', 'tokenUsage': {'last': {'inputTokens': 10, 'outputTokens': 2}}}},
            {'method': 'turn/completed', 'params': {'threadId': 't1', 'turn': {'status': 'completed', 'items': []}}},
        ])
        def probe(workspace):
            self.assertNotIn('turn/start', proc.stdin.getvalue())
        session.probe_boundary.side_effect = probe
        answer, events, usage = session.run('/tmp/owned', 'requested-model', 'synthetic')
        self.assertEqual(answer, 'Done.')
        self.assertEqual(usage, {'input_tokens': 10, 'output_tokens': 2})
        self.assertNotIn('discard', json.dumps(events))
        sent = [json.loads(line) for line in proc.stdin.getvalue().splitlines()]
        self.assertEqual([item['method'] for item in sent], [
            'initialize', 'initialized', 'account/read', 'mcpServerStatus/list', 'thread/start',
            'experimentalFeature/list', 'mcpServerStatus/list', 'app/installed', 'turn/start'])
        self.assertEqual(sent[2]['params'], {'refreshToken': False})
        self.assertEqual(sent[4]['params']['permissions'], 'h2-test-profile')
        self.assertEqual(sent[4]['params']['config'], {
            'mcp_servers': {'synthetic-server': {'enabled': False}},
            'tools': {'update_plan': {'enabled': False}},
        })
        self.assertNotIn('secretTool', json.dumps(sent[4]))
        self.assertNotIn('bearerToken', json.dumps(sent))
        self.assertEqual(sent[8]['params']['permissions'], 'h2-test-profile')

    def test_rpc_refuses_missing_conflicting_auth_or_profile_before_any_turn(self):
        variants = [({}, self.attested_thread()), ({'type': 'apiKey'}, self.attested_thread()),
                    ({'type': 'chatgpt'}, {**self.attested_thread(), 'activePermissionProfile': None}),
                    ({'type': 'chatgpt'}, {**self.attested_thread(), 'activePermissionProfile': {'id': ':read-only'}}),
                    ({'type': 'chatgpt'}, {**self.attested_thread(), 'modelProvider': 'alternate'}),
                    ({'type': 'chatgpt'}, {**self.attested_thread(), 'approvalPolicy': 'on-request'})]
        for account, thread in variants:
            with self.subTest(account=account, thread=thread):
                session, proc = self.rpc_fixture([
                    {'id': 1, 'result': {}}, {'id': 2, 'result': {'account': account}},
                    {'id': 3, 'result': {'data': []}}, {'id': 4, 'result': thread}])
                with self.assertRaises(ValueError):
                    session.run('/tmp/owned', 'model', 'synthetic')
                self.assertNotIn('turn/start', proc.stdin.getvalue())
                session.probe_boundary.assert_not_called()

    def test_rpc_refuses_callable_mcp_apps_or_failed_probe_before_turn(self):
        cases = [
            [self.disabled_features(), {'id': 6, 'result': {'data': [{'runtimeStatus': 'connected', 'tools': {'call': {}}}]}}, self.quiet_apps()],
            [self.disabled_features(), self.quiet_mcp(), {'id': 7, 'result': {'apps': [{'callable': True, 'enabled': False}]}}],
            [{'id': 5, 'result': {'data': [{'name': 'apps', 'enabled': True}]}}, self.quiet_mcp(), self.quiet_apps()],
            [self.disabled_features(), {'id': 6, 'result': {'data': [], 'nextCursor': 'more'}}, self.quiet_apps()],
        ]
        for tail in cases:
            replies = [
                {'id': 1, 'result': {}},
                {'id': 2, 'result': {'account': {'type': 'chatgpt'}}},
                {'id': 3, 'result': {'data': [{'name': 'synthetic-server'}]}},
                {'id': 4, 'result': self.attested_thread()},
                *tail,
            ]
            session, proc = self.rpc_fixture(replies)
            with self.assertRaises(ValueError):
                session.run('/tmp/owned', 'model', 'synthetic')
            self.assertNotIn('turn/start', proc.stdin.getvalue())
        session, proc = self.rpc_fixture([
            {'id': 1, 'result': {}}, {'id': 2, 'result': {'account': {'type': 'chatgpt'}}},
            {'id': 3, 'result': {'data': []}}, {'id': 4, 'result': self.attested_thread()},
            self.disabled_features(), self.quiet_mcp(), self.quiet_apps()])
        session.probe_boundary.side_effect = ValueError('synthetic policy conflict')
        with self.assertRaises(ValueError):
            session.run('/tmp/owned', 'model', 'synthetic')
        self.assertNotIn('turn/start', proc.stdin.getvalue())

    def test_rpc_probe_or_unsupported_protocol_failure_prevents_turn(self):
        for first in ({'id': 1, 'error': {'code': -32601}}, {'id': 1, 'method': 'approval/request', 'params': {}}):
            session, proc = self.rpc_fixture([first])
            with self.assertRaises(ValueError):
                session.run('/tmp/owned', 'model', 'synthetic')
            self.assertNotIn('turn/start', proc.stdin.getvalue())

    def test_rpc_discovery_requires_complete_well_formed_pages(self):
        for result in ({}, {'data': None}, {'data': {}}, {'data': [None]},
                       {'data': [{}]}, {'data': [], 'nextCursor': False},
                       {'data': [], 'nextCursor': ''}):
            with self.subTest(result=result):
                session, _ = self.rpc_fixture([{'id': 1, 'result': result}])
                with self.assertRaises(ValueError):
                    session.mcp_names()
        session, proc = self.rpc_fixture([
            {'id': 1, 'result': {'data': [{'name': 'first'}], 'nextCursor': 'page2'}},
            {'id': 2, 'result': {'data': [{'name': 'second'}], 'nextCursor': None}},
        ])
        self.assertEqual(session.mcp_names(), ['first', 'second'])
        sent = [json.loads(line) for line in proc.stdin.getvalue().splitlines()]
        self.assertEqual(sent[1]['params']['cursor'], 'page2')

    def test_rpc_malformed_attestation_inventories_never_start_turn(self):
        bad_mcp = ({}, {'data': None}, {'data': {}}, {'data': [None]},
                   {'data': [{'name': 'server', 'runtimeStatus': 'disabled'}]},
                   {'data': [{'name': 'server', 'runtimeStatus': 'disabled', 'tools': None}]},
                   {'data': [{'runtimeStatus': 'disabled', 'tools': {}}]})
        bad_apps = ({}, {'apps': None}, {'apps': {}}, {'apps': [None]}, {'apps': [{}]},
                    {'apps': [{'callable': False}]},
                    {'apps': [{'callable': None, 'enabled': False}]},
                    {'apps': [{'callable': False, 'enabled': 0}]},
                    {'apps': [], 'nextCursor': 'more'})
        tails = [[{'id': 5, 'result': {}}, self.quiet_mcp(), self.quiet_apps()]]
        tails += [[self.disabled_features(), {'id': 6, 'result': value}, self.quiet_apps()]
                  for value in bad_mcp]
        tails += [[self.disabled_features(), self.quiet_mcp(), {'id': 7, 'result': value}]
                  for value in bad_apps]
        for tail in tails:
            with self.subTest(tail=tail):
                session, proc = self.rpc_fixture([
                    {'id': 1, 'result': {}},
                    {'id': 2, 'result': {'account': {'type': 'chatgpt'}}},
                    {'id': 3, 'result': {'data': []}},
                    {'id': 4, 'result': self.attested_thread()},
                    *tail,
                ])
                with self.assertRaises(ValueError):
                    session.run('/tmp/owned', 'model', 'synthetic')
                self.assertNotIn('turn/start', proc.stdin.getvalue())
                session.probe_boundary.assert_not_called()

    def test_rpc_boundary_preserves_foreign_canary_and_cleans_owned_paths(self):
        for fail in (False, True):
            with self.subTest(fail=fail), tempfile.TemporaryDirectory() as directory:
                parent = Path(directory)
                workspace = parent / 'workspace'
                workspace.mkdir()
                foreign = parent / 'outside-canary'
                foreign.write_text('preserve foreign file')
                session = r.RpcSession(SimpleNamespace(), time.monotonic() + 5, 'h2-test-profile')
                outside_paths = []
                def request(method, params):
                    self.assertEqual(method, 'command/exec')
                    self.assertEqual(params['permissionProfile'], 'h2-test-profile')
                    outside = Path(params['command'][5])
                    outside_paths.append(outside)
                    self.assertNotEqual(outside, foreign)
                    self.assertEqual(outside.read_text(), 'h2-outside')
                    self.assertEqual((workspace / 'outside-link').resolve(), outside.resolve())
                    self.assertEqual(foreign.read_text(), 'preserve foreign file')
                    if fail:
                        raise ValueError('synthetic RPC failure')
                    return {'exitCode': 0, 'stdout': 'h2-boundary-ok'}
                session.request = request
                sock = MagicMock()
                sock.__enter__.return_value = sock
                sock.getsockname.return_value = ('127.0.0.1', 12345)
                with patch.object(r.socket, 'socket', return_value=sock):
                    if fail:
                        with self.assertRaises(ValueError):
                            session.probe_boundary(workspace)
                    else:
                        session.probe_boundary(workspace)
                self.assertEqual(foreign.read_text(), 'preserve foreign file')
                self.assertFalse(outside_paths[0].exists())
                self.assertEqual(list(workspace.iterdir()), [])
                self.assertCountEqual(list(parent.iterdir()), [workspace, foreign])

    def test_rpc_refuses_actions_unknown_events_and_auth_changes(self):
        for value in [
            {'method': 'item/completed', 'params': {'threadId': 't1', 'item': {'type': 'commandExecution'}}},
            {'method': 'item/completed', 'params': {'threadId': 't1', 'item': {'type': 'mcpToolCall'}}},
            {'method': 'new/unknown', 'params': {'threadId': 't1'}},
            {'method': 'account/updated', 'params': {'authMode': 'apikey'}},
            {'method': 'turn/completed', 'params': {'threadId': 't1', 'turn': {'status': 'failed'}}},
        ]:
            session, _ = self.rpc_fixture([])
            session.thread_id = 't1'
            with self.subTest(value=value), self.assertRaises(ValueError):
                session.notice(value)

    def test_rpc_accepts_only_scoped_inert_metadata_without_retaining_payloads(self):
        session, _ = self.rpc_fixture([])
        session.thread_id = 't1'
        fixtures = [
            ('thread/name/updated', {'threadName': 'private metadata sentinel'}),
            ('turn/moderationMetadata', {'turnId': 'turn1', 'metadata': {'private': 'private metadata sentinel'}}),
            ('model/safetyBuffering/updated', {'turnId': 'turn1', 'model': 'requested-model',
                'useCases': ['private metadata sentinel'], 'reasons': [],
                'showBufferingUi': True, 'fasterModel': None}),
        ]
        self.assertEqual({method for method, _ in fixtures}, r.INERT_THREAD_NOTIFICATIONS)
        for method, payload in fixtures:
            with self.subTest(method=method):
                session.notice({'method': method, 'params': {'threadId': 't1', **payload}})
                with self.assertRaises(r.ProtocolRejection):
                    session.notice({'method': method, 'params': {'threadId': 'foreign', **payload}})
        self.assertEqual(session.events, [])
        self.assertEqual(session.usage, {})
        self.assertFalse(session.completed)

    def test_rpc_plan_tool_and_action_notifications_remain_rejected(self):
        for method, payload in [
            ('turn/plan/updated', {'plan': [], 'explanation': None}),
            ('item/plan/delta', {'itemId': 'plan1', 'delta': 'text'}),
            ('item/completed', {'item': {'type': 'plan', 'id': 'plan1', 'text': 'text'}}),
            ('item/commandExecution/outputDelta', {'delta': 'text'}),
            ('item/mcpToolCall/progress', {'message': 'text'}),
            ('hook/started', {'run': {}}),
            ('rawResponseItem/completed', {'item': {}}),
        ]:
            session, _ = self.rpc_fixture([])
            session.thread_id = 't1'
            with self.subTest(method=method), self.assertRaises(r.ProtocolRejection) as error:
                session.notice({'method': method, 'params': {'threadId': 't1', **payload}})
            self.assertEqual(error.exception.method, method)

    def test_transport_records_only_sanitized_rejected_method(self):
        for method, expected in [('turn/newMetadata', 'turn/newMetadata'),
                                 ('bad method with private payload', 'invalid-or-missing-method')]:
            with self.subTest(method=method), tempfile.TemporaryDirectory() as directory:
                tr = object.__new__(r.Transport)
                tr.calls, tr.root, tr.model, tr.timeout, tr.binary = 0, Path(directory), 'test-model', 1, 'codex'
                session, _ = self.rpc_fixture([])
                session.thread_id = 't1'
                session.run = Mock(side_effect=lambda *args: session.notice({
                    'method': method, 'params': {'threadId': 't1', 'reasoning': 'PRIVATE_PAYLOAD_SENTINEL'}}))
                proc = SimpleNamespace(pid=12345, communicate=lambda **kwargs: (b'', b''))
                with patch.object(r.subprocess, 'Popen', return_value=proc), patch.object(r.os, 'killpg'), \
                     patch.object(r, 'RpcSession', return_value=session), self.assertRaises(r.ProtocolRejection):
                    tr.call('synthetic', 'rejected')
                result = json.loads((tr.root / 'calls/rejected/result.json').read_text())
                self.assertEqual(result['rejected_protocol_method'], expected)
                self.assertEqual(result['status'], 'failed')
                contents = ''.join(p.read_text() for p in (tr.root / 'calls/rejected').iterdir())
                self.assertNotIn('PRIVATE_PAYLOAD_SENTINEL', contents)
                self.assertNotIn('private payload', contents)

    def test_rpc_server_requests_report_method_and_still_refuse(self):
        session, _ = self.rpc_fixture([{'id': 1, 'method': 'item/tool/request',
                                      'params': {'private': 'PRIVATE_PAYLOAD_SENTINEL'}}])
        with self.assertRaises(r.ProtocolRejection) as error:
            session.request('initialize', {})
        self.assertEqual(error.exception.method, 'item/tool/request')
        self.assertNotIn('PRIVATE_PAYLOAD_SENTINEL', str(error.exception))

    def test_candidate_cannot_expand_editable_surface(self):
        adapter = object.__new__(r.Adapter)
        adapter.validate_tree({'AGENTS.md': 'Preserve facts.'})
        for tree in [{'AGENTS.md': ''}, {'AGENTS.md': 'x', 'scripts/send.py': 'x'}, {'../AGENTS.md': 'x'}]:
            with self.subTest(tree=tree), self.assertRaises(ValueError): adapter.validate_tree(tree)

    def test_old_fixture_defaults_preserve_benchmark_identity_and_prompts(self):
        fixture = r.validate_fixture({'task': 'task', 'guidance': 'guidance'})
        self.assertEqual(fixture['benchmark'], r.DEFAULT_BENCHMARK)
        h = SimpleNamespace(
            surface=object(),
            spec=SimpleNamespace(
                ChannelSpec=lambda *args: args,
                BenchPrompts=lambda **kwargs: SimpleNamespace(**kwargs),
                BenchSpec=lambda **kwargs: SimpleNamespace(**kwargs),
            ),
        )
        adapter = r.Adapter(h, None, fixture, Path('/tmp/base'), Path('/tmp/root'))
        self.assertEqual(adapter.spec.name, 'handoff-replay')
        self.assertEqual(adapter.tasks(), ['handoff'])
        self.assertEqual(adapter.domain_of('handoff'), 'worker-handoff')
        self.assertEqual(adapter.spec.prompts.work, 'write a reliable worker handoff from supplied facts')
        self.assertEqual(adapter.spec.prompts.yardstick, 'A coordinator must be able to continue the assigned work without inventing facts.')

    def test_configured_metadata_reaches_bench_spec_and_task_key(self):
        fixture = r.validate_fixture({
            'task': 'immutable task',
            'guidance': 'editable guidance',
            'benchmark': {
                'name': 'acceptance-planning-replay',
                'task_id': 'acceptance-plan',
                'domain': 'acceptance-planning',
                'prompts': {
                    'work': 'plan acceptance from supplied facts',
                    'inv_levers': 'Improve fact preservation.',
                    'dom_levers': 'Improve planning clarity.',
                    'yardstick': 'A planner continues without invented facts.',
                },
            },
        })
        h = SimpleNamespace(
            surface=object(),
            spec=SimpleNamespace(
                ChannelSpec=lambda *args: args,
                BenchPrompts=lambda **kwargs: SimpleNamespace(**kwargs),
                BenchSpec=lambda **kwargs: SimpleNamespace(**kwargs),
            ),
        )
        adapter = r.Adapter(h, None, fixture, Path('/tmp/base'), Path('/tmp/root'))
        self.assertEqual(adapter.spec.name, 'acceptance-planning-replay')
        self.assertEqual(adapter.tasks(), ['acceptance-plan'])
        self.assertEqual(adapter.domain_of('acceptance-plan'), 'acceptance-planning')
        self.assertEqual(adapter.spec.prompts.work, 'plan acceptance from supplied facts')
        self.assertEqual(adapter.spec.prompts.inv_levers, 'Improve fact preservation.')
        self.assertEqual(adapter.spec.prompts.dom_levers, 'Improve planning clarity.')
        self.assertEqual(adapter.spec.prompts.yardstick, 'A planner continues without invented facts.')

    def test_malformed_benchmark_rejected_before_upstream_or_provider(self):
        malformed = [
            {'name': 'x', 'task_id': 't', 'domain': 'd', 'prompts': {}},
            {'name': 'x', 'task_id': 't', 'domain': 'd', 'prompts': {
                'work': 'x', 'inv_levers': 'x', 'dom_levers': 'x', 'yardstick': 'x', 'extra': 'x'}},
            {'name': 'x', 'task_id': 't', 'domain': 'd', 'prompts': {
                'work': ' ', 'inv_levers': 'x', 'dom_levers': 'x', 'yardstick': 'x'}},
            {'name': 'x', 'task_id': 't', 'domain': 'd', 'prompts': {
                'work': 'x', 'inv_levers': 'x', 'dom_levers': 'x', 'yardstick': 'x'}, 'extra': 'x'},
        ]
        for benchmark in malformed:
            with self.subTest(benchmark=benchmark), tempfile.TemporaryDirectory() as d:
                fixture = Path(d) / 'fixture.json'
                fixture.write_text(json.dumps({'task': 'task', 'guidance': 'guidance', 'benchmark': benchmark}))
                args = SimpleNamespace(
                    allow_unsupported_python=False, fixture=fixture, output=Path(d) / 'output',
                    upstream=Path(d) / 'upstream', model='model', timeout=120,
                )
                with patch.object(r, 'load_upstream') as load, patch.object(r, 'Transport') as transport:
                    with self.assertRaises(ValueError):
                        r.run(args)
                    load.assert_not_called()
                    transport.assert_not_called()

    def test_invalid_baseline_tree_rejected_before_transport(self):
        cases = (
            ('x' * 8001, 'always-on content exceeds cap'),
            ('Run python3 scripts/missing.py', 'invoked script is not in the harness'),
        )
        for guidance, error in cases:
            with self.subTest(error=error), tempfile.TemporaryDirectory() as d:
                fixture = Path(d) / 'fixture.json'
                fixture.write_text(json.dumps({'task': 'immutable task', 'guidance': guidance}))
                args = SimpleNamespace(allow_unsupported_python=False, fixture=fixture,
                                       output=Path(d) / 'output', upstream=Path(d) / 'upstream',
                                       model='model', timeout=120)
                h = SimpleNamespace(surface=object(), tree=SimpleNamespace(
                    validate=Mock(side_effect=ValueError(error)), write_tree=Mock()))
                with patch.dict(os.environ, {}, clear=True), \
                     patch.object(r.sys, 'version_info', (3, 12, 9)), \
                     patch.object(r, 'load_upstream', return_value=h), \
                     patch.object(r, 'Transport', side_effect=AssertionError('transport started')) as transport:
                    with self.assertRaisesRegex(ValueError, error):
                        r.run(args)
                h.tree.validate.assert_called_once_with(
                    h.surface, {'AGENTS.md': guidance}, allow_subagents=False)
                h.tree.write_tree.assert_not_called()
                transport.assert_not_called()

    def test_valid_baseline_validated_before_transport_without_limiting_task(self):
        class StopAfterPreflight(Exception):
            pass

        with tempfile.TemporaryDirectory() as d:
            guidance = 'Preserve supplied decisions and authority.'
            fixture = Path(d) / 'fixture.json'
            fixture.write_text(json.dumps({'task': 'immutable context ' * 1000,
                                           'guidance': guidance}))
            args = SimpleNamespace(allow_unsupported_python=False, fixture=fixture,
                                   output=Path(d) / 'output', upstream=Path(d) / 'upstream',
                                   model='model', timeout=120)
            h = SimpleNamespace(surface=object(), tree=SimpleNamespace(validate=Mock()))
            sequence = Mock()
            sequence.attach_mock(h.tree.validate, 'validate')
            with patch.dict(os.environ, {}, clear=True), \
                 patch.object(r.sys, 'version_info', (3, 12, 9)), \
                 patch.object(r, 'load_upstream', return_value=h), \
                 patch.object(r, 'Transport', side_effect=StopAfterPreflight) as transport:
                sequence.attach_mock(transport, 'transport')
                with self.assertRaises(StopAfterPreflight):
                    r.run(args)
            self.assertEqual(sequence.mock_calls, [
                unittest.mock.call.validate(h.surface, {'AGENTS.md': guidance}, allow_subagents=False),
                unittest.mock.call.transport(args.output, 'model', 120),
            ])

    def test_unsafe_benchmark_path_identifiers_rejected_before_output_or_upstream(self):
        invalid = ('.', '..', '\x00', 'task\x00id', 'task/id', 'task\\id',
                   '/task', '..\\task', ' task', 'task ', 'task.', 'task:id')
        for key in ('task_id', 'domain'):
            for value in invalid:
                with self.subTest(key=key, value=value), tempfile.TemporaryDirectory() as d:
                    benchmark = {**r.DEFAULT_BENCHMARK, key: value}
                    fixture = Path(d) / 'fixture.json'
                    fixture.write_text(json.dumps({'task': 'task', 'guidance': 'guidance', 'benchmark': benchmark}))
                    args = SimpleNamespace(allow_unsupported_python=False, fixture=fixture, output=Path(d) / 'output')
                    with patch.dict(os.environ, {}, clear=True), patch.object(r.sys, 'version_info', (3, 12, 9)), patch.object(r, 'load_upstream') as load, patch.object(r, 'Transport') as transport:
                        with self.assertRaisesRegex(ValueError, 'safe path component'):
                            r.run(args)
                    load.assert_not_called()
                    transport.assert_not_called()
                    self.assertFalse(args.output.exists())

    def test_valid_benchmark_components_preserved_without_restricting_display_text(self):
        for task_id, domain in (('handoff', 'worker-handoff'), ('acceptance-plan', 'acceptance-planning'), ('Task_2', 'Domain_3')):
            with self.subTest(task_id=task_id, domain=domain):
                benchmark = {**r.DEFAULT_BENCHMARK, 'task_id': task_id, 'domain': domain,
                             'name': 'Display / name: any prose',
                             'prompts': {key: 'Prose / path-like text .. is allowed.' for key in r.PROMPT_KEYS}}
                actual = r.validate_fixture({'task': 'task', 'guidance': 'guidance', 'benchmark': benchmark})
                self.assertEqual(actual['benchmark'], benchmark)

    def test_explicit_no_entry_is_a_completed_reflection_not_a_lesson(self):
        self.assertEqual(r.reflection_outcome('<edits>\n</edits>\nNO_ENTRY', {}), 'no_entry')
        self.assertEqual(r.reflection_outcome('I might use NO_ENTRY later', {}), 'unscored_or_invalid')
        self.assertEqual(r.reflection_outcome('', {'cue': 'x'}), 'lesson')

    def test_unsupported_python_refuses_before_loading_upstream(self):
        with patch.object(r.sys, 'version_info', (3, 14, 7)), patch.object(r, 'load_upstream') as load:
            with self.assertRaisesRegex(ValueError, 'Python 3.12 or 3.13'):
                r.run(SimpleNamespace(allow_unsupported_python=False))
        load.assert_not_called()

    def test_pin_fails_before_import(self):
        with tempfile.TemporaryDirectory() as d, patch.object(r.subprocess, 'check_output', return_value='wrong\n'):
            with self.assertRaisesRegex(ValueError, 'pin mismatch'): r.load_upstream(Path(d))

    def test_attempt_cap_refuses_before_launch(self):
        tr = object.__new__(r.Transport)
        tr.calls = 9
        with patch.object(r.subprocess, 'Popen') as launch, self.assertRaises(ValueError): tr.call('task', 'tenth')
        launch.assert_not_called()

    def test_cancellation_reaps_only_owned_group_and_records_failure(self):
        with tempfile.TemporaryDirectory() as d:
            tr = object.__new__(r.Transport)
            tr.calls, tr.root, tr.model, tr.timeout, tr.binary = 0, Path(d), 'test-model', 1, 'codex'
            proc = SimpleNamespace(pid=12345, communicate=lambda *a, **kw: (b'', b''))
            with patch.object(r.subprocess, 'Popen', return_value=proc), patch.object(r.os, 'killpg') as kill, patch.object(r, 'RpcSession', side_effect=KeyboardInterrupt):
                with self.assertRaises(KeyboardInterrupt): tr.call('task', 'cancel')
            kill.assert_called_once_with(12345, r.signal.SIGKILL)
            self.assertEqual(json.loads((Path(d) / 'calls/cancel/result.json').read_text())['status'], 'failed')

    def test_exited_leader_pipe_holder_is_terminated(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            fake = root / 'fake_cli'
            pid_file = root / 'child.pid'
            fake.write_text('#!' + sys.executable + '\nimport os,time\n'
                            'pid=os.fork()\n'
                            'if pid == 0:\n time.sleep(30)\n os._exit(0)\n'
                            'open(' + repr(str(pid_file)) + ', "w").write(str(pid))\n'
                            'os._exit(0)\n')
            fake.chmod(0o700)
            tr = object.__new__(r.Transport)
            tr.calls, tr.root, tr.model, tr.timeout, tr.binary = 0, root, 'fake', 1, str(fake)
            start = time.monotonic()
            try:
                with self.assertRaises(subprocess.TimeoutExpired): tr.call('synthetic', 'base')
                self.assertLess(time.monotonic() - start, 4)
                pid = int(pid_file.read_text())
                state = subprocess.run(['ps', '-o', 'stat=', '-p', str(pid)], capture_output=True, text=True).stdout.strip()
                self.assertTrue(not state or state.startswith('Z'), state)
                self.assertEqual(json.loads((root / 'calls/base/result.json').read_text())['status'], 'failed')
            finally:
                # A failing regression still cleans up exactly its fixture child.
                if pid_file.exists():
                    try: os.kill(int(pid_file.read_text()), r.signal.SIGKILL)
                    except ProcessLookupError: pass

    def test_final_pipe_drain_is_bounded_and_tolerates_missing_group(self):
        with tempfile.TemporaryDirectory() as d:
            tr = object.__new__(r.Transport)
            tr.calls, tr.root, tr.model, tr.timeout, tr.binary = 0, Path(d), 'fake', 1, 'fake'
            proc = SimpleNamespace(pid=12345, stdin=SimpleNamespace(close=lambda: None),
                                   stdout=SimpleNamespace(close=lambda: None), stderr=SimpleNamespace(close=lambda: None),
                                   communicate=lambda *a, **kw: (_ for _ in ()).throw(subprocess.TimeoutExpired('fake', 1)),
                                   wait=lambda **kw: (_ for _ in ()).throw(subprocess.TimeoutExpired('fake', 2)))
            with patch.object(r.subprocess, 'Popen', return_value=proc), patch.object(r.os, 'killpg', side_effect=ProcessLookupError), patch.object(r, 'RpcSession', side_effect=subprocess.TimeoutExpired('fake', 1)):
                with self.assertRaises(subprocess.TimeoutExpired): tr.call('synthetic', 'base')

    def test_real_git_untracked_and_ignored_shadow_refused_before_import(self):
        for ignored in (False, True):
            root, pin = self.git_fixture()
            marker = root.parent / 'must-not-execute'
            shadow = root / 'harness2/config/__init__.py'
            shadow.parent.mkdir()
            shadow.write_text('from pathlib import Path\nPath(' + repr(str(marker)) + ').touch()\n')
            if ignored:
                (root / '.git/info/exclude').write_text('harness2/config/\n')
            with patch.object(r, 'PIN', pin), self.assertRaisesRegex(ValueError, 'untracked or ignored'):
                r.load_upstream(root)
            self.assertFalse(marker.exists())

    def test_export_ignores_caches_and_fixes_dotenv_root(self):
        root, pin = self.git_fixture()
        cache = root / 'harness2/__pycache__/config.cpython-312.pyc'
        cache.parent.mkdir()
        cache.write_bytes(b'not importable bytecode')
        # Ancestor/cwd dotenv presence cannot redirect the verified export root.
        (root.parent / '.env').touch()
        previous = Path.cwd()
        self.addCleanup(self.clear_fixture_imports)
        try:
            os.chdir(root.parent)
            with patch.object(r, 'PIN', pin): h = r.load_upstream(root)
            self.addCleanup(h._export.cleanup)
            self.assertNotEqual(h.spec.ROOT, root)
            self.assertNotEqual(h.spec.ROOT, root.parent)
            self.assertTrue((h.spec.ROOT / 'pyproject.toml').is_file())
            self.assertFalse((h.spec.ROOT / 'harness2/__pycache__').exists())
            self.assertFalse((h.spec.ROOT / '.env').exists())
        finally:
            os.chdir(previous)

    def test_missing_manifest_and_package_symlink_refused(self):
        root, pin = self.git_fixture()
        (root / 'pyproject.toml').unlink()
        with patch.object(r, 'PIN', pin), self.assertRaisesRegex(ValueError, 'missing or symlinked'):
            r.load_upstream(root)
        root, pin = self.git_fixture()
        (root / 'harness2/shadow').symlink_to(root / 'harness2/core', target_is_directory=True)
        with patch.object(r, 'PIN', pin), self.assertRaisesRegex(ValueError, 'symlink refused'):
            r.load_upstream(root)

    def test_existing_output_refused_before_import_or_model_without_writes(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / 'existing'
            root.mkdir(mode=0o755)
            # mkdir's mode is filtered by the caller's umask. Establish the
            # non-private fixture explicitly; refusal must not chmod it.
            root.chmod(0o755)
            self.assertEqual(root.stat().st_mode & 0o777, 0o755)
            sentinel = root / 'keep.txt'
            sentinel.write_text('existing evidence')
            fixture = Path(d) / 'fixture.json'
            fixture.write_text(json.dumps({'task': 'task', 'guidance': 'guidance'}))
            args = SimpleNamespace(allow_unsupported_python=False, output=root, fixture=fixture)
            with patch.dict(os.environ, {}, clear=True), patch.object(r.sys, 'version_info', (3, 12, 9)), patch.object(r, 'load_upstream') as load, patch.object(r, 'Transport') as transport:
                with self.assertRaisesRegex(ValueError, 'output already exists'): r.run(args)
            load.assert_not_called()
            transport.assert_not_called()
            self.assertEqual(list(root.iterdir()), [sentinel])
            self.assertEqual(sentinel.read_text(), 'existing evidence')
            self.assertEqual(root.stat().st_mode & 0o777, 0o755)

    def test_symlink_output_refused_without_writes(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            target = root / 'target'
            target.mkdir()
            for name, destination in [('link', target), ('dangling', root / 'missing')]:
                link = root / name
                link.symlink_to(destination, target_is_directory=True)
                with self.assertRaisesRegex(ValueError, 'output already exists'): r.create_output(link)
                self.assertTrue(link.is_symlink())
            self.assertEqual(list(target.iterdir()), [])
            self.assertFalse((root / 'missing').exists())

    def test_new_output_is_private_under_permissive_umask(self):
        with tempfile.TemporaryDirectory() as d:
            old = os.umask(0)
            try: root = r.create_output(Path(d) / 'new-trial')
            finally: os.umask(old)
            self.assertEqual(root.stat().st_mode & 0o777, 0o700)
            self.assertEqual(list(root.iterdir()), [])

    def test_git_replacement_cannot_authorize_modified_python(self):
        root, pin = self.git_fixture()
        marker = root.parent / 'must-not-execute'
        config = root / 'harness2/config.py'
        original_oid = subprocess.check_output(['git', '-C', str(root), 'rev-parse', 'HEAD:harness2/config.py'], text=True).strip()
        modified = 'from pathlib import Path\nPath(' + repr(str(marker)) + ').touch()\n'
        replacement_oid = subprocess.check_output(['git', '-C', str(root), 'hash-object', '-w', '--stdin'], input=modified, text=True).strip()
        subprocess.check_call(['git', '-C', str(root), 'replace', original_oid, replacement_oid])
        config.write_text(modified)
        # Establish the real replacement behavior, then prove the gate uses originals.
        self.assertEqual(subprocess.check_output(['git', '-C', str(root), 'cat-file', 'blob', original_oid], text=True), modified)
        with patch.object(r, 'PIN', pin), self.assertRaisesRegex(ValueError, 'differs from pinned blob'):
            r.load_upstream(root)
        self.assertFalse(marker.exists())

    def test_sigterm_unwinds_real_transport_and_cleans_descendants(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            fake = root / 'fake_cli'
            pids = root / 'pids.json'
            fake.write_text('#!' + sys.executable + '\nimport os,time,json\n'
                            'child=os.fork()\n'
                            'if child == 0:\n time.sleep(30)\n os._exit(0)\n'
                            'open(' + repr(str(pids)) + ', "w").write(json.dumps([os.getpid(),child]))\n'
                            'time.sleep(30)\n')
            fake.chmod(0o700)
            runner = root / 'runner.py'
            runner.write_text('import importlib.util\nfrom pathlib import Path\n'
                              'spec=importlib.util.spec_from_file_location("replay",' + repr(str(Path(r.__file__).resolve())) + ')\n'
                              'r=importlib.util.module_from_spec(spec);spec.loader.exec_module(r)\n'
                              'tr=object.__new__(r.Transport)\n'
                              'tr.calls=0;tr.root=Path(' + repr(str(root)) + ');tr.model="fake";tr.timeout=30;tr.binary=' + repr(str(fake)) + '\n'
                              'with r.handle_sigterm(): tr.call("synthetic", "base")\n')
            proc = subprocess.Popen([sys.executable, str(runner)], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            try:
                deadline = time.monotonic() + 5
                while not pids.exists() and time.monotonic() < deadline: time.sleep(0.02)
                self.assertTrue(pids.exists(), 'fake provider did not become ready')
                proc.terminate()
                proc.communicate(timeout=5)
                self.assertEqual(proc.returncode, 143)
                for pid in json.loads(pids.read_text()):
                    state = subprocess.run(['ps', '-o', 'stat=', '-p', str(pid)], capture_output=True, text=True).stdout.strip()
                    self.assertTrue(not state or state.startswith('Z'), state)
                self.assertEqual(json.loads((root / 'calls/base/result.json').read_text())['status'], 'failed')
            finally:
                if proc.poll() is None:
                    proc.kill(); proc.communicate(timeout=5)
                if pids.exists():
                    for pid in json.loads(pids.read_text()):
                        try: os.kill(pid, r.signal.SIGKILL)
                        except ProcessLookupError: pass

    def test_proposer_accepts_plain_and_newline_terminated_fenced_json(self):
        value = {'tree': {'AGENTS.md': 'Preserve task facts.'}, 'notes': 'Bounded change.'}
        for reply in (json.dumps(value), '```json\n' + json.dumps(value) + '\n```\n'):
            with self.subTest(reply=reply), tempfile.TemporaryDirectory() as d:
                root = Path(d)
                workspace = root / 'context'
                workspace.mkdir()
                validate = Mock()
                def write_tree(surface, tree, output, **kwargs):
                    output.mkdir(parents=True)
                    (output / 'AGENTS.md').write_text(tree['AGENTS.md'])
                h = SimpleNamespace(surface=object(), tree=SimpleNamespace(validate=validate, write_tree=write_tree),
                                    proposer=SimpleNamespace(Reply=SimpleNamespace, ProposerError=StubProposerError))
                transport = SimpleNamespace(root=root, call=lambda *a: reply)
                adapter = object.__new__(r.Adapter)
                actual = r.Proposer(h, transport, adapter).call('mission', workspace, 'proposal', harvest='context/harness')
                self.assertEqual((actual.workspace / 'AGENTS.md').read_text(), value['tree']['AGENTS.md'])
                self.assertEqual(actual.text, '<notes>Bounded change.</notes>')
                validate.assert_called_once_with(h.surface, value['tree'], allow_subagents=False)

    def test_proposer_still_refuses_invalid_json_and_invalid_surface(self):
        for reply in ('```json\nnot json\n```\n', json.dumps({'tree': {'../AGENTS.md': 'escape'}, 'notes': 'invalid'})):
            with self.subTest(reply=reply), tempfile.TemporaryDirectory() as d:
                root = Path(d)
                h = SimpleNamespace(surface=object(), tree=SimpleNamespace(validate=Mock(), write_tree=Mock()),
                                    proposer=SimpleNamespace(Reply=SimpleNamespace, ProposerError=StubProposerError))
                transport = SimpleNamespace(root=root, call=lambda *a: reply)
                with self.assertRaises(StubProposerError):
                    r.Proposer(h, transport, object.__new__(r.Adapter)).call('mission', root, 'proposal', harvest='context/harness')
                h.tree.validate.assert_not_called()
                h.tree.write_tree.assert_not_called()

    def test_proposer_wraps_malformed_envelopes_before_materialization(self):
        valid_tree = {'AGENTS.md': 'Preserve task facts.'}
        envelopes = [{}, [], {'tree': valid_tree}, {'notes': 'missing tree'},
                     {'tree': [], 'notes': 'not a mapping'},
                     {'tree': None, 'notes': 'not a mapping'},
                     {'tree': 'bad', 'notes': 'not a mapping'},
                     {'tree': valid_tree, 'notes': None},
                     {'tree': valid_tree, 'notes': []},
                     {'tree': valid_tree, 'notes': 3}]
        for value in envelopes:
            with self.subTest(value=value), tempfile.TemporaryDirectory() as d:
                root = Path(d)
                h = SimpleNamespace(surface=object(), tree=SimpleNamespace(validate=Mock(), write_tree=Mock()),
                                    proposer=SimpleNamespace(Reply=SimpleNamespace, ProposerError=StubProposerError))
                transport = SimpleNamespace(root=root, call=lambda *a: json.dumps(value))
                with self.assertRaises(StubProposerError) as caught:
                    r.Proposer(h, transport, object.__new__(r.Adapter)).call('mission', root, 'proposal', harvest='context/harness')
                self.assertIs(type(caught.exception), StubProposerError)
                self.assertEqual(caught.exception.attempts, 1)
                h.tree.validate.assert_not_called()
                h.tree.write_tree.assert_not_called()

if __name__ == '__main__': unittest.main()
