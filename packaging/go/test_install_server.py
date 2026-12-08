import hashlib
import importlib.util
import json
from contextlib import nullcontext
from pathlib import Path
import socket
from subprocess import CalledProcessError
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location('install_server', Path(__file__).with_name('install-server.py'))
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class AbruptExit(BaseException):
    pass


class ReleaseDownloadTest(unittest.TestCase):
    def test_partial_download_and_corrupt_mirror_retry_on_official_asset_api(self):
        content = b'official archive'
        digest = hashlib.sha256(content).hexdigest()
        attempted = []

        def download(url, destination, limit, mirror_host):
            self.assertFalse(destination.exists())
            attempted.append(url)
            if len(attempted) == 1:
                destination.write_bytes(b'partial')
                raise TimeoutError()
            destination.write_bytes(b'corrupt archive!' if mirror_host else content)

        with TemporaryDirectory() as temporary, \
                patch.object(installer, 'configured_release_mirror', return_value=('https://mirror.test', 'mirror.test')), \
                patch.object(installer, 'release_api_asset', return_value=('https://api.github.com/asset?download=1', None, None, None)), \
                patch.object(installer, 'download', side_effect=download):
            path = Path(temporary) / 'archive.tar.gz'
            installer.fetch_release_asset('download/v2.5.0/archive.tar.gz', 'tags/v2.5.0', path, len(content),
                                          lambda payload: installer.check_release_file(payload, len(content), digest), archive=True)
            self.assertEqual(path.read_bytes(), content)
        self.assertEqual(attempted, [f'{installer.RELEASES}/download/v2.5.0/archive.tar.gz',
                                     f'https://mirror.test/{installer.RELEASES}/download/v2.5.0/archive.tar.gz',
                                     'https://api.github.com/asset?download=1'])

    def test_manifest_mirror_requires_official_digest(self):
        content = b'{"version":"2.5.0"}'
        browser_url = f'{installer.RELEASES}/download/v2.5.0/go-release-manifest.json'
        api_url = 'https://api.github.com/asset?download=1'
        cases = (
            (None, api_url, 2),
            ('sha256:' + '0' * 64, api_url, 3),
            ('sha256:' + hashlib.sha256(content).hexdigest(), f'https://mirror.test/{browser_url}', 2),
        )
        for proof, last_route, attempt_count in cases:
            with self.subTest(proof=proof), TemporaryDirectory() as temporary:
                attempted = []

                def download(url, destination, limit, mirror_host):
                    attempted.append(url)
                    if len(attempted) == 1:
                        raise TimeoutError()
                    destination.write_bytes(content)

                with patch.object(installer, 'configured_release_mirror', return_value=('https://mirror.test', 'mirror.test')), \
                        patch.object(installer, 'release_api_asset', return_value=(api_url, browser_url, len(content), proof)), \
                        patch.object(installer, 'download', side_effect=download):
                    path = Path(temporary) / 'go-release-manifest.json'
                    value = installer.fetch_release_asset('latest/download/go-release-manifest.json', 'latest', path, 1024,
                                                          lambda payload: json.loads(payload.read_bytes()))
                self.assertEqual(value['version'], '2.5.0')
                self.assertEqual(attempted[-1], last_route)
                self.assertEqual(len(attempted), attempt_count)


class AppUpdateWorkerTest(unittest.TestCase):
    def test_worker_accepts_only_job_and_version_and_checks_latest_release(self):
        valid = {'id': 'a' * 32, 'version': '2.5.0'}
        for request in (valid, {**valid, 'archive': '/tmp/untrusted'}, {**valid, 'version': '../../file'}):
            with self.subTest(request=request):
                sender, receiver = socket.socketpair()
                with sender, receiver, TemporaryDirectory() as temporary:
                    result = Path(temporary) / 'result.json'
                    sender.sendall(json.dumps(request).encode() + b'\n')
                    with patch.object(installer.socket, 'socket', return_value=receiver), \
                            patch.object(installer, 'UPDATER_RESULT', result), patch.object(installer, 'maintain') as maintain, \
                            patch.object(installer, 'atomic_write', side_effect=lambda path, payload, mode: path.write_bytes(payload)):
                        if request != valid:
                            with self.assertRaises(ValueError):
                                installer.app_update_worker()
                            maintain.assert_not_called()
                            self.assertFalse(result.exists())
                            continue
                        installer.app_update_worker()
                        arguments = maintain.call_args.args[0]
                        self.assertEqual(arguments.version, '2.5.0')
                        self.assertIsNone(arguments.archive)
                        self.assertIsNone(arguments.manifest)
                        self.assertEqual(maintain.call_args.kwargs, {'latest_only': True})
                        self.assertEqual(json.loads(result.read_bytes()), {**valid, 'state': 'completed'})


