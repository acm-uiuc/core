// eslint-disable-next-line import/no-unresolved -- Provided by Vite for this worker.
import compressedEngine from "virtual:funding-vote-engine";

type CryptoExports = {
  memory: WebAssembly.Memory;
  vote_alloc: (size: number) => number;
  vote_free: (pointer: number, size: number) => void;
  vote_execute: (pointer: number, size: number) => bigint;
};

let engine: Promise<CryptoExports> | undefined;
let preparedKeyHash: string | undefined;

async function loadEngine() {
  const module = await compileEngine().catch(() => {
    throw new Error(
      "Voting proof engine could not be loaded. Refresh the page and try again.",
    );
  });
  const instance = await WebAssembly.instantiate(module, {
    vote: {
      random_bytes: (pointer: number, length: number) => {
        const bytes = new Uint8Array(exports.memory.buffer, pointer, length);
        for (let i = 0; i < length; i += 65_536) {
          crypto.getRandomValues(bytes.subarray(i, i + 65_536));
        }
      },
    },
  });
  const exports = instance.exports as unknown as CryptoExports;
  return exports;
}

async function compileEngine() {
  if (!compressedEngine) {
    throw new Error("Missing browser voting engine.");
  }
  const compressed = Uint8Array.from(atob(compressedEngine), (byte) =>
    byte.charCodeAt(0),
  );
  const decoded = new Blob([compressed])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  return WebAssembly.compile(await new Response(decoded).arrayBuffer());
}

function execute(wasm: CryptoExports, input: unknown) {
  const request = new TextEncoder().encode(JSON.stringify(input));
  const pointer = wasm.vote_alloc(request.length);
  let reply: { error?: string; value?: unknown };
  try {
    new Uint8Array(wasm.memory.buffer, pointer, request.length).set(request);
    const result = wasm.vote_execute(pointer, request.length);
    const output = Number(result & 0xffffffffn);
    const size = Number(result >> 32n);
    try {
      reply = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          new Uint8Array(wasm.memory.buffer, output, size),
        ),
      );
    } finally {
      wasm.vote_free(output, size);
    }
  } finally {
    wasm.vote_free(pointer, request.length);
  }
  if (reply.error) {
    throw new Error(reply.error);
  }
  return reply.value;
}

self.onmessage = async ({
  data,
}: MessageEvent<{
  id: number;
  input: { op: string; key_sha256?: string };
  provingKey?: ArrayBuffer;
}>) => {
  try {
    const wasm = await (engine ??= loadEngine().catch((error) => {
      engine = undefined;
      throw error;
    }));
    const { input, provingKey } = data;
    const hash = input.key_sha256;
    if (input.op === "prepare_authorization_key" && (!provingKey || !hash)) {
      throw new Error("The voting proving key is missing.");
    }
    if (provingKey && hash && hash !== preparedKeyHash) {
      execute(wasm, {
        op: "prepare_authorization_key",
        key_sha256: hash,
        proving_key: Array.from(new Uint8Array(provingKey), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join(""),
      });
      preparedKeyHash = hash;
    }
    self.postMessage({
      id: data.id,
      value:
        input.op === "prepare_authorization_key" ? null : execute(wasm, input),
    });
  } catch (error) {
    self.postMessage({
      id: data.id,
      error: error instanceof Error ? error.message : "Voting proof failed.",
    });
  }
};
