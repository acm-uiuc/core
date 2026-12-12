"""One sealed submission; trusted intake pads/shuffles once voting closes.

Only a frozen N-row transcript is public. No client receives unused GC labels.
Authorization and encoding proofs bind the same ciphertext in each public row.
"""
from hashlib import sha256
import os
from pathlib import Path
import secrets
import time

from . import native, sealing
from .common import (canonical,digest,require,exact,integer,loads,read,write,lock,public_dir,child_path,
                     receipt,unhex,xor,FILES,BALLOT_FIELDS,ROW,NATIVE_SLOT,NATIVE_STATEMENT,MAX_FILE,MAX_CAPSULE,MAX_ORGANIZATIONS)
SCHEME='bhr12-four-row-hmac-sha256-255-v1'

PROTOCOL='acm-voting-private-participation-v5'
POLICY={'trusted_correct_preprocessing':True,'trusted_canonical_intake_and_release':True,
        'encrypted_submissions_required':True,'single_immutable_input_per_client':True,
        'missing_inputs':'authorized_abstention','privacy_target':'public_view_plus_own_input',
        'authority_may_learn_votes':True,'collusion_with_authority_excluded':True,
        'network_anonymity_provided':False,'closing':'optional_deadline_or_early_manual',
        'closing_time_may_leak_participation':True,'public_records':'N_uniform_shuffled_rows'}
METHOD='verified-uniform-release-v5'
BOARD_FIELDS=('fingerprint','phase','rows','pad','snapshot')
STATE_FIELDS=('fingerprint','phase','sequence','entries','board')


def durable(path,value,private=False):
    """Fsync file and parent directory, atomically replacing the old file."""
    path=Path(path);write(path,value,private=private,replace=path.exists())
    descriptor=os.open(path.parent,os.O_RDONLY)
    try:os.fsync(descriptor)
    finally:os.close(descriptor)


def signed(key,body):return {**body,'signature':sealing.sign(key,body)}
def body_of(value,fields):
    exact(value,(*fields,'signature'));return {k:value[k] for k in fields}
def snapshot(board):return digest({k:board[k] for k in BOARD_FIELDS if k!='snapshot'})
def open_body(fp):return {'fingerprint':fp,'phase':'open','rows':[],'pad':None,'snapshot':None}
def native_context(m):
    return {k:m[k] for k in ('spec','default_authorization_commitment','authorization_vk','encoding_vk')}


def accepting(m):return m['deadline'] is None or time.time()<m['deadline']


def credential(wallet_path,registration_path,organization):
    require(type(organization)is str and 0<len(organization.strip())<=128,'invalid organization')
    require(not Path(wallet_path).exists() and not Path(registration_path).exists(),'credential output exists')
    value=native.call({'op':'credential'});value['wallet']['organization']=organization
    write(wallet_path,value['wallet'],private=True)
    write(registration_path,{'organization':organization,'commitment':value['credential']})


