"""Private-participation voting CLI for an operator-selected working directory."""
import argparse
import os
from pathlib import Path
from stat import S_ISDIR, S_ISREG
import sys

from core import protocol as p


def workspace_entry(path, *, directory=False, mutable=False):
    """Check the type of an existing fixed workspace entry without following links."""
    try:
        metadata = path.lstat()
    except FileNotFoundError:
        return path
    expected = S_ISDIR if directory else S_ISREG
    p.require(expected(metadata.st_mode), f"unexpected file type at {path.name}")
    if mutable:
        p.require(
            metadata.st_uid == os.geteuid() and not metadata.st_mode & 0o022,
            f"{path.name} must be owned by the current user and writable only by its owner",
        )
    return path


def check_public_files(root, *, mutable=False):
    public = workspace_entry(root / "public", directory=True, mutable=mutable)
    if not public.is_dir():
        public = root
    for name in p.FILES:
        workspace_entry(public / name)
    if mutable:
        workspace_entry(public / ".lock")


def parse_args():
    parser = argparse.ArgumentParser(
        description="Voting with trusted intake, automatic abstention and public verification",
    )
    commands = parser.add_subparsers(dest="command", required=True)
    credential = commands.add_parser("credential")
    credential.add_argument("--organization", required=True)

    setup = commands.add_parser("setup")
    setup.add_argument("--numerator", type=int, default=1)
    setup.add_argument("--denominator", type=int, default=2)
    setup.add_argument("--inclusive", action="store_true")
    setup.add_argument("--zero-pass", action="store_true")
    setup.add_argument("--title", default="Anonymous threshold vote")
    setup.add_argument("--deadline", type=int, help="Optional UTC Unix cutoff; manual close is always allowed")

    for name in ("cast", "submit", "close", "tally", "verify", "export"):
        command = commands.add_parser(name)
        command.add_argument("--fingerprint", required=True)
        if name == "cast":
            command.add_argument("--choice", choices=("yes", "no", "abstain"), required=True)
        if name == "verify":
            command.add_argument("current_directory", nargs="?", choices=(".",))
            command.add_argument("--snapshot")
            command.add_argument("--receipt", action="append", default=[])
    return parser.parse_args()


def run(args, workspace):
    command = args.command
    if command == "verify":
        check_public_files(workspace)
        passed = p.verify(workspace, args.fingerprint, args.snapshot, args.receipt)
        print("Verified: Pass" if passed else "Verified: Fail")
        return

    workspace_entry(workspace, directory=True, mutable=True)
    if command == "credential":
        workspace_entry(workspace / ".lock")
        with p.lock(workspace):
            wallet = workspace_entry(workspace / "wallet.json")
            registration = workspace_entry(workspace / "registration.json")
            p.credential(wallet, registration, args.organization)
        print("Credential created. Keep wallet private.")
        return

    root = workspace_entry(workspace / "election", directory=True, mutable=True)
    if command == "setup":
        registrations = p.read(workspace_entry(workspace / "registrations.json"))
        p.require(isinstance(registrations, list), "registrations.json must contain a list")
        rule = {
            "numerator": args.numerator, "denominator": args.denominator,
            "inclusive": args.inclusive, "zero_pass": args.zero_pass,
        }
        result = p.setup(root, registrations, rule, args.title, args.deadline)
        print("Election fingerprint: " + result["fingerprint"])
        print("Keep wallets private. No input cards are needed.")
        return

    if command in ("tally", "export") and not root.is_dir():
        root = workspace
    check_public_files(root, mutable=command in ("submit", "close", "tally"))

    if command in ("submit", "close"):
        authority = workspace_entry(root / "authority", directory=True, mutable=True)
        for name in (".lock", "secrets.json", "state.json", "checkpoint.json"):
            workspace_entry(authority / name)

    if command == "cast":
        workspace_entry(workspace / ".lock")
        wallet = workspace_entry(workspace / "wallet.json")
        packet_file = workspace_entry(workspace / "packet.json")
        p.require(not packet_file.exists(), "output exists")
        parameters = workspace_entry(root / "parameters", directory=True)
        proving_key = workspace_entry(parameters / "authorization.pk")
        packet = p.cast(root, args.fingerprint, wallet, args.choice, proving_key)
        p.write(packet_file, packet, private=True)
        print("Submission prepared. Receipt: " + packet["receipt"])
    elif command == "submit":
        packet = p.read(workspace_entry(workspace / "packet.json"))
        acknowledgement = p.submit(root, args.fingerprint, packet)
        print("Receipt: " + acknowledgement["body"]["receipt"])
    elif command == "close":
        parameters = workspace_entry(root / "parameters", directory=True)
        workspace_entry(parameters / "encoding.pk")
        print("Frozen snapshot: " + p.close(root, args.fingerprint))
    elif command == "tally":
        print("Pass" if p.tally(root, args.fingerprint) else "Fail")
    elif command == "export":
        destination = workspace_entry(workspace / "export", directory=True)
        print("Public export: " + str(p.export(root, destination, args.fingerprint)))


def main():
    args = parse_args()
    try:
        run(args, Path.cwd())
    except (ValueError, TypeError, KeyError, OSError, RuntimeError) as error:
        print("Rejected: " + str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    # Keep group and other write bits off directories created by the CLI.
    inherited_umask = os.umask(0o077)
    os.umask(inherited_umask | 0o022)
    raise SystemExit(main())