class MaintenanceTest(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        self.app, self.data = root / 'app', root / 'data'
        self.maintenance, self.candidate = root / 'maintenance', root / 'candidate'
        for path in (self.app, self.data, self.maintenance, self.candidate):
            path.mkdir()
        (self.app / 'VERSION').write_text('1.0.0')
        (self.candidate / 'VERSION').write_text('1.1.0')
        (self.data / 'toolbox.db').write_text('original data')
        self.layout = (8000, 'remote-multi')
        self.start_count = 0
        self.enterContext(patch.multiple(installer, APP=self.app, DATA=self.data, MAINTENANCE=self.maintenance,
                                         fsync_dir=lambda path: None, sync_program=lambda path: None,
                                         data_lock=nullcontext, service_user=lambda: None,
                                         systemctl=self.systemctl, copy_database=self.copy_database,
                                         bundled_version=lambda path: (path / 'VERSION').read_text()))

    def systemctl(self, action, *arguments):
        if action == 'reset-failed':
            raise CalledProcessError(1, ['systemctl', action, *arguments])
        if action == 'start':
            self.start_count += 1
            if (self.app / installer.PENDING_MARKER).exists():
                (self.data / 'toolbox.db').write_text('migrated data')

    def copy_database(self, source, target, owner=None, replace=False):
        (target / 'toolbox.db').write_bytes((source / 'toolbox.db').read_bytes())

    def saved_state(self):
        return json.loads((self.maintenance / 'state.json').read_bytes())

    def assert_version_and_data(self, version, data):
        self.assertEqual((self.app / 'VERSION').read_text(), version)
        self.assertEqual((self.data / 'toolbox.db').read_text(), data)
        self.assertFalse((self.app / installer.PENDING_MARKER).exists())

    def test_unhealthy_candidate_restores_original_data(self):
        def probe(version, layout, gated=None):
            if gated:
                raise ValueError('unhealthy')

        with patch.object(installer, 'installed_health', probe):
            with self.assertRaisesRegex(ValueError, '原版本已重新运行'):
                installer.switch_release({}, self.layout, self.candidate, '1.1.0')
        self.assert_version_and_data('1.0.0', 'original data')
        self.assertIsNone(self.saved_state()['pending'])
        self.assertEqual(self.start_count, 2)

    def test_interrupted_unconfirmed_switch_can_restore_source(self):
        with patch.object(installer, 'installed_health', side_effect=AbruptExit):
            with self.assertRaises(AbruptExit):
                installer.switch_release({}, self.layout, self.candidate, '1.1.0')
        self.assertTrue((self.app / installer.PENDING_MARKER).exists())
        with patch.object(installer, 'installed_health'):
            installer.recover_pending(self.saved_state(), self.layout)
        self.assert_version_and_data('1.0.0', 'original data')

    def test_interrupted_confirmed_switch_activates_candidate(self):
        with patch.object(installer, 'installed_health'), patch.object(installer, 'finish_activation', side_effect=AbruptExit):
            with self.assertRaises(AbruptExit):
                installer.switch_release({}, self.layout, self.candidate, '1.1.0')
        state = self.saved_state()
        self.assertIsNone(state['pending'])
        self.assertEqual(state['previous'], state['activate'])
        with patch.object(installer, 'installed_health'):
            installer.finish_activation(state, self.layout)
        self.assert_version_and_data('1.1.0', 'migrated data')
        self.assertEqual((self.maintenance / state['previous'] / 'data' / 'toolbox.db').read_text(), 'original data')


if __name__ == '__main__':
    unittest.main()