def setup(root,registrations,rule=None,title='Anonymous threshold vote',deadline=None,binding=None):
    root=Path(root);require(not root.exists(),'setup requires a new directory')
    integer(len(registrations),1,MAX_ORGANIZATIONS)
    require(type(title) is str and 0<len(title.strip().encode())<=256,'invalid proposal title')
    if deadline is not None:
        integer(deadline,1,253402300799);require(time.time()<deadline,'deadline must be in the future')
    names=set();credentials=set()
    for r in registrations:
        exact(r,('organization','commitment'))
        require(type(r['organization']) is str and 0<len(r['organization'].strip())<=128,'invalid organization')
        require(r['organization'].strip() not in names,'duplicate organization');names.add(r['organization'].strip())
        unhex(r['commitment'],32);require(r['commitment'] not in credentials,'duplicate credential');credentials.add(r['commitment'])
    roster=list(credentials);secrets.SystemRandom().shuffle(roster)
    spec={'protocol':NATIVE_STATEMENT,'title':title.strip(),'election_id':secrets.token_hex(32),
          'credentials':roster,'tally_public_key':native.call({'op':'base'})['base'],
          'rule':rule if rule is not None else {'numerator':1,'denominator':2,'inclusive':False,'zero_pass':False}}
    generated=native.call({'op':'prepare','spec':spec})
    plain=canonical(generated.pop('circuit'));require(len(plain)<=MAX_CAPSULE,'circuit capsule too large')
    pad=secrets.token_bytes(len(plain));cipher=xor(plain,pad)
    private,public=sealing.keys()
    keys={name:unhex(generated[name+'_pk']) for name in ('authorization','encoding')}
    manifest={'protocol':PROTOCOL,'scheme':SCHEME,'policy':POLICY,'spec':spec,'slots':generated['slots'],
              **{k:generated[k] for k in ('default_authorization_commitment','authorization_vk','encoding_vk')},
              'proving_key_sha256':{k:sha256(v).hexdigest() for k,v in keys.items()},
              'capsule_sha256':sha256(cipher).hexdigest(),'capsule_bytes':len(cipher),
              'pad_sha256':sha256(pad).hexdigest(),'authority':public,'deadline':deadline}
    if binding is not None:
        unhex(binding,32);manifest['proposal_sha256']=binding
    fp=digest(manifest)
    require(accepting(manifest),'setup exceeded the deadline; use a later end time')
    root.mkdir();(child_path(root, 'public')).mkdir();(child_path(root, 'parameters')).mkdir();folder=child_path(root, 'authority');folder.mkdir(mode=0o700)
    for name,key in keys.items():(child_path(root, 'parameters', f'{name}.pk')).write_bytes(key)
    (child_path(root, 'public', 'capsule.bin')).write_bytes(cipher)
    secret_body={'fingerprint':fp,'pad':pad.hex(),'tables':generated['tables'],'defaults':generated['defaults']}
    # Default authorization secret/nonces are never persisted. Only preproved
    # abstention templates and the receiver's committed encoding table remain.
    durable(child_path(folder, 'secrets.json'),{**private,'material':signed(private['signing_key'],secret_body)},private=True)
    board=signed(private['signing_key'],open_body(fp))
    state=signed(private['signing_key'],{'fingerprint':fp,'phase':'open','sequence':0,'entries':[],'board':None})
    durable(child_path(folder, 'state.json'),state,True);durable(child_path(folder, 'checkpoint.json'),state,True)
    durable(child_path(root, 'public', 'board.json'),board)
    # Manifest last: an interrupted setup is incomplete, never an open election.
    durable(child_path(root, 'public', 'election.json'),manifest)
    return {'fingerprint':fp,'participants':len(roster),'constraints':generated['constraints']}


