import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GitHubAppSetupManager,
  buildAppManifest,
  resolveRequestOrigin,
  type SetupCompletedResult,
} from "../src/github-app-setup.ts";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const tempDirs: string[] = [];
const activeManagers: GitHubAppSetupManager[] = [];

afterEach(async () => {
  while (activeManagers.length > 0) {
    await activeManagers.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("GitHub App Manifest Flow setup", () => {
  it("builds a least-privilege private manifest with webhooks disabled and clean redirect_url", () => {
    const manifest = buildAppManifest({
      appName: "pr-samurai-demo",
      redirectUrl: "https://tunnel.example.com/callback?ignored=1#hash",
    });

    expect(manifest.name).toBe("pr-samurai-demo");
    expect(manifest.public).toBe(false);
    expect(manifest.hook_attributes.active).toBe(false);
    expect(manifest.redirect_url).toBe("https://tunnel.example.com/callback");
    expect(manifest.default_permissions).toEqual({
      contents: "read",
      issues: "write",
      pull_requests: "write",
    });
    expect(manifest.default_events).toEqual([]);
  });

  it("resolves request origin from explicit publicUrl, X-Forwarded-Host, or loopback fallback", () => {
    expect(
      resolveRequestOrigin({ headers: { host: "127.0.0.1:41234" } }, 41234),
    ).toBe("http://127.0.0.1:41234");

    expect(
      resolveRequestOrigin(
        {
          headers: {
            "x-forwarded-host": "abc123.getbb.app",
            "x-forwarded-proto": "https",
          },
        },
        41234,
      ),
    ).toBe("https://abc123.getbb.app");

    expect(
      resolveRequestOrigin(
        { headers: { host: "evil host/path" } },
        41234,
      ),
    ).toBe("http://127.0.0.1:41234");

    expect(
      resolveRequestOrigin(
        { headers: { host: "127.0.0.1:41234" } },
        41234,
        "https://custom.example.org/ignored-path",
      ),
    ).toBe("https://custom.example.org");
  });

  it("runs the full loopback manifest flow, enforces CSRF state, saves PEM without leaking it, and persists settings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bb-pr-samurai-setup-"));
    tempDirs.push(dir);
    const keyPath = join(dir, "app.pem");

    const convertedCallbacks: SetupCompletedResult[] = [];
    const manager = new GitHubAppSetupManager();
    activeManagers.push(manager);

    const started = await manager.start({
      appName: "pr-samurai-test",
      port: 0,
      keyPath,
      timeoutSeconds: 60,
      fetchImpl: async (input, init) => {
        expect(String(input)).toContain("/app-manifests/gh_code_12345/conversions");
        expect(init?.method).toBe("POST");
        return new Response(
          JSON.stringify({
            id: 554433,
            slug: "pr-samurai-test",
            name: "PR Samurai Test",
            html_url: "https://github.com/apps/pr-samurai-test",
            owner: { login: "octocat" },
            pem: privateKey,
          }),
          { status: 201 },
        );
      },
      onCompleted: async (result) => {
        convertedCallbacks.push(result);
      },
    });

    expect(started.status).toBe("waiting");
    expect(started.port).toBeGreaterThan(0);

    // 1. Fetch start page & extract CSRF state from form action
    const startRes = await fetch(started.localUrl);
    expect(startRes.status).toBe(200);
    const startHtml = await startRes.text();
    expect(startHtml).toContain("https://github.com/settings/apps/new?state=");
    expect(startHtml).toContain("pr-samurai-test");
    const stateMatch = /settings\/apps\/new\?state=([0-9a-f]{32})/.exec(startHtml);
    expect(stateMatch).not.toBeNull();
    const state = stateMatch![1]!;

    // 2. Reject mismatched CSRF state
    const badStateRes = await fetch(`${started.localUrl}/callback?code=gh_code_12345&state=wrong`);
    expect(badStateRes.status).toBe(400);

    // 3. Complete callback with valid state + code
    const okRes = await fetch(
      `${started.localUrl}/callback?code=gh_code_12345&state=${state}`,
    );
    expect(okRes.status).toBe(200);
    const okHtml = await okRes.text();
    expect(okHtml).toContain("https://github.com/apps/pr-samurai-test/installations/new");
    expect(okHtml).toContain("554433");
    // PEM bytes must NEVER appear in HTML or status state!
    expect(okHtml).not.toContain("PRIVATE KEY");

    const status = manager.getStatus();
    expect(status.status).toBe("completed");
    if (status.status === "completed") {
      expect(status.result.appId).toBe("554433");
      expect(status.result.slug).toBe("pr-samurai-test");
      expect(status.result.ownerLogin).toBe("octocat");
      expect(status.result.privateKeyPath).toBe(keyPath);
      expect(status.result.settingsSaved).toBe(true);
      expect(JSON.stringify(status)).not.toContain("PRIVATE KEY");
    }

    expect(convertedCallbacks).toHaveLength(1);
    expect(readFileSync(keyPath, "utf8").trim()).toBe(privateKey.trim());
  });

  it("rejects non-http(s) publicUrl synchronously in start() and cancels pending closeTimer on rapid restart", async () => {
    const manager = new GitHubAppSetupManager();
    activeManagers.push(manager);

    await expect(
      manager.start({ appName: "test", port: 0, publicUrl: "ftp://example.com" }),
    ).rejects.toThrow(/Invalid --public-url protocol/);
    await expect(
      manager.start({ appName: "test", port: 0, publicUrl: "javascript:alert(1)" }),
    ).rejects.toThrow(/Invalid --public-url protocol/);

    const dir = mkdtempSync(join(tmpdir(), "bb-pr-samurai-restart-"));
    tempDirs.push(dir);
    const keyPath = join(dir, "app.pem");

    const first = await manager.start({
      appName: "test-1",
      port: 0,
      keyPath,
      saveSettings: false,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ id: 11, slug: "test-1", name: "Test 1", pem: privateKey }),
          { status: 201 },
        ),
    });
    const html1 = await (await fetch(first.localUrl)).text();
    const state1 = /state=([0-9a-f]{32})/.exec(html1)![1]!;
    const cbRes = await fetch(`${first.localUrl}/callback?code=abc&state=${state1}`);
    expect(cbRes.status).toBe(200);

    // Immediately start a second session before the 1.5s closeTimer fires.
    const second = await manager.start({ appName: "test-2", port: 0 });
    expect(second.status).toBe("waiting");
    const stopStart = Date.now();
    const res2 = await fetch(second.localUrl);
    expect(res2.status).toBe(200);
    await manager.stop();
    // stop() closes keep-alive sockets immediately without waiting for keepAliveTimeout.
    expect(Date.now() - stopStart).toBeLessThan(1000);
  });
});
