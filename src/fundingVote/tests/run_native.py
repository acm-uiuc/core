"""Run checked-parameter and adversarial relation tests against actual Rust code."""
import subprocess
from core.native import ROOT,cargo


def run():
    subprocess.run(cargo('test','--lib','--','--test-threads=1'),cwd=ROOT,check=True)


if __name__ == '__main__':run()