def load_election(root,fingerprint):
    pub=public_dir(root);m=read(child_path(pub, 'election.json'));unhex(fingerprint,32)
    exact(m,('protocol','scheme','policy','spec','slots','default_authorization_commitment','authorization_vk','encoding_vk',
             'proving_key_sha256','capsule_sha256','capsule_bytes','pad_sha256','authority','deadline',
             *(['proposal_sha256'] if 'proposal_sha256' in m else [])))
    if 'proposal_sha256' in m:unhex(m['proposal_sha256'],32)
    require(digest(m)==fingerprint,'election fingerprint mismatch')
    require(m['protocol']==PROTOCOL and m['scheme']==SCHEME and m['policy']==POLICY,'unsupported election policy')
    spec=m['spec'];exact(spec,('protocol','title','election_id','credentials','tally_public_key','rule'))
    require(spec['protocol']==NATIVE_STATEMENT,'wrong native statement')
    require(type(spec['title']) is str and 0<len(spec['title'].encode())<=256,'invalid title')
    for k in ('election_id','tally_public_key'):unhex(spec[k],32)
    exact(spec['rule'],('numerator','denominator','inclusive','zero_pass'))
    for k in ('numerator','denominator'):integer(spec['rule'][k],0,10000)
    for k in ('inclusive','zero_pass'):require(type(spec['rule'][k]) is bool,'Boolean rule required')
    require(1<=spec['rule']['denominator'] and spec['rule']['numerator']<=spec['rule']['denominator'],'invalid voting rule')
    require(type(spec['credentials']) is list,'bad credential roster');integer(len(spec['credentials']),1,MAX_ORGANIZATIONS)
    for c in spec['credentials']:unhex(c,32)
    require(len(set(spec['credentials']))==len(spec['credentials']),'duplicate credential')
    require(type(m['slots']) is list and len(m['slots'])==len(spec['credentials']),'wrong slot count')
    for i,s in enumerate(m['slots']):
        exact(s,NATIVE_SLOT);integer(s['slot'],i,i)
        require(type(s['choice_commits']) is list and len(s['choice_commits'])==3,'bad choice commitments')
        for x in s['choice_commits']:unhex(x,32)
    for k in ('default_authorization_commitment','capsule_sha256','pad_sha256'):unhex(m[k],32)
    for k in ('authorization_vk','encoding_vk'):require(0<len(unhex(m[k]))<16384,'bad verifying key size')
    exact(m['proving_key_sha256'],('authorization','encoding'))
    for h in m['proving_key_sha256'].values():unhex(h,32)
    integer(m['capsule_bytes'],1,MAX_CAPSULE)
    if m['deadline'] is not None:integer(m['deadline'],1,253402300799)
    exact(m['authority'],('signing_key','intake_key'));unhex(m['authority']['signing_key'],32);sealing.public_key(m['authority']['intake_key'])
    require((child_path(pub, 'capsule.bin')).stat().st_size==m['capsule_bytes'],'wrong capsule size')
    require(sha256((child_path(pub, 'capsule.bin')).read_bytes()).hexdigest()==m['capsule_sha256'],'capsule changed')
    return pub,m


def check_authorized(b):
    exact(b,BALLOT_FIELDS)
    for k in ('nullifier','c1','c2'):unhex(b[k],32)
    unhex(b['authorization_proof'],192)


def check_opening(o):
    exact(o,('ballot','code','randomness'));check_authorized(o['ballot']);integer(o['code'],1,3);unhex(o['randomness'],32)


def verify_openings(m,openings):
    for o in openings:check_opening(o)
    require(native.call({'op':'verify_openings',**native_context(m),'openings':openings})['valid'] is True,'invalid authorization or opening')


def check_board(m,board,fp):
    body=body_of(board,BOARD_FIELDS);sealing.verify(m['authority']['signing_key'],body,board['signature'])
    require(board['fingerprint']==fp and board['phase'] in ('open','closed'),'wrong board context or phase')
    if board['phase']=='open':
        require(body==open_body(fp),'open board must be static');return board
    require(type(board['rows']) is list and len(board['rows'])==len(m['slots']),'wrong final row count')
    for i,b in enumerate(board['rows']):
        exact(b,ROW);integer(b['slot'],i,i);check_authorized({k:b[k] for k in BALLOT_FIELDS});unhex(b['encoding_proof'],192)
        require(type(b['input_labels']) is list and len(b['input_labels'])==2,'bad labels')
        for l in b['input_labels']:unhex(l,32)
    require(len({b['nullifier'] for b in board['rows']})==len(m['slots']),'duplicate nullifier')
    pad=unhex(board['pad'],m['capsule_bytes']);require(sha256(pad).hexdigest()==m['pad_sha256'],'release pad changed')
    require(board['snapshot']==snapshot(board),'snapshot mismatch')
    require(native.call({'op':'verify',**native_context(m),'slots':m['slots'],'rows':board['rows']})['valid'] is True,'invalid public proofs')
    return board


def load_board(root,m,fp):return check_board(m,read(child_path(public_dir(root), 'board.json')),fp)


