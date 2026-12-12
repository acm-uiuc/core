import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const assets = fileURLToPath(
  new URL("../ui/public/funding-vote/", import.meta.url),
);
const build = fileURLToPath(new URL("./build/browser/", import.meta.url));
const source =
  process.argv[2] === "--reuse"
    ? join(assets, "voting_engine_v2.wasm")
    : join(build, "wasm32-unknown-unknown/release/voting_engine.wasm");
const wasm = readFileSync(source);
const digest = createHash("sha256").update(wasm).digest();
const name = `voting_engine-${digest.toString("hex")}.wasm`;

function publish(destination, bytes) {
  const pending = `${destination}.${process.pid}.tmp`;
  try {
    writeFileSync(pending, bytes);
    renameSync(pending, destination);
  } finally {
    rmSync(pending, { force: true });
  }
}

mkdirSync(assets, { recursive: true });
mkdirSync(build, { recursive: true });
publish(join(assets, name), wasm);
// Pages opened before deployment may still request one of these paths.
publish(join(assets, "voting_engine.wasm"), wasm);
publish(join(assets, "voting_engine_v2.wasm"), wasm);
publish(
  join(build, "wasm-asset.json"),
  JSON.stringify({
    url: `/funding-vote/${name}`,
    integrity: `sha256-${digest.toString("base64")}`,
  }),
);
