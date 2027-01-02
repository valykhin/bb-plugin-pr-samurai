import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GitHubAppTokenManager,
  createAppJwt,
  loadPrivateKeyPem,
} from "../src/github-auth.ts";
import { GitHubAppClient } from "../src/github-client.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("GitHub App JWT & private key loading", () => {
  it("signs a valid RS256 JWT verifiable with the matching RSA public key", () => {
    const nowSec = 1_700_000_000;
    const jwt = createAppJwt("98765", privateKey, nowSec);
    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);

    const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    expect(header).toEqual({ alg: "RS256", typ: "JWT" });
    expect(payload).toEqual({
      iat: nowSec - 60,
      exp: nowSec + 540,
      iss: "98765",
    });

    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${parts[0]}.${parts[1]}`);
    verifier.end();
    expect(verifier.verify(publicKey, Buffer.from(parts[2]!, "base64url"))).toBe(true);
  });

  it("loads a PEM key from a local file and rejects malformed PEM without leaking content", () => {
    const dir = mkdtempSync(join(tmpdir(), "bb-pr-samurai-test-"));
    tempDirs.push(dir);
    const keyFile = join(dir, "app.pem");
    writeFileSync(keyFile, privateKey, "utf8");

    expect(loadPrivateKeyPem({ privateKeyPath: keyFile })).toBe(privateKey.trim());

    const secretMarker = "SUPER_SECRET_NOT_A_PEM_VALUE";
    expect(() => loadPrivateKeyPem({ privateKeyPem: secretMarker })).toThrow(/Invalid PEM private key/);
    try {
      loadPrivateKeyPem({ privateKeyPem: secretMarker });
    } catch (err) {
      expect(String(err)).not.toContain(secretMarker);
    }
  });

  it("auto-discovers repo installationId and caches installation tokens across concurrent calls", async () => {
    const calls: string[] = [];
    const fetchMock = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);

      if (url.endsWith("/repos/acme/widget/installation")) {
        return new Response(JSON.stringify({ id: 4242 }), { status: 200 });
      }
      if (url.endsWith("/app/installations/4242/access_tokens")) {
        return new Response(
          JSON.stringify({
            token: "ghs_test_token_1",
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          }),
          { status: 201 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const manager = new GitHubAppTokenManager(
      { appId: "12345", privateKeyPem: privateKey },
      { fetchImpl: fetchMock },
    );

    const inst1 = await manager.resolveInstallationIdForRepo("acme", "widget");
    const inst2 = await manager.resolveInstallationIdForRepo("acme", "widget");
    expect(inst1).toBe(4242);
    expect(inst2).toBe(4242);

    const [t1, t2] = await Promise.all([
      manager.getInstallationToken(4242),
      manager.getInstallationToken(4242),
    ]);
    expect(t1).toBe("ghs_test_token_1");
    expect(t2).toBe("ghs_test_token_1");

    // Installation discovery and token creation each called only once.
    expect(calls.filter((c) => c.includes("/installation"))).toHaveLength(2);
  });

  it("isolates caller AbortSignals on shared inFlightTokens refreshes", async () => {
    let resolveFetch!: (res: Response) => void;
    let fetchCalls = 0;
    const fetchMock = async (): Promise<Response> => {
      fetchCalls += 1;
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    };

    const manager = new GitHubAppTokenManager(
      { appId: "12345", privateKeyPem: privateKey },
      { fetchImpl: fetchMock },
    );

    const caller1 = new AbortController();
    const caller2 = new AbortController();

    const p1 = manager.getInstallationToken(777, caller1.signal);
    const p2 = manager.getInstallationToken(777, caller2.signal);

    caller1.abort(new Error("caller1 cancelled"));
    await expect(p1).rejects.toThrow(/caller1 cancelled/);

    resolveFetch(
      new Response(
        JSON.stringify({
          token: "ghs_shared_ok",
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        }),
        { status: 201 },
      ),
    );

    await expect(p2).resolves.toBe("ghs_shared_ok");
    expect(fetchCalls).toBe(1);
  });

  it("aborts hung GitHub App HTTP calls via per-request timeout", async () => {
    const hangingFetch = async (_input: string | URL, init?: RequestInit): Promise<Response> =>
      new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (!sig) return;
        const onAbort = () => reject(sig.reason ?? new DOMException("Timed out", "TimeoutError"));
        if (sig.aborted) {
          onAbort();
        } else {
          sig.addEventListener("abort", onAbort, { once: true });
        }
      });

    const manager = new GitHubAppTokenManager(
      { appId: "12345", privateKeyPem: privateKey },
      { fetchImpl: hangingFetch, requestTimeoutMs: 40 },
    );
    await expect(manager.getAppSlug()).rejects.toThrow();

    // Also verify GitHubAppClient attaches per-request timeout signal
    const quickTokenManager = new GitHubAppTokenManager(
      { appId: "12345", privateKeyPem: privateKey, installationId: "10" },
      {
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              token: "ghs_ok",
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
            }),
            { status: 201 },
          ),
      },
    );
    const client = new GitHubAppClient(quickTokenManager, "pr-samurai", "10", {
      fetchImpl: hangingFetch,
      requestTimeoutMs: 40,
    });
    await expect(client.listOpenPullRequests("acme", "demo")).rejects.toThrow();
  });
});