def check_state(m,state,fp):
    body=body_of(state,STATE_FIELDS);sealing.verify(m['authority']['signing_key'],body,state['signature'])
    require(state['fingerprint']==fp and state['phase'] in ('open','closed'),'wrong private state context')
    require(type(state['entries']) is list and len(state['entries'])<=len(m['slots']),'invalid intake entries')
    integer(state['sequence'],len(state['entries'])+(state['phase']=='closed'),len(state['entries'])+(state['phase']=='closed'))
    nfs=set();packets=set()
    for e in state['entries']:
        exact(e,('envelope_sha256','opening','acknowledgement'));unhex(e['envelope_sha256'],32);check_opening(e['opening'])
        b=e['opening']['ballot'];require(b['nullifier'] not in nfs and e['envelope_sha256'] not in packets,'duplicate private input')
        nfs.add(b['nullifier']);packets.add(e['envelope_sha256'])
        a=e['acknowledgement'];exact(a,('body','signature'));exact(a['body'],('fingerprint','receipt'))
        require(a['body']=={'fingerprint':fp,'receipt':receipt(fp,b)},'wrong private receipt');sealing.verify(m['authority']['signing_key'],a['body'],a['signature'])
    if state['phase']=='open':require(state['board'] is None,'open state cannot release labels')
    else:
        check_board(m,state['board'],fp)
        included={receipt(fp,b) for b in state['board']['rows']}
        require(all(e['acknowledgement']['body']['receipt'] in included for e in state['entries']),'accepted input missing')
    # Previously verified inputs are protected by the trusted authority signature.
    # Only new submissions need an additional full input proof check at intake.
    return state


def authority_files(root,m,fp):
    folder=child_path(root, 'authority')
    require(all(child_path(folder, n).is_file() for n in ('state.json','checkpoint.json','secrets.json')),'authority state, checkpoint or secrets missing; refusing to recreate')
    private=read(child_path(folder, 'secrets.json'));exact(private,('signing_key','intake_key','material'))
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    key=Ed25519PrivateKey.from_private_bytes(unhex(private['signing_key'],32))
    require(key.public_key().public_bytes_raw().hex()==m['authority']['signing_key'],'authority signing key mismatch')
    material=body_of(private['material'],('fingerprint','pad','tables','defaults'))
    sealing.verify(m['authority']['signing_key'],material,private['material']['signature'])
    require(material['fingerprint']==fp,'authority for another election')
    require(sha256(unhex(material['pad'],m['capsule_bytes'])).hexdigest()==m['pad_sha256'],'private pad corrupted')
    require(type(material['defaults']) is list and len(material['defaults'])==len(m['slots']),'private defaults missing')
    for o in material['defaults']:check_opening(o);require(o['code']==3,'default must be abstention')
    state=check_state(m,read(child_path(folder, 'state.json')),fp);checkpoint=check_state(m,read(child_path(folder, 'checkpoint.json')),fp)
    require(checkpoint['sequence']<=state['sequence'],'authority rollback detected')
    if checkpoint['sequence']==state['sequence']:require(checkpoint==state,'authority fork detected')
    else:
        # A crash may leave state exactly one durable transition ahead of its
        # private checkpoint. No public participation counter is needed.
        require(checkpoint['phase']=='open' and state['sequence']==checkpoint['sequence']+1,'invalid checkpoint transition')
        require(state['entries'][:len(checkpoint['entries'])]==checkpoint['entries'],'accepted input lost')
        durable(child_path(folder, 'checkpoint.json'),state,True)
    return folder,private,material,state


def sync_public(pub,m,fp,state):
    path=child_path(pub, 'board.json');desired=state['board']
    if path.exists():
        current=read(path)
        if current['phase']=='closed':
            require(desired is not None and current==desired,'frozen public transcript differs from authority state');return
        check_board(m,current,fp)
    if desired is not None:durable(path,desired)
    elif not path.exists():raise ValueError('open public board missing; refusing to recreate')


