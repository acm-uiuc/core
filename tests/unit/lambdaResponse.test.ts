import { PassThrough, Writable } from "node:stream";
import { afterAll, beforeAll, expect, test, vi } from "vitest";

const { proxy } = vi.hoisted(() => ({ proxy: vi.fn() }));
vi.mock("@fastify/aws-lambda", () => ({ default: () => proxy }));
vi.mock("../../src/api/server.js", () => ({
  default: async () => ({ ready: async () => {} }),
  instanceId: "test",
}));

let invoke: (
  event: object,
  stream: Writable,
  context: { getRemainingTimeInMillis: () => number },
) => Promise<void>;
let statusCode: number;

beforeAll(async () => {
  vi.stubGlobal("awslambda", {
    streamifyResponse: (handler: typeof invoke) => handler,
    HttpResponseStream: {
      from(stream: Writable, response: { statusCode: number }) {
        statusCode = response.statusCode;
        return stream;
      },
    },
  });
  const { handler } = await import("../../src/api/lambda.js");
  invoke = handler as unknown as typeof invoke;
});

afterAll(() => vi.unstubAllGlobals());

async function getResponse(remainingMs: number) {
  const chunks: Buffer[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
  });
  await invoke({}, stream, { getRemainingTimeInMillis: () => remainingMs });
  return { statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) };
}

test("streams a 504 JSON response before the runtime deadline", async () => {
  proxy.mockImplementationOnce(() => new Promise(() => {}));
  expect(await getResponse(1000)).toEqual({
    statusCode: 504,
    body: { error: true, message: "The request timed out." },
  });
});

test("preserves an invitation response before the timeout", async () => {
  const body = { success: [{ email: "test@illinois.edu" }], failure: [] };
  const stream = new PassThrough();
  stream.end(JSON.stringify(body));
  proxy.mockResolvedValueOnce({
    stream,
    meta: { statusCode: 202, headers: {} },
  });
  expect(await getResponse(25000)).toEqual({ statusCode: 202, body });
});
