"""Current private-participation voting protocol CLI."""
import argparse
from pathlib import Path
import sys

from core import protocol as p


def workspace_path(value):
    """Accept file arguments relative to the caller's working directory."""
    relative = Path(value)
    if not value or relative.is_absolute() or '..' in relative.parts:
        raise argparse.ArgumentTypeError('expected a relative path inside the working directory')

    workspace = Path.cwd()
    candidate = workspace
    try:
        for part in relative.parts:
            candidate = candidate / part
            if candidate.is_symlink():
                raise argparse.ArgumentTypeError('symbolic links are not allowed in file arguments')
        resolved = candidate.resolve()
    except (OSError, RuntimeError) as error:
        raise argparse.ArgumentTypeError('could not resolve path in the working directory') from error
    if not resolved.is_relative_to(workspace):
        raise argparse.ArgumentTypeError('file is outside the working directory')
    return resolved


def main():
    parser=argparse.ArgumentParser(description='Voting with trusted intake, automatic abstention and public verification')
    sub=parser.add_subparsers(dest='command',required=True)
    credential = sub.add_parser('credential')
    credential.add_argument('--organization', required=True)
    credential.add_argument('--wallet', type=workspace_path, required=True)
    credential.add_argument('--registration', type=workspace_path, required=True)

    setup = sub.add_parser('setup')
    setup.add_argument('root', type=workspace_path)
    setup.add_argument('--registration', type=workspace_path, action='append', required=True)
    setup.add_argument('--numerator', type=int, default=1)
    setup.add_argument('--denominator', type=int, default=2)
    setup.add_argument('--inclusive', action='store_true')
    setup.add_argument('--zero-pass', action='store_true')
    setup.add_argument('--title', default='Anonymous threshold vote')
    setup.add_argument('--deadline', type=int, help='Optional UTC Unix cutoff; manual close is always allowed')

    for command in ('cast', 'submit', 'close', 'tally', 'verify', 'export'):
        command_parser = sub.add_parser(command)
        command_parser.add_argument('root', type=workspace_path)
        command_parser.add_argument('--fingerprint', required=True)
        if command == 'cast':
            command_parser.add_argument('--wallet', type=workspace_path, required=True)
            command_parser.add_argument('--choice', choices=('yes', 'no', 'abstain'), required=True)
            command_parser.add_argument('--out', type=workspace_path, required=True)
            command_parser.add_argument('--proving-key', type=workspace_path)
        if command == 'submit':
            command_parser.add_argument('--ballot', type=workspace_path, required=True)
        if command == 'verify':
            command_parser.add_argument('--snapshot')
            command_parser.add_argument('--receipt', action='append', default=[])
        if command == 'export':
            command_parser.add_argument('--out', type=workspace_path, required=True)
    args=parser.parse_args()
    try:
        if args.command=='credential':p.credential(args.wallet,args.registration,args.organization);print('Credential created. Keep wallet private.')
        elif args.command=='setup':
            value=p.setup(args.root,[p.read(x) for x in args.registration],{'numerator':args.numerator,'denominator':args.denominator,'inclusive':args.inclusive,'zero_pass':args.zero_pass},args.title,args.deadline)
            print('Election fingerprint: '+value['fingerprint']);print('Keep wallets private. No input cards are needed.')
        elif args.command=='cast':
            p.require(not args.out.exists(),'output exists')
            b=p.cast(args.root,args.fingerprint,args.wallet,args.choice,args.proving_key)
            p.write(args.out,b,private=True);print('Submission prepared. Receipt: '+b['receipt'])
        elif args.command=='submit':print('Receipt: '+p.submit(args.root,args.fingerprint,p.read(args.ballot))['body']['receipt'])
        elif args.command=='close':print('Frozen snapshot: '+p.close(args.root,args.fingerprint))
        elif args.command=='tally':print('Pass' if p.tally(args.root,args.fingerprint) else 'Fail')
        elif args.command=='verify':print('Verified: '+('Pass' if p.verify(args.root,args.fingerprint,args.snapshot,args.receipt) else 'Fail'))
        elif args.command=='export':print('Public export: '+str(p.export(args.root,args.out,args.fingerprint)))
        return 0
    except (ValueError,TypeError,KeyError,OSError,RuntimeError) as error:
        print('Rejected: '+str(error),file=sys.stderr);return 1


if __name__=='__main__':raise SystemExit(main())