def commit_state(folder,state):
    durable(child_path(folder, 'state.json'),state,True);durable(child_path(folder, 'checkpoint.json'),state,True)


def cache_path(wallet_path,fp):
    wallet = Path(wallet_path)
    path = child_path(wallet.parent, f"{wallet.name}.{fp}.cast.json")
    require(not path.is_symlink(), 'symbolic link at wallet cache path')
    return path


def cast(root,fp,wallet_path,choice,proving_key=None):
    codes={'yes':1,'no':2,'abstain':3};require(choice in codes,'invalid choice')
    pub,m=load_election(root,fp);wallet_path=Path(wallet_path)
    with lock(wallet_path.parent):
        state_path=cache_path(wallet_path,digest(m))
        if state_path.exists():
            state=read(state_path);exact(state,('fingerprint','choice','packet'))
            require(state['fingerprint']==fp and state['choice']==choice,'client already committed an immutable input')
            sealing.check_packet(state['packet'],fp);return state['packet']
        require(load_board(pub,m,fp)['phase']=='open' and accepting(m),'voting closed or deadline passed')
        path=Path(proving_key) if proving_key else child_path(pub.parent, 'parameters', 'authorization.pk')
        require(path.stat().st_size<=MAX_FILE,'proving key too large');pk=path.read_bytes()
        require(sha256(pk).hexdigest()==m['proving_key_sha256']['authorization'],'proving key changed')
        opening=native.call({'op':'authorize',**native_context(m),'wallet':read(wallet_path),'code':codes[choice],'proving_key':pk.hex()})
        verify_openings(m,[opening]);packet=sealing.seal(m['authority']['intake_key'],fp,receipt(fp,opening['ballot']),opening)
        durable(state_path,{'fingerprint':fp,'choice':choice,'packet':packet},True);return packet


def load_intake(root, fp):
    pub, manifest = load_election(root, fp)
    _, private, _, state = authority_files(root, manifest, fp)
    sync_public(pub, manifest, fp, state)
    return manifest, private, state


def acknowledgement(state, envelope):
    # Recovery requires the exact sealed packet, never a public receipt or nullifier.
    for entry in state['entries']:
        if entry['envelope_sha256'] == envelope:
            return entry['acknowledgement']
    return None


def verify_submission(manifest, private, state, packet, envelope):
    require(state['phase'] == 'open' and accepting(manifest), 'voting closed or deadline passed')
    fp = state['fingerprint']
    inner = loads(sealing.open_packet(
        private['intake_key'], manifest['authority']['intake_key'], packet, fp,
    ))
    exact(inner, ('fingerprint', 'ballot'))
    require(inner['fingerprint'] == fp, 'wrong inner context')
    opening = inner['ballot']
    verify_openings(manifest, [opening])
    require(receipt(fp, opening['ballot']) == packet['receipt'], 'receipt mismatch')
    ack_body = {'fingerprint': fp, 'receipt': packet['receipt']}
    return {
        'envelope_sha256': envelope,
        'opening': opening,
        'acknowledgement': {'body': ack_body, 'signature': sealing.sign(private['signing_key'], ack_body)},
    }


def append_submission(manifest, state, entry, signing_key):
    """Append a verified submission to the current signed state."""
    require(
        state['phase'] == 'open' and state['fingerprint'] == entry['acknowledgement']['body']['fingerprint'],
        'voting closed or wrong election',
    )
    nullifier = entry['opening']['ballot']['nullifier']
    require(
        all(e['opening']['ballot']['nullifier'] != nullifier for e in state['entries']),
        'organization already voted',
    )
    require(accepting(manifest), 'submission after deadline')
    body = body_of(state, STATE_FIELDS)
    body.update(sequence=state['sequence'] + 1, entries=[*state['entries'], entry])
    return signed(signing_key, body)


