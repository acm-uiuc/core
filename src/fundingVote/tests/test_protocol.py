"""Actual proof-backed lifecycle and adversarial checks for the sole protocol."""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from core import protocol as p, native, sealing

CLI = Path(__file__).resolve().parents[1] / 'ni_vote.py'


class CLIPathTests(unittest.TestCase):
    def test_cli_rejects_file_location_arguments(self):
        fingerprint = ('--fingerprint', '00' * 32)
        cases = (
            ('credential', '--organization', 'Org', '--wallet', 'another.json'),
            ('credential', '--organization', 'Org', '--registration', 'another.json'),
            ('setup', 'another-election'),
            ('setup', '--registration', 'another.json'),
            ('cast', *fingerprint, '--choice', 'yes', '--wallet', 'another.json'),
            ('cast', *fingerprint, '--choice', 'yes', '--out', 'another.json'),
            ('cast', *fingerprint, '--choice', 'yes', '--proving-key', 'another.pk'),
            ('submit', *fingerprint, '--ballot', 'another.json'),
            ('close', *fingerprint, 'another-election'),
            ('tally', *fingerprint, 'another-election'),
            ('verify', *fingerprint, 'another-election'),
            ('export', *fingerprint, '--out', 'another-export'),
        )
        with tempfile.TemporaryDirectory() as temp:
            for args in cases:
                with self.subTest(args=args):
                    run = subprocess.run(
                        [sys.executable, str(CLI), *args], cwd=temp, capture_output=True, text=True,
                    )
                    self.assertEqual(run.returncode, 2, run.stderr)
            self.assertEqual(list(Path(temp).iterdir()), [])

    def test_cli_rejects_symbolic_links_at_fixed_input_names(self):
        with tempfile.TemporaryDirectory() as temp:
            workspace = Path(temp)
            target = workspace / 'fixture.json'
            target.write_text('{}')
            (workspace / 'election.json').symlink_to(target)
            run = subprocess.run(
                [sys.executable, str(CLI), 'verify', '.', '--fingerprint', '00' * 32],
                cwd=workspace, capture_output=True, text=True,
            )
            self.assertEqual(run.returncode, 1, run.stderr)
            self.assertIn('unexpected file type at election.json', run.stderr)

    def test_cli_refuses_to_write_into_a_group_writable_workspace(self):
        with tempfile.TemporaryDirectory() as temp:
            workspace = Path(temp)
            workspace.chmod(0o770)
            run = subprocess.run(
                [sys.executable, str(CLI), 'credential', '--organization', 'Org'],
                cwd=workspace, capture_output=True, text=True,
            )
            self.assertEqual(run.returncode, 1, run.stderr)
            self.assertIn('writable only by its owner', run.stderr)
            self.assertEqual(list(workspace.iterdir()), [])


class ProtocolTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fixture=tempfile.TemporaryDirectory();base=Path(cls.fixture.name)
        cls.deadline=int(time.time())+3600;cls.source=base/'source';cls.source.mkdir();regs=[]
        for i in range(3):
            p.credential(cls.source/f'wallet{i}',cls.source/f'reg{i}',f'Organization {i}')
            regs.append(p.read(cls.source/f'reg{i}'))
        cls.fp=p.setup(cls.source/'election',regs,deadline=cls.deadline)['fingerprint']
        cls.packets=[p.cast(cls.source/'election',cls.fp,cls.source/f'wallet{i}',choice) for i,choice in enumerate(('yes','abstain','no'))]
        cls.open_copy=base/'open';shutil.copytree(cls.source,cls.open_copy)
        for packet in cls.packets[:2]:p.submit(cls.source/'election',cls.fp,packet)
        cls.accepted_copy=base/'accepted';shutil.copytree(cls.source,cls.accepted_copy)
        with patch.object(p.time,'time',return_value=cls.deadline+1):cls.snap=p.close(cls.source/'election',cls.fp)
        p.tally(cls.source/'election/public',cls.fp)

    @classmethod
    def tearDownClass(cls):cls.fixture.cleanup()
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.root=Path(self.temp.name)/'case';self.clone(self.source)
    def tearDown(self):self.temp.cleanup()
    def clone(self,source):
        if self.root.exists():shutil.rmtree(self.root)
        shutil.copytree(source,self.root);self.e=self.root/'election';self.pub=self.e/'public';self.a=self.e/'authority'
    def close(self):
        with patch.object(p.time,'time',return_value=self.deadline+1):return p.close(self.e,self.fp)
    def manifest(self):return p.load_election(self.e,self.fp)[1]
    def board(self):return p.read(self.pub/'board.json')
    def resign_board(self,board):
        board={k:board[k] for k in p.BOARD_FIELDS};board['snapshot']=p.snapshot(board)
        private=p.read(self.a/'secrets.json');return p.signed(private['signing_key'],board)
    def write_board(self,board):p.durable(self.pub/'board.json',board)
    def test_public_only_tally_verify_export(self):
        receipt=self.packets[0]['receipt'];shutil.rmtree(self.a);shutil.rmtree(self.e/'parameters')
        for x in self.root.glob('wallet*'):x.unlink()
        self.assertTrue(p.verify(self.pub,self.fp,self.snap,[receipt]))
        (self.pub / 'result.json').unlink()
        self.assertEqual(self.run_cli(self.pub, 'tally', '--fingerprint', self.fp), 'Pass')
        out = self.pub / 'export'
        self.run_cli(self.pub, 'export', '--fingerprint', self.fp)
        self.assertEqual({x.name for x in out.iterdir()}, set(p.FILES))
        self.assertEqual(
            self.run_cli(out, 'verify', '.', '--fingerprint', self.fp, '--receipt', receipt),
            'Verified: Pass',
        )

    def run_cli(self, workspace, *args):
        run = subprocess.run(
            [sys.executable, str(CLI), *args], cwd=workspace, capture_output=True, text=True, umask=0o002,
        )
        self.assertEqual(run.returncode, 0, run.stderr)
        return run.stdout.strip()

    def test_fixed_layout_cli_lifecycle(self):
        workspace = Path(self.temp.name) / 'cli'
        workspace.mkdir(mode=0o700)
        self.run_cli(workspace, 'credential', '--organization', 'Synthetic Organization')
        self.assertEqual((workspace / 'wallet.json').stat().st_mode & 0o777, 0o600)
        p.write(workspace / 'registrations.json', [p.read(workspace / 'registration.json')])
        setup = self.run_cli(workspace, 'setup')
        fingerprint = setup.splitlines()[0].removeprefix('Election fingerprint: ')
        options = ('--fingerprint', fingerprint)

        self.run_cli(workspace, 'cast', *options, '--choice', 'yes')
        packet = p.read(workspace / 'packet.json')
        self.assertEqual(
            self.run_cli(workspace, 'submit', *options), 'Receipt: ' + packet['receipt'],
        )
        self.run_cli(workspace, 'close', *options)
        self.assertEqual(self.run_cli(workspace, 'tally', *options), 'Pass')
        self.run_cli(workspace, 'export', *options)
        self.assertEqual(
            self.run_cli(workspace / 'export', 'verify', *options, '--receipt', packet['receipt']),
            'Verified: Pass',
        )
    def test_uniform_complete_source_free_rows(self):
        board=self.board();self.assertEqual(len(board['rows']),3)
        self.assertEqual([r['slot'] for r in board['rows']],[0,1,2])
        for row in board['rows']:self.assertEqual(set(row),set(p.ROW))
        raw=b''.join((self.pub/f).read_bytes() for f in p.FILES)
        for private in ('automatic','active','randomness','envelope_sha256','acknowledgement','sequence','code','blind','Organization 0','default_nonce','default_secret'):
            # Policy names refer to the protocol, never per-row source flags.
            self.assertNotIn(('"'+private+'"').encode(),raw)
        self.assertFalse((self.e/'private').exists())
        self.assertFalse(any(self.root.rglob('card.json')))
        self.assertEqual(set(p.read(self.a/'secrets.json')['material']),{'fingerprint','pad','tables','defaults','signature'})
    def test_open_public_bytes_stay_identical(self):
        self.clone(self.open_copy);before={f:(self.pub/f).read_bytes() for f in ('election.json','capsule.bin','board.json')}
        for packet in self.packets:p.submit(self.e,self.fp,packet);self.assertEqual(before,{f:(self.pub/f).read_bytes() for f in before})
        self.assertEqual(self.board()['rows'],[])
    def test_absence_all_and_some_and_all_present(self):
        for packets,expected in (([],False),([self.packets[0]],True),([self.packets[0],self.packets[2]],False),(self.packets,False)):
            with self.subTest(count=len(packets)):
                self.clone(self.open_copy)
                for packet in packets:p.submit(self.e,self.fp,packet)
                self.close();self.assertEqual(len(self.board()['rows']),3)
                self.assertEqual(p.tally(self.pub,self.fp),expected);self.assertEqual(p.verify(self.pub,self.fp),expected)
    def test_every_uniform_row_supports_same_receipt_check(self):
        for row in self.board()['rows']:self.assertTrue(p.verify(self.pub,self.fp,receipts=[p.receipt(self.fp,row)]))
        with self.assertRaisesRegex(ValueError,'missing receipt'):p.verify(self.pub,self.fp,receipts=['00'*32])
    def test_exact_packet_retry_before_and_after_close(self):
        packet=self.packets[0];closed_ack=p.submit(self.e,self.fp,packet)
        self.assertEqual(set(closed_ack),{'body','signature'})
        self.assertEqual(closed_ack['body'],{'fingerprint':self.fp,'receipt':packet['receipt']})
        sealing.verify(self.manifest()['authority']['signing_key'],closed_ack['body'],closed_ack['signature'])
        legacy_wallet = self.root / 'wallet0'
        wallet = self.root / 'wallet.json'
        legacy_cache = self.root / f'wallet0.{self.fp}.cast.json'
        cache = self.root / f'wallet.json.{self.fp}.cast.json'
        legacy_wallet.rename(wallet)
        legacy_cache.rename(cache)
        self.run_cli(self.root, 'cast', '--fingerprint', self.fp, '--choice', 'yes')
        self.assertEqual(p.read(self.root/'packet.json'),packet)
        self.assertEqual((self.root/'packet.json').stat().st_mode & 0o777,0o600)
        self.assertEqual(
            self.run_cli(self.root, 'submit', '--fingerprint', self.fp), 'Receipt: ' + packet['receipt'],
        )
        self.clone(self.open_copy);ack=p.submit(self.e,self.fp,packet);saved=(self.a/'state.json').read_bytes()
        self.assertEqual(ack,closed_ack)
        self.assertEqual(p.submit(self.e,self.fp,packet),ack);self.assertEqual(saved,(self.a/'state.json').read_bytes())
    def test_public_row_resealing_is_not_ack_oracle(self):
        m=self.manifest()
        for row in self.board()['rows']:
            ballot={k:row[k] for k in p.BALLOT_FIELDS};fake={'ballot':ballot,'code':3,'randomness':'00'*32}
            forged=sealing.seal(m['authority']['intake_key'],self.fp,p.receipt(self.fp,row),fake)
            with self.assertRaisesRegex(ValueError,'voting closed'):p.submit(self.e,self.fp,forged)
        self.clone(self.accepted_copy);m=self.manifest();inner=sealing.open_packet(p.read(self.a/'secrets.json')['intake_key'],m['authority']['intake_key'],self.packets[0],self.fp)
        opening=p.loads(inner)['ballot'];opening['randomness']='00'*32
        forged=sealing.seal(m['authority']['intake_key'],self.fp,self.packets[0]['receipt'],opening)
        with self.assertRaises(ValueError):p.submit(self.e,self.fp,forged)
    def test_manual_early_close_and_scheduled_late_rejection(self):
        self.clone(self.open_copy)
        p.close(self.e,self.fp)
        self.assertEqual(self.board()['phase'],'closed')
        with self.assertRaises(ValueError):p.submit(self.e,self.fp,self.packets[0])
        self.clone(self.open_copy)
        with patch.object(p.time,'time',return_value=self.deadline):
            with self.assertRaises(ValueError):p.submit(self.e,self.fp,self.packets[0])
            wallet=self.root/'fresh';shutil.copyfile(self.root/'wallet0',wallet)
            with self.assertRaises(ValueError):p.cast(self.e,self.fp,wallet,'yes')
    def test_submission_crossing_deadline_rejected_after_proof(self):
        self.clone(self.open_copy);original=p.verify_openings
        def verify(*args):
            original(*args);clock.return_value=self.deadline
        with patch.object(p.time,'time',return_value=self.deadline-1) as clock,patch.object(p,'verify_openings',side_effect=verify):
            with self.assertRaisesRegex(ValueError,'after deadline'):p.submit(self.e,self.fp,self.packets[0])
        self.assertEqual(p.read(self.a/'state.json')['entries'],[])
    def test_immutable_client_choice(self):
        self.assertEqual(p.cast(self.e,self.fp,self.root/'wallet0','yes'),self.packets[0])
        with self.assertRaisesRegex(ValueError,'immutable'):p.cast(self.e,self.fp,self.root/'wallet0','no')
    def test_duplicate_nullifier_with_fresh_valid_authorization(self):
        self.clone(self.accepted_copy);wallet=self.root/'another';shutil.copyfile(self.root/'wallet0',wallet)
        packet=p.cast(self.e,self.fp,wallet,'no')
        with self.assertRaisesRegex(ValueError,'already voted'):p.submit(self.e,self.fp,packet)
    def test_concurrent_duplicate_is_exactly_once(self):
        self.clone(self.open_copy)
        with ThreadPoolExecutor(2) as pool:replies=list(pool.map(lambda _:p.submit(self.e,self.fp,self.packets[0]),range(2)))
        self.assertEqual(replies[0],replies[1]);self.assertEqual(replies[0]['body']['receipt'],self.packets[0]['receipt'])
        self.assertEqual(len(p.read(self.a/'state.json')['entries']),1)
    def test_state_rollback_and_missing_state_rejected(self):
        self.clone(self.accepted_copy);shutil.copyfile(self.open_copy/'election/authority/state.json',self.a/'state.json')
        with self.assertRaisesRegex(ValueError,'rollback'):p.submit(self.e,self.fp,self.packets[0])
        for name in ('state.json','checkpoint.json','secrets.json'):
            self.clone(self.open_copy);(self.a/name).unlink()
            with self.assertRaisesRegex(ValueError,'refusing to recreate'):p.submit(self.e,self.fp,self.packets[0])
    def test_crash_between_state_and_checkpoint_recovers(self):
        self.clone(self.open_copy);durable=p.durable
        def crash(path,*args,**kwargs):
            if Path(path)==self.a/'checkpoint.json':raise OSError('simulated crash')
            return durable(path,*args,**kwargs)
        with patch.object(p,'durable',side_effect=crash):
            with self.assertRaises(OSError):p.submit(self.e,self.fp,self.packets[0])
        self.assertEqual(p.submit(self.e,self.fp,self.packets[0])['body']['receipt'],self.packets[0]['receipt'])
        self.assertEqual(p.read(self.a/'state.json'),p.read(self.a/'checkpoint.json'))
    def test_close_publication_crash_recovers_identical_transcript(self):
        self.clone(self.accepted_copy);durable=p.durable
        def crash(path,*args,**kwargs):
            if Path(path)==self.pub/'board.json':raise OSError('simulated crash')
            return durable(path,*args,**kwargs)
        with patch.object(p,'durable',side_effect=crash):
            with self.assertRaises(OSError):self.close()
        saved=p.read(self.a/'state.json')['board'];self.assertEqual(self.board()['phase'],'open')
        self.assertEqual(self.close(),saved['snapshot']);self.assertEqual(self.board(),saved)
    def test_close_checkpoint_crash_cannot_regenerate_labels(self):
        self.clone(self.accepted_copy);durable=p.durable
        def crash(path,*args,**kwargs):
            if Path(path)==self.a/'checkpoint.json':raise OSError('simulated checkpoint crash')
            return durable(path,*args,**kwargs)
        with patch.object(p,'durable',side_effect=crash):
            with self.assertRaises(OSError):self.close()
        saved=p.read(self.a/'state.json')['board']
        with patch.object(native,'call',wraps=native.call) as calls:
            self.assertEqual(self.close(),saved['snapshot'])
            self.assertFalse(any(c.args[0]['op']=='encode' for c in calls.call_args_list))
        self.assertEqual(self.board(),saved)
    def test_concurrent_close_releases_one_identical_transcript(self):
        self.clone(self.accepted_copy)
        with patch.object(p.time,'time',return_value=self.deadline+1),ThreadPoolExecutor(2) as pool:
            snapshots=list(pool.map(lambda _:p.close(self.e,self.fp),range(2)))
        self.assertEqual(snapshots,[self.board()['snapshot']]*2)
    def test_shuffle_covers_actual_and_default_entries_together(self):
        self.clone(self.accepted_copy);state=p.read(self.a/'state.json');material=p.read(self.a/'secrets.json')['material']
        expected=[e['opening'] for e in state['entries']]+material['defaults'][:1]
        class Shuffle:
            def shuffle(inner,items):
                self.assertEqual(items,expected);items.reverse()
        with patch.object(p.secrets,'SystemRandom',return_value=Shuffle()):self.close()
        self.assertEqual([r['nullifier'] for r in self.board()['rows']],[o['ballot']['nullifier'] for o in reversed(expected)])
    def test_repeated_close_does_not_generate_counterfactual(self):
        before=(self.pub/'board.json').read_bytes();self.assertEqual(self.close(),self.snap);self.assertEqual(before,(self.pub/'board.json').read_bytes())
    def test_checkpoint_fork_corruption_fails_closed(self):
        checkpoint=p.read(self.a/'checkpoint.json');checkpoint['entries'][0]['envelope_sha256']='00'*32;p.durable(self.a/'checkpoint.json',checkpoint,True)
        with self.assertRaises(ValueError):self.close()
    def test_public_closed_rollback_cannot_reopen_intake(self):
        self.write_board(p.read(self.open_copy/'election/public/board.json'))
        with self.assertRaisesRegex(ValueError,'voting closed'):p.submit(self.e,self.fp,self.packets[2])
        self.assertEqual(self.board()['snapshot'],self.snap)
    def test_invalid_opening_or_authorization_never_published(self):
        self.clone(self.open_copy);m=self.manifest();private=p.read(self.a/'secrets.json')
        opening=p.loads(sealing.open_packet(private['intake_key'],m['authority']['intake_key'],self.packets[0],self.fp))['ballot']
        before=(self.pub/'board.json').read_bytes()
        for kind in ('opening','proof','nullifier'):
            changed=deepcopy(opening)
            if kind=='opening':changed['code']=2
            elif kind=='proof':changed['ballot']['authorization_proof']='00'*192
            else:changed['ballot']['nullifier']='00'*32
            packet=sealing.seal(m['authority']['intake_key'],self.fp,p.receipt(self.fp,changed['ballot']),changed)
            with self.assertRaises(ValueError):p.submit(self.e,self.fp,packet)
            self.assertEqual(before,(self.pub/'board.json').read_bytes())
    def test_sealed_envelope_tamper_and_plaintext_refused(self):
        self.clone(self.open_copy)
        for field in ('receipt','wrapped_key','nonce','ciphertext'):
            packet=deepcopy(self.packets[0]);v=packet[field];packet[field]=('0' if v[0]!='0' else '1')+v[1:]
            with self.assertRaises(ValueError):p.submit(self.e,self.fp,packet)
        with self.assertRaises(ValueError):p.submit(self.e,self.fp,{'code':1})
    def test_full_public_input_binding_even_with_valid_authority_signature(self):
        original=self.board()
        for field in ('nullifier','c1','c2','authorization_proof','encoding_proof','input_labels'):
            with self.subTest(field=field):
                board=deepcopy(original)
                if field=='input_labels':board['rows'][0][field][0]='00'*32
                elif field.endswith('proof'):board['rows'][0][field]=board['rows'][1][field]
                else:board['rows'][0][field]='00'*32
                self.write_board(self.resign_board(board))
                with self.assertRaises(ValueError):p.verify(self.pub,self.fp)
    def test_schema_duplicate_missing_extra_order_refused(self):
        original=self.board()
        for kind in ('extra','missing','duplicate','order','source'):
            board=deepcopy(original)
            if kind=='extra':board['rows'].append(board['rows'][0])
            if kind=='missing':board['rows'].pop()
            if kind=='duplicate':board['rows'][1]['nullifier']=board['rows'][0]['nullifier']
            if kind=='order':board['rows'].reverse()
            if kind=='source':board['rows'][0]['automatic']=True
            self.write_board(self.resign_board(board))
            with self.assertRaises(ValueError):p.verify(self.pub,self.fp)
    def test_changed_pad_capsule_snapshot_result_and_anchor_refused(self):
        board=self.board();board['pad']='00'*(len(board['pad'])//2);self.write_board(self.resign_board(board))
        with self.assertRaises(ValueError):p.verify(self.pub,self.fp)
        self.clone(self.source);(self.pub/'capsule.bin').write_bytes(b'0')
        with self.assertRaises(ValueError):p.verify(self.pub,self.fp)
        self.clone(self.source)
        with self.assertRaises(ValueError):p.verify(self.pub,'00'*32)
        with self.assertRaises(ValueError):p.verify(self.pub,self.fp,'00'*32)
        result=p.read(self.pub/'result.json');result['passed']=False;p.durable(self.pub/'result.json',result)
        with self.assertRaisesRegex(ValueError,'incorrect result'):p.verify(self.pub,self.fp)
    def test_both_parameter_sets_pinned(self):
        self.clone(self.open_copy)
        for name in ('authorization','encoding'):
            self.clone(self.open_copy);key=self.e/'parameters'/f'{name}.pk';data=bytearray(key.read_bytes());data[-1]^=1;key.write_bytes(data)
            with self.assertRaisesRegex(ValueError,'proving key changed'):
                if name=='encoding':self.close()
                else:
                    wallet=self.root/'fresh';shutil.copyfile(self.root/'wallet0',wallet);p.cast(self.e,self.fp,wallet,'yes')
    def test_corrupt_private_encoding_table_refused(self):
        self.clone(self.accepted_copy);private=p.read(self.a/'secrets.json');body={k:private['material'][k] for k in ('fingerprint','pad','tables','defaults')}
        body['tables'][0][0]['labels'][0]='00'*32;private['material']=p.signed(private['signing_key'],body);p.durable(self.a/'secrets.json',private,True)
        before=(self.pub/'board.json').read_bytes()
        with self.assertRaisesRegex(ValueError,'commitment mismatch'):self.close()
        self.assertEqual(before,(self.pub/'board.json').read_bytes())
    def test_duplicate_json_and_nonfinite_rejected(self):
        for raw in ('{"a":1,"a":2}','{"a":NaN}','{"a":Infinity}'):
            with self.assertRaises(ValueError):p.loads(raw)
    def test_optional_deadline_and_setup_limits(self):
        regs=[p.read(self.root/'reg0')]
        for deadline in (True,False,0,'12:30',int(time.time())-1):
            with self.assertRaises(ValueError):p.setup(self.root/'new',regs,deadline=deadline)
        with self.assertRaises(ValueError):p.setup(self.root/'new',regs*2,deadline=self.deadline)

    def test_unscheduled_election_stays_open_and_can_close_anytime(self):
        regs=[p.read(self.root/'reg0')];root=self.root/'unscheduled'
        fp=p.setup(root,regs)['fingerprint'];m=p.load_election(root,fp)[1]
        self.assertIsNone(m['deadline'])
        with patch.object(p.time,'time',return_value=time.time()+86400):
            packet=p.cast(root,fp,self.root/'wallet0','yes');p.submit(root,fp,packet)
            snap=p.close(root,fp)
            with self.assertRaises(ValueError):p.submit(root,fp,self.packets[2])
        self.assertTrue(p.tally(root,fp));self.assertTrue(p.verify(root,fp,snap,[packet['receipt']]))

    def test_concurrent_early_close_and_submit_is_atomic(self):
        self.clone(self.open_copy)
        def submit():
            try:return p.submit(self.e,self.fp,self.packets[0])
            except ValueError:return None
        with ThreadPoolExecutor(2) as pool:
            submitted=pool.submit(submit);closed=pool.submit(p.close,self.e,self.fp)
            received=submitted.result();closed.result()
        included={p.receipt(self.fp,row) for row in self.board()['rows']}
        self.assertEqual(self.packets[0]['receipt'] in included,received is not None)
        self.assertEqual(p.tally(self.pub,self.fp),received is not None)


if __name__=='__main__':unittest.main()
