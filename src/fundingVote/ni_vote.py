"""Current private-participation voting protocol CLI."""
import argparse
from pathlib import Path
import sys

from core import protocol as p


def main():
    parser=argparse.ArgumentParser(description='Voting with trusted intake, automatic abstention and public verification')
    sub=parser.add_subparsers(dest='command',required=True)
    c=sub.add_parser('credential');c.add_argument('--organization',required=True);c.add_argument('--wallet',required=True);c.add_argument('--registration',required=True)
    c=sub.add_parser('setup');c.add_argument('root');c.add_argument('--registration',action='append',required=True)
    c.add_argument('--numerator',type=int,default=1);c.add_argument('--denominator',type=int,default=2);c.add_argument('--inclusive',action='store_true');c.add_argument('--zero-pass',action='store_true')
    c.add_argument('--title',default='Anonymous threshold vote');c.add_argument('--deadline',type=int,help='Optional UTC Unix cutoff; manual close is always allowed')
    for command in ('cast','submit','close','tally','verify','export'):
        c=sub.add_parser(command);c.add_argument('root');c.add_argument('--fingerprint',required=True)
        if command=='cast':
            c.add_argument('--wallet',required=True);c.add_argument('--choice',choices=('yes','no','abstain'),required=True);c.add_argument('--out',required=True);c.add_argument('--proving-key')
        if command=='submit':c.add_argument('--ballot',required=True)
        if command=='verify':c.add_argument('--snapshot');c.add_argument('--receipt',action='append',default=[])
        if command=='export':c.add_argument('--out',required=True)
    args=parser.parse_args()
    try:
        if args.command=='credential':p.credential(args.wallet,args.registration,args.organization);print('Credential created. Keep wallet private.')
        elif args.command=='setup':
            value=p.setup(args.root,[p.read(x) for x in args.registration],{'numerator':args.numerator,'denominator':args.denominator,'inclusive':args.inclusive,'zero_pass':args.zero_pass},args.title,args.deadline)
            print('Election fingerprint: '+value['fingerprint']);print('Keep wallets private. No input cards are needed.')
        elif args.command=='cast':
            require_out=Path(args.out);p.require(not require_out.exists(),'output exists')
            b=p.cast(args.root,args.fingerprint,args.wallet,args.choice,args.proving_key)
            p.write(require_out,b,private=True);print('Submission prepared. Receipt: '+b['receipt'])
        elif args.command=='submit':print('Receipt: '+p.submit(args.root,args.fingerprint,p.read(args.ballot))['body']['receipt'])
        elif args.command=='close':print('Frozen snapshot: '+p.close(args.root,args.fingerprint))
        elif args.command=='tally':print('Pass' if p.tally(args.root,args.fingerprint) else 'Fail')
        elif args.command=='verify':print('Verified: '+('Pass' if p.verify(args.root,args.fingerprint,args.snapshot,args.receipt) else 'Fail'))
        elif args.command=='export':print('Public export: '+str(p.export(args.root,args.out,args.fingerprint)))
        return 0
    except (ValueError,TypeError,KeyError,OSError,RuntimeError) as error:
        print('Rejected: '+str(error),file=sys.stderr);return 1


if __name__=='__main__':raise SystemExit(main())