def submit(root,fp,packet):
    """Durably accept one packet and return its signed acknowledgement."""
    sealing.check_packet(packet, fp)
    envelope = digest(packet)
    folder = child_path(root, 'authority')
    require(folder.is_dir(), 'trusted intake unavailable')
    with lock(folder):
        manifest, private, state = load_intake(root, fp)
        ack = acknowledgement(state, envelope)
        if ack is not None:
            return ack
        entry = verify_submission(manifest, private, state, packet, envelope)
        commit_state(folder, append_submission(manifest, state, entry, private['signing_key']))
        # Deliberately no public write during voting.
        return entry['acknowledgement']


def close(root,fp):
    pub,m=load_election(root,fp);folder=child_path(root, 'authority');require(folder.is_dir(),'trusted release unavailable')
    with lock(folder):
        folder,private,material,state=authority_files(root,m,fp);sync_public(pub,m,fp,state)
        if state['phase']=='closed':return state['board']['snapshot']
        openings=[e['opening'] for e in state['entries']]
        openings.extend(material['defaults'][:len(m['slots'])-len(openings)])
        secrets.SystemRandom().shuffle(openings)  # Shuffle all N, never just voters.
        path=child_path(root, 'parameters', 'encoding.pk');require(path.stat().st_size<=MAX_FILE,'proving key too large');pk=path.read_bytes()
        require(sha256(pk).hexdigest()==m['proving_key_sha256']['encoding'],'encoding proving key changed')
        rows=native.call({'op':'encode',**native_context(m),'slots':m['slots'],'tables':material['tables'],'openings':openings,'proving_key':pk.hex()})['rows']
        body={'fingerprint':fp,'phase':'closed','rows':rows,'pad':material['pad'],'snapshot':None};body['snapshot']=snapshot(body)
        board=signed(private['signing_key'],body);check_board(m,board,fp)
        body=body_of(state,STATE_FIELDS);body.update(phase='closed',sequence=state['sequence']+1,board=board)
        # Commit the one transcript privately before any input labels/pad escape.
        commit_state(folder,signed(private['signing_key'],body));durable(child_path(pub, 'board.json'),board)
        return board['snapshot']


def evaluate_board(pub,m,board):
    require(board['phase']=='closed','close before evaluation')
    gc=loads(xor((child_path(pub, 'capsule.bin')).read_bytes(),unhex(board['pad'],m['capsule_bytes'])))
    return native.call({'op':'evaluate','spec':m['spec'],'circuit':gc,
                        'labels':[l for b in board['rows'] for l in b['input_labels']]})['passed']


def tally(root,fp):
    pub,m=load_election(root,fp)
    with lock(pub):
        require(not(child_path(pub, 'result.json')).exists(),'result already published');board=load_board(pub,m,fp);passed=evaluate_board(pub,m,board)
        durable(child_path(pub, 'result.json'),{'fingerprint':fp,'snapshot':board['snapshot'],'passed':passed,'method':METHOD});return passed


def verify(root,fp,snapshot_hash=None,receipts=()):
    pub,m=load_election(root,fp);board=load_board(pub,m,fp);require(board['phase']=='closed','board not closed')
    if snapshot_hash is not None:require(board['snapshot']==snapshot_hash,'expected snapshot mismatch')
    included={receipt(fp,b) for b in board['rows']};require(all(r in included for r in receipts),'missing receipt')
    result=read(child_path(pub, 'result.json'));exact(result,('fingerprint','snapshot','passed','method'))
    require(result['fingerprint']==fp and result['snapshot']==board['snapshot'] and result['method']==METHOD,'wrong result context')
    require(type(result['passed']) is bool,'invalid result');actual=evaluate_board(pub,m,board)
    require(result['passed']==actual,'incorrect result');return actual


def export(root,destination,fp):
    pub,_=load_election(root,fp);verify(root,fp);destination=Path(destination)
    require(not destination.exists(),'export destination exists');destination.mkdir(parents=True)
    import shutil
    for name in FILES:shutil.copyfile(child_path(pub, name),child_path(destination, name))
    return destination
