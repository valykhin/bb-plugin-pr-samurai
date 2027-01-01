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
    const dir = mkdtempSync(join(tmpdir(), "bb-pr-reviewer-test-"));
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
});
